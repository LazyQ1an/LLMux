import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class Store {
  constructor(file) {
    this.file = file === ':memory:' ? file : path.resolve(file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        disabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        key_id TEXT,
        key_name TEXT,
        model TEXT NOT NULL,
        provider TEXT,
        upstream_model TEXT,
        endpoint TEXT,
        status INTEGER,
        ok INTEGER NOT NULL DEFAULT 0,
        stream INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
      CREATE INDEX IF NOT EXISTS idx_requests_key_ts ON requests(key_id, ts);
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT
      );
      CREATE TABLE IF NOT EXISTS response_routes (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_route_expiry ON response_routes(expires);
      CREATE TABLE IF NOT EXISTS request_content (
        request_id TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        input TEXT NOT NULL,
        answer TEXT NOT NULL,
        reasoning TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_content_expiry ON request_content(ts);
      CREATE INDEX IF NOT EXISTS idx_content_key ON request_content(key_id);
    `);
    if (!this.db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'attempts')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN attempts INTEGER');
    }
    const columns = this.db.prepare('PRAGMA table_info(requests)').all();
    if (!columns.some(c => c.name === 'cost_usd')) this.db.exec('ALTER TABLE requests ADD COLUMN cost_usd REAL');
    if (!columns.some(c => c.name === 'cached_tokens')) this.db.exec('ALTER TABLE requests ADD COLUMN cached_tokens INTEGER');
    if (!columns.some(c => c.name === 'usage_incomplete')) this.db.exec('ALTER TABLE requests ADD COLUMN usage_incomplete INTEGER NOT NULL DEFAULT 0');
    if (!columns.some(c => c.name === 'trace')) this.db.exec('ALTER TABLE requests ADD COLUMN trace TEXT');
    if (!columns.some(c => c.name === 'request_id')) this.db.exec('ALTER TABLE requests ADD COLUMN request_id TEXT');
    if (!columns.some(c => c.name === 'wait_ms')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN wait_ms INTEGER');
      this.setMeta('legacy_latency_last_id', String(this.db.prepare('SELECT MAX(id) AS id FROM requests').get().id ?? 0));
    }
    const keyColumns = this.db.prepare('PRAGMA table_info(keys)').all();
    if (!keyColumns.some(c => c.name === 'limits')) {
      this.db.exec("ALTER TABLE keys ADD COLUMN limits TEXT NOT NULL DEFAULT '{}'");
    }
    if (!keyColumns.some(c => c.name === 'capture')) {
      this.db.exec('ALTER TABLE keys ADD COLUMN capture INTEGER NOT NULL DEFAULT 0');
    }
    this.inflight = new Map();
    this.active = new Map();
    this.findKey = this.db.prepare('SELECT id, name, last_used_at, capture FROM keys WHERE hash = ? AND disabled = 0');
    this.touchKey = this.db.prepare('UPDATE keys SET last_used_at = ? WHERE id = ?');
    this.insertRequest = this.db.prepare(
      `INSERT INTO requests
        (ts, key_id, key_name, model, provider, upstream_model, endpoint, status, ok, stream,
         prompt_tokens, completion_tokens, total_tokens, latency_ms, error, attempts, cost_usd, cached_tokens, wait_ms, trace, request_id, usage_incomplete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  close() {
    this.db.close();
  }

  // ---- API keys ----

  createKey(name, limits = {}, capture = false) {
    const token = 'llmux-' + crypto.randomBytes(24).toString('base64url');
    const id = crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const prefix = token.slice(0, 12);
    this.db
      .prepare('INSERT INTO keys (id, name, hash, prefix, created_at, limits, capture) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, hashToken(token), prefix, now, JSON.stringify(limits), Number(capture));
    return { id, name, key: token, prefix, created_at: now, disabled: false, limits, capture };
  }

  listKeys() {
    return this.db
      .prepare('SELECT id, name, prefix, created_at, last_used_at, disabled, limits, capture FROM keys ORDER BY created_at DESC')
      .all()
      .map((r) => ({ ...r, disabled: Boolean(r.disabled), capture: Boolean(r.capture), limits: JSON.parse(r.limits),
        active: this.active.get(r.id)?.size ?? 0, today: this.today(r.id) }));
  }

  getKey(id) {
    const r = this.db
      .prepare('SELECT id, name, prefix, created_at, last_used_at, disabled, limits, capture FROM keys WHERE id = ?')
      .get(id);
    return r ? { ...r, disabled: Boolean(r.disabled), capture: Boolean(r.capture), limits: JSON.parse(r.limits) } : null;
  }

  updateKey(id, patch) {
    const name = typeof patch.name === 'string' ? patch.name.trim() || null : null;
    const disabled = typeof patch.disabled === 'boolean' ? Number(patch.disabled) : null;
    const capture = typeof patch.capture === 'boolean' ? Number(patch.capture) : null;
    this.db.prepare('UPDATE keys SET name = COALESCE(?, name), disabled = COALESCE(?, disabled), limits = COALESCE(?, limits), capture = COALESCE(?, capture) WHERE id = ?')
      .run(name, disabled, patch.limits ? JSON.stringify(patch.limits) : null, capture, id);
    return this.getKey(id);
  }

  deleteKey(id) {
    const deleted = this.db.prepare('DELETE FROM keys WHERE id = ?').run(id).changes > 0;
    if (deleted) this.clearContent(id);
    return deleted;
  }

  /** Returns {id, name} for an active key, else null. */
  authenticate(token) {
    if (!token) return null;
    const r = this.findKey.get(hashToken(token));
    if (!r) return null;
    const now = Date.now();
    if (!r.last_used_at || now - r.last_used_at >= 1000) this.touchKey.run(now, r.id);
    return { id: r.id, name: r.name, capture: Boolean(r.capture) };
  }

  saveContent(requestId, keyId, input, { answer = '', reasoning = '' } = {}) {
    if (!input && !answer && !reasoning) return;
    this.db.prepare(`INSERT INTO request_content (request_id, key_id, ts, input, answer, reasoning)
      SELECT ?, id, ?, ?, ?, ? FROM keys WHERE id = ? AND capture = 1`)
      .run(requestId, Date.now(), input, answer, reasoning, keyId);
    this.db.prepare(`DELETE FROM request_content WHERE rowid IN
      (SELECT rowid FROM request_content ORDER BY ts DESC, rowid DESC LIMIT -1 OFFSET 1000)`).run();
  }

  pruneContent(now = Date.now()) {
    this.db.prepare('DELETE FROM request_content WHERE ts < ?').run(now - 7 * 86400000);
  }

  getContent(requestId) {
    return this.db.prepare('SELECT input, answer, reasoning FROM request_content WHERE request_id = ? AND ts >= ?')
      .get(requestId, Date.now() - 7 * 86400000);
  }

  clearContent(keyId) {
    this.db.prepare('DELETE FROM request_content WHERE key_id = ?').run(keyId);
  }

  // ---- Usage ----

  today(id, midnight = new Date().setHours(0, 0, 0, 0)) {
    // Keep local rejections in the audit log, but never spend a daily slot
    // when no provider was contacted. Legacy records have NULL attempts.
    return this.db.prepare(`SELECT COUNT(*) FILTER (WHERE attempts IS NOT 0) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,
      COALESCE(SUM(cost_usd),0) AS usd, COUNT(*) FILTER (WHERE (ok=1 OR usage_incomplete OR total_tokens>0) AND attempts IS NOT 0 AND cost_usd IS NULL) AS unpriced,
      COUNT(*) FILTER (WHERE usage_incomplete OR (ok=1 AND attempts IS NOT 0 AND total_tokens=0 AND cost_usd IS NULL)) AS missing
      FROM requests WHERE key_id=? AND ts>=?`).get(id, midnight);
  }

  reserve(id, ts) {
    if (id === 'admin') return {};
    const key = this.getKey(id);
    if (!key || key.disabled) return { error: '密钥已停用' };
    const { limits } = key;
    const midnight = new Date(ts).setHours(0, 0, 0, 0);
    const slot = id + ':' + midnight;
    const current = this.inflight.get(slot) ?? 0;
    const active = this.active.get(id) ?? new Map();
    if (limits.concurrent && active.size >= limits.concurrent) {
      return { error: '该密钥的并发请求已达上限，请等待当前请求完成', code: 'concurrency_limit' };
    }
    if (limits.rpm) {
      const recent = this.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE key_id=? AND ts>? AND attempts IS NOT 0')
        .get(id, ts - 60000).n;
      const pending = [...active.values()].filter(start => start > ts - 60000).length;
      if (recent + pending >= limits.rpm) return { error: '该密钥已达到每分钟请求上限', code: 'rate_limit_exceeded' };
    }
    if (limits.requests || limits.tokens || limits.usd) {
      const used = this.today(id, midnight);
      if (limits.requests && used.requests + current >= limits.requests) return { error: '密钥已达到今日请求次数上限' };
      if (limits.tokens && used.tokens >= limits.tokens) return { error: '密钥已达到今日 Token 上限' };
      if (limits.usd && used.usd >= limits.usd) return { error: '密钥已达到今日费用预算' };
      if (limits.tokens && used.missing) return { error: '今日有请求缺少用量，无法核算 Token 限额' };
      if (limits.usd && used.unpriced) return { error: '今日有请求未计价，无法核算费用预算' };
    }
    this.inflight.set(slot, current + 1);
    const token = Symbol();
    active.set(token, ts);
    this.active.set(id, active);
    return { limits, release: () => {
      if (!active.delete(token)) return;
      if (!active.size) this.active.delete(id);
      const n = this.inflight.get(slot) - 1;
      if (n) this.inflight.set(slot, n);
      else this.inflight.delete(slot);
    } };
  }

  record(r) {
    this.insertRequest.run(
      r.ts ?? Date.now(),
      r.key_id ?? null,
      r.key_name ?? null,
      r.model,
      r.provider ?? null,
      r.upstream_model ?? null,
      r.endpoint ?? null,
      r.status ?? null,
      r.ok ? 1 : 0,
      r.stream ? 1 : 0,
      r.prompt_tokens ?? 0,
      r.completion_tokens ?? 0,
      r.total_tokens ?? 0,
      r.latency_ms ?? 0,
      r.error ?? null,
      r.attempts ?? null, r.cost_usd ?? null, r.cached_tokens ?? 0, r.wait_ms ?? null,
      r.trace?.length ? JSON.stringify(r.trace) : null, r.request_id ?? null, r.usage_incomplete ? 1 : 0,
    );
  }

  historicalTiming() {
    const last = Number(this.getMeta('legacy_latency_last_id'));
    if (!last) return [];
    return this.db.prepare(`SELECT provider, upstream_model, latency_ms, MAX(ts) AS ts FROM requests
      WHERE ts >= ? AND id <= ? AND ok = 1 AND wait_ms IS NULL AND provider IS NOT NULL AND upstream_model IS NOT NULL
      GROUP BY provider, upstream_model`).all(Date.now() - 7 * 86400000, last);
  }

  stats({ from, to, hourly = false, keyId, page = 1, logs = false, result: resultFilter = 'all', search = '' }) {
    const metrics = `COUNT(*) AS requests, SUM(ok) AS successes,
                     SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
                     SUM(total_tokens) AS total_tokens, COALESCE(SUM(cost_usd), 0) AS cost_usd,
                     COUNT(*) FILTER (WHERE ok=1 AND cost_usd IS NULL) AS unpriced,
                     COUNT(*) FILTER (WHERE attempts=0) AS local,
                     COUNT(*) FILTER (WHERE attempts>1 AND ok=1) AS multi_attempt,
                     COALESCE(SUM(cached_tokens),0) AS cached_tokens`;
    const range = 'FROM requests WHERE ts >= ? AND ts < ?' + (keyId ? ' AND key_id = ?' : '');
    const params = keyId ? [from, to, keyId] : [from, to];
    const grouped = (fields, group, order) => this.db.prepare(
      `SELECT ${fields}, ${metrics} ${range} GROUP BY ${group} ORDER BY ${order}`,
    ).all(...params);

    // Use sums, not rounded model averages, to avoid another scan over the request log.
    const totals = { requests: 0, successes: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
      cost_usd: 0, unpriced: 0, local: 0, multi_attempt: 0, cached_tokens: 0 };
    let latency = 0;
    let wait = 0, measured = 0;
    const by_model = grouped('model, SUM(latency_ms) AS latency, SUM(wait_ms) FILTER (WHERE ok=1) AS waited, COUNT(wait_ms) FILTER (WHERE ok=1) AS measured', 'model', 'requests DESC, model')
      .map(({ latency: ms, waited, measured: n, ...row }) => {
        for (const field of Object.keys(totals)) totals[field] += row[field];
        latency += ms;
        wait += waited ?? 0;
        measured += n;
        return { ...row, avg_latency_ms: Math.trunc(ms / row.requests), avg_wait_ms: n ? Math.round(waited / n) : null };
      });
    totals.avg_wait_ms = measured ? Math.round(wait / measured) : null;
    totals.measured = measured;
    totals.errors = totals.requests - totals.successes;
    totals.avg_latency_ms = totals.requests ? Math.trunc(latency / totals.requests) : 0;

    // SQLite selects the name from the row with MAX(ts) for a deleted key.
    const by_key = this.db.prepare(`
      SELECT r.key_id, COALESCE(k.name, r.key_name, 'unknown') AS key_name, k.prefix,
             r.requests, r.successes, r.prompt_tokens, r.completion_tokens, r.total_tokens, r.cost_usd, r.unpriced
      FROM (SELECT key_id, key_name, MAX(ts), ${metrics} ${range} GROUP BY key_id) r
      LEFT JOIN keys k ON k.id = r.key_id ORDER BY r.requests DESC, r.key_id
    `).all(...params);
    const by_day = grouped("strftime('%Y-%m-%d', ts / 1000, 'unixepoch', 'localtime') AS day", 'day', 'day');
    const result = { totals, by_model, by_key, by_day };
    if (keyId) result.by_provider = grouped('provider, upstream_model', 'provider, upstream_model', 'requests DESC');
    if (keyId || logs) {
      const size = 20;
      const where = { all: '', error: ' AND ok=0', success: ' AND ok=1', local: ' AND attempts=0',
        multiple: ' AND attempts>1', upstream: ' AND ok=0 AND attempts>0 AND status<>499' }[resultFilter];
      let clause = range + where;
      const values = [...params];
      if (search) {
        const fields = ['model','upstream_model','provider','key_name','request_id','error','endpoint','status','trace'];
        clause += ' AND (' + fields.map(field => 'instr(lower(' + field + '),lower(?))>0').join(' OR ') + ')';
        values.push(...fields.map(() => search));
      }
      const count = this.db.prepare('SELECT COUNT(*) AS n ' + clause).get(...values).n;
      const pages = Math.max(1, Math.ceil(count / size));
      page = Math.min(page, pages);
      const rows = this.db.prepare(`
        SELECT request_id, key_id, key_name, trace, usage_incomplete, ts, model, provider, upstream_model, endpoint, status, ok, stream, latency_ms, wait_ms,
               prompt_tokens, completion_tokens, total_tokens, attempts, error, cost_usd, cached_tokens
        ${clause} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?
      `).all(...values, size, (page - 1) * size);
      for (const row of rows) row.trace = JSON.parse(row.trace ?? '[]');
      result.recent = { page, pages, count, rows };
    }
    if (hourly) {
      result.by_hour = grouped("strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS hour", 'hour', 'hour');
    }
    return result;
  }

  // ---- Meta ----

  rememberResponse(keyId, model, responseId, target) {
    if (typeof responseId !== 'string' || !responseId) return;
    const now = Date.now();
    if (!this.nextPrune || now >= this.nextPrune) {
      this.db.prepare('DELETE FROM response_routes WHERE expires <= ?').run(now);
      this.nextPrune = now + 3600000;
    }
    const id = hashToken(JSON.stringify([keyId, model, responseId]));
    this.db.prepare('INSERT OR REPLACE INTO response_routes VALUES (?, ?, ?)')
      .run(id, target, now + 30 * 86400000);
  }

  responseTarget(keyId, model, responseId) {
    const id = hashToken(JSON.stringify([keyId, model, responseId]));
    return this.db.prepare('SELECT target FROM response_routes WHERE id = ? AND expires > ?')
      .get(id, Date.now())?.target;
  }

  getMeta(k) {
    return this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null;
  }

  setMeta(k, v) {
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }
}
