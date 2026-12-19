import { supports } from './models.js';
import { checkAvailability, checkCoding, failedBeforeSend, upstreamProblem } from './channels.js';
import { targetId } from './latency.js';

// The service timezone controls both the daily quality window and key budgets.
export function morning(now = Date.now(), days = 0) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 8).getTime();
}

export function nextMorning(now = Date.now(), attempted = 0) {
  const today = morning(now);
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return now < today && attempted < midnight ? today : morning(now, 1);
}

// Recalculate the next local 08:00 each day, including after a DST change.
// A startup within that minute may finish the batch. Never backfill at noon.
export function scheduleMorning(run) {
  let timer;
  function arm() {
    const now = Date.now();
    timer = setTimeout(tick, nextMorning(now) - now).unref();
  }
  function tick() {
    arm();
    const now = Date.now();
    if (now >= morning(now) && now < morning(now) + 60000) {
      run(now).catch(() => console.error('Morning quality batch failed'));
    }
  }
  const now = Date.now();
  if (now >= morning(now) && now < morning(now) + 60000) timer = setTimeout(tick, 0).unref();
  else arm();
  return () => clearTimeout(timer);
}

const RETRY = 5 * 3600000;
export const familyOf = kind => kind?.startsWith('responses') ? 'responses' : 'chat';
const channel = (target, family) => family + ':' + targetId(target);

export class CodingChecks {
  constructor(router) {
    this.router = router;
    this.results = new Map();
    this.pending = new Set();
    this.probing = new Map();
    this.dailyQueue = new Set();
    this.dailyRunning = false;
    this.batch = null;
    this.queued = new Set();
    for (const [name, source] of router.sources) {
      const saved = router.store?.getMeta('coding:' + source.id);
      const entries = new Map(JSON.parse(saved ?? '[]'));
      for (const item of entries.values()) {
        if (item.in_progress) {
          delete item.in_progress;
          item.error = '服务重启，质检未完成';
          item.request_count = 0;
        }
      }
      this.results.set(name, entries);
    }
  }

  get(target, family) {
    const item = this.results.get(target.provider).get(channel(target, family));
    if (item && target.tools && item.revision !== target.tools.revision) {
      return { last_attempt: item.attempted_at ?? item.checked_at ?? item.last_attempt,
        reason: '工具配置已更新，请重新质检。同日已测的渠道可预约次日复检。', opt_in: item.opt_in === false ? false : undefined };
    }
    return item;
  }

  save(target, family, value) {
    if (target.tools) value = { ...value, revision: target.tools.revision };
    const entries = this.results.get(target.provider);
    entries.set(channel(target, family), value);
    const source = this.router.sources.get(target.provider);
    this.router.store?.setMeta('coding:' + source.id, JSON.stringify([...entries]));
    return value;
  }

  reset(target) {
    const entries = this.results.get(target.provider);
    for (const family of ['chat', 'responses']) {
      const key = channel(target, family);
      // A reset cannot be used to re-run today's paid test.
      const old = entries.get(key);
      if (old) entries.set(key, { last_attempt: old.attempted_at ?? old.checked_at ?? old.last_attempt,
        opt_in: old.opt_in === false ? false : undefined });
    }
    const source = this.router.sources.get(target.provider);
    this.router.store?.setMeta('coding:' + source.id, JSON.stringify([...entries]));
  }

  enabled(item) {
    return item?.opt_in ?? (item?.sampling || (this.router.config.monitor_verified && item?.status === 'passed'));
  }

  firstCheck(target, family) {
    const item = this.get(target, family);
    return supports(target, family) && !item?.status && !item?.attempted_at && !item?.checked_at && !item?.last_attempt && !item?.error;
  }

  book(target, family, booked) {
    const item = this.get(target, family);
    if (!item || this.enabled(item) || this.firstCheck(target, family)) return false;
    this.save(target, family, { ...item, booked });
    return true;
  }

  // A batch only runs the exact keys confirmed by the operator. It never
  // expands a search again after the catalog or credentials have changed.
  async runBatch(keys, family, mode = 'coding', autoFallback = false) {
    const id = Date.now().toString(36);
    const job = this.batch = { id, family, mode, total: keys.length, completed: 0, passed: 0, failed: 0,
      skipped: 0, requests: 0, running: true, stopping: false, errors: [] };
    for (const key of keys) this.queued.add(family + ':' + key);
    const queue = [...keys];
    const worker = async () => {
      while (!job.stopping && !this.router.retired && queue.length) {
        const key = queue.shift();
        const slot = family + ':' + key;
        const target = this.router.targets.get(key);
        if (!this.queued.delete(slot) || !target || !supports(target, family) || this.busy(slot) || (mode === 'coding' && !this.firstCheck(target, family)) ||
            this.router.quality(target).disabled ||
            this.router.quality(target).status === 'blocked' || !this.router.config.providers[target.provider].api_key) {
          job.skipped++;
          continue;
        }
        let result;
        try {
          const count = () => job.requests++;
          result = mode === 'availability'
            ? await this.probe(target, family, count)
            : await this.run(target, family, false, count, Date.now(), autoFallback);
        }
        catch { result = { error: '检测结果保存失败' }; }
        job.completed++;
        if (result?.status === 'passed' && !result.error) job.passed++;
        else {
          job.failed++;
          job.errors.push({ key, reason: result?.error ?? result?.reason ?? '配置已更新' });
        }
      }
    };
    try { await Promise.all([worker(), worker()]); }
    finally {
      job.skipped += queue.length;
      this.queued.clear();
      job.running = false;
    }
    return job;
  }

