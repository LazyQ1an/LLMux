import test from 'node:test';
import assert from 'node:assert/strict';
import { listen } from './support/loopback.js';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { loadConfig, normalizeConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createUsageTap } from '../src/proxy.js';
import { createAlerts } from '../src/alerts.js';

async function setup(t, handler = () => {}, overrides = {}) {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push({ path: req.url, body, headers: req.headers });
    if (body.model === 'backup') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"model":"backup","usage":{"total_tokens":9}}');
    }
    handler(req, res, body);
  });
  const base_url = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-test-'));
  const configPath = path.join(dir, 'gateway.json');
  const raw = {
    admin_key: 'demo', timeout_ms: 2000,
    providers: { api: { base_url, api_key: 'example' }, empty: { base_url } },
    models: { fast: ['api/main', 'api/backup'], one: 'api/main', missing: 'empty/main' },
    ...overrides,
  };
  const update = extra => fs.writeFileSync(configPath, JSON.stringify({ ...raw, ...extra }));
  update();
  const store = new Store(':memory:');
  const app = createApp({ config: loadConfig(configPath), configPath, store });
  const base = await listen(app.server);
  t.after(() => {
    for (const server of [app.server, upstream]) {
      server.close();
      server.closeAllConnections();
    }
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (url, { key = 'demo', method = 'GET', body } = {}) => fetch(base + url, {
    method, headers: { authorization: 'Bearer ' + key }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  const post = (body, url = '/v1/chat/completions') => request(url, { method: 'POST', body });
  const summary = () => store.stats({ from: 0, to: Date.now() + 1 }).totals;
  return { calls, app, request, post, store, update, summary };
}

test('conversation excerpts are opt-in, administrator-only, and never forwarded again', async t => {
  const { request, store, calls } = await setup(t, (_, res, body) => {
    res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
    const message = { content: '<b>visible answer</b>', reasoning_content: 'upstream supplied', tool_calls: [{ function: { arguments: 'do not record' } }] };
    if (!body.stream) return res.end(JSON.stringify({ model: 'main', choices: [{ message }] }));
    res.end('data: ' + JSON.stringify({ model: 'main', choices: [{ delta: message, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const key = store.createKey('private');
  const infer = async (prompt, stream = false) => {
    const r = await request('/v1/chat/completions', { key: key.key, method: 'POST', body: {
      model: 'one', stream, messages: [{ role: 'system', content: 'system text' }, { role: 'user', content: prompt }],
    } });
    await r.text();
    return '/admin/request-content/' + r.headers.get('x-request-id');
  };
  assert.equal((await request(await infer('disabled'))).status, 404);
  const update = await request('/admin/keys/' + key.id, { method: 'PATCH', body: { capture: true } });
  assert.equal((await update.json()).capture, true);
  const recent = await infer('test user text', true);
  assert.equal((await request(recent, { key: key.key })).status, 401);
  assert.deepEqual(await (await request(recent)).json(), {
    input: 'test user text', answer: '<b>visible answer</b>', reasoning: 'upstream supplied',
  });
  const later = await infer('another request');
  assert.equal((await (await request(later)).json()).reasoning, 'upstream supplied');
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /test user text|upstream supplied/);
  await request('/admin/keys/' + key.id + '/content', { method: 'DELETE' });
  assert.equal((await request(recent)).status, 404);
  assert.equal((await request(later)).status, 404);
});

test('a split terminal delimiter is forwarded before closing an otherwise stuck upstream stream', async t => {
  const { post } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"model":"main","choices":[{"index":0,"delta":{"content":"ok"}}]}\r\n\r\ndata: [DONE]\r\n');
    setTimeout(() => res.write('\r\n'), 30);
  }, { timeout_ms: 10000 });
  const r = await post({ model: 'one', stream: true });
  assert.match(await r.text(), /data: \[DONE\]\r\n\r\n$/);
});

test('after a final Chat choice an abrupt close can supply DONE; partial output never replays', async t => {
  const { post, store, calls } = await setup(t, (_, res, body) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"model":"main","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
    if (body.n == null) res.write('data: {"model":"main","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
    setTimeout(() => res.socket?.destroy(), 40);
  }, { cooldown_ms: 0 });
  const final = await post({ model: 'fast', stream: true });
  assert.match(await final.text(), /data: \[DONE\]\n\n$/);
  const partial = await post({ model: 'fast', stream: true, n: 2 });
  assert.match(await partial.text(), /"code":"stream_interrupted"/);
  assert.equal(calls.length, 2);
  const logs = store.stats({ from: 0, to: Date.now() + 1, logs: true }).recent.rows;
  assert.equal(logs.find(r => r.request_id === final.headers.get('x-request-id')).usage_incomplete, 1);
});

test('alert delivery sends only diagnostic metadata and never exposes the trigger secret', async () => {
  const store = new Store(':memory:');
  const sent = [];
  try {
    const alerts = createAlerts(store, { webhook: '', fetcher: async (target, options) => {
      sent.push({ target, options });
      return Response.json({});
    } });
    assert.equal(alerts.configure('https://fwalert.com.other.invalid/no'), false);
    assert.equal(alerts.configure('https://fwalert.com/secret'), true);
    alerts.report('request-id', 503, 'private reason', 'failure');
    await new Promise(resolve => setImmediate(resolve));
    alerts.report('next-id', 502, 'private reason', 'failure');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.redirect, 'error');
    assert.match(sent[0].target.searchParams.get('message'), /503.*request-id/);
    assert.doesNotMatch(sent[0].target.href, /private reason/);
    assert.doesNotMatch(JSON.stringify(alerts.view()), /secret/);
    assert.equal(await alerts.test(), true);
  } finally { store.close(); }
});

test('retryable error with an unfinished body does not block fallback', async t => {
  const { post, calls, summary } = await setup(t, (_, res) => {
    res.writeHead(429);
    res.write('busy');
  }, { timeout_ms: 10000 });
  const result = await post({ model: 'fast' });
  assert.equal(result.headers.get('x-llmux-attempts'), '2');
  assert.equal((await result.json()).model, 'backup');
  assert.deepEqual(calls.map(c => c.body.model), ['main', 'backup']);
  assert.equal(summary().requests, 1);
});

test('timeout covers truncated JSON and time to first SSE bytes', async t => {
  const { post } = await setup(t, (_, res, body) => {
    res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
    if (body.stream) res.flushHeaders();
    else res.write('{');
  }, { models: { fast: [{ provider: 'api', model: 'main', timeout_ms: 100 }, 'api/backup'] }, cooldown_ms: 0 });
  for (const stream of [false, true]) {
    const res = await post({ model: 'fast', stream });
    assert.equal(res.headers.get('x-llmux-attempts'), '2');
    assert.equal((await res.json()).model, 'backup');
  }
});

test('a non-retryable status is preserved without echoing private upstream data or affecting health', async t => {
  const { post, calls, app, summary } = await setup(t, (_, res) => {
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"invalid input: private-prompt"}}');
  });
  const res = await post({ model: 'fast' });
  assert.equal(res.status, 422);
  const detail = (await res.json()).error;
  assert.match(detail.message, /HTTP 422/);
  assert.doesNotMatch(detail.message, /private-prompt/);
  assert.equal(calls.length, 1);
  assert.equal(app.router.snapshot()[0].targets[0].failures, 0);
  assert.equal(summary().errors, 1);
});

test('missing credentials are skipped and cannot obscure the last upstream failure', async t => {
  const { post, calls } = await setup(t, (_, res) => {
    res.writeHead(503);
    res.end('maintenance');
  }, { models: { fast: ['api/main', 'empty/backup'], missing: 'empty/main' } });
  const result = await post({ model: 'fast' });
  assert.equal(result.status, 503);
  assert.equal(result.headers.get('x-llmux-attempts'), '1');
  const { error } = await result.json();
  assert.equal(error.code, 'upstream_unavailable');
  assert.match(error.message, /上游网关状态异常.*HTTP 503/);
  assert.doesNotMatch(error.message, /maintenance/);
  const missing = await post({ model: 'missing' });
  assert.equal(missing.status, 400);
  assert.equal(missing.headers.get('x-should-retry'), 'false');
  assert.equal(missing.headers.get('x-llmux-attempts'), '0');
  assert.equal((await missing.json()).error.type, 'configuration_error');
  assert.equal(calls.length, 1);
});

test('Responses API preserves input and collects both JSON and streamed usage', async t => {
  const { post, calls, summary } = await setup(t, (_, res, body) => {
    const response = { status: 'completed', usage: { input_tokens: 12, output_tokens: 5 } };
    if (!body.stream) return res.end(JSON.stringify(response));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: response.completed\r\ndata: ');
    res.end(JSON.stringify({ type: 'response.completed', response }) + '\r\n\r\n');
  });
  for (const stream of [true, false]) {
    const res = await post({ model: 'one', input: '你好', stream }, '/v1/responses');
    assert.match(await res.text(), /completed/);
    assert.equal(calls.at(-1).path, '/responses');
    assert.deepEqual(calls.at(-1).body, { model: 'main', input: '你好', stream });
  }
  assert.equal(summary().successes, 2);
  assert.equal(summary().total_tokens, 34);
});

test('a partial stream is a single failure and is never replayed', async t => {
  const { post, calls, app, summary } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  });
  const result = await post({ model: 'fast', stream: true, stream_options: { include_usage: false } });
  assert.match(await result.text(), /first/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.stream_options.include_usage, false);
  assert.equal(app.router.snapshot()[0].targets[0].ready, false);
  assert.equal(summary().errors, 1);
});

test('idle SSE after content returns a clear failure without replaying the stream', async t => {
  const { post, calls, summary } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  }, { stream_idle_ms: 80 });
  const result = await post({ model: 'fast', stream: true });
  const text = await result.text();
  assert.match(text, /first/);
  assert.match(text, /stream_interrupted/);
  assert.match(text, /上游流式响应等待超时/);
  assert.equal(calls.length, 1);
  assert.equal(summary().errors, 1);
});

