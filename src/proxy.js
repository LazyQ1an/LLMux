import { apiProblem, matchesModel, upstreamHeaders, upstreamProblem } from './channels.js';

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

// No response bytes have been sent downstream here. Finish buffering JSON or
// wait for the first SSE data line before committing to a target.
export async function forwardRequest({ router, model, endpoint, body, stream, clientSignal, binding, priced }) {
  const kind = endpoint === '/embeddings' ? 'embeddings' :
    (endpoint === '/responses' ? 'responses' : 'chat') + (stream ? '_stream' : '');
  let targets = router.candidates(model, kind);
  if (endpoint === '/responses' && body.previous_response_id != null) {
    targets = targets.filter(t => router.binding(t) === binding);
    if (!targets.length) return { attempts: 0, error: {
      status: 409, reason: 'previous response route unavailable',
      body: errorBody('Original response route unavailable. Resend full history without previous_response_id.',
        'invalid_request_error', 'previous_response_route_unavailable'),
    } };
  }
  if (priced && targets.length) {
    targets = targets.filter(t => priced(t.model));
    if (!targets.length) return { attempts: 0, error: { status: 429, reason: '缺少模型定价',
      body: errorBody('该密钥设置了预算，但当前模型渠道缺少定价。请联系管理员。', 'insufficient_quota', 'price_unavailable') } };
  }
  let attempts = 0;
  let lastError;

  for (const [index, target] of targets.entries()) {
    if (clientSignal.aborted) return { aborted: true, attempts };
    if (!router.eligible(target, kind)) continue;
    const provider = target.providerConfig;
    const ac = new AbortController();
    const normalTimeout = target.timeout_ms ?? provider.timeout_ms ?? router.config.timeout_ms;
    const timeout = stream && index + 1 < targets.length && router.config.first_byte_timeout_ms
      ? Math.min(normalTimeout, router.config.first_byte_timeout_ms) : normalTimeout;
    const timer = setTimeout(() => ac.abort(), timeout);
    const signal = AbortSignal.any([ac.signal, clientSignal]);
    const started = performance.now();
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
      const response = await fetch(joinUrl(provider.base_url, endpoint), {
        method: 'POST', headers, signal, redirect: 'error',
        body: JSON.stringify({ ...body, model: target.model }),
      });
      const { status } = response;
      if (RETRY_STATUS.has(status) || status >= 500) {
        // A failing upstream may leave its error body open indefinitely.
        const reason = (HTTP_CAUSE[status] ?? '上游服务异常') + ' (HTTP ' + status + ')';
        router.failure(target.key, reason, kind);
        lastError = { status: status === 504 ? 504 : 503, reason, target };
        ac.abort();
        continue;
      }
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (response.ok && type.includes('text/html')) {
        rejectUpstream('上游返回网页，预期为 API 响应');
        continue;
      }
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
          return { response, target, attempts, firstChunk, tap, kind, cancel: () => ac.abort(), latency: performance.now() - started };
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
      const timedOut = ac.signal.aborted;
      const message = timedOut ? '上游响应超时 (' + timeout + ' ms)' :
        error.message === 'empty upstream stream' ? '上游未返回有效流式数据' : upstreamProblem(error);
      router.failure(target.key, message, kind);
      lastError = {
        status: timedOut ? 504 : 502,
        reason: message,
        target,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (lastError && !lastError.body) {
    lastError.body = errorBody('上游网关状态异常，当前模型没有可用渠道。最后一次失败原因为' +
      lastError.reason + '，请稍后重试。', 'upstream_error', 'upstream_unavailable');
  }
  const group = router.ranked(model, kind);
  const paused = group.some(t => kind !== 'embeddings' && router.coding.get(t, kind.startsWith('responses') ? 'responses' : 'chat')?.paused);
  const reason = paused ? '上游网关状态异常，模型渠道暂停中，等待复检' :
    group.every(t => !t.providerConfig.api_key) ? '上游尚未配置密钥' : '该接口没有已启用且符合质检要求的渠道';
  const other = endpoint === '/responses' ? 'chat' : 'responses';
  const hint = !lastError && kind !== 'embeddings' && router.candidates(model, other).length
    ? '。该模型可改用 ' + (other === 'responses' ? 'Responses（POST /v1/responses）' : 'Chat Completions（POST /v1/chat/completions）') + '。'
    : '，请稍后重试或联系管理员。';
  return {
    error: lastError ?? {
      status: 503,
      reason,
      body: errorBody(reason + hint, paused ? 'upstream_error' : 'configuration_error',
        paused ? 'upstream_unavailable' : 'no_eligible_channel'),
    },
    attempts,
  };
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
