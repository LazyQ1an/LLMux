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
import { failedBeforeSend, upstreamProblem } from '../src/channels.js';
import { morning, nextMorning, scheduleMorning } from '../src/coding.js';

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
  const request = (endpoint, body, key = 'demo', signal = AbortSignal.timeout(5000)) => fetch(origin + endpoint, {
    headers: { authorization: 'Bearer ' + key }, method: body ? 'POST' : 'GET',
    body: JSON.stringify(body), signal,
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

function mockProbe({ body, url }, res, model = body.model) {
  assert.equal(body.tools, undefined);
  assert.equal(body.max_output_tokens ?? body.max_completion_tokens, 128);
  assert.deepEqual(body.input ?? body.messages, [{ role: 'user', content: 'Reply OK.' }]);
  if (url.endsWith('/responses')) {
    assert.equal(body.store, false);
    const response = { model, output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
  }
  res.end(JSON.stringify({ model, choices: [{ message: { content: 'OK' } }] }));
}

async function waitForChecks(app) {
  const checks = app.router.coding;
  for (let i = 0; i < 200 && (checks.pending.size || checks.probing.size); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(checks.pending.size + checks.probing.size, 0);
}

for (const family of ['chat', 'responses']) {
  test(family + ' automatically enables proven text tools on the original model ID', async t => {
    const responses = family === 'responses';
    const reply = (res, model, content) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(responses ? { model, status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: content }] },
      ] } : { model, choices: [{ message: { content }, finish_reason: 'stop' }] }));
    };
    const { app, request, requests } = await gateway(t, ({ body }, res) => {
      if (body.tools) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'unsupported_tool' } }));
      }
      const input = body.input ?? body.messages;
      const contract = input[0]?.content;
      if (!contract?.includes('Available functions:')) {
        if (input.some(m => m.content?.includes('ACTIVE_SYMBOL='))) {
          const index = input.findIndex(m => m.content?.includes('ACTIVE_SYMBOL='));
          const offset = Number(input[index].content.match(/OFFSET=(\d+)/)[1]);
          const n = Number(input.at(-1).content.match(/\+ (\d+)/)[1]);
          return reply(res, body.model, String(offset % 7 * 3 + n));
        }
        return reply(res, body.model, 'plain chat');
      }
      const symbol = input.find(m => m.content?.includes('ACTIVE_SYMBOL='))?.content.match(/ACTIVE_SYMBOL=(\w+)/)[1] ?? 'runtime';
      return reply(res, body.model, JSON.stringify({ llmux_tool: 'read_symbol', arguments: { symbol } }));
    }, { require_coding: true });

    assert.equal((await request('/admin/channel', { key: 'a/model', kind: family, action: 'coding', auto_tools: true })).status, 202);
    await waitForChecks(app);
    const channel = app.router.coding.snapshot(app.router.targets.get('a/model'), family);
    assert.equal(channel.status, 'passed', JSON.stringify(channel));
    assert.equal(channel.tool_mode, 'text');
    assert.equal(channel.request_count, 3);
    const endpoint = responses ? '/v1/responses' : '/v1/chat/completions';
    const fn = { name: 'read_symbol', parameters: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] } };
    const messages = [{ role: 'user', content: 'Look up runtime.' }];
    const r = await request(endpoint, { model: 'agent', ...(responses
      ? { input: messages, tools: [{ type: 'function', ...fn }], tool_choice: { type: 'function', name: fn.name } }
      : { messages, tools: [{ type: 'function', function: fn }], tool_choice: { type: 'function', function: { name: fn.name } } }) });
    const data = await r.json();
    assert.equal(r.status, 200, JSON.stringify(data));
    const call = responses ? data.output[0] : data.choices[0].message.tool_calls[0].function;
    assert.deepEqual(JSON.parse(call.arguments), { symbol: 'runtime' });
    assert.equal(requests.at(-1).body.tools, undefined);
    const plain = await request(endpoint, { model: 'agent', ...(responses ? { input: messages } : { messages }) });
    assert.equal(plain.status, 200);
    assert.deepEqual(requests.at(-1).body.input ?? requests.at(-1).body.messages, messages);
  });
}

test('upstream diagnostics use fixed labels without echoing response data', () => {
  const error = new Error('private payload', { cause: { code: 'ETIMEDOUT' } });
  assert.equal(upstreamProblem(error), '连接超时');
  assert.equal(upstreamProblem(new SyntaxError('private payload')), '上游数据格式错误');
  assert.equal(upstreamProblem(new Error('HTTP 403 private payload')), '上游请求失败');
  assert.equal(upstreamProblem({ cause: { code: 'CERT_HAS_EXPIRED' } }), '上游 TLS 证书不在有效期内');
});

test('only proven connection failures can consume the unsent probe or reconnect a POST', () => {
  const connect = { code: 'ETIMEDOUT', syscall: 'connect' };
  const read = { code: 'ETIMEDOUT', syscall: 'read' };
  const dns = { code: 'EAI_AGAIN', syscall: 'getaddrinfo' };
  for (const cause of [connect, dns, { code: 'UND_ERR_CONNECT_TIMEOUT' },
    { errors: [connect, { code: 'ENETUNREACH', syscall: 'connect' }] }]) {
    assert.equal(failedBeforeSend({ cause }), true);
  }
  for (const cause of [read, undefined, { code: 'ETIMEDOUT' }, { code: 'UND_ERR_HEADERS_TIMEOUT' },
    { code: 'ECONNRESET' }, { errors: [connect, read] }, { errors: [] }]) {
    assert.equal(failedBeforeSend({ cause }), false);
  }
  assert.equal(upstreamProblem({ cause: read }), '等待上游响应超时');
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
  let day = 0;
  const check = () => app.router.coding.run(target, 'responses', true, undefined, morning(Date.now(), day++));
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
  const later = morning(Date.now(), 1);
  await router.coding.daily(later);
  assert.equal(requests.length, 4);
  await action('sample_on', 'chat');
  assert.equal(router.coding.snapshot(target, 'responses').sampling, false);
  bad = true;
  await router.coding.daily(later);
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
  assert.equal((await request('/v1/chat/completions', { model: 'other' })).status, 400);
});

test('active failures pause only the affected model and family, verify immediately, then recover after five hours', async t => {
  let down = true;
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.url.startsWith('/a/') && down) return res.writeHead(503).end('private');
    if (item.body.max_output_tokens) return mockProbe(item, res);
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
  await waitForChecks(app);
  assert.equal(requests.length, 3);
  const check = router.coding.snapshot(target, 'responses');
  assert.equal(check.error, undefined);
  assert.equal(check.availability.error, 'HTTP 503');
  assert.equal(check.next_probe_at, check.availability.checked_at + 5 * 3600000);
  assert.ok(!JSON.stringify(requests.find(r => r.body.max_output_tokens)).includes('customer'));
  app.reload();
  const next = app.router;
  await next.coding.sample(check.next_probe_at - 1);
  assert.equal(requests.length, 3);
  assert.equal(next.candidates('agent', 'responses').length, 1);
  down = false;
  await next.coding.sample(check.next_probe_at);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => !r.body.tools));
  assert.equal(next.coding.snapshot(target, 'responses').attempted_at, check.attempted_at);
  assert.equal(next.candidates('agent', 'responses').length, 2);
  assert.equal(next.coding.snapshot(target, 'responses').paused, false);
  assert.equal(next.coding.setSampling(target, 'responses', false), true);
  assert.equal(next.coding.snapshot(target, 'responses').next_at, null);
});

test('morning timer fires at 08:00 local time, re-arms and supports cancellation', t => {
  const start = new Date(2026, 6, 2, 7, 59, 59, 900).getTime();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const calls = [];
  const stop = scheduleMorning(async now => calls.push(now));
  t.mock.timers.tick(99);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [start + 100]);
  t.mock.timers.tick(nextMorning(Date.now()) - Date.now());
  assert.deepEqual(calls, [start + 100, morning(start, 1)]);
  stop();
  t.mock.timers.tick(86400000);
  assert.equal(calls.length, 2);
});

test('08:00 check is once per calendar day across reloads, never backfills later or includes untested targets', async t => {
  const { app, requests } = await gateway(t, (item, res) => mockTool(item, res), { monitor_verified: true });
  const { router } = app;
  const target = router.targets.get('a/model');
  const alarm = morning(Date.now(), 1);
  const first = alarm - 1000;
  await router.coding.run(target, 'responses', false, undefined, first);
  assert.equal(router.coding.snapshot(target, 'responses', first).next_quality_at, morning(alarm, 1));
  await router.coding.daily(alarm);
  await router.coding.daily(morning(alarm, 1) - 1);
  await router.coding.daily(morning(alarm, 1) + 60000);
  assert.equal(requests.length, 2);
  const next = morning(alarm, 2);
  await Promise.all([router.coding.daily(next), router.coding.daily(next + 1)]);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].url, '/a/responses');
  assert.equal(router.coding.snapshot(target, 'chat').next_at, null);
  app.reload();
  await app.router.coding.daily(next + 10000);
  await app.router.coding.sample(next + 3600000);
  assert.equal(requests.length, 4);
  await app.router.coding.daily(morning(next, 1));
  assert.equal(requests.length, 6);
});

