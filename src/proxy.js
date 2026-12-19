import { normalizeUsage } from './pricing.js';
import { outputCapture } from './request-content.js';
import { autoCompact } from './compaction.js';
import { randomUUID } from 'node:crypto';
import { responsesToChat, responsesReply } from './responses-bridge.js';
import { mediaPaths, media, supports } from './models.js';
import { apiProblem, failedBeforeSend, matchesModel, problemCode, readUpstreamJSON, upstreamHeaders, upstreamProblem } from './channels.js';
import { chatToResponses, chatResponse } from './chat-bridge.js';
import { automaticTools, prepareTools, runTools, toolsSSE } from './tool-groups.js';

const RETRY_STATUS = new Set([401, 402, 403, 404, 408, 429]);
const INCOMPATIBLE = new Set(['context_length_exceeded', 'unsupported_parameter', 'unsupported_tool']);
export const INPUT_ERRORS = new Set([...INCOMPATIBLE, 'invalid_request_error', 'invalid_value', 'invalid_tool_history',
  'previous_response_not_found', 'content_filter']);
const HTTP_CAUSE = {
  401: '上游密钥无效', 402: '上游额度不足', 403: '上游拒绝访问', 404: '上游找不到模型或接口',
  408: '上游请求超时', 429: '上游限流或额度不足', 502: '上游代理异常', 503: '上游服务不可用', 504: '上游网关超时',
};

export function errorBody(message, type = 'api_error', code = null) {
  return JSON.stringify({ error: { message, type, code, param: null } });
}

export function joinUrl(base, endpoint) {
  return base + (endpoint.startsWith('/') ? endpoint : '/' + endpoint);
}

function needsTextTools(body) {
  return Boolean(body.tools?.length || body.functions?.length ||
    (body.tool_choice != null && !['none', 'auto'].includes(body.tool_choice)) ||
    body.messages?.some?.(m => m?.role === 'tool' || m?.tool_calls?.length || m?.function_call) ||
    body.input?.some?.(i => i?.type === 'function_call' || i?.type === 'function_call_output'));
}

function unavailable(router, model, kind) {
  const group = router.ranked(model, kind);
  const families = kind.startsWith('chat') ? ['chat', 'responses'] : kind.startsWith('responses') ? ['responses', 'chat'] : [];
  const enabled = group.filter(t => t.providerConfig.api_key && !t.quality.disabled && t.quality.status !== 'blocked');
  const checks = enabled.flatMap(t => families.filter(f => supports(t, f)).map(f => router.coding.snapshot(t, f)));
  const affected = checks.filter(c => c.paused && c.status === 'passed');
  const paused = affected.length > 0;
  const causes = [...new Set((paused ? affected : checks).map(c => c.incident || c.error || (c.status === 'blocked' && c.reason))
    .filter(Boolean))].slice(0, 3);
  const next = Math.min(...affected.map(c => c.next_probe_at).filter(Boolean));
  const schedule = affected.some(c => c.probing) ? '正在复测可用性' :
    affected.some(c => c.awaiting_catalog && c.next_probe_at) ? '网关同步恢复后将补测可用性' :
    Number.isFinite(next) ? '计划于 ' + new Date(next).toLocaleString('zh-CN', {
      timeZoneName: 'short', hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }) + ' 复测可用性' : '请联系管理员复测可用性';
  const mismatched = !checks.length && enabled.length && !media.has(kind);
  const reason = media.has(kind) && !group.some(t => t.category === kind && (t.type === kind || kind === 'embeddings'))
    ? '模型类型不匹配或尚未开放此接口，请管理员确认渠道类型' :
    mismatched ? '该模型不支持此对话接口，请检查渠道类型和指定协议' : !group.some(t => t.providerConfig.api_key) ? '上游尚未配置密钥' :
    !enabled.length ? '该模型的渠道已停用或隔离' : paused ? '上游网关状态异常，已通过编程质检的渠道暂时停用，' + schedule :
      '该模型没有通过所需质检的渠道';
  const detail = causes.length ? '。最近检测结果为' + causes.join('、') : '';
  const hint = kind.startsWith('responses') && router.candidates(model, 'chat').length
    ? '。可改用 Chat Completions（POST /v1/chat/completions）。'
    : '。请从 GET /v1/models 选择可用模型，或联系管理员检查渠道。';
  return { attempts: 0, error: {
    status: paused ? 503 : 400, reason: reason + detail,
    body: errorBody(reason + detail + hint, paused ? 'upstream_error' : 'configuration_error',
      paused ? 'upstream_unavailable' : 'no_eligible_channel'),
  } };
}

