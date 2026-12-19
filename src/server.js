import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { Router } from './router.js';
import { familyOf, scheduleMorning } from './coding.js';
import { withProviderKeys, saveProviderKey, changeProvider } from './provider-keys.js';
import { forwardRequest, errorBody, normalizeUsage, INPUT_ERRORS } from './proxy.js';

import { Pricing, estimate } from './pricing.js';
import { upstreamProblem } from './channels.js';
import { mediaPaths, media, supports } from './models.js';
import { localTools } from './tool-groups.js';
import { checkpoints, compactStream } from './compaction.js';
import { createSummarizer, manualRoute, summaryBilling } from './summary.js';
import { createAlerts } from './alerts.js';
import { outputCapture, userText } from './request-content.js';

export const VERSION = '0.6.0';
const apiHelp = '请使用 OpenAI 兼容接口，Base URL 以 /v1 结尾。GET /v1/models，POST /v1/responses、/v1/responses/compact、/v1/chat/completions、/v1/embeddings、/v1/images/generations、/v1/audio/speech、/v1/audio/transcriptions 或 /v1/rerank。';
const endpointPaths = /^\/(?:v1\/){0,2}(models|responses(?:\/compact)?|chat\/completions|embeddings|images\/generations|audio\/(?:speech|transcriptions)|rerank)\/?$/;
const MAX_BODY = 16 * 1024 * 1024;
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_ROUTES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/ui/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/ui/logo.svg': ['logo.svg', 'image/svg+xml'],
};

export function resolveAdminKey(config) {
  if (config.admin_key) return { key: config.admin_key, source: 'config' };
  const file = path.join(path.dirname(config.db), 'admin.key');
  if (fs.existsSync(file)) {
    const key = fs.readFileSync(file, 'utf8').trim();
    if (!key) throw new Error(`empty admin key file: ${file}`);
    return { key, source: 'file', file };
  }
  const key = 'llmux-admin-' + crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key + '\n', { mode: 0o600, flag: 'wx' });
  return { key, source: 'generated', file };
}

function safeEqual(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function bearer(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m) return m[1].trim();
  const x = req.headers['x-api-key'];
  return typeof x === 'string' && x.trim() ? x.trim() : null;
}

function sendJson(res, status, data, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

function sendRaw(res, status, contentType, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, { 'content-type': contentType, 'content-length': buf.length, ...headers });
  res.end(buf);
}

function jsonError(message, type = 'invalid_request_error', code = null) {
  return { error: { message, type, code, param: null } };
}

function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 100;
}

function validLimits(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([k, v]) =>
    ['requests', 'tokens', 'usd', 'concurrent', 'rpm'].includes(k) && Number.isFinite(v) && v >= 0 &&
    v <= Number.MAX_SAFE_INTEGER && (k === 'usd' || Number.isSafeInteger(v)));
}

function readJson(req, multipart = false) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY) {
        finish({ error: [413, 'request body too large'] });
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (settled) return;
      try {
        if (multipart) {
          const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
          if (form.getAll('model').length !== 1 || !(form.get('file') instanceof Blob) || form.get('stream') === 'true') {
            return finish({ error: [400, '请提交单个 model、音频 file，暂不支持流式转写'] });
          }
          return finish({ value: { model: form.get('model') }, form });
        }
        finish({ value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
      } catch {
        finish({ error: [400, multipart ? 'invalid multipart body' : 'invalid JSON body'] });
      }
    });
    req.on('error', () => finish({ error: [400, 'request stream error'] }));
  });
}

