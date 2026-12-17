import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listen } from './support/loopback.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createApp } from '../src/server.js';
import { upstreamProblem } from '../src/channels.js';

async function local(t, server) {
  const origin = await listen(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  return origin;
}

async function gateway(t, handler, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-coding-'));
  const configPath = path.join(dir, 'config.json');
  const requests = [];
  const base = await local(t, http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const item = { url: req.url, body, auth: req.headers.authorization };
    requests.push(item);
    handler(item, res);
  }));
  fs.writeFileSync(configPath, JSON.stringify({
    admin_key: 'demo', providers: {
      a: { base_url: base + '/a', api_key: 'first' },
      b: { base_url: base + '/b', api_key: 'second' },
      manual: { base_url: base + '/manual' },
    },
    models: { agent: ['a/model', 'b/model'], other: 'manual/model' }, ...options,
  }));
  const config = loadConfig(configPath);
  const store = new Store(config.db);
  t.after(() => { store.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  const app = createApp({ config, store, configPath });
  const origin = await local(t, app.server);
  const request = (endpoint, body, key = 'demo') => fetch(origin + endpoint, {
    headers: { authorization: 'Bearer ' + key }, method: body ? 'POST' : 'GET',
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  return { app, request, requests, store };
}

function mockTool({ body, url }, res, bad) {
  const responses = url.endsWith('/responses');
  const input = responses ? body.input : body.messages;
  const [_, symbol, offset] = input[0].content.match(/ACTIVE_SYMBOL=(\w+) OFFSET=(\d+)/);
  assert.ok(input[0].content.length > 25000);
  assert.equal(body.tools.length, 1);
  const reply = { model: body.model };
  if (body.tool_choice !== 'none') {
    const fn = { name: 'read_symbol', arguments: JSON.stringify({ symbol: bad ? 'wrong' : symbol }) };
    if (responses) reply.output = [{ type: 'function_call', call_id: 't1', ...fn }];
    else reply.choices = [{ message: { role: 'assistant', tool_calls: [{ type: 'function', id: 't1', function: fn }] } }];
  } else {
    const last = input.at(-1);
    assert.equal(responses ? last.call_id : last.tool_call_id, 't1');
    const n = Number((responses ? last.output : last.content).match(/\+ (\d+)$/)[1]);
    const text = String(offset % 7 * 3 + n);
    if (responses) reply.output = [{ type: 'message', content: [{ type: 'output_text', text }] }];
    else reply.choices = [{ message: { content: text } }];
  }
  if (responses) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end('data: ' + JSON.stringify({ type: 'response.completed', response: reply }) + '\n\n');
  }
  res.end(JSON.stringify(reply));
}

test('upstream diagnostics use fixed labels without echoing response data', () => {
  const error = new Error('private payload', { cause: { code: 'ETIMEDOUT' } });
  assert.equal(upstreamProblem(error), '连接超时');
  assert.equal(upstreamProblem(new SyntaxError('private payload')), '上游数据格式错误');
  assert.equal(upstreamProblem(new Error('HTTP 403 private payload')), '上游请求失败');
  assert.equal(upstreamProblem({ cause: { code: 'CERT_HAS_EXPIRED' } }), '上游 TLS 证书不在有效期内');
});

async function waitForBatch(app) {
  for (let i = 0; i < 300 && app.router.coding.batch.running; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(app.router.coding.batch.running, false);
}

test('admin batch only checks explicitly selected unique channels, rejects overlap and separates API families', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => {
    setTimeout(() => mockTool(item, res), 100);
  }, { monitor_verified: true });
  const batch = (keys, kind = 'responses_stream', token) => request('/admin/batch', { keys, kind }, token);
  const keys = ['a/model', 'b/model'];
  assert.equal((await batch(keys, 'responses', 'wrong')).status, 401);
  for (const invalid of [[], ['unknown'], ['a/model', 'a/model']]) assert.equal((await batch(invalid)).status, 400);
  assert.equal((await batch(keys, 'embeddings')).status, 400);
  const start = await batch(keys);
  assert.equal(start.status, 202);
  assert.equal((await start.json()).total, 2);
  assert.equal((await batch(keys)).status, 409);
  assert.equal((await request('/admin/channel', { action: 'coding', key: keys[0], kind: 'responses' })).status, 409);
  await waitForBatch(app);
  const { batch: job } = await (await request('/admin/models?kind=responses')).json();
  assert.deepEqual([job.completed, job.passed, job.failed, job.requests], [2, 2, 0, 4]);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(i => i.url.endsWith('/responses')));
  assert.equal(app.router.coding.snapshot(app.router.targets.get('a/model'), 'chat').sampling, false);
  assert.equal(app.router.coding.snapshot(app.router.targets.get('a/model'), 'responses').sampling, true);
});