test('manual and batch probes can repeat without authorizing a new channel or changing the quality schedule', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.body.tools) return mockTool(item, res);
    mockProbe(item, res);
  }, { monitor_verified: true, require_coding: true });
  const key = 'a/model';
  const target = app.router.targets.get(key);
  const state = () => app.router.coding.snapshot(target, 'responses');
  const action = (action, kind = 'responses') => request('/admin/channel', { key, action, kind });
  const batch = mode => request('/admin/batch', { keys: [key], kind: 'responses_stream', mode });
  assert.equal((await batch('unknown')).status, 400);
  assert.equal((await action('availability', 'embeddings')).status, 400);
  assert.equal((await action('check')).status, 400);
  assert.equal((await action('availability')).status, 202);
  await waitForChecks(app);
  assert.equal(state().availability.status, 'passed');
  assert.equal(state().first_check, true);
  assert.equal(state().sampling, false);
  assert.equal(state().attempted_at, undefined);
  assert.equal(app.router.eligible(target, 'responses'), false);
  assert.equal((await action('sample_on')).status, 400);
  assert.equal((await action('coding')).status, 202);
  await waitForChecks(app);
  const first = state();
  assert.equal(first.availability.status, 'passed');
  assert.equal(first.first_check, false);
  assert.equal(first.next_quality_at, morning(Date.now(), 1));
  const noChat = await request('/v1/chat/completions', { model: 'agent', messages: [] });
  assert.equal(noChat.status, 400);
  assert.match((await noChat.json()).error.message, /messages/);
  app.reload();
  assert.equal((await action('coding', 'responses_stream')).status, 409);
  assert.equal((await batch('coding')).status, 409);
  assert.equal((await batch('availability')).status, 202);
  await waitForBatch(app);
  assert.equal(app.router.coding.batch.requests, 1);
  assert.equal(app.router.coding.batch.passed, 1);
  assert.equal(state().attempted_at, first.attempted_at);
  assert.equal(state().next_quality_at, first.next_quality_at);
  assert.equal(requests.length, 4);
  assert.equal((await action('disable')).status, 200);
  assert.equal((await action('availability')).status, 409);
  await app.router.coding.daily(morning(Date.now(), 1));
  assert.equal(requests.length, 4);
});

test('failed first check allows a single booking, and successful availability cannot override a failed tool check', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.body.tools) return mockTool(item, res, true);
    mockProbe(item, res);
  }, { monitor_verified: true, require_coding: true });
  const key = 'a/model';
  const target = app.router.targets.get(key);
  const action = action => request('/admin/channel', { key, action, kind: 'chat' });
  const state = () => app.router.coding.snapshot(target, 'chat');
  assert.equal((await action('book')).status, 409);
  await app.router.coding.run(target, 'chat');
  assert.equal(state().status, 'blocked');
  assert.equal(state().sampling, false);
  assert.equal((await action('coding')).status, 409);
  assert.equal((await action('availability')).status, 202);
  await waitForChecks(app);
  assert.equal(state().availability.status, 'passed');
  assert.equal(state().status, 'blocked');
  assert.equal(app.router.eligible(target, 'chat'), false);
  assert.equal((await action('sample_on')).status, 400);
  assert.equal((await action('book')).status, 200);
  assert.equal(state().next_quality_at, morning(Date.now(), 1));
  assert.equal((await action('unbook')).status, 200);
  assert.equal(state().next_quality_at, null);
  assert.equal((await action('book')).status, 200);
  app.reload();
  await app.router.coding.daily(morning(Date.now(), 1));
  assert.equal(state().next_quality_at, null);
  await app.router.coding.daily(morning(Date.now(), 2));
  assert.equal(requests.length, 3);
});

test('daily jobs check only enabled targets with two concurrent workers and persist claims before sending', async t => {
  const { app, store, requests } = await gateway(t, (item, res) => {
    setTimeout(() => mockTool(item, res), 15);
  }, { monitor_verified: true });
  const { router } = app;
  const alarm = morning(Date.now(), 1);
  for (const target of router.targets.values()) {
    for (const family of ['chat', 'responses']) router.coding.save(target, family, { status: 'passed' });
  }
  const job = router.coding.daily(alarm);
  assert.equal(router.coding.pending.size, 2);
  assert.equal(router.coding.dailyQueue.size, 2);
  assert.throws(() => app.reload(), /检测/);
  const saved = JSON.parse(store.getMeta('coding:' + router.sources.get('a').id));
  assert.equal(saved.length, 2);
  assert.ok(saved.every(([, v]) => v.attempted_at === alarm && v.in_progress));
  await job;
  assert.equal(requests.length, 8);
  assert.equal(router.coding.dailyQueue.size, 0);
  assert.equal(router.coding.dailyRunning, false);
  store.setMeta('coding:' + router.sources.get('a').id, JSON.stringify(saved));
  app.reload();
  await app.router.coding.daily(alarm + 1000);
  assert.equal(requests.length, 8);
  assert.match(app.router.coding.get(router.targets.get('a/model'), 'chat').error, /重启/);
});