export async function forwardRequest(options) {
  const { router, model, endpoint, body, stream, clientSignal, priced } = options;
  const kind = mediaPaths.get(endpoint) ??
    (endpoint === '/responses' ? 'responses' : 'chat') + (stream ? '_stream' : '');
  const group = router.toolGroups.get(model);
  if (group) {
    try {
      if (media.has(kind)) throw new Error('工具组不支持向量或音视频等非对话请求');
      options = { ...options, plan: prepareTools(group, body, endpoint === '/chat/completions') };
    } catch (e) {
      const reason = e.toolInput || media.has(kind) ? e.message : '工具组请求格式无效';
      return { attempts: 0, error: { status: 400, reason,
        body: errorBody(reason, 'invalid_request_error', 'unsupported_tool_request') } };
    }
  }
  let targets = router.candidates(model, kind);
  if (endpoint === '/responses' && body.previous_response_id != null) {
    targets = targets.filter(t => (!router.usesTextTools(t, kind) || !needsTextTools(body)) && router.binding(t) === options.binding);
    if (!targets.length) return { attempts: 0, error: {
      status: 409, reason: 'previous response route unavailable',
      body: errorBody('Original response route unavailable. Resend full history without previous_response_id.',
        'invalid_request_error', 'previous_response_route_unavailable'),
    } };
  }
  const reverse = endpoint === '/responses';
  const bridgeKind = (reverse ? 'chat' : 'responses') + (stream ? '_stream' : '');
  const canBridge = t => reverse ? router.canBridgeResponses(t) : router.canBridgeChat(t);
  const compatible = media.has(kind) || body.previous_response_id != null ? [] :
    router.candidates(model, bridgeKind).filter(canBridge);
  if (!targets.length && !compatible.length) return unavailable(router, model, kind);
  const allowed = t => !priced || priced(t.model);
  targets = targets.filter(allowed);
  const fallback = compatible.filter(allowed);
  if (!targets.length && !fallback.length) return { attempts: 0, error: { status: 429, reason: '缺少模型定价',
      body: errorBody('该密钥设置了预算，但当前模型渠道缺少定价。请联系管理员。', 'insufficient_quota', 'price_unavailable') } };
  let native;
  if (targets.length) {
    native = await dispatch(options, targets, kind, fallback.length > 0);
    if (!native?.error || (native.error.status < 500 && !native.error.compatibility) || clientSignal.aborted) return native;
  }
  const verified = fallback.filter(canBridge);
  if (!verified.length) return native ?? unavailable(router, model, kind);
  let converted;
  try { converted = options.plan ? body : reverse ? responsesToChat(body) : chatToResponses(body); }
  catch (error) {
    const reason = (reverse ? '此模型需通过 Chat 兼容 Responses。' : '此模型需通过 Responses 兼容 Chat。') + error.message;
    return native ?? { attempts: 0, error: { status: 400, reason,
      body: errorBody(reason, 'invalid_request_error', reverse ? 'unsupported_responses_request' : 'unsupported_chat_request') } };
  }
  const result = await dispatch({ ...options, body: converted, endpoint: reverse ? '/chat/completions' : '/responses', reverse, client: body },
    verified, bridgeKind);
  result.attempts += native?.attempts ?? 0;
  result.bridged = reverse ? 'chat/completions' : 'responses';
  return result;
}