test('the first event deadline skips heartbeats when a fallback exists', async t => {
  const { post, calls } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(':' + ' '.repeat(70000) + '\n\ndata: {"type":"response.created"}\n\n');
  }, { first_byte_timeout_ms: 100 });
  const response = await post({ model: 'fast', stream: true }, '/v1/responses');
  assert.equal((await response.json()).model, 'backup');
  assert.equal(calls.length, 2);
});

test('cancelling a streamed request records 499 without cooling the target', async t => {
  const { post, calls, app, store } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  });
  const result = await post({ model: 'fast', stream: true });
  const reader = result.body.getReader();
  await reader.read();
  await reader.cancel();
  const records = store.db.prepare('SELECT status, ok FROM requests');
  for (let i = 0; i < 100 && !records.get(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(records.get()?.status, 499);
  assert.equal(records.get()?.ok, 0);
  assert.equal(calls.length, 1);
  assert.equal(app.router.snapshot()[0].targets[0].ready, true);
});

test('invalid key edits are rejected, valid name and status changes are applied together', async t => {
  const { post, request, store } = await setup(t);
  assert.equal((await post({ name: ' ' }, '/admin/keys')).status, 400);
  assert.equal(store.listKeys().length, 0);
  const key = await (await post({ name: 'first' }, '/admin/keys')).json();
  const patch = body => request('/admin/keys/' + key.id, { method: 'PATCH', body });
  for (const invalid of [{}, { name: 'x'.repeat(101) }, { name: 'second', disabled: 'true' }]) {
    assert.equal((await patch(invalid)).status, 400);
  }
  assert.equal(store.getKey(key.id).name, 'first');
  const changed = await (await patch({ name: 'second', disabled: true })).json();
  assert.equal(changed.name, 'second');
  assert.equal(changed.disabled, true);
  assert.equal(changed.key, undefined);
  assert.equal(store.authenticate(key.key), null);
});

