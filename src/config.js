import fs from 'node:fs';
import path from 'node:path';

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const TARGET_RE = /^([A-Za-z0-9_.-]+)\/(.+)$/;

export function expand(value) {
  if (typeof value === 'string') return value.replace(ENV_RE, (_, k) => process.env[k] ?? '');
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  }
  return value;
}

export function loadConfig(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) {
    throw new Error(`config not found: ${abs} (copy llmux.config.example.json to get started)`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`invalid JSON in ${abs}: ${e.message}`);
  }
  return normalizeConfig(expand(raw), path.dirname(abs));
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value;
}

function integer(value, field, min = 1, max = 2147483647) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${field} must be an integer in [${min}, ${max}]`);
  return n;
}

export function normalizeConfig(raw, baseDir = process.cwd()) {
  object(raw, 'config');

  const dbRaw = raw.db ?? './data/llmux.db';
  if (typeof dbRaw !== 'string' || !dbRaw.trim()) throw new Error('db must be a non-empty file path');
  const config = {
    host: raw.host ?? '127.0.0.1',
    port: integer(raw.port ?? 8787, 'port', 0, 65535),
    admin_key: raw.admin_key ?? '',
    timeout_ms: integer(raw.timeout_ms ?? 60000, 'timeout_ms'),
    first_byte_timeout_ms: integer(raw.first_byte_timeout_ms ?? 0, 'first_byte_timeout_ms', 0),
    stream_idle_ms: integer(raw.stream_idle_ms ?? 0, 'stream_idle_ms', 0),
    cooldown_ms: integer(raw.cooldown_ms ?? 30000, 'cooldown_ms', 0),
    db: path.isAbsolute(dbRaw) ? dbRaw : path.resolve(baseDir, dbRaw),
    providers: Object.create(null),
    models: Object.create(null),
    strategies: Object.create(null),
    auto_discover: raw.auto_discover ?? (Object.keys(raw.models ?? {}).length === 0),
    require_verified: raw.require_verified ?? false,
    require_coding: raw.require_coding ?? false,
    monitor_verified: raw.monitor_verified ?? false,
    pricing: raw.pricing ?? false,
    exchange_key: process.env.LLMUX_EXCHANGE_KEY ?? '',
    api_base: raw.api_base ?? '',
    probe_minutes: integer(raw.probe_minutes ?? 0, 'probe_minutes', 0, 1440),
  };
  for (const field of ['auto_discover', 'require_verified', 'require_coding', 'monitor_verified', 'pricing']) {
    if (typeof config[field] !== 'boolean') throw new Error(`${field} must be boolean`);
  }
  if (typeof config.host !== 'string' || !config.host.trim()) throw new Error('host must be a non-empty string');
  if (typeof config.admin_key !== 'string') throw new Error('admin_key must be a string');
  config.admin_key = config.admin_key.trim();
  if (config.api_base) {
    const address = URL.parse(config.api_base);
    if (address?.protocol !== 'https:' || address.username || address.password || address.pathname !== '/v1' ||
        address.search || address.hash) throw new Error('api_base must be an HTTPS URL ending in /v1');
  }

  for (const [name, p] of Object.entries(object(raw.providers ?? {}, 'providers'))) {
    object(p, `provider "${name}"`);
    if (!name.trim() || name.includes('/')) throw new Error('invalid provider name');
    const url = URL.parse(p.base_url);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error(`provider "${name}" requires an HTTP(S) base_url without credentials, query or fragment`);
    }
    if (p.api_key != null && typeof p.api_key !== 'string') throw new Error(`${name}.api_key must be a string`);
    const headers = object(p.headers ?? {}, `${name}.headers`);
    const aliases = object(p.aliases ?? {}, `${name}.aliases`);
    if (Object.values(aliases).some(v => typeof v !== 'string' || !v.trim())) {
      throw new Error(`${name}.aliases must map model IDs to non-empty group names`);
    }
    if (p.discover != null && typeof p.discover !== 'boolean') throw new Error(`${name}.discover must be boolean`);
    try {
      new Headers(headers);
    } catch {
      throw new Error(`invalid headers for provider "${name}"`);
    }
    config.providers[name] = {
      base_url: url.href.replace(/\/+$/, ''),
      api_key: typeof p.api_key === 'string' ? p.api_key.trim() : '',
      headers,
      aliases,
      discover: p.discover !== false,
      timeout_ms: p.timeout_ms == null ? undefined : integer(p.timeout_ms, `${name}.timeout_ms`),
    };
  }

  for (const [alias, def] of Object.entries(object(raw.models ?? {}, 'models'))) {
    if (!alias.trim()) throw new Error('model alias cannot be empty');
    let items = def && typeof def === 'object' && !Array.isArray(def) ? def.targets : def;
    if (typeof items === 'string') items = [items];
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error(`model "${alias}" must define at least one target`);
    }
    config.models[alias] = items.map((it) => {
      let provider;
      let model;
      let timeout_ms;
      if (typeof it === 'string') {
        const m = TARGET_RE.exec(it);
        if (!m) throw new Error(`invalid target "${it}" in model "${alias}" (expected "provider/model")`);
        provider = m[1];
        model = m[2];
      } else if (it && typeof it === 'object') {
        provider = it.provider;
        model = it.model;
        if (it.timeout_ms != null) timeout_ms = integer(it.timeout_ms, `${alias}.timeout_ms`);
      }
      if (typeof provider !== 'string' || !config.providers[provider]) {
        throw new Error(`model "${alias}" references unknown provider "${provider}"`);
      }
      if (typeof model !== 'string' || !model.trim()) throw new Error(`model "${alias}" target is missing "model"`);
      return { provider, model, timeout_ms };
    });
    const sameId = new Set(config.models[alias].map(t => t.model)).size === 1;
    const strategy = def?.strategy ?? (sameId ? 'fastest' : 'ordered');
    if (!['ordered', 'fastest'].includes(strategy)) throw new Error(`invalid strategy for "${alias}"`);
    config.strategies[alias] = strategy;
  }

  return config;
}
