import { hashToken } from './db.js';

export const SAMPLE_TTL = 10 * 60000;

export function targetId(t) {
  return (t.tools ? '@tools:' + t.tools.name + ':' : '') + t.provider + '/' + t.model;
}

export class Latency {
  constructor(router) {
    this.router = router;
    this.live = new Map();
    // Old request records contain end-to-end time only. Never feed these
    // unscoped numbers into provider ordering or use them as first bytes.
    this.history = new Map((router.store?.historicalTiming?.() ?? []).map(r =>
      [r.provider + '/' + r.upstream_model, { total_ms: r.latency_ms, at: r.ts, source: 'history' }]));
  }

  meta(t) {
    const identity = [this.router.sources.get(t.provider).id, targetId(t)];
    if (t.tools) identity.push(t.tools.revision);
    return 'latency:' + hashToken(JSON.stringify(identity));
  }

  restore(t) {
    const key = targetId(t);
    if (this.router.state.has(key)) return;
    const saved = this.router.store?.getMeta(this.meta(t));
    if (saved) this.router.state.set(key, { ...JSON.parse(saved), failures: 0 });
  }

  persist(t, state) {
    const { samples, last_ok_at } = state;
    this.router.store?.setMeta(this.meta(t), JSON.stringify({ samples, last_ok_at }));
  }

  begin(key, kind, received) {
    const id = Symbol();
    const requests = this.live.get(key) ?? new Map();
    requests.set(id, { kind, received: received ?? performance.now() });
    this.live.set(key, requests);
    return {
      first: (kind, ms) => requests.set(id, { kind, at: Date.now(), wait_ms: Math.round(ms), first_ms: Math.round(ms), source: 'live' }),
      end: () => {
        requests.delete(id);
        if (!requests.size) this.live.delete(key);
      },
    };
  }

  record(key, state, kind, ms, total, now, wait) {
    const t = this.router.targets.get(key);
    if (!t) return;
    state.samples ??= {};
    const old = state.samples[kind];
    const fresh = old && now - old.at < SAMPLE_TTL;
    state.samples[kind] = {
      ms: fresh ? old.ms * .7 + ms * .3 : ms,
      at: now, count: (old?.count ?? 0) + 1,
      first_ms: kind.endsWith('_stream') ? Math.round(wait ?? ms) : undefined,
      wait_ms: Math.round(wait ?? ms),
      total_ms: Math.round(total ?? ms),
    };
    this.persist(t, state);
  }

  view(t, kind) {
    const key = targetId(t);
    const s = this.router.state.get(key);
    const family = kind.split('_')[0];
    const requests = [...(this.live.get(key)?.values() ?? [])].filter(x => x.kind === kind);
    const live = requests.findLast(x => x.source === 'live');
    const pending = requests.find(x => x.received != null);
    const sample = s?.samples?.[kind];
    const other = s?.samples?.[kind.endsWith('_stream') ? family : family + '_stream'];
    const metric = sample ?? other;
    const business = live ?? (metric ? { ...metric, source: 'business', ms: Math.round(metric.ms),
      kind: sample ? kind : kind.endsWith('_stream') ? family : family + '_stream',
      stale: Date.now() - metric.at >= SAMPLE_TTL } : !t.tools && this.history.get(key));
    const coding = family === 'embeddings' ? null : this.router.coding.get(t, family);
    const short = coding?.availability?.status === 'passed' ? coding.availability : undefined;
    return { business: business || null, short, active: requests.length,
      waiting_ms: pending && Math.round(performance.now() - pending.received) };
  }
}