  busy(key) {
    return this.pending.has(key) || this.probing.has(key) || this.dailyQueue.has(key);
  }

  snapshot(target, family, now = Date.now()) {
    const item = this.get(target, family);
    const sampling = Boolean(this.enabled(item));
    const quality = this.router.quality(target);
    const key = channel(target, family);
    const active = supports(target, family) && !quality.disabled && quality.status !== 'blocked' && !!this.router.config.providers[target.provider].api_key;
    const next_quality_at = active && (sampling || item?.booked)
      ? nextMorning(now, item?.attempted_at ?? item?.checked_at ?? item?.last_attempt) : null;
    const next_probe_at = active && sampling && item?.paused && item.status === 'passed' ? item.retry_at ?? null : null;
    const next_at = next_probe_at && next_quality_at ? Math.min(next_probe_at, next_quality_at) : next_probe_at ?? next_quality_at;
    return { ...item, sampling, next_at, next_quality_at, next_probe_at, first_check: this.firstCheck(target, family),
      queued: this.queued.has(key) || this.dailyQueue.has(key), probing: this.probing.has(key),
      checking: this.pending.has(key) || this.probing.has(key) };
  }

  setSampling(target, family, enabled) {
    const current = this.get(target, family);
    if (!current || (enabled && current.status !== 'passed' && !current.paused)) return false;
    this.save(target, family, { ...current, opt_in: enabled, sampling: enabled, booked: false });
    return true;
  }

  // Remove just this provider, model and API family before scheduling the check.
  suspect(target, family, reason) {
    const item = this.get(target, family);
    if (this.router.retired || !this.enabled(item) || item?.status !== 'passed' || item.paused) return;
    const quality = this.router.quality(target);
    if (quality.disabled || quality.status === 'blocked') return;
    this.queued.delete(channel(target, family));
    this.save(target, family, { ...item, paused: true, incident: reason, retry_at: Date.now(), sampling: true });
    this.probe(target, family, undefined, true).catch(() => console.error('Recovery check failed'));
  }

  // A short probe can restore transport health, never a failed quality verdict.
  async probe(target, family, onRequest, automatic = false) {
    const key = channel(target, family);
    const router = this.router;
    const providerConfig = router.config.providers[target.provider];
    const quality = router.quality(target);
    if (!supports(target, family) || router.retired || this.busy(key) || quality.disabled || quality.status === 'blocked' || !providerConfig.api_key) return;
    let finish;
    this.probing.set(key, new Promise(resolve => { finish = resolve; }));
    try {
      // Consume a pending reconnect before I/O, even if the service restarts.
      const current = this.get(target, family);
      if (current?.awaiting_catalog) this.save(target, family, { ...current, awaiting_catalog: false });
      let result;
      let unsent = false;
      try {
        onRequest?.();
        result = await checkAvailability({ ...target, providerConfig }, family,
          target.timeout_ms ?? providerConfig.timeout_ms ?? router.config.timeout_ms);
      } catch (error) {
        unsent = failedBeforeSend(error);
        result = { error: upstreamProblem(error) };
      }
      if (router.retired) return;
      const item = this.get(target, family) ?? {};
      const now = Date.now();
      const availability = { ...result, checked_at: now, status: result.error ? 'failed' : 'passed' };
      const patch = { ...item, availability, awaiting_catalog: false };
      if (result.mismatch) router.blockMismatch(target);
      if (item.status === 'passed') {
        if (!result.error) {
          Object.assign(patch, { paused: false, retry_at: null, incident: null });
          router.recovered(target, family);
        } else if (this.enabled(item)) {
          Object.assign(patch, { paused: true, retry_at: now + RETRY, incident: result.error });
          // A transport failure before sending the automatic probe leaves
          // one unused check. A fresh catalog can trigger it, never unpause.
          patch.awaiting_catalog = automatic && unsent && providerConfig.discover && !providerConfig.manual_sync && router.config.auto_discover;
        }
      }
      this.save(target, family, patch);
      return availability;
    } finally {
      this.probing.delete(key);
      finish();
    }
  }