test('probe distinguishes empty output, API errors and model mismatch without disclosing the upstream body', async t => {
  let mode = 'empty';
  const { app, request } = await gateway(t, (item, res) => {
    if (mode === 'empty') return res.end('{"model":"model","choices":[]}');
    if (mode === 'denied') return res.writeHead(403).end('private');
    mockProbe(item, res, mode);
  }, { monitor_verified: true, require_coding: true });
  const { router } = app;
  const target = router.targets.get('a/model');
  const checked = Date.now();
  router.coding.save(target, 'chat', { status: 'passed', attempted_at: checked });
  const probe = () => router.coding.probe(target, 'chat');
  assert.match((await probe()).error, /有效文本/);
  assert.equal(router.eligible(target, 'chat'), false);
  mode = 'denied';
  assert.equal((await probe()).error, 'HTTP 403');
  assert.doesNotMatch(await (await request('/admin/models')).text(), /private/);
  mode = 'model';
  await probe();
  assert.equal(router.eligible(target, 'chat'), true);
  assert.equal(router.coding.get(target, 'chat').attempted_at, checked);
  mode = 'different';
  assert.equal((await probe()).mismatch, true);
  assert.equal(router.quality(target).status, 'blocked');
  assert.equal((await request('/admin/channel', { key: 'a/model', action: 'reset' })).status, 200);
  assert.equal((await request('/admin/channel', { key: 'a/model', action: 'coding' })).status, 409);
  assert.equal(router.coding.snapshot(target, 'chat').first_check, false);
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

function bridgeStream(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) {
    const data = Buffer.from('data: ' + JSON.stringify(event) + '\r\n\r\n');
    res.write(data.subarray(0, 11));
    res.write(data.subarray(11));
  }
  res.end('data: [DONE]\n\n');
}

const successEvent = (output, model = 'model') => ({
  type: 'response.completed',
  response: { model, status: 'completed', output, usage: {
    input_tokens: 50, output_tokens: 9, total_tokens: 59, input_tokens_details: { cached_tokens: 10 },
  } },
});
const reply = text => ({ type: 'message', content: [{ type: 'output_text', text }] });
const hello = { model: 'agent', messages: [{ role: 'user', content: 'hi' }] };

test('hybrid timeout leaves time for normal completion and does not mark the channel unhealthy', async t => {
  const { app, store, request, requests } = await gateway(t, ({ body }, res) => {
    if (!isSummary(body)) chatAnswer(res, 'ok');
  }, { models: { agent: 'a/model' }, timeout_ms: 450 });
  app.router.configureCompact('a', hybrid);
  const response = await request('/v1/chat/completions', { model: 'agent', messages: longInput() });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-llmux-summary'), 'fallback');
  assert.equal(requests.length, 2);
  assert.match(records(store)[0].trace[0].reason, /摘要超时/);
  assert.equal(records(store)[0].usage_incomplete, 1);
  assert.equal(app.router.candidates('agent', 'chat')[0].ready, true);
});

test('concurrent identical histories avoid duplicate generation and disconnect cancels only the pending summary', async t => {
  const waiting = Promise.withResolvers();
  const { app, store, request, requests } = await gateway(t, ({ body }, res) => {
    if (isSummary(body)) return waiting.resolve();
    chatAnswer(res, 'ok');
  }, { models: { agent: 'a/model' } });
  app.router.configureCompact('a', hybrid);
  const ac = new AbortController();
  const send = signal => request('/v1/chat/completions', { model: 'agent', messages: longInput() }, 'demo', signal);
  const pending = send(ac.signal);
  await waiting.promise;
  const second = await send();
  assert.equal(second.headers.get('x-llmux-summary'), 'fallback');
  assert.equal(second.headers.get('x-llmux-attempts'), '1');
  ac.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  for (let i = 0; i < 80 && records(store).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const disconnected = records(store).find(r => r.status === 499);
  assert.equal(disconnected.attempts, 1);
  assert.equal(disconnected.trace.length, 1);
  assert.equal(disconnected.trace[0].summary, true);
  assert.equal(requests.length, 2);
});

test('an accepted summary is still metered when the primary generation fails', async t => {
  const { app, store, request } = await gateway(t, ({ body }, res) => {
    if (isSummary(body)) return chatAnswer(res, summaryText);
    res.writeHead(503).end();
  }, { models: { agent: 'a/model' } });
  app.pricing.models.rates = { model: { input: 1, output: 2 } };
  app.router.configureCompact('a', hybrid);
  const client = store.createKey('editor', { tokens: 50 });
  const result = await request('/v1/chat/completions', { model: 'agent', messages: longInput() }, client.key);
  assert.equal(result.status, 503);
  assert.equal(store.today(client.id).tokens, 69);
  assert.equal(store.today(client.id).usd, 78 / 1e6);
  assert.equal((await request('/v1/chat/completions', hello, client.key)).status, 429);
});


const hybrid = { mode: 'hybrid', scope: 'all', turns: 100, tokens: 0, keep: 12 };
const summaryText = 'Keep the parser API stable. The previous tests passed. Next review the edge cases.';
const isSummary = b => (b.max_completion_tokens ?? b.max_output_tokens) === 1200;
const chatAnswer = (res, content, usage = { prompt_tokens: 60, completion_tokens: 9 }) =>
  res.end(JSON.stringify({ model: 'model', choices: [{ finish_reason: 'stop', message: { content } }], usage }));
const records = store => store.stats({ from: 0, to: Date.now() + 10, logs: true }).recent.rows;

test('hybrid isolates cached prefixes by key, provider and history, preserves instructions and separately bills tiers', async t => {
  const { app, store, requests, request } = await gateway(t, ({ body }, res) => {
    chatAnswer(res, isSummary(body) ? summaryText : 'ok');
  }, { models: { agent: 'a/model' } });
  app.pricing.models.rates = { model: { input: 1, output: 2, tiers: [{ above: 100, input: 100, output: 200 }] } };
  const key = store.createKey('editor', { requests: 10, tokens: 10000, usd: 1 });
  app.router.configureCompact('a', hybrid);
  const messages = [{ role: 'system', content: 'private instruction' }, ...longInput(),
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'tc', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', content: 'private tool output', tool_call_id: 'tc' }];
  const send = (input, token = key.key) => request('/v1/chat/completions',
    { model: 'agent', messages: input, tools: [{ type: 'function', function: { name: 'read' } }] }, token);
  const first = await send(messages);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-llmux-summary'), 'ai');
  assert.equal(first.headers.get('x-llmux-attempts'), '2');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, requests[1].url);
  assert.equal(requests[0].body.tools, undefined);
  assert.doesNotMatch(JSON.stringify(requests[0]), /private instruction|private tool output|private task 104/);
  assert.match(JSON.stringify(requests[0]), /private task 0/);
  const sent = requests[1].body.messages;
  assert.deepEqual(sent[0], messages[0]);
  assert.match(sent[1].content, /parser API/);
  assert.equal(sent[1].role, 'user');
  assert.deepEqual(sent.slice(-3), messages.slice(-3));
  assert.equal(store.today(key.id).requests, 1);
  assert.equal(store.today(key.id).tokens, 138);
  assert.ok(Math.abs(store.today(key.id).usd - 156 / 1e6) < 1e-10);
  const row = records(store)[0];
  assert.equal(row.trace[0].summary, true);
  assert.equal(row.trace[0].usage.total_tokens, 69);
  assert.equal(row.trace[1].compact.method, 'ai');
  assert.doesNotMatch(JSON.stringify(row), /parser API|private task|private tool/);
  const again = await send([...messages, { role: 'user', content: 'continue' }]);
  assert.equal(again.headers.get('x-llmux-summary'), 'cache');
  assert.equal(again.headers.get('x-llmux-attempts'), '1');
  assert.equal(store.today(key.id).tokens, 207);
  assert.equal((await send(messages, store.createKey('other').key)).headers.get('x-llmux-summary'), 'ai');
  const changed = messages.slice();
  changed[2] = { role: 'user', content: 'different branch' };
  assert.equal((await send(changed)).headers.get('x-llmux-summary'), 'ai');
  assert.equal((await request('/admin/compaction', { provider: 'a', compact: { ...hybrid, mode: 'unknown' } })).status, 400);
  assert.equal((await request('/admin/reload', {})).status, 200);
  assert.equal(app.router.providers().a.compact.mode, 'hybrid');
});

test('one auxiliary request at most, even on main fallback, and prior summary cost survives failed generation', async t => {
  const { app, store, requests, request } = await gateway(t, ({ url, body }, res) => {
    if (isSummary(body)) return chatAnswer(res, summaryText);
    if (url.startsWith('/a/')) return res.writeHead(503).end();
    chatAnswer(res, 'ok');
  }, { models: { agent: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  for (const p of ['a','b']) app.router.configureCompact(p, hybrid);
  const first = await request('/v1/chat/completions', { model: 'agent', messages: longInput() });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-llmux-summary'), 'fallback');
  assert.equal(first.headers.get('x-llmux-attempts'), '3');
  assert.deepEqual(requests.map(r => [r.url, isSummary(r.body)]),
    [['/a/chat/completions', true], ['/a/chat/completions', false], ['/b/chat/completions', false]]);
  assert.doesNotMatch(JSON.stringify(requests[2]), /parser API/);
  assert.match(requests[2].body.messages[0].content, /历史摘录/);
  assert.equal(records(store)[0].total_tokens, 138);
  const next = await request('/v1/chat/completions', { model: 'agent', messages: longInput() });
  assert.equal(next.headers.get('x-llmux-summary'), 'ai');
  assert.equal(requests[3].url, '/b/chat/completions');
});

test('failed and incomplete summaries do not suspend the channel, expose content or call tools', async t => {
  let failure = 'http';
  const { app, requests, request, store } = await gateway(t, ({ body }, res) => {
    if (!isSummary(body)) return chatAnswer(res, 'ok');
    if (failure === 'http') return res.writeHead(403).end('SENSITIVE');
    if (failure === 'mismatch') return res.end(JSON.stringify({ model: 'other', choices: [{ message: { content: 'SENSITIVE' } }] }));
    if (failure === 'tool') return res.end(JSON.stringify({ model: 'model', choices: [{ message: { content: 'SENSITIVE', tool_calls: [{}] } }] }));
    res.end(JSON.stringify({ status: 'incomplete', usage: { prompt_tokens: 60, completion_tokens: 1 } }));
  }, { models: { agent: 'a/model' } });
  app.router.configureCompact('a', hybrid);
  for (failure of ['http', 'mismatch', 'tool', 'incomplete']) {
    const key = store.createKey('editor');
    const send = () => request('/v1/chat/completions', { ...hello, messages: longInput() }, key.key);
    const res = await send();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-llmux-summary'), 'fallback');
    assert.match(requests.at(-1).body.messages[0].content, /历史摘录/);
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /SENSITIVE/);
    if (failure === 'incomplete') assert.equal(store.today(key.id).tokens, 130);
    assert.equal((await send()).headers.get('x-llmux-attempts'), '1');
  }
  assert.equal(app.router.candidates('agent', 'chat').length, 1);
  assert.equal(requests.length, 12);
  assert.doesNotMatch(JSON.stringify(records(store)), /SENSITIVE/);
});

test('Responses-only hybrid supports SSE summaries, manual checkpoints, triggers and Chat bridging without a second generation', async t => {
  const { app, request, store, requests } = await gateway(t, ({ body }, res) => {
    bridgeStream(res, [successEvent([reply(isSummary(body) ? summaryText : 'ok')])]);
  }, { require_coding: true, models: { agent: 'a/model' } });
  app.router.configureCompact('a', hybrid);
  const client = store.createKey('editor', { tokens: 5000 });
  const body = { model: 'agent', input: longInput() };
  const manual = () => request('/v1/responses/compact', body, client.key);
  assert.equal((await manual()).headers.get('x-llmux-attempts'), '0');
  app.router.coding.save(app.router.targets.get('a/model'), 'responses', { status: 'passed' });
  const result = await manual();
  assert.equal(result.headers.get('x-llmux-compaction'), 'ai');
  const checkpoint = await result.json();
  assert.equal(checkpoint.usage.total_tokens, 59);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[0].body.store, false);
  assert.equal(store.today(client.id).tokens, 59);
  assert.doesNotMatch(JSON.stringify(checkpoint), /private task|parser API/);
  const trigger = await request('/v1/responses', { ...body, stream: true, input: [...body.input, { type: 'compaction_trigger' }] }, client.key);
  assert.equal(trigger.headers.get('x-llmux-compaction'), 'cache');
  assert.match(await trigger.text(), /response.completed/);
  assert.equal(requests.length, 1);
  assert.equal((await request('/v1/responses', { model: 'agent', stream: true,
    input: [...checkpoint.output, { role: 'user', content: 'continue' }] }, client.key)).status, 200);
  assert.match(requests.at(-1).body.input[0].content, /parser API/);
  const bridged = await request('/v1/chat/completions', { model: 'agent', messages: longInput(), stream: true });
  assert.equal(bridged.headers.get('x-llmux-summary'), 'ai');
  assert.match(await bridged.text(), /ok/);
  assert.ok(requests.every(r => r.url === '/a/responses'));
});

test('a rejected manual summary does not freeze a token-limited key after a successful local fallback', async t => {
  const { app, store, request } = await gateway(t, ({ body }, res) => {
    if (isSummary(body)) return res.writeHead(403).end();
    chatAnswer(res, 'ok');
  }, { models: { agent: 'a/model' } });
  app.router.configureCompact('a', hybrid);
  const client = store.createKey('editor', { tokens: 5000 });
  const res = await request('/v1/responses/compact', { model: 'agent', input: longInput() }, client.key);
  assert.equal(res.headers.get('x-llmux-compaction'), 'fallback');
  assert.equal(store.today(client.id).requests, 1);
  assert.equal(store.today(client.id).missing, 0);
  assert.equal((await request('/v1/chat/completions', hello, client.key)).status, 200);
});

test('summary usage never masks an unmetered completion under a token limit', async t => {
  const { app, request, store } = await gateway(t, ({ body }, res) => {
    chatAnswer(res, isSummary(body) ? summaryText : 'ok', isSummary(body) ? undefined : null);
  }, { models: { agent: 'a/model' } });
  app.router.configureCompact('a', hybrid);
  const key = store.createKey('editor', { tokens: 5000 });
  const send = () => request('/v1/chat/completions', { ...hello, messages: longInput() }, key.key);
  assert.equal((await send()).status, 200);
  assert.equal(store.today(key.id).missing, 1);
  assert.equal(store.today(key.id).tokens, 69);
  assert.equal((await send()).status, 429);
});


const compactRule = { scope: 'all', turns: 100, tokens: 0, keep: 12, mode: 'local' };
const longInput = () => Array.from({ length: 105 }, (_, index) => ({ role: 'user', content: 'private task ' + index }));

test('per-gateway compact settings require admin, validate and survive reload', async t => {
  const { request, store, requests } = await gateway(t, () => assert.fail());
  const client = store.createKey('editor').key;
  const save = (compact, key) => request('/admin/compaction', { provider: 'a', compact }, key);
  assert.equal((await save(compactRule, client)).status, 401);
  for (const patch of [{ turns: 0 }, { turns: 5 }, { scope: 'test' }, { keep: 0 }, { tokens: -1 }, { tokens: 1.5 }]) {
    assert.equal((await save({ ...compactRule, ...patch })).status, 400);
  }
  assert.equal((await save(compactRule)).status, 200);
  assert.equal((await request('/admin/reload', {})).status, 200);
  const { providers } = await (await request('/admin/models')).json();
  assert.deepEqual(providers.a.compact, compactRule);
  assert.equal(providers.b.compact.scope, 'off');
  assert.equal(requests.length, 0);
});

test('Chat and Responses compact per attempt, retry with original history, and log counts without text', async t => {
  const { app, store, request, requests } = await gateway(t, ({ url, body }, res) => {
    if (url.startsWith('/a/')) return res.writeHead(400).end(JSON.stringify({ error: { code: 'context_length_exceeded' } }));
    res.end(JSON.stringify(body.messages ? { choices: [{ message: { content: 'ok' } }] } :
      { status: 'completed', output: [reply('ok')] }));
  }, { models: { agent: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  app.router.configureCompact('a', compactRule);
  for (const [path, field] of [['chat/completions', 'messages'], ['responses', 'input']]) {
    const body = { model: 'agent', [field]: longInput() };
    const response = await request('/v1/' + path, body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-llmux-attempts'), '2');
    assert.equal(response.headers.get('x-llmux-compaction'), null);
    assert.ok(requests.at(-2).body[field].length < 20);
    assert.deepEqual(requests.at(-1).body[field], body[field]);
  }
  const logs = store.stats({ from: 0, to: Date.now() + 1, logs: true }).recent.rows;
  assert.equal(logs.length, 2);
  assert.doesNotMatch(JSON.stringify(logs), /private task/);
  assert.ok(logs.every(r => r.trace[0].compact.saved > 0 && !r.trace[1].compact));
});

test('oversized active context skips only the affected channel without an upstream charge or suspension', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => textOnly(item, res, 'ok'),
    { models: { agent: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  const cfg = { ...compactRule, tokens: 1024 };
  app.router.configureCompact('a', cfg);
  const body = { ...hello, messages: [{ role: 'user', content: 'x'.repeat(8000) }] };
  const success = await request('/v1/chat/completions', body);
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('x-llmux-attempts'), '1');
  assert.equal(requests[0].url, '/b/chat/completions');
  app.router.configureCompact('b', cfg);
  const rejected = await request('/v1/chat/completions', body);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error.code, 'context_length_exceeded');
  assert.equal(requests.length, 1);
  assert.equal(app.router.candidates('agent', 'chat').length, 2);
});

test('manual compact and streamed trigger stay local, round-trip privately and obey key limits', async t => {
  const { request, requests, store } = await gateway(t, (_, res) => res.end(JSON.stringify({
    output: [reply('ok')], status: 'completed', usage: { input_tokens: 11, output_tokens: 3 },
  })));
  const client = store.createKey('editor', { requests: 1, tokens: 10000 });
  const body = { model: 'agent', input: longInput() };
  const compact = '/v1/responses/compact';
  const post = (body, key = client.key) => request('/v1/responses', body, key);
  assert.equal((await request(compact, body, 'bad')).status, 401);
  assert.equal((await request(compact, { model: 'agent', previous_response_id: 'old' })).status, 400);
  assert.equal((await request(compact, { ...body, model: 'unknown' })).status, 404);
  const manual = await request(compact, body, client.key);
  assert.equal(manual.status, 200);
  assert.equal(manual.headers.get('x-llmux-attempts'), '0');
  const checkpoint = await manual.json();
  assert.equal(checkpoint.object, 'response.compaction');
  assert.equal(checkpoint.usage.total_tokens, 0);
  assert.equal(checkpoint.output[0].type, 'compaction');
  assert.doesNotMatch(JSON.stringify(checkpoint), /private task/);
  const streamed = await post({ ...body, stream: true, input: [...checkpoint.output, ...body.input, { type: 'compaction_trigger' }] });
  assert.equal(streamed.status, 200);
  const events = (await streamed.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  assert.deepEqual(events.map(e => e.type), ['response.created', 'response.output_item.added', 'response.output_item.done', 'response.completed']);
  assert.deepEqual(events.map(e => e.sequence_number), [0, 1, 2, 3]);
  const { item } = events[2];
  assert.deepEqual(events[3].response.output, [item]);
  assert.equal(item.type, 'compaction');
  assert.equal(item.encrypted_content.startsWith('llmux.v1.'), true);
  const resume = { model: 'agent', input: [item, { role: 'user', content: 'continue' }] };
  for (const bad of [await post(resume, store.createKey('other').key), await post({ ...resume, model: 'other' }),
    await post({ ...resume, input: [{ ...item, encrypted_content: item.encrypted_content + 'x' }] })]) {
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'invalid_compaction_item');
  }
  assert.equal(requests.length, 0);
  assert.equal(store.today(client.id).missing, 0);
  assert.equal(store.today(client.id).requests, 0);
  const restored = await post(resume);
  assert.equal(restored.status, 200);
  assert.equal(restored.headers.get('x-llmux-checkpoint'), 'restored');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.input.at(-2).content, 'private task 104');
  assert.equal(requests[0].body.input.at(-1).content, 'continue');
  assert.doesNotMatch(JSON.stringify(requests), /encrypted_content|compaction_trigger/);
  assert.equal((await request(compact, body, client.key)).status, 429);
  assert.equal(store.today(client.id).requests, 1);
  const records = store.stats({ from: 0, to: Date.now() + 10, logs: true }).recent.rows;
  assert.doesNotMatch(JSON.stringify(records), /private task|llmux\.v1\./);
});

test('verified protocol bridge and text-only tool groups compact before encoding the final request', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => textOnly(item, res, 'ok'), { require_coding: true });
  const router = app.router;
  router.configureCompact('a', compactRule);
  router.configureTools({ ...toolProfile, force: false, client: [fileTool] });
  for (const model of ['agent', 'tools/dev']) {
    const target = router.groups.get(model).find(t => t.provider === 'a');
    router.coding.save(target, 'responses', { status: 'passed' });
    const response = await request('/v1/chat/completions', { model, messages: longInput() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-llmux-compaction'), 'turns');
    assert.equal(requests.at(-1).url, '/a/responses');
    const history = requests.at(-1).body.input;
    assert.ok(history.length < 20);
    assert.equal(history.at(-1).content, 'private task 104');
    if (target.tools) assert.match(history[0].content, /read_file/);
  }
});


test('JSON-only gateways still return SSE to streaming clients for both interfaces', async t => {
  const { request, store } = await gateway(t, ({ url, body }, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.endsWith('responses')) return res.end(JSON.stringify(successEvent([reply('hello')]).response));
    res.end(JSON.stringify({ model: body.model, choices: [{ index: 0, message: { role: 'assistant',
      tool_calls: [{ type: 'function', id: 'tool', function: { name: 'lookup', arguments: '{}' } }] } }],
      usage: { prompt_tokens: 12, completion_tokens: 6 } }));
  });
  const a = await request('/v1/chat/completions', { ...hello, stream: true });
  assert.match(a.headers.get('content-type'), /text\/event-stream/);
  const chunks = await a.text();
  assert.match(chunks, /"name":"lookup"/);
  assert.match(chunks, /"finish_reason":"tool_calls"/);
  assert.match(chunks, /\[DONE\]/);
  const b = await request('/v1/responses', { model: 'agent', input: 'hi', stream: true });
  assert.match(b.headers.get('content-type'), /text\/event-stream/);
  const events = await b.text();
  assert.match(events, /response.output_text.delta/);
  assert.match(events, /response.completed/);
  const totals = store.stats({ from: 0, to: Date.now() + 1 }).totals;
  assert.equal(totals.total_tokens, 77);
  assert.equal(totals.measured, 2);
});

test('a stream that never sends user-visible output is a failure, even with DONE', async t => {
  const { request, store } = await gateway(t, (_, res) => bridgeStream(res, [
    { choices: [{ delta: { role: 'assistant' } }] }, { choices: [] },
  ]));
  const result = await request('/v1/chat/completions', { ...hello, stream: true });
  assert.equal(result.status, 502);
  assert.equal((await result.json()).error.code, 'upstream_unavailable');
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.successes, 0);
});

test('non-retryable SSE history errors stay local to the request and do not reach the next provider', async t => {
  const { request, requests } = await gateway(t, (_, res) => bridgeStream(res, [
    { type: 'error', error: { type: 'invalid_request_error', message: 'missing tool_call_id: do-not-return-this' } },
  ]));
  const result = await request('/v1/chat/completions', { ...hello, stream: true });
  assert.equal(result.status, 400);
  const {error} = await result.json();
  assert.equal(error.code, 'invalid_tool_history');
  assert.doesNotMatch(error.message, /do-not-return/);
  assert.equal(requests.length, 1);
});


test('media is opt-in, unpriced and excluded from chat probes, audio and multipart are preserved', async t => {
  const sent = [];
  const base = await local(t, http.createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const raw = Buffer.concat(bytes);
    if (req.url === '/audio/transcriptions') {
      const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      sent.push({ model: form.get('model'), file: await form.get('file').text(), lang: form.get('language') });
      return res.end('{"text":"hello"}');
    }
    sent.push(JSON.parse(raw.toString()));
    if (req.url === '/audio/speech') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(Buffer.from([0, 7, 255, 0]));
    }
    if (req.url === '/rerank') return res.end('{"results":[{"index":1}]}');
    res.end('{"data":[{"b64_json":"example"}]}');
  }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-audio-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ admin_key: 'demo', providers: { p: { base_url: base, api_key: 'demo' } },
    require_coding: true, models: { photo: 'p/image-1', sound: 'p/voice-tts', text: 'p/audio-asr', sort: 'p/vendor-reranker', live: 'p/realtime' } }));
  const store = new Store(':memory:');
  t.after(() => store.close());
  const app = createApp({ config: loadConfig(configPath), store });
  const origin = await local(t, app.server);
  const post = (path, data, key = 'demo') => fetch(origin + path, { method: 'POST',
    headers: { authorization: 'Bearer ' + key }, body: data instanceof FormData ? data : JSON.stringify(data) });
  assert.equal((await post('/v1/images/generations', { model: 'photo' })).status, 400);
  assert.deepEqual(app.router.clientModels(), []);
  for (const [key, type] of [['image-1', 'images'], ['voice-tts', 'speech'], ['audio-asr', 'transcriptions'], ['vendor-reranker', 'rerank']]) {
    const settings = { key: 'p/' + key, action: 'configure', type };
    assert.equal((await post('/admin/channel', settings)).status, 200);
    assert.equal((await post('/admin/channel', { ...settings, action: 'coding' })).status, 400);
    assert.equal((await post('/admin/channel', { ...settings, action: 'availability' })).status, 400);
  }
  assert.equal(sent.length, 0);
  assert.equal(app.router.clientModels().length, 4);
  assert.deepEqual(app.router.clientModels('chat'), []);
  assert.equal((await post('/v1/images/generations', { model: 'photo', prompt: 'a tree' })).status, 200);
  const audio = await post('/v1/audio/speech', { model: 'sound', input: 'hello' });
  assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [0, 7, 255, 0]);
  const form = new FormData();
  form.set('model', 'text');
  form.set('language', 'en');
  form.set('file', new Blob(['test audio']), 'test.wav');
  assert.equal((await (await post('/v1/audio/transcriptions', form)).json()).text, 'hello');
  assert.deepEqual(sent[2], { model: 'audio-asr', file: 'test audio', lang: 'en' });
  assert.equal((await post('/v1/rerank', { model: 'sort', documents: ['one', 'two'] })).status, 200);
  const budget = store.createKey('cost', { usd: 1 });
  assert.equal((await post('/v1/audio/speech', { model: 'sound' }, budget.key)).status, 429);
  assert.equal(sent.length, 4);
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.unpriced, 4);
});