test('SSE scanner handles split UTF-8 and failure events', () => {
  const tap = createUsageTap();
  const event = 'data: {"type":"response.failed","response":{"message":"中断","usage":{"input_tokens":9}}}\r\n\r\ndata: [DONE]';
  for (const byte of Buffer.from(event)) tap.push(Uint8Array.of(byte));
  const result = tap.finish();
  assert.equal(result.usage.total_tokens, 9);
  assert.equal(result.ok, false);
});

test('hot reload rejects invalid changes atomically and rotates the admin key', async t => {
  const { update, request } = await setup(t);
  const reload = () => request('/admin/reload', { method: 'POST' });
  update({ port: -1, admin_key: 'new' });
  assert.equal((await reload()).status, 400);
  update({ port: 9999 });
  assert.equal((await reload()).status, 400);
  update({ admin_key: 'new' });
  assert.equal((await reload()).status, 200);
  assert.equal((await request('/admin/models')).status, 401);
  const res = await request('/admin/models', { key: 'new' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('renaming keys preserves totals, weighted latency and distinct identities', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const key = store.createKey('dev');
  const log = (id, name, model, ms, ts) => store.record({ key_id: id, key_name: name, model, latency_ms: ms, ts });
  log(key.id, key.name, 'fast', 10, 10);
  store.updateKey(key.id, { name: 'prod' });
  log(key.id, 'prod', 'fast', 11, 20);
  log(store.createKey('prod').id, 'prod', 'smart', 99, 30);
  const stats = () => store.stats({ from: 0, to: 31 });
  assert.equal(stats().totals.avg_latency_ms, 40);
  assert.equal(stats().by_key.length, 2);
  assert.equal(stats().by_key[0].requests, 2);
  store.updateKey(key.id, { name: 'new' });
  assert.equal(stats().by_key[0].key_name, 'new');
  store.deleteKey(key.id);
  assert.equal(stats().by_key[0].key_name, 'prod');
});

test('calendar range and hourly bins agree at local midnight', async t => {
  const { store, request } = await setup(t);
  const midnight = new Date().setHours(0, 0, 0, 0);
  for (const ts of [midnight - 1, midnight]) store.record({ model: 'fast', ts });
  const data = await (await request('/admin/stats?calendar=1&days=1')).json();
  assert.equal(Date.parse(data.range.from), midnight);
  assert.equal(data.totals.requests, 1);
  assert.equal(data.by_day[0].day, data.range.dates[0]);
  assert.equal(data.by_hour[0].hour, '00');
  assert.equal((await request('/admin/stats?from=4&to=2')).status, 400);
  assert.equal((await request('/admin/stats?days=1.5')).status, 400);
});

test('numeric environment strings are normalized and malformed configuration is rejected', () => {
  assert.equal(normalizeConfig({ timeout_ms: '500' }).timeout_ms, 500);
  assert.throws(() => normalizeConfig({ timeout_ms: 0 }), /timeout_ms/);
  assert.throws(() => normalizeConfig({ providers: { a: { base_url: 'invalid' } } }), /base_url/);
  assert.throws(() => normalizeConfig({ models: { fast: 'constructor/model' } }), /unknown provider/);
});

test('malformed HTTP 200 responses are retried and cannot earn a fast latency sample', async t => {
  const { app, post, calls } = await setup(t, (_, res, body) => {
    if (body.stream) return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Sign in</html>');
    res.end(body.broken ? '{"model"' : '{"error":{"message":"unavailable"}}');
  }, { cooldown_ms: 0 });
  for (const options of [{}, { stream: true }, { broken: true }]) {
    const result = await post({ model: 'fast', ...options });
    assert.equal(result.headers.get('x-llmux-attempts'), '2');
    assert.equal((await result.json()).model, 'backup');
  }
  assert.equal(calls.length, 6);
  const main = app.router.snapshot()[0].targets[0];
  assert.equal(main.failures, 3);
  assert.equal(main.latency_ms, null);
  assert.equal(main.quality.status, 'unknown');
});

test('a failed SSE response before any output switches to a healthy provider', async t => {
  const { post, calls } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"response.created"}\n\ndata: {"type":"response.failed","response":{"error":{"message":"private"}}}\n\n');
  });
  const response = await post({ model: 'fast', stream: true }, '/v1/responses');
  assert.equal(calls.length, 2);
  assert.equal((await response.json()).model, 'backup');
});

