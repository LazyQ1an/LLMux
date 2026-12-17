import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createApp } from '../src/server.js';

function startMock(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        calls.push({ url: req.url, headers: req.headers, body });
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, calls, url: `http://127.0.0.1:${port}` });
    });
  });
}

const failingUpstream = (req, res) => {
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'boom' } }));
};

const healthyUpstream = (req, res, body) => {
  if (req.url.endsWith('/embeddings')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ embedding: [0.1] }], usage: { prompt_tokens: 3, total_tokens: 3 } }));
    return;
  }
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"id":"cmpl-1","choices":[{"delta":{"content":"hel"}}]}\n\n');
    res.write('data: {"id":"cmpl-1","choices":[{"delta":{"content":"lo"}}]}\n\n');
    res.write('data: {"id":"cmpl-1","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'cmpl-1',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
};

test('LLMux end-to-end', async (t) => {
  const a = await startMock(failingUpstream);
  const b = await startMock(healthyUpstream);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-test-'));
  const configPath = path.join(dir, 'llmux.config.json');
  const writeConfig = (extraModels = {}) =>
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        db: './data/llmux.db',
        timeout_ms: 5000,
        cooldown_ms: 60000,
        providers: {
          a: { base_url: `${a.url}/v1`, api_key: 'ka' },
          b: { base_url: `${b.url}/v1`, api_key: 'kb' },
        },
        models: { chat: ['a/m1', 'b/m2'], ...extraModels },
      }),
    );
  writeConfig();

  const config = loadConfig(configPath);
  const store = new Store(config.db);
  const app = createApp({ config, configPath, store });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const admin = { authorization: `Bearer ${app.adminKey.key}` };

  let apiKey;
  let keyId;
  let user;

  t.after(async () => {
    await new Promise((r) => app.server.close(r));
    a.server.close();
    b.server.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await t.test('health and auth', async () => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const noKey = await fetch(`${base}/v1/models`);
    assert.equal(noKey.status, 401);
    assert.equal((await noKey.json()).error.code, 'invalid_api_key');

    const wrongAdmin = await fetch(`${base}/admin/keys`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrongAdmin.status, 401);
  });

  await t.test('web UI static assets', async () => {
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /text\/html/);
    const text = await html.text();
    assert.match(text, /LLMux 管理面板/);
    assert.match(text, /\/ui\/app\.js/);

    const js = await fetch(`${base}/ui/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.match(await js.text(), /\/admin\/keys/);

    const css = await fetch(`${base}/ui/style.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    assert.equal((await fetch(`${base}/ui/../src/server.js`)).status, 404);
    assert.equal((await fetch(`${base}/src/server.js`)).status, 404);
    assert.equal((await fetch(`${base}/admin/keys`)).status, 401);
  });

  await t.test('key management', async () => {
    const created = await fetch(`${base}/admin/keys`, {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 't' }),
    });
    assert.equal(created.status, 201);
    const row = await created.json();
    assert.match(row.key, /^llmux-/);
    apiKey = row.key;
    keyId = row.id;

    const listed = await (await fetch(`${base}/admin/keys`, { headers: admin })).json();
    assert.equal(listed.keys.length, 1);
    assert.equal(listed.keys[0].key, undefined);
    assert.equal(listed.keys[0].prefix, apiKey.slice(0, 12));

    const renamed = await fetch(`${base}/admin/keys/${keyId}`, {
      method: 'PATCH',
      headers: { ...admin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 't2' }),
    });
    assert.equal((await renamed.json()).name, 't2');

    user = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
  });

  await t.test('/v1/models lists configured aliases', async () => {
    const res = await fetch(`${base}/v1/models`, { headers: user });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.data.map((m) => m.id), ['chat']);
  });

  await t.test('non-stream request falls back to healthy upstream', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: user,
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-llmux-provider'), 'b');
    assert.equal(res.headers.get('x-llmux-attempts'), '2');
    const body = await res.json();
    assert.equal(body.model, 'm2');
    assert.equal(a.calls.length, 1);
    assert.equal(b.calls.length, 1);
    assert.equal(b.calls[0].body.model, 'm2');
    assert.equal(b.calls[0].headers.authorization, 'Bearer kb');
    assert.equal(a.calls[0].headers.authorization, 'Bearer ka');
  });

  await t.test('failed target enters cooldown and is skipped', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: user,
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi again' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-llmux-attempts'), '1');
    assert.equal(a.calls.length, 1, 'cooled target not retried');

    const models = await (await fetch(`${base}/admin/models`, { headers: admin })).json();
    const targetA = models.models[0].targets.find((x) => x.key === 'a/m1');
    const targetB = models.models[0].targets.find((x) => x.key === 'b/m2');
    assert.equal(targetA.ready, false);
    assert.equal(targetA.last_error, 'upstream HTTP 500');
    assert.equal(targetB.ready, true);
  });

  await t.test('streaming passthrough captures usage', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: user,
      body: JSON.stringify({ model: 'chat', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /"content":"hel"/);
    assert.match(text, /data: \[DONE\]/);
    const lastCall = b.calls.at(-1);
    assert.equal(lastCall.body.stream, true);
    assert.equal(lastCall.body.stream_options.include_usage, true);
  });

  await t.test('embeddings passthrough', async () => {
    const res = await fetch(`${base}/v1/embeddings`, {
      method: 'POST',
      headers: user,
      body: JSON.stringify({ model: 'chat', input: 'hi' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.data, [{ embedding: [0.1] }]);
  });

  await t.test('unknown model returns 404', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: user,
      body: JSON.stringify({ model: 'nope', messages: [] }),
    });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'model_not_found');
  });

  await t.test('usage stats aggregate by model, key and day', async () => {
    const stats = await (await fetch(`${base}/admin/stats?days=1`, { headers: admin })).json();
    assert.equal(stats.totals.requests, 4);
    assert.equal(stats.totals.errors, 0);
    assert.equal(stats.totals.prompt_tokens, 10 + 10 + 9 + 3);
    assert.equal(stats.totals.completion_tokens, 5 + 5 + 4);
    assert.equal(stats.totals.total_tokens, 15 + 15 + 13 + 3);
    assert.equal(stats.by_model.length, 1);
    assert.equal(stats.by_model[0].model, 'chat');
    assert.equal(stats.by_model[0].requests, 4);
    assert.equal(stats.by_key[0].key_name, 't2');
    assert.equal(stats.by_key[0].total_tokens, 46);
    assert.equal(stats.by_day.length, 1);
  });

  await t.test('config reload picks up new models', async () => {
    writeConfig({ chat2: ['b/m3'] });
    const reload = await fetch(`${base}/admin/reload`, { method: 'POST', headers: admin });
    assert.equal(reload.status, 200);
    assert.equal((await reload.json()).models, 2);

    const list = await (await fetch(`${base}/v1/models`, { headers: user })).json();
    assert.deepEqual(list.data.map((m) => m.id).sort(), ['chat', 'chat2']);
  });

  await t.test('disabled and deleted keys are rejected', async () => {
    const disable = await fetch(`${base}/admin/keys/${keyId}`, {
      method: 'PATCH',
      headers: { ...admin, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal((await disable.json()).disabled, true);
    assert.equal((await fetch(`${base}/v1/models`, { headers: user })).status, 401);

    await fetch(`${base}/admin/keys/${keyId}`, {
      method: 'PATCH',
      headers: { ...admin, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: false }),
    });
    assert.equal((await fetch(`${base}/v1/models`, { headers: user })).status, 200);

    const del = await fetch(`${base}/admin/keys/${keyId}`, { method: 'DELETE', headers: admin });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${base}/v1/models`, { headers: user })).status, 401);
  });
});