test('Responses probes recover streamed tool and text deltas even when the completion event has no output copy', async t => {
  const { app, requests } = await gateway(t, ({body}, res) => {
    const events = [{ type: 'response.created', response: { model: body.model } }];
    const [_, symbol, offset] = body.input[0].content.match(/ACTIVE_SYMBOL=(\w+) OFFSET=(\d+)/);
    if (body.tool_choice !== 'none') {
      events.push({ type: 'response.output_item.added', item: { type: 'function_call', name: 'read_symbol', call_id: 'p', arguments: '' } },
        { type: 'response.function_call_arguments.delta', delta: JSON.stringify({ symbol }) });
    } else {
      const n = Number(body.input.at(-1).output.match(/\+ (\d+)$/)[1]);
      events.push({ type: 'response.output_text.delta', delta: String(offset % 7 * 3 + n) });
    }
    bridgeStream(res, [...events, { type: 'response.completed', response: { status: 'completed' } }]);
  });
  const result = await app.router.coding.run(app.router.targets.get('a/model'), 'responses');
  assert.equal(result.status, 'passed');
  assert.equal(requests.length, 2);
});


test('verified Chat can serve Responses history, images, parallel tools and usage without creating a stored conversation', async t => {
  const { app, request, requests, store } = await gateway(t, (_, res) => res.end(JSON.stringify({
    model: 'model', choices: [{ finish_reason: 'tool_calls', message: { content: 'ok', tool_calls: ['x', 'y'].map(id =>
      ({ id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ id }) } })) } }],
    usage: { prompt_tokens: 91, completion_tokens: 12, total_tokens: 103, prompt_tokens_details: { cached_tokens: 65 } },
  })), { require_coding: true });
  const a = app.router.targets.get('a/model');
  app.router.coding.save(a, 'chat', { status: 'passed' });
  assert.equal(app.router.snapshot('responses')[0].targets[0].via_chat, true);
  assert.deepEqual(app.router.clientModels('responses'), ['agent']);
  const input = [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.org/a.png' },
    { type: 'input_text', text: 'a'.repeat(50000) }] },
    { type: 'function_call', call_id: 'p', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'p', output: 'hello' }];
  const body = { model: 'AGENT', input, instructions: 'Be brief.', tools: [{ type: 'function', name: 'read' }],
    tool_choice: { type: 'function', name: 'read' }, max_output_tokens: 45 };
  const res = await request('/v1/responses', body);
  assert.equal(res.headers.get('x-llmux-upstream-api'), 'chat/completions');
  const data = await res.json();
  assert.equal(data.output.length, 3);
  assert.equal(data.output[2].call_id, 'y');
  assert.equal(data.usage.input_tokens_details.cached_tokens, 65);
  assert.equal(data.store, false);
  assert.equal(store.responseTarget('admin', 'agent', data.id), undefined);
  const sent = requests[0].body;
  assert.equal(requests[0].url, '/a/chat/completions');
  assert.equal(sent.messages[0].content, body.instructions);
  assert.equal(sent.messages[1].content[0].image_url.url, input[0].content[0].image_url);
  assert.equal(sent.messages[1].content[1].text.length, 50000);
  assert.equal(sent.messages[2].tool_calls[0].id, sent.messages[3].tool_call_id);
  assert.equal(sent.tool_choice.function.name, 'read');
  assert.equal(sent.max_tokens, 45);
  const sse = await request('/v1/responses', { ...body, stream: true });
  const events = (await sse.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  assert.equal(events[0].type, 'response.created');
  assert.deepEqual(events.filter(e => e.type === 'response.output_item.done').map(e => e.output_index), [0, 1, 2]);
  assert.equal(events.at(-1).type, 'response.completed');
  assert.ok(events.every((e, i) => e.sequence_number === i));
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.cached_tokens, 130);
  for (const extra of [{ store: true }, { tools: [{ type: 'web_search' }] }, { input: [input[2]] }, { conversation: 'session' }]) {
    const bad = await request('/v1/responses', { ...body, ...extra });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'unsupported_responses_request');
  }
  assert.equal(requests.length, 2);
});