test('request errors wrapped in HTTP 200 do not suspend verified routes or trigger paid checks', async t => {
  const { app, calls, post } = await setup(t, (_, res, body) => {
    if (!body.stream) return res.end('{"error":{"code":"unsupported_parameter","message":"private"}}');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"response.failed","response":{"error":{"code":"context_length_exceeded"}}}\n\n');
  }, { monitor_verified: true });
  const main = app.router.targets.get('api/main');
  app.router.coding.save(main, 'responses', { status: 'passed', attempted_at: Date.now() });
  const stream = await post({ model: 'fast', input: 'a', stream: true }, '/v1/responses');
  assert.equal((await stream.json()).model, 'backup');
  const rejected = await post({ model: 'one', input: 'b' }, '/v1/responses');
  assert.equal(rejected.status, 400);
  const detail = await rejected.text();
  assert.match(detail, /unsupported_parameter/);
  assert.doesNotMatch(detail, /private/);
  assert.equal(app.router.eligible(main, 'responses'), true);
  assert.equal(app.router.coding.pending.size, 0);
  assert.equal(calls.length, 3);
});

test('daily key limits validate, count pending requests and reject unpriced models before forwarding', async t => {
  const { request, post, calls, store, app } = await setup(t, (_, res) =>
    res.end('{"model":"main","usage":{"prompt_tokens":500,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":100}}}'));
  const create = limits => post({ name: 'limited', limits }, '/admin/keys');
  for (const bad of [null, { tokens: -1 }, { usd: '10' }, { requests: 0.5 }, { invalid: 5 }]) {
    assert.equal((await create(bad)).status, 400);
  }
  const { id, key } = await (await create({ requests: 1 })).json();
  const set = limits => request('/admin/keys/' + id, { method: 'PATCH', body: { limits } });
  const call = () => request('/v1/chat/completions', { key, method: 'POST', body: { model: 'one' } });
  const pending = store.reserve(id, Date.now());
  assert.equal((await call()).status, 429);
  pending.release();
  await set({ usd: 0.001 });
  assert.equal((await (await call()).json()).error.code, 'price_unavailable');
  assert.equal(calls.length, 0);
  app.pricing.models.rates = { main: { input: 2, output: 8, cache_read: 0.5 } };
  assert.equal((await call()).status, 200);
  assert.equal(store.today(id).usd, 0.00125);
  assert.equal(store.today(id).tokens, 550);
  assert.equal((await call()).status, 429);
  await set({ tokens: 550 });
  assert.equal((await call()).status, 429);
  await set({ requests: 1 });
  assert.equal((await call()).status, 429);
  assert.equal(calls.length, 1);
  await set({});
  assert.equal((await call()).status, 200);
  const stats = await (await request('/admin/stats?key_id=' + id)).json();
  assert.equal(stats.totals.cost_usd, 0.0025);
  assert.equal(stats.recent.rows[0].cached_tokens, 100);
});
