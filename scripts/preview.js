// Local UI workshop. No production config, credentials, database or upstream calls.
import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { normalizeConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createApp } from '../src/server.js';
import { targetId } from '../src/latency.js';

const ui = new URL('../public/', import.meta.url);
const store = new Store(':memory:');
const config = normalizeConfig({
  admin_key: 'preview',
  auto_discover: false,
  require_verified: true,
  require_coding: true,
  monitor_verified: true,
  providers: {
    openai: { base_url: 'https://api.openai.com/v1', api_key: 'example' },
    east: { base_url: 'https://east.example.com/v1', api_key: 'example' },
    west: { base_url: 'https://west.example.com/v1', api_key: 'example' },
  },
  models: {
    'gpt-4o-mini': ['openai/gpt-4o-mini', 'east/gpt-4o-mini', 'west/gpt-4o-mini'],
    'gpt-4o': ['openai/gpt-4o', 'east/gpt-4o'],
    'image-v1': 'east/image-v1',
    'voice-tts': 'west/voice-tts',
    'text-embedding-3-small': 'openai/text-embedding-3-small',
  },
});
const app = createApp({ config, store });
app.router.configureCompact('east', { scope: 'gpt', mode: 'hybrid', turns: 100, tokens: 0, keep: 12 });
app.router.configureCompact('west', { scope: 'all', mode: 'hybrid', turns: 0, tokens: 300000, keep: 12 });
app.pricing.models = { updated_at: Date.now(), rates: {
  'gpt-4o': { input: 2.5, output: 10, source: '演示' },
  'gpt-4o-mini': { input: 0.15, output: 0.6, source: '演示' },
} };
app.pricing.fx = { cny: 7, updated_at: Date.now() };
for (const [i, t] of [...app.router.targets.values()].entries()) {
  const key = t.provider + '/' + t.model;
  const sample = () => {
    if (t.category !== 'language') return app.router.success(key, t.category, 245);
    app.router.success(key, 'chat', [368, 216, 137, 512, 619][i]);
    app.router.success(key, 'chat_stream', 85 + i * 37, 1120 + i * 25);
    app.router.success(key, 'responses', 401 + i * 29);
    app.router.success(key, 'responses_stream', 161 + i * 18, 1230 + i * 36);
  };
  sample();
  setInterval(sample, 5 * 60_000).unref();
  if (i < 4) app.router.setQuality(t, {
    status: i === 2 ? 'blocked' : 'passed', checked_at: Date.now(),
    reason: i === 2 ? '基础题 1/3' : '基础题 3/3',
  });
  if (i < 4) for (const family of ['chat', 'responses']) {
    if (i === 3 && family === 'responses') continue;
    app.router.coding.save(t, family, {
      status: i === 2 ? 'blocked' : 'passed', checked_at: Date.now(), attempted_at: Date.now(),
      reason: i === 2 ? '工具参数错误' : '工具、多轮上下文、代码推理通过',
      tool_mode: i === 1 ? 'text' : undefined,
    });
  }
}
// Demo mode never contacts upstreams, even for admin actions.
app.router.sync = async () => {
  for (const [provider, source] of app.router.sources) {
    const models = [...app.router.targets.values()].filter(t => t.provider === provider).map(t => t.model);
    source.catalog = { models, ts: Date.now(), ms: 70 + models.length * 35 };
  }
};
app.router.coding.run = async (target, family, scheduled, onRequest) => {
  const key = family + ':' + targetId(target);
  app.router.coding.pending.add(key);
  for (let turn = 0; turn < 2; turn++) {
    onRequest?.();
    await new Promise(resolve => setTimeout(resolve, 1600));
  }
  app.router.coding.pending.delete(key);
  return app.router.coding.save(target, family, {
    ...app.router.coding.get(target, family),
    status: 'passed', checked_at: Date.now(), attempted_at: Date.now(), reason: '模拟编程质检通过', request_count: 2,
  });
};
app.router.coding.probe = async (target, family, onRequest) => {
  const checks = app.router.coding;
  const key = family + ':' + targetId(target);
  const delay = new Promise(resolve => setTimeout(resolve, 600));
  checks.probing.set(key, delay);
  onRequest?.();
  await delay;
  checks.probing.delete(key);
  const availability = { status: 'passed', checked_at: Date.now(), latency_ms: 600 };
  checks.save(target, family, { ...checks.get(target, family), availability });
  return availability;
};
app.router.coding.daily = async () => {};
app.router.coding.sample = async () => {};
await app.router.sync();
app.router.check = async t => app.router.setQuality(t, {
  status: 'passed', checked_at: Date.now(), reason: '模拟通过 3/3',
});
const keys = ['生产环境', '客服助手', '开发测试'].map(name => store.createKey(name));
store.updateKey(keys[0].id, { capture: true });
store.updateKey(keys[2].id, { disabled: true });
store.updateKey(keys[0].id, { limits: { concurrent: 4, rpm: 30, requests: 500, tokens: 500000, usd: 5 } });
const now = new Date();
for (let d = 0; d < 30; d++) {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d);
  const interval = d ? 86400000 : now - date;
  const count = [192, 274, 158, 239, 145, 186, 91][d % 7] + d * 2;
  for (let i = 0; i < count; i++) {
    const key = keys[i % 5 < 3 ? 0 : i % 5 - 2];
    const model = i % 7 < 4 ? 'gpt-4o-mini' : i % 7 === 4 ? 'text-embedding-3-small' : 'gpt-4o';
    const input = 160 + i * 103 % 769;
    const embed = model.startsWith('text-');
    const output = embed ? 0 : 60 + i * 47 % 460;
    const ok = i % 82 !== 0;
    const ts = date.getTime() + Math.floor(i / count * interval);
    key.lastUsed = Math.max(key.lastUsed ?? 0, ts);
    const provider = model === 'gpt-4o-mini' && i % 9 ? 'east' : 'openai';
    const api = embed ? 'embeddings' : 'chat/completions';
    const trace = [{ provider, api, model, status: ok ? 200 : 503, ms: 210 + i * 31 % 620 }];
    if (!embed && ok && i % 4 === 1 && provider === 'east') {
      trace[0].compact = { method: 'ai', reason: 'turns', turns: 104, retained: 13, before: 32400, after: input - 80, saved: 32480 - input };
      trace.unshift({ provider, api, model, status: 200, ms: 73, summary: true, cost_usd: 0.00012,
        usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } });
    }
    if (model === 'gpt-4o-mini' && i % 9 === 0) trace.unshift({ provider: 'east', model, api,
      status: 429, reason: '上游限流或额度不足', ms: 72 });
    const total = trace.reduce((ms, step) => ms + step.ms, 0);
    store.record({
      request_id: crypto.randomUUID(), trace, cached_tokens: embed ? 0 : 128,
      error: ok ? null : '上游服务不可用', ts, key_id: key.id, key_name: key.name, model,
      cost_usd: ok ? (input + 3 * output) / 1e6 : null, ok, latency_ms: total, prompt_tokens: input,
      wait_ms: !ok ? null : !embed && i % 3 === 0 ? total - trace.at(-1).ms + 110 + i % 90 : total,
      status: ok ? 200 : 503, provider: model === 'gpt-4o-mini' && i % 9 ? 'east' : 'openai',
      upstream_model: model, endpoint: embed ? '/v1/embeddings' : '/v1/chat/completions',
      stream: !embed && i % 3 === 0, attempts: trace.length,
      completion_tokens: output, total_tokens: input + output,
    });
  }
}
for (const key of keys) {
  store.db.prepare('UPDATE keys SET created_at = ?, last_used_at = ? WHERE id = ?')
    .run(now.getTime() - 31 * 86400_000, key.lastUsed, key.id);
}
const exampleId = randomUUID();
store.record({ request_id: exampleId, ts: Date.now(), key_id: keys[0].id, key_name: keys[0].name,
  model: 'gpt-4o', endpoint: '/v1/responses', status: 200, ok: true, attempts: 1, total_tokens: 120 });