test('protocol settings, type and priority persist and isolate cross-family failures', async t => {
  const { app, request } = await gateway(t, (_, res) => res.end('{}'));
  const conf = extra => request('/admin/channel', { action: 'configure', key: 'b/model', ...extra });
  assert.equal((await conf({ priority: 101 })).status, 400);
  assert.equal((await conf({ group: 'other' })).status, 400);
  assert.equal((await conf({ priority: 80, protocol: 'chat' })).status, 200);
  assert.equal((await request('/admin/reload', {})).status, 200);
  const router = app.router;
  assert.equal(router.candidates('agent', 'chat')[0].provider, 'b');
  assert.equal(router.candidates('agent', 'responses').length, 1);
  assert.equal((await request('/admin/channel', { action: 'availability', key: 'b/model', kind: 'responses' })).status, 400);
  router.failure('a/model', 'busy', 'chat_stream');
  assert.equal(router.snapshot('chat')[0].targets[0].ready, false);
  assert.equal(router.snapshot('responses')[0].targets[0].ready, true);
  assert.equal((await conf({ type: 'images' })).status, 200);
  assert.equal(router.candidates('agent', 'chat').length, 1);
  assert.equal(router.candidates('agent', 'images').length, 1);
});

test('catalog accepts multiple formats, keeps original IDs and syncs one chosen provider', async t => {
  const { app, request, requests } = await gateway(t, ({ url, body }, res) => {
    if (url === '/a/models') return res.end(JSON.stringify({ models: [{ name: 'Acme-1' }, 'acme-2', 'acme-2', 'bad\nid'] }));
    if (url === '/b/models') return res.end(JSON.stringify(['acme-1', 'namespace/acme-1']));
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' } }] }));
  }, { models: {}, auto_discover: false });
  await request('/admin/discover', { provider: 'b' });
  assert.deepEqual(requests.map(r => r.url), ['/b/models']);
  await request('/admin/discover', { provider: 'a' });
  assert.equal(app.router.groups.size, 3);
  const id = app.router.resolve('ACME-1');
  assert.equal(app.router.groups.get(id).length, 2);
  assert.equal((await request('/admin/channel', { key: 'b/namespace/acme-1', action: 'configure', group: id, priority: 9 })).status, 200);
  await request('/admin/reload', {});
  assert.equal(app.router.groups.get(id).length, 3);
  assert.equal((await request('/v1/chat/completions', { ...hello, model: id })).status, 200);
  assert.equal(requests.at(-1).body.model, 'namespace/acme-1');
  assert.equal((await request('/admin/discover', { provider: 'missing' })).status, 400);
});

test('empty SSE or prelude-only error falls back, counts one logical request and records safe trace', async t => {
  let mode = 'empty';
  const { request, store, requests, app } = await gateway(t, ({ url }, res) => {
    if (url.startsWith('/b/')) return bridgeStream(res, [{ choices: [{ delta: { content: 'ok' } }] }]);
    bridgeStream(res, mode === 'empty' ? [{ choices: [] }, { choices: [{ delta: { role: 'assistant' } }] }] :
      [{ type: 'response.output_item.added', item: { type: 'message' } }, { type: 'error', error: { code: 'server_error', message: 'secret-body' } }]);
  }, { models: { agent: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  const k = store.createKey('editor');
  for (mode of ['empty', 'error']) {
    app.router.recovered(app.router.targets.get('a/model'), 'chat');
    const res = await request('/v1/chat/completions', { ...hello, stream: true }, k.key);
    assert.equal(res.headers.get('x-llmux-provider'), 'b');
    assert.match(await res.text(), /"ok"/);
    const id = res.headers.get('x-request-id');
    const logs = await (await request('/admin/stats?logs=1&result=multiple&q=' + id)).json();
    assert.equal(logs.recent.count, 1);
    const row = logs.recent.rows[0];
    assert.deepEqual(row.trace.map(a => a.provider), ['a', 'b']);
    assert.ok(row.trace[0].reason);
    assert.equal(row.key_name, 'editor');
    assert.doesNotMatch(JSON.stringify(logs), /secret-body|authorization|messages/);
  }
  assert.equal(requests.length, 4);
  assert.equal(store.today(k.id).requests, 2);
  assert.equal((await request('/admin/stats?logs=1&result=xyz')).status, 400);
});

test('concurrency and sliding RPM are per key, count pending work once and release on completion', async t => {
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const { request, store } = await gateway(t, (_, res) => {
    release = () => res.end('{"model":"model","usage":{"total_tokens":1}}');
    started();
  });
  const key = store.createKey('agent', { rpm: 1, concurrent: 1 });
  const first = request('/v1/chat/completions', hello, key.key);
  await waiting;
  assert.equal(store.listKeys()[0].active, 1);
  assert.equal((await (await request('/v1/chat/completions', hello, key.key)).json()).error.code, 'concurrency_limit');
  release();
  assert.equal((await first).status, 200);
  assert.equal(store.listKeys()[0].active, 0);
  assert.equal((await (await request('/v1/chat/completions', hello, key.key)).json()).error.code, 'rate_limit_exceeded');
  assert.equal(store.today(key.id).requests, 1);
  const future = store.reserve(key.id, Date.now() + 61000);
  assert.ok(future.release);
  future.release();
  future.release();
  assert.equal(store.listKeys()[0].active, 0);
  const rejected = await (await request('/admin/stats?logs=1&result=local&q=agent')).json();
  assert.equal(rejected.recent.count, 2);
});

test('upstream context and tool errors can fall back without pausing verified endpoints or leaking content', async t => {
  let mode = 'context length exceeded';
  const { app, request, requests } = await gateway(t, ({ url }, res) => {
    if (url.startsWith('/b/')) return res.end('{"model":"model","choices":[{"message":{"content":"yes"}}]}');
    res.writeHead(400);
    res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: mode + ' private-content' } }));
  }, { require_coding: true, monitor_verified: true, models: { agent: { strategy: 'ordered', targets: ['a/model', 'b/model'] } } });
  for (const target of app.router.targets.values()) app.router.coding.save(target, 'chat', { status: 'passed' });
  assert.equal((await request('/v1/chat/completions', hello)).headers.get('x-llmux-provider'), 'b');
  mode = 'missing tool_call_id';
  const invalid = await request('/v1/chat/completions', hello);
  assert.equal(invalid.status, 400);
  const err = await invalid.json();
  assert.equal(err.error.code, 'invalid_tool_history');
  assert.doesNotMatch(err.error.message, /private-content/);
  assert.equal(requests.length, 3);
  assert.equal(app.router.candidates('agent', 'chat').length, 2);
});


