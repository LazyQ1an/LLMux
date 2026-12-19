import { apiProblem, failedBeforeSend, matchesModel, readUpstreamJSON, upstreamHeaders, upstreamProblem } from './channels.js';
import { chatToResponses, chatResponse } from './chat-bridge.js';
import { prepareTools, runTools, toolsSSE } from './tool-groups.js';

const RETRY_STATUS = new Set([401, 402, 403, 404, 408, 429]);
const INPUT_ERRORS = new Set(['context_length_exceeded', 'unsupported_parameter', 'invalid_request_error', 'invalid_value']);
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

function unavailable(router, model, kind) {
  const group = router.ranked(model, kind);
  const families = kind.startsWith('chat') ? ['chat', 'responses'] : kind.startsWith('responses') ? ['responses'] : [];
  const enabled = group.filter(t => t.providerConfig.api_key && !t.quality.disabled && t.quality.status !== 'blocked');
  const checks = enabled.flatMap(t => families.map(f => router.coding.snapshot(t, f)));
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
  const reason = !group.some(t => t.providerConfig.api_key) ? '上游尚未配置密钥' :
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
  const kind = endpoint === '/embeddings' ? 'embeddings' :
    (endpoint === '/responses' ? 'responses' : 'chat') + (stream ? '_stream' : '');
  const group = router.toolGroups.get(model);
  if (group) {
    try {
      if (kind === 'embeddings') throw new Error('工具组不支持向量请求');
      options = { ...options, plan: prepareTools(group, body, endpoint === '/chat/completions') };
    } catch (e) {
      const reason = e.toolInput || kind === 'embeddings' ? e.message : '工具组请求格式无效';
      return { attempts: 0, error: { status: 400, reason,
        body: errorBody(reason, 'invalid_request_error', 'unsupported_tool_request') } };
    }
  }
  let targets = router.candidates(model, kind);
  if (endpoint === '/responses' && body.previous_response_id != null) {
    targets = targets.filter(t => router.binding(t) === options.binding);
    if (!targets.length) return { attempts: 0, error: {
      status: 409, reason: 'previous response route unavailable',
      body: errorBody('Original response route unavailable. Resend full history without previous_response_id.',
        'invalid_request_error', 'previous_response_route_unavailable'),
    } };
  }
  const bridgeKind = stream ? 'responses_stream' : 'responses';
  const compatible = endpoint === '/chat/completions'
    ? router.candidates(model, bridgeKind).filter(t => router.canBridgeChat(t)) : [];
  if (!targets.length && !compatible.length) return unavailable(router, model, kind);
  const allowed = t => !priced || priced(t.model);
  targets = targets.filter(allowed);
  const fallback = compatible.filter(allowed);
  if (!targets.length && !fallback.length) return { attempts: 0, error: { status: 429, reason: '缺少模型定价',
      body: errorBody('该密钥设置了预算，但当前模型渠道缺少定价。请联系管理员。', 'insufficient_quota', 'price_unavailable') } };
  let native;
  if (targets.length) {
    native = await dispatch(options, targets, kind, fallback.length > 0);
    if (!native?.error || native.error.status < 500 || clientSignal.aborted) return native;
  }
  const verified = fallback.filter(t => router.canBridgeChat(t));
  if (!verified.length) return native ?? unavailable(router, model, kind);
  let converted;
  try { converted = chatToResponses(body); }
  catch (error) {
    const reason = '此模型需通过 Responses 兼容 Chat。' + error.message;
    return native ?? { attempts: 0, error: { status: 400, reason,
      body: errorBody(reason, 'invalid_request_error', 'unsupported_chat_request') } };
  }
  const result = await dispatch({ ...options, body: converted, endpoint: '/responses', client: body },
    verified, bridgeKind);
  result.attempts += native?.attempts ?? 0;
  result.bridged = true;
  return result;
}