// Some upstreams answer a streaming request with one JSON document. Preserve
// the client's requested wire format, with the full wait measured as latency.
function bufferedEvents(data, endpoint, body) {
  if (endpoint === '/responses' && data.output?.length && data.output.every(o =>
    o?.type === 'function_call' || (o?.type === 'message' && Array.isArray(o.content)))) {
    const output = data.output.map(o => ({ ...o, id: o.id || (o.type === 'message' ? 'msg_' : 'fc_') + randomUUID() }));
    return toolsSSE({ ...data, output, status: data.status ?? 'completed' });
  }
  if (endpoint !== '/chat/completions' || !Array.isArray(data.choices) ||
      !data.choices.length || !data.choices.every(c => c?.message)) return;
  const header = { id: data.id ?? 'chatcmpl-' + randomUUID(), model: data.model,
    object: 'chat.completion.chunk', created: data.created ?? Math.floor(Date.now() / 1000) };
  const events = [data.choices.map(({ index, message }, i) => ({ index: index ?? i, finish_reason: null,
    delta: { ...message, tool_calls: message.tool_calls?.map((call, j) => ({ ...call, index: j })) } })),
    data.choices.map((c, i) => ({ index: c.index ?? i, delta: {},
      finish_reason: c.finish_reason ?? (c.message.tool_calls?.length ? 'tool_calls' : 'stop') }))];
  const frames = events.map(choices => ({ ...header, choices }));
  if (data.usage && body.stream_options?.include_usage !== false) frames.push({ ...header, choices: [], usage: data.usage });
  return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

// No response bytes have been sent downstream here. Finish buffering JSON or
// wait for the first SSE data line before committing to a target.
async function dispatch({ router, model, endpoint, body, stream, clientSignal, client, reverse, plan, form, received, trace = [], summarize, keyId, capture }, targets, kind, hasFallback = false) {
  let attempts = 0;
  let lastError;

  for (const [index, target] of targets.entries()) {
    if (clientSignal.aborted) return { aborted: true, attempts };
    const routable = () => client ? (reverse ? router.canBridgeResponses(target) : router.canBridgeChat(target))
      : router.eligible(target, kind);
    if (!routable()) continue;
    const provider = target.providerConfig;
    const autoTools = !media.has(kind) && !plan && router.usesTextTools(target, kind) && needsTextTools(client ?? body);
    const adapt = Boolean(plan || autoTools);
    const ac = new AbortController();
    const normalTimeout = target.timeout_ms ?? provider.timeout_ms ?? router.config.timeout_ms;
    const timeout = stream && !adapt && !reverse && (index + 1 < targets.length || hasFallback) && router.config.first_byte_timeout_ms
      ? Math.min(normalTimeout, router.config.first_byte_timeout_ms) : normalTimeout;
    let timer;
    const signal = AbortSignal.any([ac.signal, clientSignal]);
    const started = performance.now();
    const tracking = router.latency.begin(target.key, kind, received);
    let streaming = false;
    let step;
    const finishStep = reason => {
      if (!step) return;
      step.ms = Math.round(performance.now() - step.start);
      delete step.start;
      if (reason) step.reason = reason;
    };

    const rejectUpstream = (reason, quarantine = false) => {
      ac.abort();
      if (quarantine) router.blockMismatch(target);
      else router.failure(target.key, reason, kind);
      lastError = { status: 502, reason, target };
    };
    // Some gateways wrap a request error in a successful JSON or SSE response.
    // An incompatible parameter or long history shouldn't trigger paid recovery.
    const rejectInput = (code, status = 400) => {
      ac.abort();
      const reason = code === 'context_length_exceeded' && (body.previous_response_id || body.conversation)
        ? '上游会话超出上下文限制。请去掉会话引用并重发完整历史，以便 LLMux 压缩。'
        : apiProblem(code) ?? '上游不接受当前请求参数';
      lastError = { status, reason, target, compatibility: INCOMPATIBLE.has(code),
        body: errorBody(reason, 'invalid_request_error', code) };
    };

    try {
      // Each candidate gets a fresh view of the original request. Compact tool
      // history before its structured exchanges are encoded as plain text.
      const chat = plan && client ? !reverse : endpoint === '/chat/completions';
      const prepared = media.has(kind) ? { body } :
        autoCompact(body, target, router.sources.get(target.provider).compact, chat);
      if (prepared.info && summarize) {
        await summarize({ candidate: prepared, target, endpoint, router, model, keyId, trace, signal: clientSignal });
        if (clientSignal.aborted) return { aborted: true, attempts };
        if (!routable() || router.retired) continue;
      }
      // A slow auxiliary request must not exhaust the main generation deadline.
      timer = setTimeout(() => ac.abort(), timeout);
      const activePlan = autoTools ? prepareTools(automaticTools, prepared.body, chat)
        : plan && prepared.info ? prepareTools(plan.group, prepared.body, chat) : plan;
      const headers = upstreamHeaders(provider);
      if (form) headers.delete('content-type');
      const connect = async payload => {
        finishStep();
        attempts++;
        step = { provider: target.provider, model: target.model, api: endpoint.slice(1), start: performance.now() };
        if (autoTools) step.text_tools = true;
        if (prepared.info) step.compact = prepared.info;
        trace.push(step);
        if (form) form.set('model', target.model);
        const reply = await fetch(joinUrl(provider.base_url, endpoint), {
          method: 'POST', headers, signal, redirect: 'error',
          body: form ?? JSON.stringify({ ...payload, model: target.model }),
        });
        step.status = reply.status;
        return reply;
      };
      const bridgeState = {};
      const sourceCapture = capture && (adapt || client) ? outputCapture() : undefined;
      const send = async payload => {
        if (step) step.local_tool = true;
        const reply = await connect(payload);
        if (!reply.ok) return reply;
        if (reply.headers.get('content-type')?.includes('text/html')) return reply;
        const data = await readUpstreamJSON(reply);
        if (typeof data?.model === 'string' && matchesModel(target, data.model)) sourceCapture?.collect(data);
        return data;
      };
      const request = async () => {
        if (!adapt) return connect(prepared.body);
        const data = await runTools(activePlan, target, endpoint === '/responses', send);
        if (data instanceof Response) return data;
        if (!reverse && (client || endpoint === '/chat/completions')) return chatResponse(Response.json(data), target, client ?? body, bridgeState);
        return stream ? toolsSSE(data) : Response.json(data);
      };
      let upstream;
      try { upstream = await request(); }
      catch (error) {
        // Prefer fast failover. Only the last route can reconnect once, still
        // inside its original timeout, before any HTTP request was sent.
        if (adapt || hasFallback || index + 1 < targets.length || signal.aborted || !failedBeforeSend(error) ||
            !routable()) throw error;
        step.reason = upstreamProblem(error);
        upstream = await request();
      }
      const { status } = upstream;
      if (RETRY_STATUS.has(status) || status === 405 || status >= 500) {
        // A failing upstream may leave its error body open indefinitely.
        const reason = (HTTP_CAUSE[status] ?? '上游服务异常') + ' (HTTP ' + status + ')';
        router.failure(target.key, reason, kind);
        lastError = { status: status === 504 ? 504 : 503, reason, target };
        ac.abort();
        continue;
      }
      if (upstream.ok && upstream.headers.get('content-type')?.includes('text/html')) {
        rejectUpstream('上游返回网页，预期为 API 响应');
        continue;
      }
      if (sourceCapture) bridgeState.capture = sourceCapture;
      const response = client && !adapt && upstream.ok
        ? reverse ? await responsesReply(upstream, target, client, sourceCapture) : await chatResponse(upstream, target, client, bridgeState)
        : upstream;
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (response.ok && stream && !type.includes('application/json')) {
        const reader = response.body.getReader();
        try {
          const streamCapture = capture ? outputCapture() : undefined;
          const tap = createUsageTap(target, streamCapture, (client ?? body).n);
          // A TCP chunk may contain only a heartbeat or part of the model ID.
          // Keep the normal first-byte timeout active and cap the pending prefix.
          const chunks = [];
          let size = 0;
          while (!tap.hasData && size < 1024 * 1024) {
            const part = await reader.read();
            if (part.done) {
              tap.finish();
              if (!tap.hasData) throw new Error('empty upstream stream');
              break;
            }
            chunks.push(part.value);
            size += part.value.length;
            tap.push(part.value);
          }
          if (!tap.hasData) {
            rejectUpstream('上游流未在前 1 MiB 内返回有效数据');
            continue;
          }
          if (tap.mismatch) {
            rejectUpstream('上游返回模型不匹配', true);
            continue;
          }
          if (tap.failed && !tap.content) {
            if (tap.inputError) {
              rejectInput(tap.inputError);
              if (!lastError.compatibility) break;
            } else if (tap.incomplete) {
              rejectInput('invalid_request_error');
              break;
            }
            else rejectUpstream(tap.malformed ? '上游流式响应格式错误' : tap.problem ?? '上游流在输出前报告失败');
            continue;
          }
          const firstChunk = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          streaming = true;
          return { response, target, attempts, firstChunk, tap, kind, bridgeState, tracking, started, streamCapture, sourceCapture, textTools: adapt,
            cancel: () => ac.abort(), latency: performance.now() - started };
        } finally {
          reader.releaseLock();
        }
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!response.ok) {
        let detail;
        try { detail = JSON.parse(buffer.toString('utf8')); } catch { /* Never echo an upstream error page. */ }
        const code = problemCode(detail, status);
        if (code && !INPUT_ERRORS.has(code)) {
          rejectUpstream(apiProblem(code));
          continue;
        }
        if (code) {
          rejectInput(code, status);
          if (!lastError.compatibility) break;
          continue;
        }
        const reason = '上游拒绝请求 (HTTP ' + status + ')，请检查接口、模型参数和工具历史';
        lastError = { status, reason, target, body: errorBody(reason, 'invalid_request_error', 'upstream_rejected') };
        break;
      }
      if (kind === 'speech' && (/^audio\//.test(type) || type.startsWith('application/octet-stream')) && buffer.length) {
        return { response, target, attempts, buffer, kind, latency: performance.now() - started };
      }
      if (kind === 'transcriptions' && /^text\/(?:plain|vtt)/.test(type) && buffer.length) {
        return { response, target, attempts, buffer, kind, latency: performance.now() - started };
      }
      let payload;
      if (response.ok) {
        try { payload = JSON.parse(buffer.toString('utf8')); } catch { /* Handled below. */ }
        // Intermediaries sometimes return 200 with a login page or a broken
        // response. Do not treat that as a successful low-latency sample.
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          rejectUpstream('上游返回无效 JSON');
          continue;
        }
        if (payload.error || (endpoint === '/responses' && payload.status === 'failed')) {
          const code = problemCode(payload);
          if (INPUT_ERRORS.has(code)) {
            rejectInput(code);
            if (!lastError.compatibility) break;
          } else rejectUpstream(apiProblem(code) ?? '上游在成功状态码中返回错误');
          continue;
        }
        if ((endpoint === '/chat/completions' && Array.isArray(payload.choices) && !payload.choices.length) ||
            (endpoint === '/responses' && (payload.status === 'cancelled' ||
              (payload.status === 'completed' && Array.isArray(payload.output) && !payload.output.length)))) {
          rejectUpstream('上游未返回有效输出');
          continue;
        }
        if (kind === 'speech' || (kind === 'images' && !payload.data?.length) ||
            (kind === 'rerank' && !Array.isArray(payload.results ?? payload.data)) ||
            (kind === 'transcriptions' && typeof payload.text !== 'string')) {
          rejectUpstream('上游返回的内容与请求接口不符');
          continue;
        }
        if (!matchesModel(target, payload.model)) {
          rejectUpstream('上游返回模型不匹配', true);
          continue;
        }
      }
      if (stream && !client && !adapt) {
        const events = bufferedEvents(payload, endpoint, body);
        if (events) return { response: events, target, attempts, buffer: Buffer.from(await events.arrayBuffer()),
          payload, kind, latency: performance.now() - started };
      }
      return { response, target, attempts, buffer, payload, kind, sourceCapture, textTools: adapt, latency: performance.now() - started };
    } catch (error) {
      if (clientSignal.aborted) return { aborted: true, attempts };
      if (error.compactCode || error.toolInput) {
        const reason = error.message;
        trace.push({ provider: target.provider, model: target.model, api: endpoint.slice(1), reason,
          local_rejection: true, ms: Math.round(performance.now() - started) });
        lastError = { status: 400, reason, target, compatibility: true,
          body: errorBody(reason, 'invalid_request_error', error.compactCode ?? 'invalid_tool_history') };
        continue;
      }
      if (error.toolOutput) {
        ac.abort();
        router.failure(target.key, error.message, kind, false);
        lastError = { status: 502, reason: error.message, target };
        continue;
      }
      if (error.mismatch) {
        rejectUpstream('上游返回模型不匹配', true);
        continue;
      }
      if (INPUT_ERRORS.has(error.apiCode)) {
        rejectInput(error.apiCode);
        if (!lastError.compatibility) break;
        continue;
      }
      const timedOut = ac.signal.aborted;
      ac.abort();
      const message = timedOut ? '上游响应超时 (' + timeout + ' ms)' :
        error.message === 'empty upstream stream' ? '上游未返回有效流式数据' : upstreamProblem(error);
      router.failure(target.key, message, kind);
      lastError = {
        status: timedOut ? 504 : 502,
        reason: message,
        target,
      };
    } finally {
      finishStep(clientSignal.aborted ? '客户端断开' : lastError?.target === target ? lastError.reason : null);
      if (!streaming) tracking.end();
      clearTimeout(timer);
    }
  }

  if (lastError && !lastError.body) {
    lastError.body = errorBody('上游网关状态异常，当前模型没有可用渠道。最后一次失败原因为' +
      lastError.reason + '，请稍后重试。', 'upstream_error', 'upstream_unavailable');
  }
  return lastError ? { error: lastError, attempts } : unavailable(router, model, kind);
}

export { normalizeUsage };

/** Incrementally scans forwarded SSE text for the last `usage` object. */
export function createUsageTap(target, capture, expectedChoices = 1) {
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let responseId;
  let done = false;
  let closedEvent = false;
  const finishedChoices = new Set();
  const seenChoices = new Set();
  let failed = false;
  let problem;
  let inputError;
  let mismatch = false;
  let hasData = false;
  let content = false;
  let output = false;
  let incomplete = false;
  let malformed = false;
  let skipping = false;
  const maxLine = 1024 * 1024;

  function parseLine(line) {
    if (line === '' || line === '\r') {
      if (done) closedEvent = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      hasData = true;
      if (!content && !done) failed = true;
      done = true;
      return;
    }
    try {
      const chunk = JSON.parse(data);
      capture?.event(chunk);
      for (const [index, item] of (Array.isArray(chunk?.choices) ? chunk.choices : []).entries()) {
        const key = item?.index ?? index;
        if (item?.delta || item?.message || item?.finish_reason) seenChoices.add(key);
        if (item?.finish_reason) finishedChoices.add(key);
      }
      const visibleChoice = item => {
        const delta = item?.delta ?? item?.message;
        return delta?.content || delta?.refusal || delta?.tool_calls?.length || delta?.function_call;
      };
      const visibleItem = item => item?.type === 'function_call' || item?.content?.some?.(part => part?.text || part?.refusal);
      if (chunk?.choices?.some?.(visibleChoice) ||
          (['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta',
            'response.audio.delta'].includes(chunk?.type) && chunk.delta) ||
          (chunk?.type === 'response.output_text.done' && chunk.text) ||
          (chunk?.type === 'response.output_item.added' && chunk.item?.type === 'function_call') ||
          (chunk?.type === 'response.output_item.done' && visibleItem(chunk.item)) ||
          (chunk?.type === 'response.completed' && chunk.response?.output?.some?.(visibleItem))) output = true;
      if (output) content = true;
      if (typeof chunk?.response?.id === 'string') responseId = chunk.response.id;
      if (target && !matchesModel(target, chunk?.model ?? chunk?.response?.model)) mismatch = true;
      if (chunk?.type === 'response.incomplete') incomplete = true;
      if (chunk?.type === 'response.completed') {
        done = true;
        if (!output && Array.isArray(chunk.response?.output) && !chunk.response.output.length) failed = true;
      }
      const code = chunk?.error || chunk?.response?.error || chunk?.type === 'error' ? problemCode(chunk) : undefined;
      problem ??= apiProblem(code);
      if (INPUT_ERRORS.has(code)) inputError = code;
      if (chunk?.error || chunk?.response?.error || ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(chunk?.type)) failed = true;
      hasData = output || failed || mismatch || done;
      const current = chunk?.usage ?? chunk?.response?.usage;
      if (current) usage = current;
    } catch {
      malformed = true;
      hasData = true;
      failed = true;
    }
  }

  return {
    get hasData() { return hasData; },
    get terminal() { return done && closedEvent && !failed && !mismatch; },
    get chatFinished() {
      return content && finishedChoices.size >= (Number.isSafeInteger(expectedChoices) ? expectedChoices : 1) &&
        finishedChoices.size === seenChoices.size && !failed && !mismatch;
    },
    get output() { return output; },
    get failed() { return failed; },
    get problem() { return problem; },
    get inputError() { return inputError; },
    get malformed() { return malformed; },
    get incomplete() { return incomplete; },
    get content() { return content; },
    get mismatch() { return mismatch; },
    push(value) {
      const lines = decoder.decode(value, { stream: true }).split('\n');
      for (const [i, line] of lines.entries()) {
        // Cap inspection memory even when an upstream never emits a newline.
        if (buffer.length + line.length > maxLine) skipping = true;
        if (!skipping) buffer += line;
        if (i < lines.length - 1) {
          if (!skipping) parseLine(buffer);
          buffer = '';
          skipping = false;
        }
      }
    },
    finish() {
      const lastLine = buffer + decoder.decode();
      if (!skipping && lastLine) parseLine(lastLine);
      buffer = '';
      return { usage: normalizeUsage(usage), ok: done && !failed && !mismatch, responseId, needsDelimiter: done && !closedEvent };
    },
  };
}