const toolProfile = { action: 'save', name: 'tools/dev', base: 'agent', prompt: 'Check the project first.', force: true };
const fileTool = { name: 'read_file', parameters: { type: 'object', required: ['path'],
  properties: { path: { type: 'string' } }, additionalProperties: false } };
const callText = (llmux_tool, args) => JSON.stringify({ llmux_tool, arguments: args });
function textOnly(item, res, text) {
  assert.equal(item.body.tools, undefined);
  assert.equal(item.body.tool_choice, undefined);
  assert.equal(item.body.model, 'model');
  if (item.body.input) return bridgeStream(res, [successEvent([reply(text)])]);
  res.end(JSON.stringify({ model: item.body.model, choices: [{ message: { content: text } }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
}

for (const family of ['chat', 'responses']) {
  test('text-only ' + family + ' gateway passes isolated coding checks, returns function calls and accepts tool results', async t => {
    const { app, store, request, requests } = await gateway(t, (item, res) => {
      const input = item.body.messages ?? item.body.input;
      assert.match(input[0].content, /Check the project first/);
      const testCase = input[1].content.match(/ACTIVE_SYMBOL=(\w+) OFFSET=(\d+)/);
      let text;
      if (testCase) {
        const [, symbol, offset] = testCase;
        assert.ok(input[1].content.length > 25000);
        const match = input.at(-1).content.match(/\+ (\d+)/);
        text = match ? String(offset % 7 * 3 + Number(match[1])) : callText('read_symbol', { symbol });
      } else {
        assert.match(input[0].content, /read_file/);
        text = input.at(-1).content.includes('my project') ? 'done' : callText('read_file', { path: 'package.json' });
      }
      textOnly(item, res, text);
    }, { require_coding: true });
    const create = (override, token) => request('/admin/tool-groups', { ...toolProfile, ...override }, token);
    assert.equal((await create({}, store.createKey('client').key)).status, 401);
    assert.equal((await create({ name: 'agent' })).status, 400);
    assert.equal((await create({ client: [fileTool, fileTool] })).status, 400);
    assert.equal((await create({ server: ['other'] })).status, 400);
    assert.equal((await create({})).status, 200);
    const model = toolProfile.name;
    const target = () => app.router.groups.get(model)[0];
    const visible = () => app.router.clientModels('chat').includes(model);
    assert.equal(visible(), false);
    const result = await app.router.coding.run(target(), family);
    assert.equal(result.status, 'passed', JSON.stringify(result));
    assert.equal(requests.length, 2);
    assert.equal(visible(), true);
    assert.equal(app.router.clientModels('chat').includes('agent'), false);
    assert.equal(app.router.clientModels('embeddings').includes(model), false);
    assert.equal(app.router.snapshot(family).find(m => m.model === model).targets[0].latency.business, null);
    await request('/admin/reload', {});
    assert.equal(visible(), true);
    const chat = { ...hello, model, tools: [{ type: 'function', function: fileTool }] };
    const post = data => request('/v1/chat/completions', { ...chat, ...data });
    const first = await post({});
    assert.equal(first.status, 200);
    if (family === 'responses') assert.equal(first.headers.get('x-llmux-upstream-api'), 'responses');
    const { message, finish_reason } = (await first.json()).choices[0];
    assert.equal(finish_reason, 'tool_calls');
    const fn = message.tool_calls[0];
    assert.equal(fn.function.name, 'read_file');
    assert.deepEqual(JSON.parse(fn.function.arguments), { path: 'package.json' });
    const second = await post({ messages: [...chat.messages, message, { role: 'tool', tool_call_id: fn.id, content: 'my project' }] });
    assert.equal((await second.json()).choices[0].message.content, 'done');
    assert.match(await (await post({ stream: true })).text(), /"tool_calls".*read_file/);
    const orphan = await post({ messages: [...chat.messages, { role: 'tool', tool_call_id: 'missing', content: 'bad' }] });
    assert.equal(orphan.status, 400);
    assert.equal(requests.length, 5);
    if (family === 'responses') {
      const send = overrides => request('/v1/responses', { input: 'hi', model, tools: [{ type: 'function', ...fileTool }], ...overrides });
      const call = (await (await send({})).json()).output[0];
      assert.equal(call.type, 'function_call');
      const follow = await send({ input: [...hello.messages, call, { type: 'function_call_output', call_id: call.call_id, output: 'my project' }] });
      assert.equal((await follow.json()).output[0].content[0].text, 'done');
      const stream = await (await send({ stream: true })).text();
      for (const kind of ['response.function_call_arguments.delta', 'response.output_item.done', 'response.completed']) assert.ok(stream.includes(kind));
      assert.equal((await send({ previous_response_id: 'prior' })).status, 400);
    }
    await request('/admin/channel', { action: 'disable', key: 'a/model' });
    assert.equal(visible(), false);
    await request('/admin/channel', { action: 'enable', key: 'a/model' });
    assert.equal(visible(), true);
    assert.equal((await create({ prompt: 'Changed' })).status, 200);
    assert.equal(visible(), false);
    assert.equal(app.router.coding.snapshot(target(), family).first_check, false);
    assert.equal(app.router.coding.book(target(), family, true), true);
    assert.ok(app.router.coding.snapshot(target(), family).next_quality_at >= morning(Date.now(), 1));
    assert.equal((await create({ action: 'delete' })).status, 200);
    assert.equal(app.router.has(model), false);
    assert.equal(app.router.has('agent'), true);
  });
}

test('enabled server functions run once, merge usage and honor client tool_choice', async t => {
  const { app, request, store, requests } = await gateway(t, (item, res) => {
    const input = item.body.messages;
    const turn = input.at(-1).content;
    if (turn.includes('function_call_output')) {
      assert.equal(JSON.parse(turn).output, 42);
      return textOnly(item, res, '42');
    }
    if (input[0].content.includes('No functions')) return textOnly(item, res, 'plain');
    textOnly(item, res, callText('llmux_calculate', { a: 6, b: 7, op: '*' }));
  });
  const model = toolProfile.name;
  await request('/admin/tool-groups', { ...toolProfile, server: ['llmux_calculate'] });
  const first = app.router.groups.get(model)[0];
  app.router.coding.save(first, 'chat', { status: 'passed' });
  const send = opts => request('/v1/chat/completions', { ...hello, model, ...opts });
  const response = await send({});
  assert.equal(response.headers.get('x-llmux-attempts'), '2');
  const data = await response.json();
  assert.equal(data.choices[0].message.content, '42');
  assert.equal(data.usage.total_tokens, 12);
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.total_tokens, 12);
  assert.equal((await (await send({ tool_choice: 'none' })).json()).choices[0].message.content, 'plain');
  assert.equal((await send({ tools: [{ type: 'function', function: { name: 'llmux_calculate' } }] })).status, 400);
  assert.equal(requests.length, 3);
});

test('bad tool outputs fail over before delivery and unconfigured or invalid calls never reach clients', async t => {
  let bad = false;
  const { app, request, requests } = await gateway(t, (item, res) => {
    const value = item.url.startsWith('/a/') ? callText('read_file', { path: 7 }) :
      bad ? callText('unknown', { value: 'private' }) : callText('read_file', { path: 'README.md' });
    textOnly(item, res, value);
  });
  const model = toolProfile.name;
  await request('/admin/tool-groups', { ...toolProfile, client: [fileTool] });
  for (const t of app.router.groups.get(model)) app.router.coding.save(t, 'chat', { status: 'passed' });
  const send = () => request('/v1/chat/completions', { ...hello, model });
  const first = await send();
  assert.equal(first.headers.get('x-llmux-attempts'), '2');
  assert.match(await first.text(), /README\.md/);
  bad = true;
  const second = await send();
  assert.equal(second.status, 502);
  const text = await second.text();
  assert.match(text, /工具参数|未提供的工具/);
  assert.doesNotMatch(text, /private|unknown/);
  assert.equal(requests.length, 4);
});


test('only admins can add, rotate and remove panel gateways, including after failed discovery', async t => {
  const { app, store, request, requests } = await gateway(t, (_, res) => res.end('{"data":[{"id":"manual"}]}'));
  const client = store.createKey('user').key;
  const calls = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!String(url).startsWith('https://gateway.example/')) return original(url, init);
    calls.push({ url, auth: init.headers.get('authorization'), method: init.method, redirect: init.redirect });
    if (init.headers.get('authorization') === 'Bearer incorrect') return new Response('incorrect', { status: 401 });
    return Response.json({ data: [{ id: 'plain' }, { id: 'plain' }, { id: 'provider/coder' }] });
  });
  const add = { name: '网关-1', action: 'create', base_url: 'https://gateway.example/v1/', key: 'incorrect' };
  const submit = (override, key) => request('/admin/providers', { ...add, ...override }, key);
  assert.equal((await submit({}, client)).status, 401);
  for (const base_url of ['http://gateway.example', 'https://localhost', 'https://127.0.0.1',
    'https://[::1]', 'https://user@gateway.example', 'https://gateway.example/v1/models', 'https://gateway.example/?token=x']) {
    assert.equal((await submit({ base_url })).status, 400);
  }
  for (const override of [{ name: '__proto__' }, { name: 'a' }, { name: 'a', action: 'delete' }, { key: '' }]) {
    assert.equal((await submit(override)).status, 400);
  }
  assert.equal(calls.length, 0);
  const added = await (await submit({})).json();
  assert.equal(added.saved, true);
  assert.equal(added.provider.error, 'HTTP 401');
  assert.equal(added.provider.panel_managed, true);
  assert.ok(!JSON.stringify(added).includes('incorrect'));
  assert.equal((await submit({})).status, 400);
  const edit = { action: 'update', base_url: 'https://gateway.example/new' };
  assert.equal((await submit({ ...edit, key: undefined })).status, 400);
  const updated = await (await submit({ ...edit, key: 'replacement' })).json();
  assert.equal(updated.provider.count, 2);
  assert.equal(updated.provider.error, null);
  assert.deepEqual(calls, [
    { url: 'https://gateway.example/v1/models', auth: 'Bearer incorrect', method: 'GET', redirect: 'error' },
    { url: 'https://gateway.example/new/models', auth: 'Bearer replacement', method: 'GET', redirect: 'error' },
  ]);
  assert.equal(requests.length, 0);
  assert.equal((await request('/admin/reload', {})).status, 200);
  assert.equal(app.router.groups.get('plain')[0].provider, add.name);
  assert.doesNotMatch(await (await request('/admin/models')).text(), /incorrect|replacement/);
  const vault = path.join(path.dirname(app.getConfig().db), 'upstream-keys.json');
  assert.doesNotMatch(fs.readFileSync(vault, 'utf8'), /incorrect/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(vault).mode & 0o777, 0o600);
  assert.equal(requests.length, 0);
  await request('/admin/discover', {});
  assert.equal(requests.length, 2);
  assert.equal((await submit({ action: 'delete' })).status, 200);
  assert.equal(app.router.has('plain'), false);
  assert.equal(app.router.has('agent'), true);
  assert.doesNotMatch(fs.readFileSync(vault, 'utf8'), /replacement|gateway\.example/);
});