test('batch stop skips queued work, masks error bodies and never schedules unverified endpoints', async t => {
  const held = [];
  const { app, request, requests } = await gateway(t, (_, res) => held.push(res),
    { monitor_verified: true, models: { agent: ['a/first', 'a/second', 'b/third', 'b/last'] } });
  const keys = [...app.router.targets.keys()];
  const job = await (await request('/admin/batch', { kind: 'chat', keys })).json();
  assert.equal((await request('/admin/batch', { stop: 'wrong' })).status, 409);
  assert.equal((await request('/admin/batch', { stop: job.id })).status, 200);
  for (let i = 0; i < 100 && held.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(held.length, 2);
  assert.equal(app.router.coding.batch.requests, 2);
  held[0].writeHead(403).end('sensitive');
  held[1].end('{"error":{"code":"insufficient_quota","message":"sensitive"}}');
  await waitForBatch(app);
  const result = app.router.coding.batch;
  assert.deepEqual([result.completed, result.failed, result.skipped, result.requests], [2, 2, 2, 2]);
  assert.deepEqual(result.errors.map(e => e.reason).sort(), ['HTTP 403', '上游额度不足']);
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  assert.equal(app.router.coding.queued.size, 0);
  assert.equal((await request('/admin/batch', { stop: job.id })).status, 409);
  await app.router.coding.sample(Date.now() + 2 * 86400000);
  assert.equal(requests.length, 2);
});

test('each check reports its own request count and retains the last verdict after transport errors', async t => {
  let mode = 'pass';
  const { app, requests, request } = await gateway(t, (item, res) => {
    if (mode === 'denied') return res.writeHead(403).end('private payload');
    if (mode === 'interrupted' && item.body.tool_choice === 'none') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end('data: {"type":"response.incomplete","message":"private payload"}\n\n');
    }
    mockTool(item, res);
  }, { require_coding: true });
  const target = app.router.targets.get('a/model');
  const check = () => app.router.coding.run(target, 'responses');
  const good = await check();
  assert.equal(good.request_count, 2);
  assert.equal(good.status, 'passed');
  mode = 'denied';
  const denied = await check();
  assert.equal(denied.request_count, 1);
  assert.equal(denied.error, 'HTTP 403');
  mode = 'interrupted';
  const interrupted = await check();
  assert.equal(interrupted.request_count, 2);
  assert.equal(interrupted.error, '上游响应不完整');
  assert.equal(interrupted.checked_at, good.checked_at);
  assert.equal(interrupted.status, 'passed');
  assert.equal(requests.length, 5);
  app.reload();
  const models = await (await request('/admin/models?kind=responses')).text();
  assert.doesNotMatch(models, /private payload/);
  assert.match(models, /上游响应不完整/);
});

