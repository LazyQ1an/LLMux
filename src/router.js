import { compactSettings } from './compaction.js';
import { hashToken } from './db.js';
import { listModels, checkQuality, upstreamProblem } from './channels.js';
import { CodingChecks, familyOf } from './coding.js';

import { Latency, SAMPLE_TTL, targetId } from './latency.js';
import { profile } from './tool-groups.js';
import { category, familyKey, mapGroups, media, modelSettings } from './models.js';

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
      const settings = new Map(JSON.parse(store?.getMeta('mapping:' + qualityId) ?? '[]'));
      const saved = store?.getMeta('compact:' + qualityId);
      const compact = compactSettings(saved ? JSON.parse(saved) : undefined);
      this.sources.set(name, { ...(prior?.id === id ? prior : {}), id, qualityId, catalog, controls, settings, compact });
    }
    this.coding = new CodingChecks(this);
    this.latency = new Latency(this);
    this.toolGroups = new Map(JSON.parse(store?.getMeta('tool_groups') ?? '[]').map(p => [p.name, p]));
    this.rebuild();
    if (previous) for (const [key, t] of this.targets) {
      if (previous.sources.get(t.provider)?.id !== this.sources.get(t.provider).id || !previous.targets.has(key)) continue;
      const state = previous.state.get(key);
      if (state) this.state.set(key, state);
    }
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

  preferences(target) {
    const prefs = this.sources.get(target.provider).settings.get(target.model);
    return { ...prefs, category: prefs && prefs.type !== 'auto' ? prefs.type : category(target.model) };
  }

  configureCompact(provider, rule) {
    const source = this.sources.get(provider);
    if (!source || rule == null) throw Object.assign(new Error('请确认网关和压缩设置。'), { compactCode: 'invalid_compaction' });
    const compact = compactSettings(rule);
    this.store?.setMeta('compact:' + source.qualityId, JSON.stringify(compact));
    source.compact = compact;
    return compact;
  }

  configureModel(t, input) {
    const value = modelSettings(this, t, input);
    const source = this.sources.get(t.provider);
    const next = new Map(source.settings).set(t.model, value);
    this.store?.setMeta('mapping:' + source.qualityId, JSON.stringify([...next]));
    source.settings = next;
    this.rebuild();
  }

  resolve(id) {
    if (this.groups.has(id)) return id;
    return this.names.get(id.toLowerCase()) ?? this.redirects.get(id.toLowerCase()) ?? id;
  }

  rebuild() {
    this.groups = mapGroups(this);
    this.targets = new Map();
    for (const group of this.groups.values()) {
      for (const t of group) this.targets.set(targetId(t), t);
    }
    for (const key of this.state.keys()) if (!this.targets.has(key)) this.state.delete(key);
    for (const t of this.targets.values()) this.latency.restore(t);
  }

  has(model) { return this.groups.has(model); }
  binding(t) { return hashToken(JSON.stringify([this.sources.get(t.provider).id, t.model])); }
  usesTextTools(t, kind) {
    return Boolean(t.tools || this.coding.get(t, familyOf(kind))?.tool_mode === 'text');
  }
  modelIds() { return [...this.groups.keys()]; }

  providers() {
    return Object.fromEntries(Object.entries(this.config.providers).map(([name, p]) => {
      const { catalog, error, lastAttempt, tries, next, compact } = this.sources.get(name);
      return [name, {
        compact, base_url: p.base_url, has_api_key: Boolean(p.api_key), key_managed: Boolean(p.key_managed), discover: p.discover,
        panel_managed: Boolean(p.panel_managed), next_sync: p.manual_sync || !this.config.probe_minutes ? null : next,
        count: catalog?.models.length ?? null, synced_at: catalog?.ts ?? null, error: error ?? null,
        probe_ms: catalog?.ms ?? null, attempted_at: lastAttempt, tries,
      }];
    }));
  }

  async sync(periodic = false, { automatic = periodic, provider } = {}) {
    if (this.syncing) {
      if (periodic || (provider && this.syncNames.has(provider)) || (!provider && this.fullSync)) return this.syncing;
      await this.syncing;
      if (!this.retired) return this.sync(false, { automatic, provider });
      return;
    }
    const jobs = [...this.sources].filter(([name]) => {
      const p = this.config.providers[name];
      const source = this.sources.get(name);
      return (!provider || provider === name) && p.discover && p.api_key && !(automatic && p.manual_sync) &&
        (!periodic || !source.next || source.next <= Date.now());
    });
    this.syncNames = new Set(jobs.map(([name]) => name));
    this.fullSync = !provider && !automatic;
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
            if (!models.length) throw new Error(source.catalog?.models.length ? 'Empty catalog' : 'No models');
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
    const type = t.category ?? category(t.model);
    if (media.has(kind)) return !t.tools && ((type === kind && (kind === 'embeddings' || t.type === kind)) ||
      (kind === 'embeddings' && type === 'language' && (!this.config.require_coding || !t.discovered) && (!t.type || t.type === 'auto')));
    if (type !== 'language' || (t.protocol && t.protocol !== 'auto' && t.protocol !== familyOf(kind))) return false;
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
      const check = media.has(kind) ? null : this.coding.get(t, familyOf(kind));
      const verified = quality.status === 'passed' || check?.status === 'passed';
      // Compare synthetic turn times only between channels without live samples.
      const short = check?.availability;
      const checkMs = !fresh && short?.status === 'passed' && now - short.checked_at < SAMPLE_TTL
        ? short.latency_ms : !fresh && check?.status === 'passed' && !check.error ? check.latency_ms : null;
      const eligible = this.eligible(t, kind);
      const ready = (s?.health?.[familyKey(kind)]?.cooldownUntil ?? 0) <= now;
      return { ...t, key, order, providerConfig, quality, eligible, ready, verified, checkMs,
        latency_ms: fresh ? Math.round(sample.ms) : null };
    });
    // Try one unsampled target at a time using ordinary traffic. Never race a
    // user's prompt across providers. A failed quality check is a hard veto.
    return ranked.sort((a, b) =>
      Number(b.eligible) - Number(a.eligible) || Number(b.ready) - Number(a.ready) ||
      (fastest && ((b.priority ?? 0) - (a.priority ?? 0) || Number(b.verified) - Number(a.verified) ||
        (a.latency_ms ?? -1) - (b.latency_ms ?? -1) ||
        (a.checkMs ?? Infinity) - (b.checkMs ?? Infinity))) || 0);
  }

  candidates(model, kind) {
    return this.ranked(model, kind).filter(t => t.eligible);
  }

  canBridgeChat(target) {
    return this.coding.get(target, 'responses')?.status === 'passed' && this.eligible(target, 'responses_stream');
  }

  canBridgeResponses(target) {
    return this.coding.get(target, 'chat')?.status === 'passed' && this.eligible(target, 'chat');
  }

  clientModels(kind, priced) {
    return this.modelIds().filter(id => this.groups.get(id).some(t => {
      if (priced && !priced(t)) return false;
      if (media.has(kind)) return kind === t.category && this.eligible(t, kind);
      if (kind === 'responses') return this.eligible(t, kind) || this.canBridgeResponses(t);
      if (!kind && media.has(t.category)) return this.eligible(t, t.category);
      if (this.eligible(t, 'chat') || this.canBridgeChat(t)) return true;
      return !kind && (this.eligible(t, 'responses') ||
        (/(^|[\/._-])embed(dings?)?([\/._-]|$)/i.test(t.model) && this.eligible(t, 'embeddings')));
    }));
  }

  success(key, kind, latency, total, wait) {
    const now = Date.now();
    const s = this.state.get(key) ?? {};
    s.health ??= {};
    s.health[familyKey(kind)] = { last_ok_at: now };
    s.last_ok_at = now;
    this.state.set(key, s);
    if (kind && Number.isFinite(latency)) this.latency.record(key, s, kind, latency, total, now, wait);
  }

  recovered(target, family = 'chat') {
    const state = this.state.get(targetId(target));
    if (state?.health) delete state.health[family];
  }

  failure(key, error, kind, review = true) {
    if (!kind) {
      this.failure(key, error, 'chat', false);
      this.failure(key, error, 'responses', false);
      return;
    }
    const now = Date.now();
    const state = this.state.get(key) ?? {};
    state.health ??= {};
    const s = state.health[familyKey(kind)] ??= { failures: 0 };
    s.failures ??= 0;
    s.failures += 1;
    s.last_error = String(error).slice(0, 300);
    s.cooldownUntil = now + this.config.cooldown_ms;
    this.state.set(key, state);
    const target = this.targets.get(key);
    if (review && target && kind && !media.has(kind)) this.coding.suspect(target, familyOf(kind), s.last_error);
  }

  snapshot(kind = 'chat') {
    return this.modelIds().map(model => {
      const ranked = this.ranked(model, kind);
      const family = familyKey(kind);
      const alt = family === 'chat' ? 'responses' : 'chat';
      const altKind = kind.replace(family, alt);
      const bridges = media.has(kind) ? [] : this.ranked(model, altKind).filter(t =>
        family === 'chat' ? this.canBridgeChat(t) : this.canBridgeResponses(t));
      const targets = new Array(ranked.length);
      ranked.forEach((t, i) => {
        const language = t.category === 'language' && !media.has(kind);
        const bridge = language && !t.eligible && this.coding.get(t, alt);
        const pausedBridge = bridge?.status === 'passed' && bridge.paused &&
          (!t.protocol || t.protocol === 'auto' || t.protocol === alt) &&
          !t.quality.disabled && t.quality.status !== 'blocked' && !!t.providerConfig.api_key;
        const index = !t.eligible ? bridges.findIndex(b => b.key === t.key) : -1;
        const view = index >= 0 || pausedBridge ? altKind : kind;
        const actual = bridges[index] ?? t;
        const s = this.state.get(t.key)?.health?.[familyKey(view)] ?? {};
        const bridgeCheck = view === altKind ? this.coding.snapshot(t, alt) : undefined;
        targets[t.order] = {
          key: t.key, provider: t.provider, upstream_model: t.model,
          category: t.category, type: t.type ?? 'auto', protocol: t.protocol ?? 'auto', priority: t.priority ?? 0,
          group: t.group ?? '', discovered: !!t.discovered, has_api_key: Boolean(t.providerConfig.api_key), quality: t.quality,
          via_responses: index >= 0 && alt === 'responses', via_chat: index >= 0 && alt === 'chat',
          bridge_coding: bridgeCheck, bridge_family: bridgeCheck ? alt : undefined,
          paused_responses: pausedBridge && alt === 'responses' ? bridgeCheck : undefined,
          coding: language ? this.coding.snapshot(t, family) : null,
          eligible: t.eligible, ready: actual.ready, latency_ms: actual.latency_ms,
          latency: this.latency.view(t, view),
          rank: t.eligible ? i + 1 : index >= 0 ? ranked.filter(r => r.eligible).length + index + 1 : null,
          failures: s.failures ?? 0,
          cooldown_until: !s.cooldownUntil || s.cooldownUntil <= Date.now() ? null : new Date(s.cooldownUntil).toISOString(),
          last_error: s.last_error ?? null,
          last_ok_at: s.last_ok_at ? new Date(s.last_ok_at).toISOString() : null,
        };
      });
      return { model, strategy: this.strategy(model), targets, tools: this.toolGroups.has(model) };
    });
  }
}