store.saveContent(exampleId, keys[0].id, '帮我整理这一轮要测试的功能。', {
  answer: '先验证工具调用、对话回看和流式断线恢复。', reasoning: '演示用的推理摘要。',
});

const clients = new Set();
const pending = new Set();
let timer;
fs.watch(ui, (_, file) => {
  pending.add(file);
  clearTimeout(timer);
  timer = setTimeout(() => {
    const stylesOnly = pending.size === 1 && pending.has('style.css');
    pending.clear();
    for (const res of clients) res.write(stylesOnly ? 'data: style.css\n\n' : 'data: reload\n\n');
  }, 100);
});

http.createServer((req, res) => {
  const path = URL.parse(req.url, 'http://localhost')?.pathname;
  if (!path) return res.writeHead(400).end();
  res.setHeader('cache-control', 'no-store');
  if (path === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': ready\n\n');
    clients.add(res);
    res.on('close', () => clients.delete(res));
  } else if (path === '/' || path === '/index.html') {
    const html = fs.readFileSync(new URL('index.html', ui), 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html.replace('<head>', '<head><script src="/preview.js"></script>').replace('LLMux 管理面板', 'LLMux 实时预览'));
  } else if (path === '/preview.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(fs.readFileSync(new URL('./preview-client.js', import.meta.url)));
  } else if (path === '/admin/alerts' && req.method !== 'GET' || path === '/admin/reload' || path.startsWith('/v1/')) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '预览模式不读取配置或转发请求' } }));
  } else {
    app.server.emit('request', req, res);
  }
}).listen(8788, '127.0.0.1', () => console.log('LLMux UI preview  http://127.0.0.1:8788  (demo data)'));
