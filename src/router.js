import { hashToken } from './db.js';
import { listModels, checkQuality, upstreamProblem } from './channels.js';
import { CodingChecks, familyOf } from './coding.js';

import { Latency, SAMPLE_TTL, targetId } from './latency.js';
import { profile } from './tool-groups.js';

export class Router {
  constructor(config, store, previous) {
    this.config = config;
    this.store = store;
    this.state = new Map();
    this.pending = previous?.pending ?? new Set();
    this.sources = new Map();
    for (const [name, p] of Object.entries(config.providers)) {
      const id = hashToken(JSON.stringify([name, p.base_url, p.api_key, p.headers]));
      const catalog = p.discover && p.api_key ? JSON.parse(store?.getMeta('catalog:' + id) ?? 'null') : null;
      // Keep quarantines and operator decisions across credential rotation.
      // A pass, unlike a block, only applies to the tested credentials.
      const qualityId = hashToken(JSON.stringify([name, p.base_url]));
      const prior = previous?.sources.get(name);
      const controls = prior?.qualityId === qualityId ? prior.controls
        : new Map(JSON.parse(store?.getMeta('quality:' + qualityId) ?? '[]'));
      this.sources.set(name, { ...(prior?.id === id ? prior : {}), id, qualityId, catalog, controls });
    }
    this.coding = new CodingChecks(this);
    this.latency = new Latency(this);
    this.toolGroups = new Map(JSON.parse(store?.getMeta('tool_groups') ?? '[]').map(p => [p.name, p]));
    this.rebuild();
  }

  configureTools(input) {
    const name = input?.name;
    const groups = new Map(this.toolGroups);
    if (input?.action === 'delete') {
      if (!groups.delete(name)) throw new Error('找不到工具组');
    } else {
      if (input?.action !== 'save') throw new Error('请选择保存或删除');
      const value = profile(input, this);
      if (!groups.has(name) && groups.size >= 100) throw new Error('最多可配置 100 个工具组');
      groups.set(name, value);
    }
    this.store?.setMeta('tool_groups', JSON.stringify([...groups.values()]));
    if (this.toolGroups.get(name)?.revision !== groups.get(name)?.revision) {
      for (const t of this.groups.get(name) ?? []) if (t.tools) this.state.delete(targetId(t));
    }
    this.toolGroups = groups;
    this.rebuild();
  }

  rebuild() {
    this.groups = new Map(Object.entries(this.config.models));
    for (const [provider, { catalog }] of this.sources) {
      const { aliases } = this.config.providers[provider];
      for (const model of catalog?.models ?? []) {
        const group = Object.hasOwn(aliases, model) ? aliases[model] : model;
        if (Object.hasOwn(this.config.models, group)) continue;
        if (!this.groups.has(group)) this.groups.set(group, []);
        this.groups.get(group).push({ provider, model });
      }
    }
    for (const [name, tools] of this.toolGroups) {
      const base = this.groups.get(tools.base) ?? [];
      this.groups.set(name, base.map(t => ({ ...t, tools })));
    }
    this.targets = new Map();
    for (const group of this.groups.values()) {
      for (const t of group) this.targets.set(targetId(t), t);
    }
    for (const key of this.state.keys()) if (!this.targets.has(key)) this.state.delete(key);
    for (const t of this.targets.values()) this.latency.restore(t);
  }

  has(model) { return this.groups.has(model); }
  binding(t) { return hashToken(JSON.stringify([this.sources.get(t.provider).id, t.model])); }
  modelIds() { return [...this.groups.keys()]; }

  providers() {
    return Object.fromEntries(Object.entries(this.config.providers).map(([name, p]) => {
      const { catalog, error, lastAttempt, tries } = this.sources.get(name);
      return [name, {
        base_url: p.base_url, has_api_key: Boolean(p.api_key), key_managed: Boolean(p.key_managed), discover: p.discover,
        panel_managed: Boolean(p.panel_managed),
        count: catalog?.models.length ?? null, synced_at: catalog?.ts ?? null, error: error ?? null,
        probe_ms: catalog?.ms ?? null, attempted_at: lastAttempt, tries,
      }];
    }));
  }

