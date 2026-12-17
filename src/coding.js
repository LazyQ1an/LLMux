import { checkCoding, upstreamProblem } from './channels.js';

const DAY = 24 * 3600000;
const RETRY = 5 * 3600000;
export const familyOf = kind => kind?.startsWith('responses') ? 'responses' : 'chat';
const channel = (target, family) => family + ':' + target.provider + '/' + target.model;

export class CodingChecks {
  constructor(router) {
    this.router = router;
    this.results = new Map();
    this.pending = new Set();
    this.batch = null;
    this.queued = new Set();
    for (const [name, source] of router.sources) {
      const saved = router.store?.getMeta('coding:' + source.id);
      this.results.set(name, new Map(JSON.parse(saved ?? '[]')));
    }
  }

  get(target, family) {
    return this.results.get(target.provider).get(channel(target, family));
  }

  save(target, family, value) {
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
      // Respect an explicit opt-out after a new verification.
      if (entries.get(key)?.opt_in === false) entries.set(key, { opt_in: false });
      else entries.delete(key);
    }
    const source = this.router.sources.get(target.provider);
    this.router.store?.setMeta('coding:' + source.id, JSON.stringify([...entries]));
  }

  enabled(item) {
    return item?.opt_in ?? (item?.sampling || (this.router.config.monitor_verified && item?.status === 'passed'));
  }

  // A batch only runs the exact keys confirmed by the operator. It never
  // expands a search again after the catalog or credentials have changed.
  async runBatch(keys, family) {
    const id = Date.now().toString(36);
    const job = this.batch = { id, family, total: keys.length, completed: 0, passed: 0, failed: 0,
      skipped: 0, requests: 0, running: true, stopping: false, errors: [] };
    for (const key of keys) this.queued.add(family + ':' + key);
    const queue = [...keys];
    const worker = async () => {
      while (!job.stopping && !this.router.retired && queue.length) {
        const key = queue.shift();
        const slot = family + ':' + key;
        const target = this.router.targets.get(key);
        if (!this.queued.delete(slot) || !target || this.pending.has(slot) || this.router.quality(target).disabled ||
            this.router.quality(target).status === 'blocked' || !this.router.config.providers[target.provider].api_key) {
          job.skipped++;
          continue;
        }
        let result;
        try { result = await this.run(target, family, false, () => job.requests++); }
        catch { result = { error: '质检结果保存失败' }; }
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

  snapshot(target, family) {
    const item = this.get(target, family);
    const sampling = Boolean(this.enabled(item));
    const quality = this.router.quality(target);
    const next_at = sampling && !quality.disabled && quality.status !== 'blocked'
      ? item.retry_at ?? (item.attempted_at ?? item.checked_at ?? 0) + DAY : null;
    return { ...item, sampling, next_at, queued: this.queued.has(channel(target, family)), checking: this.pending.has(channel(target, family)) };
  }

  setSampling(target, family, enabled) {
    const current = this.get(target, family);
    if (!current || (enabled && current.status !== 'passed' && !current.paused)) return false;
    this.save(target, family, { ...current, opt_in: enabled, sampling: enabled });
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
    this.run(target, family, true).catch(() => console.error('Recovery check failed'));
  }

  async run(target, family, scheduled = false, onRequest) {
    const key = channel(target, family);
    const router = this.router;
    const providerConfig = router.config.providers[target.provider];
    if (router.retired || this.pending.has(key) || !providerConfig.api_key) return;
    this.pending.add(key);
    const started = Date.now();
    const attempt = { request_count: 0 };
    try {
      let outcome;
      try {
        outcome = await checkCoding({ ...target, providerConfig }, family,
          target.timeout_ms ?? providerConfig.timeout_ms ?? router.config.timeout_ms, attempt, onRequest);
      } catch (error) {
        outcome = { ...this.get(target, family), error: upstreamProblem(error) };
      }
      if (router.retired) return;
      const previous = this.get(target, family);
      const passed = outcome.status === 'passed' && !outcome.error;
      const sampling = previous?.opt_in ?? (this.enabled(previous) || (passed && router.config.monitor_verified));
      const paused = !passed && Boolean(previous?.paused || sampling);
      if (outcome.mismatch) router.blockMismatch(target);
      if (passed && previous?.paused) router.recovered(target);
      return this.save(target, family, {
        ...outcome, ...attempt, sampling, opt_in: previous?.opt_in, scheduled, attempted_at: started,
        paused, retry_at: paused ? Date.now() + RETRY : null,
        incident: paused ? previous?.incident : null,
      });
    } finally {
      this.pending.delete(key);
    }
  }

  async sample(now = Date.now()) {
    const { targets, config } = this.router;
    if (this.batch?.running || this.pending.size || this.router.retired) return;
    let oldest;
    for (const t of targets.values()) {
      if (!config.providers[t.provider].api_key) continue;
      for (const family of ['chat', 'responses']) {
        const item = this.snapshot(t, family);
        if (item.next_at == null || now < item.next_at) continue;
        if (!oldest || item.next_at < oldest.time) oldest = { t, family, time: item.next_at };
      }
    }
    if (oldest) return this.run(oldest.t, oldest.family, true);
  }
}