export function createApp({ config, configPath, store }) {
  let cfg = configPath ? withProviderKeys({ ...config, providers: structuredClone(config.providers) }) : config;
  const adminKey = resolveAdminKey(cfg);
  const processHistory = checkpoints(store);
  let router = new Router(cfg, store);
  let ready = cfg.auto_discover ? router.sync(false, { automatic: true }) : Promise.resolve();
  const startedAt = Date.now();
  const pricing = new Pricing(store);
  const summarize = createSummarizer(pricing);
  const alerts = createAlerts(store);
  store.pruneContent();
  const refreshPrices = () => pricing.refresh(cfg).catch(() => console.error('Price refresh failed'));
  refreshPrices();

  function checking() {
    const c = router.coding;
    return c.batch?.running || c.dailyRunning || c.pending.size || c.probing.size;
  }

  function reload(change) {
    if (checking()) throw new Error('请等待当前检测结束');
    const next = withProviderKeys(loadConfig(configPath), change?.keys);
    if (next.db !== cfg.db) {
      throw new Error(`db path cannot change on reload (configured: ${next.db})`);
    }
    if (next.host !== cfg.host || next.port !== cfg.port) throw new Error('restart to change host or port');
    const nextKey = resolveAdminKey(next);
    const nextRouter = new Router(next, store, router);
    change?.commit();
    router.retired = true;
    cfg = next;
    router = nextRouter;
    ready = next.auto_discover ? router.sync(false, { automatic: true, provider: change?.name }) : Promise.resolve();
    Object.assign(adminKey, { file: undefined }, nextKey);
    return next;
  }

  async function handleInference(req, res, url, keyInfo) {
    const received = performance.now();
    const requestId = crypto.randomUUID();
    res.setHeader('x-request-id', requestId);
    const endpoint = url.pathname.slice('/v1'.length);
    const parsed = await readJson(req, endpoint === '/audio/transcriptions');
    if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
    const body = parsed.value;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, jsonError('body must be a JSON object'));
    }

    if (typeof body.model !== 'string' || !body.model.trim()) return sendJson(res, 400, jsonError('model must be a non-empty string'));
    if (!router.has(router.resolve(body.model))) await ready;
    if (res.destroyed) return;
    const active = router;
    const model = active.resolve(body.model);
    const isChat = endpoint === '/chat/completions';
    const stream = (isChat || endpoint === '/responses') && body.stream === true;
    const localError = (status, message, code) => {
      store.record({ request_id: requestId, key_id: keyInfo.id, key_name: keyInfo.name, model: model.slice(0, 256),
        endpoint: url.pathname, status, ok: false, stream, attempts: 0, error: message,
        latency_ms: Math.round(performance.now() - received) });
      return sendJson(res, status, jsonError(message, status === 429 ? 'insufficient_quota' : 'invalid_request_error', code),
        { 'x-should-retry': 'false', 'x-llmux-attempts': '0' });
    };
    if (!active.has(model)) return localError(404, '未配置该模型，请从 /v1/models 选择可用的模型 ID', 'model_not_found');
    if (mediaPaths.has(endpoint) && (body.stream === true || body.stream_format === 'sse')) {
      return localError(400, '此接口仅支持非流式请求', 'unsupported_stream');
    }
    if (isChat && stream) {
      if (body.stream_options == null) body.stream_options = {};
      if (typeof body.stream_options !== 'object' || Array.isArray(body.stream_options)) {
        return sendJson(res, 400, jsonError('stream_options must be an object'));
      }
      if (body.stream_options.include_usage === undefined) body.stream_options.include_usage = true;
    }

    const ts = Date.now();
    const quota = store.reserve(keyInfo.id, ts);
    if (quota.error) return localError(429, quota.error, quota.code ?? 'daily_limit');
    const clientAc = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) clientAc.abort();
    });
    try {
      let processed;
      if (endpoint === '/responses' || endpoint === '/responses/compact') {
        try {
          processed = processHistory(body, model, keyInfo.id, endpoint === '/responses/compact');
        } catch (e) {
          if (e.compactCode) return localError(400, e.message, e.compactCode);
          throw e;
        }
        if (processed.reply) {
          if (!active.groups.get(model).some(t => t.category === 'language')) {
            return localError(400, '仅对话模型支持上下文压缩。', 'invalid_compaction');
          }
          const trace = [];
          const route = manualRoute(active, model, stream, quota.limits?.usd ? id => pricing.rate(id) : null);
          if (route) {
            await summarize({ ...route, candidate: processed.candidate, router: active,
              keyId: keyInfo.id, model, trace, signal: clientAc.signal });
            if (['ai', 'cache'].includes(processed.info.method)) processed.reseal();
          }
          const summary = trace[0];
          const attempts = summary ? 1 : 0;
          const billing = summaryBilling(summary, null, 0, false);
          if (summary?.usage) {
            const u = summary.usage;
            Object.assign(processed.reply.usage, { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens,
              total_tokens: u.total_tokens, input_tokens_details: { cached_tokens: u.cached_tokens ?? 0 } });
          }
          const ms = Math.round(performance.now() - received);
          const aborted = clientAc.signal.aborted;
          const status = aborted ? 499 : 200;
          trace.push({ model, api: endpoint.slice(1), status, ms, compact: processed.info });
          store.record({ request_id: requestId, key_id: keyInfo.id, key_name: keyInfo.name, model, trace,
            provider: summary?.provider, upstream_model: summary?.model, endpoint: url.pathname, status, ok: !aborted,
            error: aborted ? 'client disconnected' : null, stream, attempts, ...billing, latency_ms: ms });
          if (aborted) return;
          const headers = { 'x-llmux-attempts': String(attempts), 'x-llmux-compaction': processed.info.method ?? 'local',
            'cache-control': 'no-store' };
          return stream ? sendRaw(res, 200, 'text/event-stream; charset=utf-8', compactStream(processed.reply), headers)
            : sendJson(res, 200, processed.reply, headers);
        }
        if (processed.restored) res.setHeader('x-llmux-checkpoint', 'restored');
      }
      const capture = keyInfo.capture && (isChat || endpoint === '/responses');
      return await relay({ res, url, keyInfo, clientAc, body: processed?.body ?? body, form: parsed.form,
        model, endpoint, stream, active, ts, quota, received, capture, input: capture ? userText(body) : undefined });
    } finally { quota.release?.(); }
  }

  async function relay({ res, url, keyInfo, clientAc, body, form, model, endpoint, stream, active, ts, quota, received, capture, input }) {

    const trace = [];
    const result = await forwardRequest({
      trace, form, summarize, capture, keyId: keyInfo.id,
      received,
      router: active,
      priced: quota.limits?.usd ? id => (!mediaPaths.has(endpoint) || endpoint === '/embeddings') && pricing.rate(id) : null,
      binding: endpoint === '/responses' && body.previous_response_id != null
        ? store.responseTarget(keyInfo.id, model, body.previous_response_id) : undefined,
      stream,
      model,
      endpoint,
      body,
      clientSignal: clientAc.signal,
    });

    const summary = trace.find(a => a.summary);
    if (summary) result.attempts++;
    const baseRecord = {
      request_id: res.getHeader('x-request-id'), trace,
      ts,
      key_id: keyInfo.id,
      key_name: keyInfo.name,
      model: body.model,
      endpoint: url.pathname,
      stream,
      attempts: result.attempts,
    };
    const elapsed = () => Math.round(performance.now() - received);
    let wait;

    const target = result.target ?? result.error?.target;
    const captured = result.streamCapture ?? (capture && result.payload ? outputCapture() : undefined);
    if (!result.streamCapture) captured?.collect(result.payload);
    const record = (status, ok, error, usage) => {
      if (trace.length && !ok && !trace.at(-1).reason) trace.at(-1).reason = error;
      const billing = summaryBilling(summary, usage, mediaPaths.has(endpoint) && endpoint !== '/embeddings'
        ? null : estimate(pricing.rate(target?.model), usage), ok || Boolean(usage?.total_tokens));
      store.record({
        ...baseRecord, provider: target?.provider ?? summary?.provider, upstream_model: target?.model ?? summary?.model,
        status, ok, error, latency_ms: elapsed(), wait_ms: wait,
        ...billing, ...(result.usageIncomplete ? { usage_incomplete: true, cost_usd: null } : {}),
      });
      if (capture) {
        const content = captured?.value();
        const reasoning = content?.reasoning || result.sourceCapture?.value().reasoning;
        store.saveContent(baseRecord.request_id, keyInfo.id, input, { ...content, reasoning });
      }
      const recovered = ok && trace.find(a => !a.summary && !a.local_rejection && a.reason && (a.status == null || a.status >= 500));
      if (status >= 500 || !ok && status === 200) {
        alerts.report(baseRecord.request_id, status, error, status === 200 ? 'stream' : 'failure');
      } else if (recovered) {
        alerts.report(baseRecord.request_id, recovered.status ?? 502, recovered.reason, 'recovered');
      }
    };
    if (result.aborted || clientAc.signal.aborted) {
      result.tracking?.end();
      result.cancel?.();
      return record(499, false, 'client disconnected');
    }

    const linkHeaders = { 'x-llmux-attempts': String(result.attempts) };
    if (!result.error && trace.at(-1)?.compact) linkHeaders['x-llmux-compaction'] = trace.at(-1).compact.reason;
    if (!result.error && trace.at(-1)?.compact?.method) linkHeaders['x-llmux-summary'] = trace.at(-1).compact.method;
    if (result.bridged) linkHeaders['x-llmux-upstream-api'] = result.bridged;
    if (target) {
      const header = value => /^[\x20-\x7e]+$/.test(value) ? value : encodeURIComponent(value);
      linkHeaders['x-llmux-provider'] = header(target.provider);
      linkHeaders['x-llmux-target'] = header(target.key);
    }
    if (result.error) {
      linkHeaders['x-should-retry'] = 'false';
      const { status, body } = result.error;
      sendRaw(res, status, 'application/json', body, linkHeaders);
      return record(status, false, result.error.reason ?? 'all targets failed');
    }

    const { response, buffer, firstChunk } = result;
    const { status, ok } = response;
    const success = responseId => {
      if (!firstChunk) wait = elapsed();
      active.success(target.key, result.kind, wait == null ? undefined : result.latency, elapsed(), wait);
      if (endpoint === '/responses' && !result.bridged && !result.textTools && responseId && body.store !== false) {
        store.rememberResponse(keyInfo.id, model, responseId, active.binding(target));
      }
    };
    if (!firstChunk) {
      const usage = ok ? normalizeUsage(result.payload?.usage) : undefined;
      const succeeded = ok && !(endpoint === '/responses' && ['failed', 'incomplete', 'cancelled'].includes(result.payload?.status));
      if (succeeded) success(result.payload?.id);
      const payload = !ok && !buffer.length ? errorBody(`upstream returned HTTP ${status}`, 'upstream_error') : buffer;
      sendRaw(res, status, response.headers.get('content-type') ?? 'application/json', payload, linkHeaders);
      return record(status, succeeded, succeeded ? null : ok ? 'response incomplete' : `upstream HTTP ${status}`, usage);
    }

    res.writeHead(status, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      ...linkHeaders,
    });
    const { tap } = result;
    const write = async chunk => {
      if (wait == null && tap.output && !tap.mismatch) {
        wait = elapsed();
        result.latency = performance.now() - result.started;
        result.tracking.first(result.kind, wait);
      }
      if (!res.write(chunk)) await once(res, 'drain', { signal: clientAc.signal });
    };
    let connectionError;
    let bridgeMismatch = false;
    let bridgeInputError = false;
    let idle = false;
    let idleTimer;
    const arm = () => {
      if (active.config.stream_idle_ms) idleTimer = setTimeout(() => {
        idle = true;
        result.cancel();
      }, active.config.stream_idle_ms).unref();
    };
    try {
      await write(firstChunk);
      if (!tap.terminal) {
        arm();
        for await (const chunk of response.body) {
          clearTimeout(idleTimer);
          tap.push(chunk);
          if (tap.mismatch) break;
          await write(chunk);
          if (tap.terminal) break;
          arm();
        }
      }
    } catch (error) {
      connectionError = error;
      bridgeMismatch = Boolean(error.mismatch);
      bridgeInputError = result.bridged && INPUT_ERRORS.has(error.apiCode);
      result.cancel();
    } finally { clearTimeout(idleTimer); result.cancel(); result.tracking.end(); }
    const end = tap.finish();
    if (result.bridgeState?.usage) end.usage = normalizeUsage(result.bridgeState.usage);
    if (tap.mismatch || bridgeMismatch) {
      active.blockMismatch(target);
      res.end('\n\nevent: error\ndata: ' + JSON.stringify({
        type: 'error', ...jsonError('上游返回模型不匹配。', 'upstream_error', 'model_mismatch'),
      }) + '\n\n');
      return record(status, false, '上游返回模型不匹配', end.usage);
    }
    if (clientAc.signal.aborted) return record(499, false, 'client disconnected mid-stream', end.usage);
    if (end.ok && end.needsDelimiter) res.write('\n\n');
    if (!end.ok && endpoint === '/chat/completions' && tap.chatFinished) {
      // Some proxies drop the transport after the final Chat choice and before
      // [DONE]. The generated response is already complete at this point.
      if (!end.usage.total_tokens) result.usageIncomplete = true;
      res.write('\n\ndata: [DONE]\n\n');
    } else if (!end.ok) {
      const reason = idle ? '上游流式响应等待超时' : tap.malformed ? '上游流式响应格式错误' :
        tap.incomplete ? '模型输出未完成，可能已达生成上限' : tap.problem ??
        (connectionError ? upstreamProblem(connectionError) : '上游流式响应中断');
      if (!end.usage.total_tokens) result.usageIncomplete = true;
      if (!tap.incomplete && !tap.inputError && !bridgeInputError) active.failure(target.key, reason, result.kind);
      if ((!tap.failed || tap.malformed) && !res.destroyed) {
        const event = { type: 'error', ...jsonError('上游网关状态异常，' + reason + '，请重试。', 'upstream_error', 'stream_interrupted') };
        res.write('\n\n' + (endpoint === '/responses' ? 'event: error\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n');
      }
      res.end();
      return record(status, false, reason, end.usage);
    }
    success(end.responseId);
    res.end();
    record(status, true, null, end.usage);
  }

  async function handleAdmin(req, res, url) {
    const { pathname } = url;
    const method = req.method;

    if (pathname === '/admin/alerts') {
      if (method === 'GET') return sendJson(res, 200, alerts.view());
      if (method === 'PATCH') {
        const parsed = await readJson(req);
        if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
        if (!alerts.configure(parsed.value?.webhook)) {
          return sendJson(res, 400, jsonError('请输入有效的 https://fwalert.com 触发链接。服务器环境变量配置时，请在服务器更新。'));
        }
        return sendJson(res, 200, alerts.view());
      }
      if (method === 'POST') {
        return (await alerts.test()) ? sendJson(res, 200, alerts.view()) :
          sendJson(res, 502, jsonError('未能送达饭碗警告，请检查触发链接和转发规则。'));
      }
    }

    const contentMatch = /^\/admin\/request-content\/([a-f0-9-]{36})$/.exec(pathname);
    if (method === 'GET' && contentMatch) {
      const content = store.getContent(contentMatch[1]);
      return sendJson(res, content ? 200 : 404, content ?? jsonError('没有已保留的对话内容'));
    }

    if (method === 'GET' && pathname === '/admin/keys') {
      return sendJson(res, 200, { keys: store.listKeys(), pricing: pricing.info() });
    }
    if (method === 'POST' && pathname === '/admin/keys') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      const value = parsed.value;
      if (!value || typeof value !== 'object' || Array.isArray(value) || ('name' in value && !validName(value.name))) {
        return sendJson(res, 400, jsonError('expected a name (1-100 characters) or an empty object'));
      }
      if ('limits' in value && !validLimits(value.limits)) return sendJson(res, 400, jsonError('每日限额格式不正确'));
      const name = value.name?.trim() ?? `key-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
      if ('capture' in value && typeof value.capture !== 'boolean') return sendJson(res, 400, jsonError('对话记录设置无效'));
      return sendJson(res, 201, store.createKey(name, value.limits, value.capture));
    }

    const clearContentMatch = /^\/admin\/keys\/([a-f0-9]{12})\/content$/.exec(pathname);
    if (method === 'DELETE' && clearContentMatch) {
      store.clearContent(clearContentMatch[1]);
      return sendJson(res, 200, { cleared: true });
    }

    const keyMatch = /^\/admin\/keys\/([^/]+)$/.exec(pathname);
    if (keyMatch) {
      const id = keyMatch[1];
      if (method === 'PATCH') {
        const parsed = await readJson(req);
        if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
        const patch = parsed.value;
        if (!patch || typeof patch !== 'object' || (!('name' in patch) && !('disabled' in patch) && !('limits' in patch) && !('capture' in patch)) ||
            ('limits' in patch && !validLimits(patch.limits)) ||
            ('capture' in patch && typeof patch.capture !== 'boolean') ||
            ('disabled' in patch && typeof patch.disabled !== 'boolean') ||
            ('name' in patch && !validName(patch.name))) {
          return sendJson(res, 400, jsonError('请检查密钥名称（1 至 100 个字符）、启用状态或每日限额格式。'));
        }
        const updated = store.updateKey(id, patch);
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, jsonError('key not found', 'invalid_request_error', 'not_found'));
      }
      if (method === 'DELETE') {
        return store.deleteKey(id)
          ? sendJson(res, 200, { deleted: true, id })
          : sendJson(res, 404, jsonError('key not found', 'invalid_request_error', 'not_found'));
      }
    }

    if (method === 'GET' && pathname === '/admin/models') {
      if (!router.modelIds().length) await ready;
      const kind = url.searchParams.get('kind') ?? 'chat';
      if (!['chat', 'chat_stream', 'responses', 'responses_stream', ...media].includes(kind)) {
        return sendJson(res, 400, jsonError('unknown route type'));
      }
      return sendJson(res, 200, {
        models: router.snapshot(kind).map(m => ({ ...m, targets: m.targets.map(t =>
          ({ ...t, price: ['language', 'embeddings'].includes(t.category) ? pricing.rate(t.upstream_model) : null })) })),
        available: Object.fromEntries(['chat', 'responses', ...media].map(f => [f, router.clientModels(f).length])),
        providers: router.providers(), require_verified: cfg.require_verified, monitor_verified: cfg.monitor_verified,
        probe_minutes: cfg.probe_minutes, pricing: pricing.info(), api_base: cfg.api_base, batch: router.coding.batch,
        require_coding: cfg.require_coding, kind, check_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        daily_running: Boolean(router.coding.dailyRunning),
        tool_groups: [...router.toolGroups.values()], local_tools: localTools,
      });
    }
    if (method === 'POST' && pathname === '/admin/tool-groups') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      if (checking()) return sendJson(res, 409, jsonError('请等待当前检测结束'));
      try {
        router.configureTools(parsed.value);
        return sendJson(res, 200, { saved: true });
      } catch (e) {
        return sendJson(res, 400, jsonError(e.toolInput || /^找不到工具组|^请选择保存|^最多可配置/.test(e.message)
          ? e.message : '保存工具组失败，请检查配置'));
      }
    }
    if (method === 'POST' && pathname === '/admin/compaction') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      try {
        const { provider, compact } = parsed.value ?? {};
        return sendJson(res, 200, { saved: true, compact: router.configureCompact(provider, compact) });
      } catch (e) {
        if (e.compactCode) return sendJson(res, 400, jsonError(e.message, 'invalid_request_error', e.compactCode));
        throw e;
      }
    }
    if (method === 'POST' && pathname === '/admin/providers') {
      if (!configPath) return sendJson(res, 400, jsonError('预览模式不保存真实网关，请在正式面板添加'));
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      if (checking()) return sendJson(res, 409, jsonError('请等待当前检测结束'));
      try {
        const change = changeProvider(cfg, parsed.value);
        reload(change);
        await ready;
        const { name, action } = parsed.value;
        return sendJson(res, 200, { saved: true, deleted: action === 'delete', provider: router.providers()[name] });
      } catch (e) {
        return sendJson(res, e.validation ? 400 : 500, jsonError(e.validation ? e.message : '网关配置更新失败，请检查配置文件和存储权限'));
      }
    }
    if (method === 'POST' && pathname === '/admin/provider-key' && configPath) {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      const { provider, key } = parsed.value ?? {};
      if (typeof provider !== 'string' || !Object.hasOwn(cfg.providers, provider) || !cfg.providers[provider].key_managed ||
          typeof key !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(key)) {
        return sendJson(res, 400, jsonError('请确认网关名称和密钥格式。配置文件中的密钥需在服务器修改。'));
      }
      try {
        if (checking()) return sendJson(res, 409, jsonError('请等待当前检测结束'));
        reload(saveProviderKey(cfg, provider, key));
        await ready;
        return sendJson(res, 200, { saved: true, provider: router.providers()[provider] });
      } catch {
        return sendJson(res, 500, jsonError('保存或重载失败，请检查服务器配置。'));
      }
    }
    if (method === 'POST' && pathname === '/admin/discover') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      const provider = parsed.value?.provider;
      if (provider !== undefined && (typeof provider !== 'string' || !router.sources.has(provider))) {
        return sendJson(res, 400, jsonError('未找到指定的网关'));
      }
      await router.sync(false, { provider });
      return sendJson(res, 200, { models: router.modelIds().length, providers: router.providers() });
    }
    if (method === 'POST' && pathname === '/admin/batch') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      const { keys, kind, stop, mode = 'coding' } = parsed.value ?? {};
      const checks = router.coding;
      if (stop) {
        if (checks.batch?.id !== stop || !checks.batch.running) return sendJson(res, 409, jsonError('巡检已结束或任务已变化，请刷新'));
        checks.batch.stopping = true;
        return sendJson(res, 200, checks.batch);
      }
      if (checking()) return sendJson(res, 409, jsonError('当前有检测任务运行中'));
      if (!['coding', 'availability'].includes(mode)) return sendJson(res, 400, jsonError('无效的检测类型'));
      if (!['chat', 'chat_stream', 'responses', 'responses_stream'].includes(kind) ||
          !Array.isArray(keys) || keys.length < 1 || keys.length > 1000 || new Set(keys).size !== keys.length ||
          keys.some(key => typeof key !== 'string' || !router.targets.has(key))) {
        return sendJson(res, 400, jsonError('请选择 1 至 1000 条不同的有效渠道'));
      }
      const family = familyOf(kind);
      if (mode === 'coding' && !keys.some(k => checks.firstCheck(router.targets.get(k), family))) {
        return sendJson(res, 409, jsonError('仅新渠道可以手动首测，编程复检每天 08:00 启动'));
      }
      checks.runBatch(keys, family, mode, parsed.value.auto_tools === true).catch(() => console.error('Batch check failed'));
      return sendJson(res, 202, checks.batch);
    }
    if (method === 'POST' && pathname === '/admin/channel') {
      const parsed = await readJson(req);
      if (parsed.error) return sendJson(res, parsed.error[0], jsonError(parsed.error[1]));
      const { key, action } = parsed.value ?? {};
      const target = router.targets.get(key);
      if (!target) return sendJson(res, 404, jsonError('unknown target'));
      if (action === 'configure') {
        if (checking()) return sendJson(res, 409, jsonError('请等待当前检测结束'));
        try {
          router.configureModel(target, parsed.value);
          return sendJson(res, 200, { saved: true });
        } catch (e) {
          return sendJson(res, 400, jsonError(/^(请选择|只能映射)/.test(e.message) ? e.message : '保存渠道设置失败'));
        }
      }
      if (router.quality(target).inherited) return sendJson(res, 409, jsonError('请先处理原模型组的停用或隔离状态'));
      if (['coding', 'availability', 'sample_on', 'sample_off', 'book', 'unbook'].includes(action)) {
        const kind = parsed.value.kind ?? 'chat';
        if (!['chat', 'chat_stream', 'responses', 'responses_stream'].includes(kind)) {
          return sendJson(res, 400, jsonError('请选择对话或 Responses 接口'));
        }
        const family = familyOf(kind);
        const checks = router.coding;
        if (!supports(target, family)) return sendJson(res, 400, jsonError('当前模型类型或指定协议与检测接口不符'));
        const state = checks.snapshot(target, family);
        if (!['sample_off', 'unbook'].includes(action)) {
          if (!cfg.providers[target.provider].api_key) return sendJson(res, 400, jsonError('缺少上游密钥'));
          const q = router.quality(target);
          if (q.disabled || q.status === 'blocked') return sendJson(res, 409, jsonError('渠道已停用或隔离，请先核实并恢复'));
        }
        if (action === 'coding' || action === 'availability') {
          if (checks.batch?.running || state.checking || state.queued) {
            return sendJson(res, 409, jsonError('正在检测或排队，请勿重复发起'));
          }
          if (action === 'coding' && !state.first_check) {
            return sendJson(res, 409, jsonError('已首测，请等待 08:00 编程复检。可用性可随时检测'));
          }
          const task = action === 'coding' ? checks.run(target, family, false, undefined, Date.now(), parsed.value.auto_tools === true)
            : checks.probe(target, family);
          task.catch(() => console.error('Channel check failed'));
          return sendJson(res, 202, { checking: true });
        }
        if (action === 'book' || action === 'unbook') {
          const booked = action === 'book';
          if (state.checking || !checks.book(target, family, booked)) {
            return sendJson(res, 409, jsonError('仅已首测且未开启巡检的空闲渠道可预约'));
          }
          return sendJson(res, 200, { booked, next_quality_at: checks.snapshot(target, family).next_quality_at });
        }
        const enabled = action === 'sample_on';
        if (!router.coding.setSampling(target, family, enabled)) {
          return sendJson(res, 400, jsonError('先完成一次编程质检'));
        }
        return sendJson(res, 200, { sampling: enabled });
      }
      if (action === 'check') {
        if (!supports(target, 'chat') || cfg.require_coding || target.tools) return sendJson(res, 400, jsonError('编程模式仅支持编程首测和每日复检'));
        try {
          return sendJson(res, 200, await router.check(target));
        } catch (e) {
          return sendJson(res, 502, jsonError('基础质检未完成 · ' + upstreamProblem(e) + '。原结果保留。'));
        }
      }
      if (action === 'disable' || action === 'enable') {
        return sendJson(res, 200, router.setQuality(target, { disabled: action === 'disable' }));
      }
      if (action === 'reset' && router.quality(target).status === 'blocked') {
        if (['chat', 'responses'].some(f => router.coding.snapshot(target, f).checking)) {
          return sendJson(res, 409, jsonError('请等待正在进行的检测结束'));
        }
        router.coding.reset(target);
        return sendJson(res, 200, router.setQuality(target, { status: 'unknown' }));
      }
      return sendJson(res, 400, jsonError('unknown action'));
    }

    if (method === 'GET' && pathname === '/admin/stats') {
      const query = url.searchParams;
      const now = new Date();
      let from;
      let to = now.getTime() + 1;
      const dates = [];
      if (query.has('from') || query.has('to')) {
        from = Number(query.get('from') ?? 0);
        to = Number(query.get('to') ?? to);
        if (![from, to].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 8.64e15) || from >= to) {
          return sendJson(res, 400, jsonError('expected epoch milliseconds with from < to'));
        }
      } else {
        const days = Number(query.get('days') ?? 7);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          return sendJson(res, 400, jsonError('days must be an integer in [1, 365]'));
        }
        from = now.getTime() - days * 86400_000;
        if (query.get('calendar') === '1') {
          // Match SQLite localtime even if the browser uses a different time zone.
          for (let i = days - 1; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
            if (!dates.length) from = d.getTime();
            dates.push([d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-'));
          }
        }
      }
      const keyId = query.get('key_id');
      const page = Number(query.get('page') ?? 1);
      if ((query.has('key_id') && !/^(admin|[a-f0-9]{12})$/.test(keyId)) || !Number.isSafeInteger(page) || page < 1 || page > 1e8) {
        return sendJson(res, 400, jsonError('invalid key_id or page'));
      }
      const result = query.get('result') ?? 'all';
      const search = (query.get('q') ?? '').trim();
      if (!['all', 'error', 'success', 'local', 'multiple', 'upstream'].includes(result) || search.length > 128) {
        return sendJson(res, 400, jsonError('不支持的日志筛选条件'));
      }
      const stats = store.stats({ from, to, hourly: dates.length === 1, keyId, page, result, search, logs: query.get('logs') === '1' });
      const range = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
      if (dates.length) range.dates = dates;
      return sendJson(res, 200, { range, ...stats, pricing: pricing.info() });
    }

    if (method === 'POST' && pathname === '/admin/reload') {
      try {
        reload();
        await ready;
        return sendJson(res, 200, { reloaded: true, models: router.modelIds().length });
      } catch (e) {
        return sendJson(res, 400, jsonError(e.message, 'configuration_error'));
      }
    }

    return sendJson(res, 404, jsonError('not found', 'invalid_request_error', 'not_found'));
  }

  async function handler(req, res, apiOnly = false) {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const url = URL.parse(req.url, 'http://localhost');
    if (!url) return sendJson(res, 400, jsonError('invalid request URL'));
    // Some clients append /v1 themselves. Only normalize the public
    // endpoints, before authentication. Never redirect a POST or alias admin.
    const match = endpointPaths.exec(url.pathname);
    if (match && (apiOnly || url.pathname.startsWith('/v1/'))) url.pathname = '/v1/' + match[1];
    const { pathname } = url;
    if ((apiOnly && pathname === '/') || pathname === '/v1' || pathname === '/v1/') {
      if (req.method === 'GET') return sendJson(res, 200, { base_path: '/v1', message: apiHelp });
      return sendJson(res, 404, jsonError(apiHelp, 'invalid_request_error', 'not_found'));
    }
    if (apiOnly && !pathname.startsWith('/v1/')) return sendJson(res, 404, jsonError(apiHelp, 'invalid_request_error', 'not_found'));

    if (req.method === 'GET' && Object.hasOwn(STATIC_ROUTES, pathname)) {
      const [file, type] = STATIC_ROUTES[pathname];
      try {
        const body = await fs.promises.readFile(path.join(PUBLIC_DIR, file));
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-cache' });
          res.end(body);
        }
      } catch {
        sendJson(res, 404, jsonError('not found', 'invalid_request_error', 'not_found'));
      }
      return;
    }

    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'llmux',
        version: VERSION,
        uptime_s: Math.floor((Date.now() - startedAt) / 1000),
        models: router.modelIds().length,
      });
    }

    const token = bearer(req);
    const isAdmin = !apiOnly && Boolean(token) && safeEqual(token, adminKey.key);
    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      if (!isAdmin) {
        return sendJson(res, 401, jsonError('invalid admin key', 'authentication_error'), { 'www-authenticate': 'Bearer' });
      }
      return handleAdmin(req, res, url);
    }

    if (pathname.startsWith('/v1/')) {
      let keyInfo = null;
      if (isAdmin) keyInfo = { id: 'admin', name: 'admin' };
      else keyInfo = store.authenticate(token);
      if (!keyInfo) {
        return sendJson(res, 401, jsonError('invalid API key', 'authentication_error', 'invalid_api_key'), {
          'www-authenticate': 'Bearer',
        });
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        if (!router.modelIds().length) await ready;
        const kind = url.searchParams.get('kind');
        if (kind && !['chat', 'responses', ...media].includes(kind)) {
          return sendJson(res, 400, jsonError('不支持这个模型类型'));
        }
        const budget = store.getKey(keyInfo.id)?.limits.usd;
        const created = Math.floor(startedAt / 1000);
        return sendJson(res, 200, {
          object: 'list',
          data: router.clientModels(kind, budget ? t => ['language', 'embeddings'].includes(t.category) && pricing.rate(t.model) : null).map((id) => ({ id, object: 'model', created, owned_by: 'llmux' })),
        });
      }

      if (req.method === 'POST' && (pathname === '/v1/chat/completions' || mediaPaths.has(pathname.slice(3)) || pathname === '/v1/responses' || pathname === '/v1/responses/compact')) {
        return handleInference(req, res, url, keyInfo);
      }

      return sendJson(res, 404, jsonError('请求方法或路径不受支持。' + apiHelp, 'invalid_request_error', 'not_found'));
    }

    return sendJson(res, 404, jsonError('not found', 'invalid_request_error', 'not_found'));
  }

  const serve = apiOnly => (req, res) => {
    handler(req, res, apiOnly).catch(err => {
      console.error('Request failed:', err.message);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, jsonError('internal server error', 'api_error'));
    });
  };
  const server = http.createServer(serve(false));
  const stopMorning = scheduleMorning(async now => {
    if (!router.modelIds().length) await ready;
    await router.coding.daily(now);
  });
  const sampling = setInterval(() => {
    store.pruneContent();
    if (cfg.probe_minutes && cfg.auto_discover) router.sync(true).catch(() => console.error('Probe failed'));
    refreshPrices();
    router.coding.sample().catch(() => console.error('Scheduled check failed'));
  }, 60_000).unref();
  server.once('close', () => {
    stopMorning();
    clearInterval(sampling);
    router.retired = true;
  });
  return { server, apiHandler: serve(true), pricing, get router() { return router; }, get ready() { return ready; }, adminKey, reload, getConfig: () => cfg };
}