  async sync(periodic = false, { automatic = periodic, provider } = {}) {
    if (this.syncing) return this.syncing;
    const jobs = [...this.sources].filter(([name]) => {
      const p = this.config.providers[name];
      const source = this.sources.get(name);
      return (!provider || provider === name) && p.discover && p.api_key && !(automatic && p.manual_sync) &&
        (!periodic || !source.next || source.next <= Date.now());
    });
    const worker = async () => {
      while (jobs.length && !this.retired) {
        const [name, source] = jobs.shift();
        const period = (this.config.probe_minutes || 5) * 60000;
        for (let attempt = 1; attempt <= 3 && !this.retired; attempt++) {
          source.lastAttempt = Date.now();
          source.tries = attempt;
          try {
            const models = await listModels(this.config.providers[name]);
            if (this.retired) return;
            if (!models.length && source.catalog?.models.length) throw new Error('Empty catalog');
            const catalog = { models, ts: Date.now(), ms: Date.now() - source.lastAttempt };
            this.store?.setMeta('catalog:' + source.id, JSON.stringify(catalog));
            source.catalog = catalog;
            source.error = null;
            source.next = source.lastAttempt + period;
            break;
          } catch (err) {
            source.error = upstreamProblem(err);
            source.next = source.lastAttempt + Math.min(period, 2 * 60000);
            if (/^HTTP 4/.test(source.error) && source.error !== 'HTTP 408') {
              source.next = Date.now() + Math.max(period, 15 * 60000);
              break;
            }
            if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 350 + Math.random() * 250));
          }
        }
      }
    };
    this.syncing = Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker))
      .then(() => this.rebuild()).finally(() => { this.syncing = null; });
    return this.syncing;
  }

  quality(t) {
    const source = this.sources.get(t.provider);
    if (t.tools) {
      const parent = this.quality({ ...t, tools: undefined });
      if (parent.disabled || parent.status === 'blocked') return { ...parent, inherited: true };
    }
    const entry = source.controls.get(t.tools ? targetId(t) : t.model);
    if (!entry) return { status: 'unknown' };
    if (entry.value.status === 'passed' && entry.id !== source.id) {
      return { status: 'unknown', disabled: entry.value.disabled };
    }
    return entry.value;
  }

  setQuality(t, patch) {
    const source = this.sources.get(t.provider);
    const current = this.quality(t);
    const next = patch.status ? { disabled: current.disabled, ...patch } : { ...current, ...patch };
    source.controls.set(t.tools ? targetId(t) : t.model, { id: source.id, value: next });
    this.store?.setMeta('quality:' + source.qualityId, JSON.stringify([...source.controls]));
    return next;
  }

  blockMismatch(t) {
    this.setQuality(t, { status: 'blocked', reason: '返回模型与请求不符', checked_at: Date.now(), score: null });
  }

  async check(t) {
    const key = targetId(t);
    if (this.pending.has(key)) throw new Error('此渠道正在质检');
    const providerConfig = this.config.providers[t.provider];
    if (!providerConfig.api_key) throw new Error('未配置上游密钥');
    this.pending.add(key);
    const previous = this.quality(t);
    try {
      const result = await checkQuality({ ...t, providerConfig }, t.timeout_ms ?? providerConfig.timeout_ms ?? this.config.timeout_ms);
      if (this.retired) throw new Error('配置已重载');
      if (this.quality(t) !== previous && this.quality(t).status === 'blocked') return this.quality(t);
      if (result.status === 'passed') this.recovered(t);
      return this.setQuality(t, result);
    } finally {
      this.pending.delete(key);
    }
  }

  strategy(model) { return this.config.strategies[model] ?? 'fastest'; }

  eligible(t, kind) {
    const quality = this.quality(t);
    if (!this.config.providers[t.provider].api_key || quality.disabled || quality.status === 'blocked') return false;
    if (kind === 'embeddings') return !t.tools;
    const result = this.coding.get(t, familyOf(kind));
    if (result?.paused || result?.status === 'blocked') return false;
    if (this.config.require_coding || t.tools) return result?.status === 'passed';
    return !this.config.require_verified || quality.status === 'passed' || result?.status === 'passed';
  }

  ranked(model, kind = 'chat') {
    const now = Date.now();
    const fastest = this.strategy(model) === 'fastest';
    const ranked = this.groups.get(model).map((t, order) => {
      const key = targetId(t);
      const s = this.state.get(key);
      const quality = this.quality(t);
      const providerConfig = this.config.providers[t.provider];
      const sample = s?.samples?.[kind];
      const fresh = sample && now - sample.at < SAMPLE_TTL;
      const check = kind === 'embeddings' ? null : this.coding.get(t, familyOf(kind));
      const verified = quality.status === 'passed' || check?.status === 'passed';
      // Compare synthetic turn times only between channels without live samples.
      const short = check?.availability;
      const checkMs = !fresh && short?.status === 'passed' && now - short.checked_at < SAMPLE_TTL
        ? short.latency_ms : !fresh && check?.status === 'passed' && !check.error ? check.latency_ms : null;
      const eligible = this.eligible(t, kind);
      const ready = !s?.cooldownUntil || s.cooldownUntil <= now;
      return { ...t, key, order, providerConfig, quality, eligible, ready, verified, checkMs,
        latency_ms: fresh ? Math.round(sample.ms) : null };
    });
    // Try one unsampled target at a time using ordinary traffic. Never race a
    // user's prompt across providers. A failed quality check is a hard veto.
    return ranked.sort((a, b) =>
      Number(b.eligible) - Number(a.eligible) || Number(b.ready) - Number(a.ready) ||
      (fastest && (Number(b.verified) - Number(a.verified) ||
        (a.latency_ms ?? -1) - (b.latency_ms ?? -1) ||
        (a.checkMs ?? Infinity) - (b.checkMs ?? Infinity))) || 0);
  }

  candidates(model, kind) {
    return this.ranked(model, kind).filter(t => t.eligible);
  }

  canBridgeChat(target) {
    return this.coding.get(target, 'responses')?.status === 'passed' && this.eligible(target, 'responses_stream');
  }

  clientModels(kind) {
    return this.modelIds().filter(id => this.groups.get(id).some(t => {
      if (kind === 'embeddings' || kind === 'responses') return this.eligible(t, kind);
      if (this.eligible(t, 'chat') || this.canBridgeChat(t)) return true;
      return !kind && (this.eligible(t, 'responses') ||
        (/(^|[\/._-])embed(dings?)?([\/._-]|$)/i.test(t.model) && this.eligible(t, 'embeddings')));
    }));
  }

  success(key, kind, latency, total, wait) {
    const now = Date.now();
    const s = this.state.get(key) ?? {};
    Object.assign(s, { failures: 0, cooldownUntil: 0, last_error: null, last_ok_at: now });
    this.state.set(key, s);
    if (kind && Number.isFinite(latency)) this.latency.record(key, s, kind, latency, total, now, wait);
  }

  recovered(target) {
    const state = this.state.get(targetId(target));
    if (state) Object.assign(state, { failures: 0, cooldownUntil: 0, last_error: null });
  }

  failure(key, error, kind) {
    const now = Date.now();
    const s = this.state.get(key) ?? { failures: 0 };
    s.failures += 1;
    s.last_error = String(error).slice(0, 300);
    s.cooldownUntil = now + this.config.cooldown_ms;
    this.state.set(key, s);
    const target = this.targets.get(key);
    if (target && kind && kind !== 'embeddings') this.coding.suspect(target, familyOf(kind), s.last_error);
  }

  snapshot(kind = 'chat') {
    return this.modelIds().map(model => {
      const ranked = this.ranked(model, kind);
      const bridges = kind.startsWith('chat')
        ? this.ranked(model, kind.replace('chat', 'responses')).filter(t => this.canBridgeChat(t)) : [];
      const targets = new Array(ranked.length);
      ranked.forEach((t, i) => {
        const s = this.state.get(t.key) ?? {};
        const bridge = kind.startsWith('chat') && !t.eligible && this.coding.get(t, 'responses');
        const pausedBridge = bridge?.status === 'passed' && bridge.paused &&
          !t.quality.disabled && t.quality.status !== 'blocked' && !!t.providerConfig.api_key;
        const index = !t.eligible ? bridges.findIndex(b => b.key === t.key) : -1;
        const view = index >= 0 || pausedBridge ? kind.replace('chat', 'responses') : kind;
        targets[t.order] = {
          key: t.key, provider: t.provider, upstream_model: t.model,
          has_api_key: Boolean(t.providerConfig.api_key), quality: t.quality,
          via_responses: kind.startsWith('chat') && !t.eligible && this.canBridgeChat(t),
          paused_responses: pausedBridge ? this.coding.snapshot(t, 'responses') : undefined,
          coding: kind === 'embeddings' ? null : this.coding.snapshot(t, familyOf(kind)),
          eligible: t.eligible, ready: t.ready, latency_ms: bridges[index]?.latency_ms ?? t.latency_ms,
          latency: this.latency.view(t, view),
          rank: t.eligible ? i + 1 : index >= 0 ? ranked.filter(r => r.eligible).length + index + 1 : null,
          failures: s.failures ?? 0,
          cooldown_until: t.ready ? null : new Date(s.cooldownUntil).toISOString(),
          last_error: s.last_error ?? null,
          last_ok_at: s.last_ok_at ? new Date(s.last_ok_at).toISOString() : null,
        };
      });
      return { model, strategy: this.strategy(model), targets, tools: this.toolGroups.has(model) };
    });
  }
}