test('coding timings order cold starts without overriding live speed, manual order or cooldown', async t => {
  const { app, requests } = await gateway(t, () => {}, { require_coding: true,
    models: { agent: ['a/model', 'b/model'], fixed: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  const { router } = app;
  for (const target of router.targets.values()) {
    const first = target.provider === 'a';
    router.coding.save(target, 'responses', { status: 'passed', latency_ms: first ? 4000 : 2000 });
    router.coding.save(target, 'chat', { status: 'passed', latency_ms: first ? 1000 : 3000 });
  }
  const preferred = () => router.candidates('agent', 'responses_stream')[0].provider;
  assert.equal(preferred(), 'b');
  assert.equal(router.candidates('agent', 'chat')[0].provider, 'a');
  assert.equal(router.candidates('fixed', 'responses')[0].provider, 'a');
  router.failure('b/model', 'busy');
  assert.equal(preferred(), 'a');
  router.success('b/model', 'responses_stream', 100);
  assert.equal(preferred(), 'a');
  router.success('a/model', 'responses_stream', 250);
  assert.equal(preferred(), 'b');
  router.success('a/model', 'responses_stream', 10);
  router.success('b/model', 'responses_stream', 1000);
  assert.equal(preferred(), 'a');
  assert.equal(requests.length, 0);
});

test('coding checks are endpoint-specific, bounded and isolated from customer traffic', async t => {
  let bad = false;
  const { app, request, requests, store } = await gateway(t, (item, res) => mockTool(item, res, bad), { require_coding: true });
  const router = app.router;
  const target = router.targets.get('a/model');
  const action = (action, kind) => request('/admin/channel', { key: 'a/model', action, kind });
  assert.equal(router.candidates('agent', 'chat').length, 0);
  assert.equal((await action('sample_on', 'chat')).status, 400);
  assert.equal((await action('coding', 'chat_stream')).status, 202);
  for (let n = 0; n < 100 && router.coding.pending.size; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(requests.length, 2);
  assert.equal(router.candidates('agent', 'chat').length, 1);
  assert.equal(router.candidates('agent', 'responses_stream').length, 0);
  await router.coding.run(target, 'responses');
  assert.equal(router.candidates('agent', 'responses_stream').length, 1);
  const later = Date.now() + 25 * 3600000;
  await router.coding.sample(later);
  assert.equal(requests.length, 4);
  await action('sample_on', 'chat');
  assert.equal(router.coding.snapshot(target, 'responses').sampling, false);
  bad = true;
  await router.coding.sample(later);
  assert.equal(requests.length, 5);
  assert.equal(router.candidates('agent', 'chat').length, 0);
  assert.equal(router.candidates('agent', 'responses').length, 1);
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.requests, 0);
  app.reload();
  assert.equal(app.router.candidates('agent', 'chat').length, 0);
  assert.equal(app.router.candidates('agent', 'responses').length, 1);
  assert.equal((await action('sample_off', 'chat')).status, 200);
});

for (const stream of [false, true]) {
  test('response chain keeps the original route across reload and never crosses client keys, stream=' + stream, async t => {
    const { request, requests, store, app } = await gateway(t, ({ body }, res) => {
      const response = { id: 'resp_example', model: 'model', status: 'completed' };
      if (!body.stream) return res.end(JSON.stringify(response));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
    });
    const post = (extra, key) => request('/v1/responses', { model: 'agent', stream, ...extra }, key);
    await (await post({ input: 'first' })).text();
    app.reload();
    app.router.success('a/model', stream ? 'responses_stream' : 'responses', 300);
    const data = { previous_response_id: 'resp_example', input: [{ type: 'function_call_output', call_id: 'abc', output: 'ok' }] };
    assert.equal((await post(data, store.createKey('other').key)).status, 409);
    const next = await post(data);
    assert.equal(next.headers.get('x-llmux-provider'), 'a');
    await next.text();
    assert.deepEqual(requests[1].body.input, data.input);
    app.router.blockMismatch(app.router.targets.get('a/model'));
    assert.equal((await post(data)).status, 409);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM response_routes').all()), /resp_example/);
  });
}

test('long multi-turn history with tool calls survives a context-length fallback unmodified', async t => {
  const { request, requests } = await gateway(t, ({ url }, res) => {
    if (url.startsWith('/a/')) return res.writeHead(400).end('{"error":{"code":"context_length_exceeded"}}');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n');
  });
  const body = {
    model: 'agent', stream: true, stream_options: { include_usage: true }, parallel_tool_calls: true,
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    messages: [{ role: 'system', content: 'source\n'.repeat(110000) },
      { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'file body' }],
  };
  const response = await request('/v1/chat/completions', body);
  assert.equal(response.headers.get('x-llmux-attempts'), '2');
  assert.match(await response.text(), /tool_calls/);
  for (const r of requests) assert.deepEqual(r.body, { ...body, model: 'model' });
});

test('panel keys persist securely, cannot replace fixed keys and are never returned', async t => {
  const { app, request, requests } = await gateway(t, (_, res) => res.end('{"model":"model"}'));
  const set = (provider, key, auth) => request('/admin/provider-key', { provider, key }, auth);
  assert.equal((await set('a', 'changed')).status, 400);
  assert.equal((await set('manual', 'test-value', 'bad')).status, 401);
  assert.equal((await set('manual', 'test-value')).status, 200);
  app.reload();
  assert.doesNotMatch(await (await request('/admin/models')).text(), /test-value/);
  assert.equal((await request('/v1/chat/completions', { model: 'other' })).status, 200);
  assert.equal(requests[0].auth, 'Bearer test-value');
  assert.equal((await set('manual', '')).status, 200);
  assert.equal((await request('/v1/chat/completions', { model: 'other' })).status, 503);
});

test('active failures pause only the affected model and family, verify immediately, then recover after five hours', async t => {
  let down = true;
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.url.startsWith('/a/') && down) return res.writeHead(503).end('private');
    if (item.body.tools) return mockTool(item, res);
    res.end('{"model":"model","id":"test"}');
  }, { monitor_verified: true, require_coding: true });
  const router = app.router;
  const target = router.targets.get('a/model');
  for (const t of router.targets.values()) {
    for (const family of ['chat', 'responses']) router.coding.save(t, family,
      { status: 'passed', attempted_at: Date.now(), sampling: false });
  }
  const post = () => request('/v1/responses', { model: 'agent', input: 'customer' });
  assert.equal((await post()).headers.get('x-llmux-provider'), 'b');
  assert.equal(router.candidates('agent', 'responses').length, 1);
  assert.equal(router.candidates('agent', 'chat').length, 2);
  for (let n = 0; n < 100 && router.coding.pending.size; n++) await new Promise(r => setTimeout(r, 10));
  assert.equal(requests.length, 3);
  const check = router.coding.snapshot(target, 'responses');
  assert.equal(check.error, 'HTTP 503');
  assert.ok(check.next_at >= check.attempted_at + 5 * 3600000);
  assert.ok(!JSON.stringify(requests.find(r => r.body.tools)).includes('customer'));
  app.reload();
  const next = app.router;
  await next.coding.sample(check.next_at - 1);
  assert.equal(requests.length, 3);
  assert.equal(next.candidates('agent', 'responses').length, 1);
  down = false;
  await next.coding.sample(check.next_at);
  assert.equal(requests.length, 5);
  assert.equal(next.candidates('agent', 'responses').length, 2);
  assert.equal(next.coding.snapshot(target, 'responses').paused, false);
  assert.equal(next.coding.setSampling(target, 'responses', false), true);
  assert.equal(next.coding.snapshot(target, 'responses').next_at, null);
});