test('user waiting time includes failover, ignores stream roles and survives a reload', async t => {
  let complete;
  const { app, store, request, requests } = await gateway(t, (item, res) => {
    if (item.url.startsWith('/a/')) return setTimeout(() => res.writeHead(503).end(), 65);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': heartbeat\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      complete = () => res.end('data: [DONE]\n\n');
    }, 60);
  });
  const client = store.createKey('client');
  const response = await request('/v1/chat/completions', { ...hello, stream: true }, client.key);
  const reader = response.body.getReader();
  let output = '';
  while (!output.includes('"hi"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    output += Buffer.from(chunk.value).toString();
  }
  const metrics = () => app.router.snapshot('chat_stream')[0].targets[1].latency;
  const live = metrics();
  complete();
  while (!(await reader.read()).done) { /* drain */ }
  assert.equal(live.active, 1);
  assert.equal(live.business.source, 'live');
  assert.ok(live.business.first_ms >= 105);
  const sample = metrics().business;
  assert.equal(metrics().active, 0);
  assert.equal(sample.wait_ms, live.business.first_ms);
  assert.ok(sample.wait_ms > sample.ms + 40);
  assert.ok(sample.total_ms >= sample.wait_ms);
  const stats = store.stats({ from: 0, to: Date.now() + 1, keyId: client.id });
  assert.equal(stats.totals.avg_wait_ms, sample.wait_ms);
  assert.equal(stats.recent.rows[0].wait_ms, sample.wait_ms);
  assert.equal(stats.recent.rows[0].attempts, 2);
  assert.equal((await request('/admin/reload', {})).status, 200);
  assert.deepEqual(metrics().business, sample);
  assert.equal(app.router.snapshot('responses_stream')[0].targets[1].latency.business, null);
  assert.equal(requests.length, 2);
});

test('role and DONE without output never manufacture a first-output measurement', async t => {
  const { app, request, store } = await gateway(t, (_, res) => bridgeStream(res, [{ choices: [{ delta: { role: 'assistant' } }] }]));
  await (await request('/v1/chat/completions', { ...hello, stream: true })).text();
  assert.equal(app.router.snapshot('chat_stream')[0].targets[0].latency.business, null);
  assert.equal(store.stats({ from: 0, to: Date.now() + 1 }).totals.measured, 0);
  await request('/admin/reload', {});
  assert.equal(app.router.snapshot('chat_stream')[0].targets[0].latency.business, null);
});


function interceptConnections(t, fail) {
  const original = globalThis.fetch;
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname;
    if (/^\/[ab]\/responses$/.test(path)) {
      seen.push(path);
      const cause = fail(path, seen.length);
      if (cause) throw new TypeError('fetch failed', { cause });
    }
    return original(url, init);
  });
  return seen;
}

test('Chat switches immediately, then reconnects the last route once before sending the prompt', async t => {
  const { app, request, requests } = await gateway(t, (_, res) => bridgeStream(res, [successEvent([reply('ok')])]),
    { require_coding: true });
  for (const target of app.router.targets.values()) app.router.coding.save(target, 'responses', { status: 'passed' });
  const seen = interceptConnections(t, (_, n) => n < 3 && { code: 'UND_ERR_CONNECT_TIMEOUT' });
  const response = await request('/v1/chat/completions', { ...hello, stream: true });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"content":"ok"/);
  assert.equal(response.headers.get('x-llmux-attempts'), '3');
  assert.deepEqual(seen, ['/a/responses', '/b/responses', '/b/responses']);
  assert.equal(requests.length, 1);
});

test('a read timeout cannot replay the last POST', async t => {
  const { app, request } = await gateway(t, () => assert.fail(), { require_coding: true });
  app.router.coding.save(app.router.targets.get('a/model'), 'responses', { status: 'passed' });
  const seen = interceptConnections(t, () => ({ code: 'ETIMEDOUT', syscall: 'read' }));
  const response = await request('/v1/chat/completions', hello);
  assert.equal(response.status, 502);
  assert.match((await response.json()).error.message, /等待上游响应超时/);
  assert.equal(seen.length, 1);
});

test('an unsent recovery probe waits for a new matching catalog, then requires real output before Chat returns', async t => {
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.url.endsWith('/models')) return res.end('{"data":[{"id":"model"}]}');
    mockProbe(item, res);
  }, { monitor_verified: true, require_coding: true, auto_discover: true });
  await app.ready;
  const key = 'a/model';
  const target = app.router.targets.get(key);
  const checked = Date.now();
  app.router.coding.save(target, 'responses', { status: 'passed', attempted_at: checked });
  app.router.coding.save(app.router.targets.get('b/model'), 'responses', { error: 'HTTP 403' });
  const seen = interceptConnections(t, (_, n) => n <= 3 && { code: 'ETIMEDOUT', syscall: 'connect' });
  const send = () => request('/v1/chat/completions', hello);
  assert.equal((await send()).status, 502);
  await waitForChecks(app);
  assert.equal(seen.length, 3);
  const state = () => app.router.coding.snapshot(target, 'responses');
  assert.equal(state().awaiting_catalog, true);
  assert.equal(app.router.snapshot('chat')[0].targets[0].paused_responses.incident, '连接超时');
  const unavailable = await send();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('x-should-retry'), 'false');
  const { error } = await unavailable.json();
  assert.match(error.message, /同步恢复后.*连接超时/);
  assert.doesNotMatch(error.message, /403/);
  const source = app.router.sources.get('a');
  const ts = state().availability.checked_at;
  source.catalog = { ts, models: ['model'] };
  await app.router.coding.sample();
  source.catalog = { ts: ts + 1, models: ['other'] };
  await app.router.coding.sample();
  source.catalog = { ts: ts + 2, models: ['model'] };
  source.error = 'HTTP 403';
  await app.router.coding.sample();
  assert.equal(seen.length, 3);
  assert.equal(app.router.clientModels('chat').includes('agent'), false);
  await new Promise(resolve => setTimeout(resolve, 5));
  app.reload();
  await app.ready;
  assert.equal(state().awaiting_catalog, true);
  assert.equal(state().paused, true);
  await Promise.all([app.router.coding.sample(), app.router.coding.sample()]);
  assert.equal(seen.length, 4);
  assert.equal(requests.filter(r => r.url.endsWith('/responses')).length, 1);
  assert.equal(state().paused, false);
  assert.equal(state().attempted_at, checked);
  assert.equal(state().availability.status, 'passed');
  for (const kind of ['chat', 'responses']) assert.ok(app.router.clientModels(kind).includes('agent'));
});

test('a failed reconnect cannot trigger a loop and a manual test never schedules early follow-ups', async t => {
  const { app, request } = await gateway(t, (_, res) => res.end('{"data":[{"id":"model"}]}'),
    { monitor_verified: true, require_coding: true, auto_discover: true });
  await app.ready;
  const { router } = app;
  const target = router.targets.get('a/model');
  router.coding.save(target, 'responses', { status: 'passed' });
  const seen = interceptConnections(t, () => ({ code: 'UND_ERR_CONNECT_TIMEOUT' }));
  router.coding.suspect(target, 'responses', '连接超时');
  await waitForChecks(app);
  const state = () => router.coding.snapshot(target, 'responses');
  const sync = async () => {
    router.sources.get('a').catalog.ts = Date.now() + 10;
    await router.coding.sample();
  };
  router.coding.setSampling(target, 'responses', false);
  await sync();
  assert.equal(seen.length, 1);
  router.coding.setSampling(target, 'responses', true);
  await sync();
  await sync();
  assert.equal(seen.length, 2);
  assert.equal(state().awaiting_catalog, false);
  assert.equal(state().next_probe_at, state().availability.checked_at + 5 * 3600000);
  const response = await request('/v1/chat/completions', hello);
  assert.match((await response.json()).error.message, /计划于 .*复测可用性.*连接超时/);
  await router.coding.probe(target, 'responses');
  await sync();
  assert.equal(state().awaiting_catalog, false);
  assert.equal(seen.length, 3);
});