// No response bytes have been sent downstream here. Finish buffering JSON or
// wait for the first SSE data line before committing to a target.
async function dispatch({ router, model, endpoint, body, stream, clientSignal, client, plan, received }, targets, kind, hasFallback = false) {
  let attempts = 0;
  let lastError;

  for (const [index, target] of targets.entries()) {
    if (clientSignal.aborted) return { aborted: true, attempts };
    if (client ? !router.canBridgeChat(target) : !router.eligible(target, kind)) continue;
    const provider = target.providerConfig;
    const ac = new AbortController();
    const normalTimeout = target.timeout_ms ?? provider.timeout_ms ?? router.config.timeout_ms;
    const timeout = stream && (index + 1 < targets.length || hasFallback) && router.config.first_byte_timeout_ms
      ? Math.min(normalTimeout, router.config.first_byte_timeout_ms) : normalTimeout;
    const timer = setTimeout(() => ac.abort(), timeout);
    const signal = AbortSignal.any([ac.signal, clientSignal]);
    const started = performance.now();
    const tracking = router.latency.begin(target.key, kind, received);
    let streaming = false;
    attempts++;

    const rejectUpstream = (reason, quarantine = false) => {
      ac.abort();
      if (quarantine) router.blockMismatch(target);
      else router.failure(target.key, reason, kind);
      lastError = { status: 502, reason, target };
    };
    // Some gateways wrap a request error in a successful JSON or SSE response.
    // An incompatible parameter or long history shouldn't trigger paid recovery.
    const rejectInput = code => {
      ac.abort();
      const reason = apiProblem(code) ?? '上游不接受当前请求参数';
      lastError = { status: 400, reason, target, body: errorBody(reason, 'invalid_request_error', code) };
    };

    try {
      const headers = upstreamHeaders(provider);
      const connect = payload => fetch(joinUrl(provider.base_url, endpoint), {
        method: 'POST', headers, signal, redirect: 'error',
        body: JSON.stringify({ ...payload, model: target.model }),
      });
      const bridgeState = {};
      let turns = 0;
      const send = async payload => {
        if (turns++) attempts++;
        const reply = await connect(payload);
        if (!reply.ok) return reply;
        if (reply.headers.get('content-type')?.includes('text/html')) return reply;
        return readUpstreamJSON(reply);
      };
      const request = async () => {
        if (!plan) return connect(body);
        const data = await runTools(plan, target, endpoint === '/responses', send);
        if (data instanceof Response) return data;
        if (client || endpoint === '/chat/completions') return chatResponse(Response.json(data), target, client ?? body, bridgeState);
        return stream ? toolsSSE(data) : Response.json(data);
      };
      let upstream;
      try { upstream = await request(); }
      catch (error) {
        // Prefer fast failover. Only the last route can reconnect once, still
        // inside its original timeout, before any HTTP request was sent.
        if (plan || hasFallback || index + 1 < targets.length || signal.aborted || !failedBeforeSend(error) ||
            (client ? !router.canBridgeChat(target) : !router.eligible(target, kind))) throw error;
        attempts++;
        upstream = await request();
      }
      const { status } = upstream;
      if (RETRY_STATUS.has(status) || status >= 500) {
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
      const response = client && !plan && upstream.ok ? await chatResponse(upstream, target, client, bridgeState) : upstream;
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (response.ok && stream && !type.includes('application/json')) {
        const reader = response.body.getReader();
        try {
          const tap = createUsageTap(target);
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
          if (tap.failed && !tap.content) {
            if (tap.inputError) rejectInput(tap.inputError);
            else rejectUpstream(tap.malformed ? '上游流式响应格式错误' : tap.problem ?? '上游流在输出前报告失败');
            continue;
          }
          if (tap.mismatch) {
            rejectUpstream('上游返回模型不匹配', true);
            continue;
          }
          const firstChunk = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          streaming = true;
          return { response, target, attempts, firstChunk, tap, kind, bridgeState, tracking, started,
            cancel: () => ac.abort(), latency: performance.now() - started };
        } finally {
          reader.releaseLock();
        }
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (status === 400 && index < targets.length - 1) {
        let code;
        try { code = JSON.parse(buffer.toString('utf8'))?.error?.code; } catch { /* Keep original error. */ }
        if (code === 'context_length_exceeded') {
          lastError = { status, body: buffer, reason: 'context length exceeded', target };
          continue;
        }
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
          if (INPUT_ERRORS.has(payload.error?.code)) rejectInput(payload.error.code);
          else rejectUpstream(apiProblem(payload.error?.code) ?? '上游在成功状态码中返回错误');
          continue;
        }
        if (!matchesModel(target, payload.model)) {
          rejectUpstream('上游返回模型不匹配', true);
          continue;
        }
      }
      return { response, target, attempts, buffer, payload, kind, latency: performance.now() - started };
    } catch (error) {
      if (clientSignal.aborted) return { aborted: true, attempts };
      if (error.toolOutput) {
        ac.abort();
        router.failure(target.key, error.message);
        lastError = { status: 502, reason: error.message, target };
        continue;
      }
      if (error.mismatch) {
        rejectUpstream('上游返回模型不匹配', true);
        continue;
      }
      if (INPUT_ERRORS.has(error.apiCode)) {
        rejectInput(error.apiCode);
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

export function normalizeUsage(usage) {
  const toInt = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0);
  if (!usage || typeof usage !== 'object') return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const prompt = toInt(usage.prompt_tokens ?? usage.input_tokens);
  const completion = toInt(usage.completion_tokens ?? usage.output_tokens);
  let total = toInt(usage.total_tokens);
  total = Math.max(total, prompt + completion);
  const cached_tokens = toInt(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, cached_tokens };
}

/** Incrementally scans forwarded SSE text for the last `usage` object. */
export function createUsageTap(target) {
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let responseId;
  let done = false;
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
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      hasData = true;
      done = true;
      return;
    }
    try {
      const chunk = JSON.parse(data);
      const choice = chunk?.choices?.[0];
      const delta = choice?.delta ?? choice?.message;
      const visibleItem = item => item?.type === 'function_call' || item?.content?.some?.(part => part?.text || part?.refusal);
      if (delta?.content || delta?.refusal || delta?.tool_calls?.length || delta?.function_call ||
          (['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta',
            'response.reasoning_summary_text.delta'].includes(chunk?.type) && chunk.delta) ||
          (chunk?.type === 'response.output_item.added' && chunk.item?.type === 'function_call') ||
          (chunk?.type === 'response.output_item.done' && visibleItem(chunk.item)) ||
          (chunk?.type === 'response.completed' && chunk.response?.output?.some?.(visibleItem))) output = true;
      if (!output && delta?.role && !choice.finish_reason && !chunk.error) {
        if (target && !matchesModel(target, chunk.model)) mismatch = true;
        return;
      }
      if (chunk?.type === 'response.created' || chunk?.type === 'response.in_progress') {
        if (target && !matchesModel(target, chunk?.response?.model)) mismatch = true;
        return;
      }
      hasData = true;
      if (!chunk?.error && !['error', 'response.failed'].includes(chunk?.type)) content = true;
      if (typeof chunk?.response?.id === 'string') responseId = chunk.response.id;
      if (target && !matchesModel(target, chunk?.model ?? chunk?.response?.model)) mismatch = true;
      if (chunk?.type === 'response.incomplete') incomplete = true;
      if (chunk?.type === 'response.completed') done = true;
      const code = chunk?.error?.code ?? chunk?.response?.error?.code ?? chunk?.code;
      problem ??= apiProblem(code);
      if (INPUT_ERRORS.has(code)) inputError = code;
      if (chunk?.error || ['error', 'response.failed', 'response.incomplete'].includes(chunk?.type)) failed = true;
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
      if (!skipping) parseLine(buffer + decoder.decode());
      buffer = '';
      return { usage: normalizeUsage(usage), ok: done && !failed && !mismatch, responseId };
    },
  };
}
