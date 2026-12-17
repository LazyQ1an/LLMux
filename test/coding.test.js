import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createApp } from '../src/server.js';

async function local(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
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
  const later = Date.now() + 7 * 3600000;
  await router.coding.sample(later);
  assert.equal(requests.length, 4);
  await action('sample_on', 'chat');
  await action('sample_on', 'responses');
  bad = true;
  await router.coding.sample(later);
  await router.coding.sample(later + 1000);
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
