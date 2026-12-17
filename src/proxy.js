import { matchesModel, upstreamHeaders } from './channels.js';

const RETRY_STATUS = new Set([401, 403, 408, 429, 500, 502, 503, 504]);

export function errorBody(message, type = 'api_error', code = null) {
  return JSON.stringify({ error: { message, type, code, param: null } });
}

export function joinUrl(base, endpoint) {
  return base + (endpoint.startsWith('/') ? endpoint : '/' + endpoint);
}

// No response bytes have been sent downstream here. Finish buffering JSON or
// wait for the first SSE data line before committing to a target.
export async function forwardRequest({ router, model, endpoint, body, stream, clientSignal, binding }) {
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
  let attempts = 0;
  let lastError;

  for (const [index, target] of targets.entries()) {
    if (clientSignal.aborted) return { aborted: true, attempts };
    if (!router.eligible(target, kind)) continue;
    const provider = target.providerConfig;
    const ac = new AbortController();
    const timeout = target.timeout_ms ?? provider.timeout_ms ?? router.config.timeout_ms;
    const timer = setTimeout(() => ac.abort(), timeout);
    const signal = AbortSignal.any([ac.signal, clientSignal]);
    const started = performance.now();
    attempts++;

    const rejectUpstream = (reason, quarantine = false) => {
      ac.abort();
      if (quarantine) router.blockMismatch(target);
      else router.failure(target.key, reason);
      lastError = { status: 502, reason, body: errorBody(reason, 'upstream_error'), target };
    };

    try {
      const headers = upstreamHeaders(provider);
      const response = await fetch(joinUrl(provider.base_url, endpoint), {
        method: 'POST', headers, signal, redirect: 'error',
        body: JSON.stringify({ ...body, model: target.model }),
      });
      const { status } = response;
      if (RETRY_STATUS.has(status) && index < targets.length - 1) {
        // A failing upstream may leave its error body open indefinitely.
        router.failure(target.key, `upstream HTTP ${status}`);
        lastError = { status, body: errorBody(`upstream HTTP ${status}`, 'upstream_error'), target };
        ac.abort();
        continue;
      }
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (response.ok && type.includes('text/html')) {
        rejectUpstream('unexpected upstream HTML');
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
          while (!tap.hasData && size < 64 * 1024) {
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
          if (tap.mismatch) {
            rejectUpstream('upstream model mismatch', true);
            continue;
          }
          const firstChunk = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          return { response, target, attempts, firstChunk, tap, kind, latency: performance.now() - started };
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
          rejectUpstream('invalid upstream JSON');
          continue;
        }
        if (payload.error && !(endpoint === '/responses' && payload.status === 'failed')) {
          rejectUpstream('upstream returned an error payload');
          continue;
        }
        if (!matchesModel(target, payload.model)) {
          rejectUpstream('upstream model mismatch', true);
          continue;
        }
      } else if (RETRY_STATUS.has(status)) router.failure(target.key, `upstream HTTP ${status}`);
      return { response, target, attempts, buffer, payload, kind, latency: performance.now() - started };
    } catch {
      if (clientSignal.aborted) return { aborted: true, attempts };
      const timedOut = ac.signal.aborted;
      const message = timedOut ? `upstream timed out after ${timeout}ms` : 'upstream connection failed';
      router.failure(target.key, message);
      lastError = {
        status: timedOut ? 504 : 502,
        reason: message,
        body: errorBody(`upstream ${target.key} failed: ${message}`, 'upstream_error'),
        target,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    error: lastError ?? {
      status: 503,
      reason: 'no eligible channel',
      body: errorBody(`no eligible channel for model "${model}"`, 'configuration_error'),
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
  if (!total) total = prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

/** Incrementally scans forwarded SSE text for the last `usage` object. */
export function createUsageTap(target) {
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let responseId;
  let done = false;
  let failed = false;
  let mismatch = false;
  let hasData = false;
  let skipping = false;
  const maxLine = 1024 * 1024;

  function parseLine(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    hasData = true;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    try {
      const chunk = JSON.parse(data);
      if (typeof chunk?.response?.id === 'string') responseId = chunk.response.id;
      if (target && !matchesModel(target, chunk?.model ?? chunk?.response?.model)) mismatch = true;
      if (chunk?.type === 'response.completed') done = true;
      if (chunk?.error || ['error', 'response.failed', 'response.incomplete'].includes(chunk?.type)) failed = true;
      const current = chunk?.usage ?? chunk?.response?.usage;
      if (current) usage = current;
    } catch {
      // Pass through non-JSON events unchanged.
    }
  }

  return {
    get hasData() { return hasData; },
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