test('automatic checks are daily for verified targets and skip untested endpoints', async t => {
  const { app, requests } = await gateway(t, (item, res) => mockTool(item, res), { monitor_verified: true });
  const { router } = app;
  const target = router.targets.get('a/model');
  const now = Date.now();
  router.coding.save(target, 'responses', { status: 'passed', attempted_at: now });
  await router.coding.sample(now + 86400000 - 1);
  assert.equal(requests.length, 0);
  await router.coding.sample(now + 86400000);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, '/a/responses');
  assert.equal(router.coding.snapshot(target, 'chat').next_at, null);
});

test('resetting a model mismatch invalidates previous coding passes and never revives old checks', async t => {
  const { app, request, requests } = await gateway(t, () => {}, { require_coding: true, monitor_verified: true });
  const { router } = app;
  const target = router.targets.get('a/model');
  for (const family of ['chat', 'responses']) router.coding.save(target, family, { status: 'passed' });
  router.coding.setSampling(target, 'chat', false);
  router.blockMismatch(target);
  router.failure('a/model', 'late failure', 'responses');
  assert.equal(router.coding.pending.size, 0);
  assert.equal((await request('/admin/channel', { action: 'reset', key: 'a/model' })).status, 200);
  app.reload();
  for (const family of ['chat', 'responses']) {
    assert.equal(app.router.candidates('agent', family).length, 0);
    assert.equal(app.router.coding.snapshot(target, family).sampling, false);
  }
  assert.equal(app.router.coding.get(target, 'chat').opt_in, false);
  assert.equal(requests.length, 0);
});

test('the dedicated API listener never accepts an admin key or serves the panel', async t => {
  const { app, store } = await gateway(t, () => {});
  const base = await local(t, http.createServer(app.apiHandler));
  const call = (path, key) => fetch(base + path, { headers: { authorization: 'Bearer ' + key } });
  for (const path of ['/', '/admin/models', '/health', '/ui/app.js']) assert.equal((await call(path, 'demo')).status, 404);
  assert.equal((await call('/v1/models', 'demo')).status, 401);
  assert.equal((await call('/v1/models', store.createKey('client').key)).status, 200);
});
