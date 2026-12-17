import { checkCoding } from './channels.js';

const INTERVAL = 6 * 60 * 60_000;
export const familyOf = kind => kind?.startsWith('responses') ? 'responses' : 'chat';
const channel = (target, family) => family + ':' + target.provider + '/' + target.model;

export class CodingChecks {
  constructor(router) {
    this.router = router;
    this.results = new Map();
    this.pending = new Set();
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

  snapshot(target, family) {
    return { ...this.get(target, family), checking: this.pending.has(channel(target, family)) };
  }

  setSampling(target, family, enabled) {
    const current = this.get(target, family);
    if (!current || (enabled && current.status !== 'passed')) return false;
    this.save(target, family, { ...current, sampling: enabled });
    return true;
  }

  async run(target, family, scheduled = false) {
    const key = channel(target, family);
    const router = this.router;
    const providerConfig = router.config.providers[target.provider];
    if (this.pending.has(key) || !providerConfig.api_key) return;
    this.pending.add(key);
    const started = Date.now();
    try {
      let outcome;
      try {
        outcome = await checkCoding({ ...target, providerConfig }, family,
          target.timeout_ms ?? providerConfig.timeout_ms ?? router.config.timeout_ms);
      } catch (error) {
        const reason = /^HTTP \d+$/.test(error.message) ? error.message : '请求失败或响应不完整';
        outcome = { ...this.get(target, family), error: reason };
      }
      if (router.retired) return;
      const sampling = this.get(target, family)?.sampling ?? false;
      if (outcome.mismatch) router.blockMismatch(target);
      return this.save(target, family, { ...outcome, sampling, scheduled, attempted_at: started });
    } finally {
      this.pending.delete(key);
    }
  }

  // A single global slot per interval, even across service restarts.
  async sample(now = Date.now()) {
    const { store, targets, config } = this.router;
    if (!store || this.pending.size || now - Number(store.getMeta('coding:last-sample') ?? 0) < INTERVAL) return;
    let oldest;
    for (const t of targets.values()) {
      const q = this.router.quality(t);
      if (!config.providers[t.provider].api_key || q.disabled || q.status === 'blocked') continue;
      for (const family of ['chat', 'responses']) {
        const item = this.get(t, family);
        if (!item?.sampling || item.status !== 'passed' || now - item.attempted_at < INTERVAL) continue;
        if (!oldest || item.attempted_at < oldest.time) oldest = { t, family, time: item.attempted_at };
      }
    }
    if (!oldest) return;
    store.setMeta('coding:last-sample', String(now));
    return this.run(oldest.t, oldest.family, true);
  }
}