function streamObjects(raw) {
  assert.ok(raw.endsWith('data: [DONE]\n\n'));
  return raw.split('\n').filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6)));
}

test('strict model list, local errors, key limits and route health agree before and after verification', async t => {
  const { app, request, store, requests } = await gateway(t, (_, res) =>
    bridgeStream(res, [successEvent([reply('你好')])]), { require_coding: true });
  const { router } = app;
  const target = router.targets.get('a/model');
  const key = store.createKey('testing', { requests: 1 });
  const list = async (kind = '') => (await (await request('/v1/models' + kind, undefined, key.key)).json()).data.map(m => m.id);
  const send = () => request('/v1/chat/completions', hello, key.key);
  router.coding.save(target, 'responses', { error: 'HTTP 503' });
  router.coding.save(router.targets.get('b/model'), 'responses', { error: 'HTTP 403' });
  assert.deepEqual(await list(), []);
  for (let i = 0; i < 3; i++) {
    const rejected = await send();
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get('x-llmux-attempts'), '0');
    assert.equal(rejected.headers.get('x-should-retry'), 'false');
    const { error } = await rejected.json();
    assert.equal(error.code, 'no_eligible_channel');
    assert.match(error.message, /HTTP 503.*HTTP 403/);
  }
  assert.equal(requests.length, 0);
  assert.equal(store.today(key.id).requests, 0);
  router.coding.save(target, 'responses', { status: 'passed', paused: true });
  assert.deepEqual(await list(), []);
  router.coding.save(target, 'responses', { status: 'passed' });
  assert.deepEqual(await list(), ['agent']);
  assert.deepEqual(await list('?kind=chat'), ['agent']);
  assert.deepEqual(await list('?kind=responses'), ['agent']);
  assert.equal(router.snapshot('chat')[0].targets[0].via_responses, true);
  const res = await send();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, '你好');
  assert.equal(store.today(key.id).requests, 1);
  assert.equal((await send()).status, 429);
  assert.equal(requests.length, 1);
  const totals = store.stats({ from: 0, to: Date.now() + 1 }).totals;
  assert.equal(totals.errors, 4);
  assert.equal(totals.local, 4);
  assert.equal(store.today(key.id).requests, 1);
  router.blockMismatch(target);
  assert.deepEqual(await list(), []);
});

for (const stream of [true, false]) {
  test('Chat client can use a verified Responses route with long history, tools and usage, stream=' + stream, async t => {
    const fn = { type: 'function_call', call_id: 'call_x', name: 'find', arguments: '{"path":"a"}' };
    const second = { ...fn, call_id: 'call_y', arguments: '{"path":"b"}' };
    const { app, request, requests, store } = await gateway(t, (_, res) => bridgeStream(res, [
      { type: 'response.created', response: { model: 'model' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '你' },
      { type: 'response.output_text.done', output_index: 0, text: '你好' },
      { type: 'response.output_item.added', output_index: 1, item: { ...fn, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"a"}' },
      { type: 'response.function_call_arguments.done', output_index: 1, arguments: fn.arguments },
      { type: 'response.output_item.done', output_index: 1, item: fn },
      successEvent([reply('你好'), fn, second]),
    ]), { require_coding: true });
    const { router } = app;
    const target = router.targets.get('a/model');
    router.coding.save(target, 'responses', { status: 'passed' });
    const history = [
      { role: 'system', content: 'context\n'.repeat(40000) }, { role: 'user', content: 'read' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'prior', type: 'function', function: { name: 'find', arguments: '{"path":"c"}' } },
      ] },
      { role: 'tool', tool_call_id: 'prior', content: 'file text' }, ...hello.messages,
    ];
    const params = { type: 'object', properties: { path: { type: 'string' } } };
    const res = await request('/v1/chat/completions', {
      model: 'agent', stream, messages: history, max_tokens: 500, reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'find', parameters: params } }],
      tool_choice: { type: 'function', function: { name: 'find' } }, parallel_tool_calls: true,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-llmux-upstream-api'), 'responses');
    assert.equal(res.headers.get('x-llmux-attempts'), '1');
    const [{ url, body }] = requests;
    assert.equal(url, '/a/responses');
    assert.equal(body.model, 'model');
    assert.equal(body.max_output_tokens, 500);
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(body.parallel_tool_calls, true);
    assert.deepEqual(body.reasoning, { effort: 'high' });
    assert.deepEqual(body.tools, [{ type: 'function', name: 'find', parameters: params, strict: false }]);
    assert.deepEqual(body.tool_choice, { type: 'function', name: 'find' });
    assert.deepEqual(body.input, [history[0], history[1],
      { type: 'function_call', name: 'find', call_id: 'prior', arguments: '{"path":"c"}' },
      { type: 'function_call_output', call_id: 'prior', output: 'file text' }, history[4]]);
    if (stream) {
      const objects = streamObjects(await res.text());
      const deltas = objects.flatMap(o => o.choices.map(c => c.delta));
      assert.equal(deltas[0].role, 'assistant');
      assert.equal(deltas.map(d => d.content).join(''), '你好');
      const tools = deltas.flatMap(d => d.tool_calls ?? []);
      assert.deepEqual(tools.flatMap(c => c.id ?? []), ['call_x', 'call_y']);
      assert.equal(tools.filter(c => c.index === 0).map(c => c.function.arguments).join(''), fn.arguments);
      assert.equal(objects.at(-2).choices[0].finish_reason, 'tool_calls');
      assert.equal(objects.at(-1).usage.total_tokens, 59);
    } else {
      const data = await res.json();
      assert.equal(data.object, 'chat.completion');
      const { message, finish_reason } = data.choices[0];
      assert.equal(message.content, '你好');
      assert.equal(finish_reason, 'tool_calls');
      assert.equal(message.tool_calls.length, 2);
      assert.equal(message.tool_calls[1].function.arguments, second.arguments);
      assert.equal(data.usage.prompt_tokens, 50);
    }
    const log = store.db.prepare('SELECT * FROM requests').all();
    assert.equal(log.length, 1);
    assert.equal(log[0].endpoint, '/v1/chat/completions');
    assert.equal(log[0].cached_tokens, 10);
    assert.equal(log[0].total_tokens, 59);
    assert.equal(router.coding.get(target, 'chat'), undefined);
    assert.equal(router.eligible(target, 'chat'), false);
  });
}

test('verified native Chat goes first, then Responses on failure, with no extra stream usage when disabled', async t => {
  const { app, request, store, requests } = await gateway(t, (item, res) => {
    if (item.url.endsWith('/chat/completions')) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(successEvent([reply('OK')]).response));
  }, { require_coding: true });
  const { router } = app;
  router.coding.save(router.targets.get('a/model'), 'chat', { status: 'passed' });
  router.coding.save(router.targets.get('b/model'), 'responses', { status: 'passed' });
  const res = await request('/v1/chat/completions', { ...hello, stream: true, stream_options: { include_usage: false } });
  assert.equal(res.headers.get('x-llmux-attempts'), '2');
  const chunks = streamObjects(await res.text());
  assert.equal(chunks[0].choices[0].delta.content, 'OK');
  assert.ok(chunks.every(x => !x.usage));
  assert.deepEqual(requests.map(r => r.url), ['/a/chat/completions', '/b/responses']);
  assert.equal(store.db.prepare('SELECT total_tokens FROM requests').get().total_tokens, 59);
});

test('bridged streams fail over before content, quarantine substitutions, and never replay partial output', async t => {
  let mode = 'wrong';
  const { app, request, requests } = await gateway(t, (item, res) => {
    if (item.url.startsWith('/a/')) return bridgeStream(res, [successEvent([reply('private')], 'different')]);
    if (mode === 'partial') return bridgeStream(res, [{ type: 'response.output_text.delta', delta: 'partial' }]);
    if (mode === 'input') return bridgeStream(res, [{ type: 'response.failed',
      response: { error: { code: 'unsupported_parameter', message: 'private' } } }]);
    bridgeStream(res, [successEvent([reply('right')])]);
  }, { require_coding: true });
  const { router } = app;
  for (const name of ['a/model', 'b/model']) router.coding.save(router.targets.get(name), 'responses', { status: 'passed' });
  const send = () => request('/v1/chat/completions', { ...hello, stream: true });
  const initial = await send();
  assert.equal(initial.headers.get('x-llmux-attempts'), '2');
  const body = await initial.text();
  assert.doesNotMatch(body, /private/);
  assert.match(body, /right/);
  assert.equal(router.quality(router.targets.get('a/model')).status, 'blocked');
  mode = 'input';
  const invalid = await send();
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(await invalid.text(), /private/);
  mode = 'partial';
  const partial = await (await send()).text();
  assert.match(partial, /partial/);
  assert.match(partial, /stream_interrupted/);
  assert.doesNotMatch(partial, /\[DONE\]/);
  assert.equal(requests.length, 4);
});

test('the API listener explains the base path, normalizes public paths and never accepts an admin key or serves the panel', async t => {
  const { app, store, requests } = await gateway(t, (_, res) => res.end('{"model":"model","id":"test"}'));
  const base = await local(t, http.createServer(app.apiHandler));
  const call = (path, key) => fetch(base + path, { headers: { authorization: 'Bearer ' + key } });
  for (const path of ['/admin/models', '/health', '/ui/app.js']) assert.equal((await call(path, 'demo')).status, 404);
  for (const path of ['/', '/v1', '/v1/']) {
    const help = await (await call(path, 'demo')).json();
    assert.equal(help.base_path, '/v1');
    assert.match(help.message, /POST \/v1\/responses/);
  }
  const key = store.createKey('client').key;
  for (const path of ['/v1/models', '/models', '/v1/v1/models/']) {
    assert.equal((await call(path, 'demo')).status, 401);
    assert.equal((await call(path, key)).status, 200);
  }
  for (const path of ['/responses', '/v1/v1/responses/', '/v1/responses']) {
    const res = await fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: 'agent', input: 'test' }) });
    assert.equal(res.status, 200);
    await res.text();
  }
  assert.equal(requests.length, 3);
  for (const request of requests) assert.match(request.url, /^\/[ab]\/responses$/);
});
