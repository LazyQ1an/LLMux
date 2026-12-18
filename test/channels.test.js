import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { listen as listenLocal } from './support/loopback.js';
import { normalizeConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { Router } from '../src/router.js';
import { createApp } from '../src/server.js';

function answer(question = '') {
  const nums = question.match(/\d+/g) ?? [];
  if (question.startsWith('Compute')) return String(nums[0] * nums[1] - 7);
  if (question.startsWith('Reverse')) return [...nums[0]].reverse().join('');
  if (question.startsWith('Rows')) return 'CAB';
  return 'mock response';
}

async function setup(t, overrides = {}) {
  const listen = async server => {
    const origin = await listenLocal(server);
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return origin;
  };
  const a = { models: ['alpha', 'alpha', 'alpha-mini', 'same'] };
  const b = { models: ['vendor/alpha', 'alpha-lite', 'same'] };
  const calls = [];
  const syncs = [];
  const url = await listen(http.createServer(async (req, res) => {
    const [, id, version, endpoint] = req.url.split('/');
    assert.equal(version, 'v1');
    assert.equal(req.headers.authorization, 'Bearer secret-' + id);
    const source = { a, b }[id];
    if (req.method === 'GET') {
      assert.equal(endpoint, 'models');
      syncs.push(id);
      if (source.down) return res.writeHead(503).end();
      return res.end(JSON.stringify({ data: source.models.map(id => ({ id })) }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ id, endpoint, body });
    if (source.fail) return res.writeHead(500).end('error');
    const content = source.wrong ? '?' : answer(body.messages?.[0]?.content);
    const model = source.reported === null ? undefined : source.reported ?? body.model;
    const result = { model, choices: [{ message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
    if (!body.stream) return res.end(JSON.stringify(result));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (source.split) {
      res.write(': connected\n\ndata: {"mo');
      await new Promise(resolve => setTimeout(resolve, 20));
      return res.end('del":"' + model + '"}\n\ndata: [DONE]\n\n');
    }
    res.end('data: ' + JSON.stringify(result) + '\n\ndata: [DONE]\n\n');
  }));
  const config = normalizeConfig({
    admin_key: 'admin-test', auto_discover: true, timeout_ms: 2000,
    providers: {
      a: { base_url: url + '/a/v1', api_key: 'secret-a' },
      b: { base_url: url + '/b/v1', api_key: 'secret-b', aliases: { 'vendor/alpha': 'alpha' } },
      ignored: { base_url: url + '/ignored/v1', api_key: 'ignore', discover: false },
    },
    ...overrides,
  });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const app = createApp({ config, store });
  const base = await listen(app.server);
  await app.ready;
  const request = (path, data, key = config.admin_key) => fetch(base + path, {
    method: data ? 'POST' : 'GET', body: JSON.stringify(data),
    headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(5000),
  });
  const chat = (props, key) => request('/v1/chat/completions', { model: 'alpha', ...props }, key);
  const channel = async (key, action) => (await request('/admin/channel', { key, action })).json();
  return { a, b, syncs, calls, store, config, router: app.router, request, chat, channel };
}

test('catalogs deduplicate exact IDs, preserve variants, merge explicit aliases and respect manual groups', async t => {
  const { request, syncs, router, calls } = await setup(t, { models: { same: 'a/same' } });
  assert.deepEqual(syncs.sort(), ['a', 'b']);
  const ids = (await (await request('/v1/models')).json()).data.map(m => m.id);
  assert.deepEqual(ids.sort(), ['alpha', 'alpha-lite', 'alpha-mini', 'same']);
  assert.deepEqual(router.candidates('alpha').map(x => x.key), ['a/alpha', 'b/vendor/alpha']);
  assert.equal(router.candidates('same').length, 1);
  const state = await (await request('/admin/models')).json();
  assert.equal(state.providers.a.count, 3);
  assert.ok(!JSON.stringify(state).includes('secret-'));
  assert.equal(calls.length, 0);
});

test('failed discovery preserves the previous catalog across reload, then applies removals on success', async t => {
  const { router, a, store, config, request } = await setup(t);
  a.down = true;
  const result = await (await request('/admin/discover', {})).json();
  assert.equal(result.providers.a.error, 'HTTP 503');
  assert.equal(result.providers.a.tries, 3);
  assert.equal(router.has('alpha-mini'), true);
  assert.equal(new Router(config, store).has('alpha-mini'), true);
  a.down = false;
  a.models = ['new-id'];
  await router.sync();
  assert.equal(router.has('alpha-mini'), false);
  assert.equal(router.has('new-id'), true);
  assert.equal(router.providers().a.error, null);
});

test('background probes respect their interval and coalesce with a pending manual catalog sync', async t => {
  const { router, syncs, calls } = await setup(t, { probe_minutes: 3 });
  assert.equal(router.sources.get('a').next, router.sources.get('a').lastAttempt + 180000);
  await router.sync(true);
  assert.equal(syncs.length, 2);
  router.sources.get('a').next = Date.now() - 1;
  await router.sync(true);
  assert.equal(syncs.length, 3);
  assert.equal(syncs.at(-1), 'a');
  await Promise.all([router.sync(), router.sync()]);
  assert.equal(syncs.length, 5);
  assert.equal(calls.length, 0);
});

test('ordinary requests sample once and prefer the fastest available target per endpoint', async t => {
  const { router, calls, chat, request } = await setup(t);
  await chat();
  await chat();
  assert.deepEqual(calls.map(c => c.id), ['a', 'b']);
  router.state.clear();
  router.success('a/alpha', 'chat', 400);
  router.success('a/alpha', 'chat_stream', 50);
  router.success('b/vendor/alpha', 'chat', 100);
  router.success('b/vendor/alpha', 'chat_stream', 90);
  const res = await chat();
  assert.equal(res.headers.get('x-llmux-target'), 'b/vendor/alpha');
  assert.equal(calls.at(-1).body.model, 'vendor/alpha');
  assert.equal((await chat({ stream: true })).headers.get('x-llmux-provider'), 'a');
  const states = await (await request('/admin/models?kind=chat_stream')).json();
  assert.equal(states.models.find(m => m.model === 'alpha').targets[0].rank, 1);
  assert.equal(calls.length, 4);
  router.failure('b/vendor/alpha', 'busy');
  assert.equal(router.candidates('alpha')[0].provider, 'a');
});

test('strict mode blocks unverified traffic, excludes low scores even on failure, and supports retesting', async t => {
  const { calls, a, b, channel, chat, request, router, store, config } = await setup(t, { require_verified: true });
  assert.equal((await chat()).status, 400);
  assert.equal((await request('/v1/responses', { model: 'alpha' })).status, 400);
  assert.equal(calls.length, 0);
  a.wrong = true;
  assert.equal((await channel('a/alpha', 'check')).status, 'blocked');
  assert.equal((await channel('b/vendor/alpha', 'check')).score, 3);
  assert.equal(calls.length, 6);
  assert.equal(calls.every(c => c.body.messages.length === 1), true);
  assert.equal((await chat()).headers.get('x-llmux-provider'), 'b');
  b.fail = true;
  assert.equal((await chat()).headers.get('x-llmux-attempts'), '1');
  assert.equal(calls.at(-1).id, 'b');
  assert.equal((await request('/admin/channel', { key: 'b/vendor/alpha', action: 'check' })).status, 502);
  assert.equal(router.quality({ provider: 'b', model: 'vendor/alpha' }).status, 'passed');
  assert.equal((await channel('a/alpha', 'enable')).status, 'blocked');
  a.wrong = false;
  await channel('a/alpha', 'disable');
  assert.equal((await channel('a/alpha', 'check')).status, 'passed');
  assert.equal(new Router(config, store).candidates('alpha').length, 1);
  await channel('a/alpha', 'enable');
  assert.equal((await chat()).headers.get('x-llmux-provider'), 'a');
  assert.equal((await request('/v1/embeddings', { model: 'same' })).status, 200);
});

for (const stream of [false, true]) {
  test('model substitution is quarantined and retried before forwarding ' + (stream ? 'SSE' : 'JSON'), async t => {
    const { a, b, config, store, chat, calls } = await setup(t);
    a.reported = 'alpha-mini';
    b.reported = 'alpha-2026-01-01';
    const res = await chat({ stream });
    assert.equal(res.headers.get('x-llmux-attempts'), '2');
    assert.equal(res.headers.get('x-llmux-provider'), 'b');
    assert.doesNotMatch(await res.text(), /alpha-mini/);
    assert.equal(new Router(config, store).candidates('alpha').length, 1);
    await chat({ stream: !stream });
    assert.deepEqual(calls.map(c => c.id), ['a', 'b', 'b']);
  });
}

test('per-key detail isolates identical names, filters every aggregate and paginates without logging content', async t => {
  const { chat, store, request, a } = await setup(t);
  const one = store.createKey('same');
  const two = store.createKey('same');
  const ts = Date.now() - 5000;
  for (let i = 0; i < 20; i++) store.record({ ts: ts + i, key_id: one.id, model: 'old', ok: true, total_tokens: 1 });
  store.record({ ts, key_id: two.id, model: 'other', total_tokens: 999 });
  a.fail = true;
  const res = await chat({ messages: [{ role: 'user', content: 'private question' }] }, one.key);
  assert.equal(res.headers.get('x-llmux-attempts'), '2');
  const path = '/admin/stats?days=7&calendar=1&key_id=' + one.id;
  assert.equal((await request(path, undefined, two.key)).status, 401);
  assert.equal((await request('/admin/channel', { key: 'a/alpha', action: 'disable' }, one.key)).status, 401);
  const stats = await (await request(path)).json();
  assert.equal(stats.totals.requests, 21);
  assert.equal(stats.totals.total_tokens, 28);
  assert.equal(stats.by_key[0].prefix, one.prefix);
  assert.equal(stats.by_provider.reduce((n, p) => n + p.requests, 0), 21);
  assert.equal(stats.by_day.reduce((n, p) => n + p.total_tokens, 0), 28);
  assert.equal(stats.recent.pages, 2);
  assert.equal(stats.recent.rows.length, 20);
  assert.equal(stats.recent.rows[0].attempts, 2);
  assert.equal(stats.recent.rows[0].upstream_model, 'vendor/alpha');
  assert.doesNotMatch(JSON.stringify(stats), /other|private question|mock response/);
  assert.ok(!JSON.stringify(stats).includes(one.key));
  const last = await (await request(path + '&page=2')).json();
  assert.equal(last.recent.rows.length, 1);
  assert.equal(last.recent.rows[0].ts, ts);
  assert.equal((await request(path + '&page=0')).status, 400);
  assert.equal((await request('/admin/stats?key_id=invalid')).status, 400);
});

test('a fragmented SSE model ID after a heartbeat is checked before committing', async t => {
  const { a, chat } = await setup(t);
  a.reported = 'alpha-mini';
  a.split = true;
  const res = await chat({ stream: true });
  assert.equal(res.headers.get('x-llmux-provider'), 'b');
  assert.doesNotMatch(await res.text(), /alpha-mini|connected/);
});

test('a missing name cannot earn a pass, and credential rotation retains only restrictive decisions', async t => {
  const { a, channel, config, store } = await setup(t, { require_verified: true });
  a.reported = null;
  assert.equal((await channel('a/alpha', 'check')).status, 'blocked');
  a.reported = undefined;
  assert.equal((await channel('a/alpha-mini', 'check')).status, 'passed');
  await channel('a/same', 'disable');
  const rotated = structuredClone(config);
  rotated.providers.a.api_key = 'rotated';
  const router = new Router(rotated, store);
  assert.equal(router.quality({ provider: 'a', model: 'alpha' }).status, 'blocked');
  assert.equal(router.quality({ provider: 'a', model: 'alpha-mini' }).status, 'unknown');
  assert.equal(router.quality({ provider: 'a', model: 'same' }).disabled, true);
});

test('priority can be pinned manually and stale samples are replaced by fresh measurements', async t => {
  const { router } = await setup(t, { models: {
    pinned: { strategy: 'ordered', targets: ['a/same', 'b/same'] },
  } });
  router.success('a/same', 'chat', 500);
  router.success('b/same', 'chat', 100);
  router.success('b/same', 'chat', 200);
  assert.equal(router.candidates('same')[0].latency_ms, 130);
  assert.equal(router.candidates('pinned')[0].provider, 'a');
  router.state.get('a/same').samples.chat.at -= 601000;
  assert.equal(router.candidates('same')[0].latency_ms, null);
  router.success('a/same', 'chat', 80);
  assert.equal(router.candidates('same')[0].latency_ms, 80);
});

test('after correcting an embedding mapping, reset clears only the quarantine', async t => {
  const { request, channel, router, a } = await setup(t, { require_verified: true });
  a.reported = 'wrong';
  const embed = () => request('/v1/embeddings', { model: 'alpha-mini' });
  assert.equal((await embed()).status, 502);
  assert.equal((await embed()).status, 400);
  await channel('a/alpha-mini', 'disable');
  a.reported = undefined;
  const reset = await channel('a/alpha-mini', 'reset');
  assert.equal(reset.status, 'unknown');
  assert.equal(reset.disabled, true);
  assert.equal((await embed()).status, 400);
  await channel('a/alpha-mini', 'enable');
  assert.equal((await embed()).status, 200);
  assert.equal(router.candidates('alpha-mini', 'chat').length, 0);
});