  async run(target, family, scheduled = false, onRequest, started = Date.now(), autoFallback = false) {
    const key = channel(target, family);
    const router = this.router;
    const providerConfig = router.config.providers[target.provider];
    const last = this.get(target, family);
    const quality = router.quality(target);
    if (!supports(target, family) || router.retired || this.busy(key) || !providerConfig.api_key || quality.disabled || quality.status === 'blocked' ||
        (!scheduled && !this.firstCheck(target, family))) return;
    if ((last?.attempted_at ?? last?.checked_at ?? last?.last_attempt ?? 0) >= new Date(started).setHours(0, 0, 0, 0)) return;
    this.pending.add(key);
    const attempt = { request_count: 0 };
    try {
      // Claim the local calendar day before the first upstream call. A restart
      // during a check must not charge a second attempt for the same day.
      this.save(target, family, { ...last, attempted_at: started, booked: false, in_progress: true });
      let outcome;
      try {
        outcome = await checkCoding({ ...target, providerConfig }, family,
          target.timeout_ms ?? providerConfig.timeout_ms ?? router.config.timeout_ms, attempt, onRequest,
          last?.tool_mode === 'text', !scheduled && autoFallback);
      } catch (error) {
        outcome = { ...this.get(target, family), error: upstreamProblem(error) };
      }
      if (router.retired) return;
      const previous = this.get(target, family);
      const passed = outcome.status === 'passed' && !outcome.error;
      const sampling = previous?.opt_in ?? (this.enabled(previous) || (passed && router.config.monitor_verified));
      const paused = !passed && Boolean(previous?.paused || sampling);
      if (outcome.mismatch) router.blockMismatch(target);
      if (passed) router.recovered(target, family);
      return this.save(target, family, {
        ...outcome, ...attempt, sampling, opt_in: previous?.opt_in, scheduled, attempted_at: started, in_progress: undefined,
        availability: previous?.availability, awaiting_catalog: false,
        paused, retry_at: paused && outcome.status === 'passed' ? Date.now() + RETRY : null,
        incident: paused ? previous?.incident : null,
      });
    } finally {
      this.pending.delete(key);
    }
  }

  async daily(now = Date.now()) {
    const { targets, config } = this.router;
    const alarm = morning(now);
    if (this.router.retired || now < alarm || now >= alarm + 60000 || this.dailyRunning) return;
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const queue = [];
    for (const [key, t] of targets) {
      if (!config.providers[t.provider].api_key) continue;
      for (const family of ['chat', 'responses']) {
        const item = this.snapshot(t, family, now);
        if (!item.next_quality_at || (item.attempted_at ?? item.checked_at ?? item.last_attempt ?? 0) >= midnight) continue;
        const slot = channel(t, family);
        this.dailyQueue.add(slot);
        queue.push({ key, family, slot });
      }
    }
    this.dailyRunning = true;
    const worker = async () => {
      while (queue.length && !this.router.retired) {
        const { key, family, slot } = queue.shift();
        if (this.probing.has(slot)) await this.probing.get(slot);
        const t = this.router.targets.get(key);
        this.dailyQueue.delete(slot);
        if (!t || this.router.retired) continue;
        const started = Math.max(now, Date.now());
        if (new Date(started).setHours(0, 0, 0, 0) !== midnight) break;
        const current = this.snapshot(t, family, started);
        if (!current.next_quality_at || (current.attempted_at ?? 0) >= midnight) continue;
        try { await this.run(t, family, true, undefined, started); }
        catch { console.error('Scheduled quality check failed'); }
      }
    };
    try { await Promise.all([worker(), worker()]); }
    finally { this.dailyRunning = false; this.dailyQueue.clear(); }
  }

  probeDue(target, family, now) {
    const item = this.get(target, family);
    if (!item?.paused || !item.retry_at) return false;
    const state = this.snapshot(target, family, now);
    if (!state.next_probe_at || state.queued || state.checking) return false;
    if (now >= state.next_probe_at) return true;
    if (!item.awaiting_catalog) return false;
    const source = this.router.sources.get(target.provider);
    return !source.error && source.catalog?.ts > item.availability?.checked_at &&
      source.catalog.models.includes(target.model);
  }

  async sample(now = Date.now()) {
    if (this.router.retired || this.recovering) return;
    const queue = [];
    for (const target of this.router.targets.values()) {
      for (const family of ['chat', 'responses']) {
        if (this.probeDue(target, family, now)) queue.push({ target, family });
      }
    }
    if (!queue.length) return;
    this.recovering = true;
    const worker = async () => {
      while (queue.length && !this.router.retired) {
        const { target, family } = queue.shift();
        if (!this.router.targets.has(targetId(target)) || !this.probeDue(target, family, now)) continue;
        const scheduled = now >= this.get(target, family).retry_at;
        await this.probe(target, family, undefined, scheduled);
      }
    };
    try { await Promise.all([worker(), worker()]); }
    finally { this.recovering = false; }
  }
}
