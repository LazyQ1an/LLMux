import { randomInt } from 'node:crypto';

// Only DNS and connection establishment failures prove that the POST was
// never sent. A read timeout or reset could follow a billable generation.
export function failedBeforeSend(error) {
  const beforeSend = cause => {
    if (Array.isArray(cause?.errors)) return cause.errors.length > 0 && cause.errors.every(beforeSend);
    if (cause?.code === 'UND_ERR_CONNECT_TIMEOUT') return true;
    if (cause?.syscall === 'getaddrinfo') return ['ENOTFOUND', 'EAI_AGAIN'].includes(cause.code);
    return cause?.syscall === 'connect' &&
      ['ETIMEDOUT', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(cause.code);
  };
  return beforeSend(error?.cause);
}

// Only expose fixed labels. Fetch and parser errors may include upstream data.
export function upstreamProblem(error) {
  if (/^HTTP [1-5]\d{2}$/.test(error?.message)) return error.message;
  if (error?.name === 'TimeoutError') return '请求超时';
  const code = error?.cause?.code ?? error?.code;
  if (code === 'ERR_HTTP2_STREAM_ERROR' || code === 'ERR_HTTP2_GOAWAY_SESSION') return '上游 HTTP/2 流中断';
  if (['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID'].includes(code)) return '上游 TLS 证书不在有效期内';
  if (['ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(code)) return '上游 TLS 证书校验失败';
  if (['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return '等待上游响应超时';
  if (code === 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH') return '上游响应长度不符';
  if (code === 'ETIMEDOUT' && (error.cause ?? error).syscall === 'read') return '等待上游响应超时';
  if (['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return '连接超时';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return '域名解析失败';
  if (['ECONNRESET', 'UND_ERR_SOCKET'].includes(code)) return '连接中断';
  if (['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return '上游连接失败';
  if (failedBeforeSend(error)) return '上游连接失败';
  if (error instanceof SyntaxError) return '上游数据格式错误';
  switch (error?.message) {
    case 'Incomplete response': return '上游响应不完整';
    case 'No generated text': return '可用性检查未收到有效文本';
    case 'API error': return apiProblem(error.apiCode) ?? '上游返回错误事件';
    case 'Upstream metadata too large': return '上游响应过大';
    case 'Empty catalog': return '返回空列表，已保留上次模型';
    case 'No models': return '上游未返回可用模型，请检查密钥权限或模型列表地址';
    case 'Invalid model list':
    case 'Missing model IDs': return '模型列表格式错误';
    default: return '上游请求失败';
  }
}

// Never include a provider's free-form message or unknown code in diagnostics.
export function apiProblem(code) {
  switch (code) {
    case 'invalid_api_key': return '上游密钥无效';
    case 'insufficient_quota': return '上游额度不足';
    case 'rate_limit_exceeded': return '上游限流';
    case 'model_not_found': return '上游找不到模型或未授权';
    case 'context_length_exceeded': return '输入超过上游上下文长度';
    case 'unsupported_parameter': return '上游不支持请求参数';
    case 'unsupported_tool': return '上游不支持所请求的工具或工具选择方式';
    case 'invalid_tool_history': return '工具调用和返回结果未对应，请发送完整的调用历史';
    case 'invalid_request_error': return '上游不接受当前请求格式，请检查接口、消息和参数';
    case 'invalid_value': return '上游不接受参数值，请检查请求参数';
    case 'previous_response_not_found': return '上游无法续接该会话，请改发完整历史';
    case 'content_filter': return '上游内容策略拒绝了本次请求';
    case 'model_unavailable': return '上游当前无法提供该模型';
    case 'server_error': return '上游服务内部错误';
    case 'upstream_stream_failed': return '上游 HTTP/2 流中断';
  }
}

// Inspect free-form errors locally, but only persist and return known codes.
export function problemCode(data, status) {
  const err = data?.error ?? data?.response?.error ?? data;
  const code = err?.code ?? err?.type;
  const message = (typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '').slice(0, 2048);
  if (/HTTP\/2.{0,50}(?:stream failed|stream error|reset)|\b(?:RST_STREAM|GOAWAY)\b/i.test(message)) return 'upstream_stream_failed';
  if (apiProblem(code) && code !== 'invalid_request_error') return code;
  if (status === 413 || /context (?:length|window)|too many (?:input )?tokens|input (?:is )?too long|上下文.{0,8}(超|长)/i.test(message)) return 'context_length_exceeded';
  if (/no tool (?:call|output)|missing.{0,20}tool_call_id|tool.{0,16}must be followed/i.test(message)) return 'invalid_tool_history';
  if (/previous_response_id.{0,50}(?:not found|does not exist)/i.test(message)) return 'previous_response_not_found';
  if (/content[_ ](?:filter|policy)|safety policy/i.test(message)) return 'content_filter';
  if (/(?:\btools?\b|tool_choice|function calling).{0,32}(?:not supported|unsupported)|(?:does not support|unsupported).{0,32}(?:\btools?\b|tool_choice|function calling)|不支持(?:工具|函数)调用/i.test(message)) return 'unsupported_tool';
  if (/unsupported (?:parameter|value|argument)|unknown parameter|unrecognized request argument|is not supported with this model/i.test(message)) return 'unsupported_parameter';
  if (/no available channel|model.{0,30}(?:not found|not available)|无可用渠道|模型不存在/i.test(message)) return 'model_unavailable';
  return apiProblem(code) ? code : undefined;
}

function checked(value) {
  if (value?.error || value?.status === 'failed' || ['response.failed', 'error'].includes(value?.type)) {
    const apiCode = problemCode(value);
    throw Object.assign(new Error('API error'), { apiCode });
  }
  if (['response.incomplete', 'response.cancelled'].includes(value?.type) || ['incomplete', 'cancelled'].includes(value?.status)) throw new Error('Incomplete response');
  return value;
}

export function upstreamHeaders(provider) {
  const headers = new Headers({
    'content-type': 'application/json',
    authorization: `Bearer ${provider.api_key}`,
  });
  for (const [k, v] of Object.entries(provider.headers)) headers.set(k, v);
  return headers;
}

async function upstreamJSON(provider, path, body, timeout) {
  const res = await fetch(provider.base_url + path, {
    method: body ? 'POST' : 'GET',
    headers: upstreamHeaders(provider),
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
    redirect: 'error',
  });
  if (!res.ok) {
    if (res.status === 400 || res.status === 422) {
      try { await readUpstreamJSON(res, 64 * 1024); }
      catch (error) {
        if (error.apiCode === 'unsupported_tool' || error.apiCode === 'upstream_stream_failed') throw error;
      }
    }
    if (!res.bodyUsed) await res.body?.cancel();
    throw new Error('HTTP ' + res.status);
  }
  return readUpstreamJSON(res, body ? 1024 * 1024 : 8 * 1024 * 1024);
}

export async function readUpstreamJSON(res, limit = 8 * 1024 * 1024, onUsage) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Upstream metadata too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    const items = new Map();
    let initial;
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event?.response?.usage) onUsage?.(event.response.usage);
      checked(event);
      if (event.type === 'response.created') initial = event.response;
      const i = event.output_index ?? 0;
      const item = items.get(i);
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        items.set(i, event.item);
      } else if (event.type === 'response.function_call_arguments.delta' && item?.type === 'function_call') {
        item.arguments = (item.arguments ?? '') + event.delta;
      } else if (event.type === 'response.function_call_arguments.done' && item) {
        item.arguments = event.arguments;
      } else if (['response.output_text.delta', 'response.output_text.done'].includes(event.type)) {
        const message = item ?? { type: 'message', content: [] };
        if (message.type !== 'message') continue;
        message.content ??= [];
        const index = event.content_index ?? 0;
        if (!Number.isInteger(index) || index < 0 || index > 1024) throw new Error('Incomplete response');
        const part = message.content[index] ??= { type: 'output_text', text: '' };
        part.text = event.text ?? (part.text + event.delta);
        items.set(i, message);
      } else if (event.type === 'response.completed') {
        const result = checked(event.response);
        if (!result) throw new Error('Incomplete response');
        if (!result.model && initial?.model) result.model = initial.model;
        if (!result.output?.length && items.size) result.output = [...items.values()];
        return result;
      }
    }
    throw new Error('Incomplete response');
  }
  const data = JSON.parse(text);
  if (data?.usage) onUsage?.(data.usage);
  return checked(data);
}

export async function listModels(provider) {
  const data = await upstreamJSON(provider, '/models', undefined, Math.min(provider.timeout_ms ?? 15000, 15000));
  const list = Array.isArray(data) ? data : data?.data ?? data?.models;
  if (!Array.isArray(list)) throw new Error('Invalid model list');
  const ids = list.map(m => typeof m === 'string' ? m : m?.id ?? m?.name)
    .filter(id => typeof id === 'string' && id.trim() && id.length <= 512 && !/[\x00-\x1f\x7f]/.test(id) &&
      !(provider.api_key.length >= 8 && id.includes(provider.api_key)) && !/^(?:sk-|Bearer\s)/i.test(id)).map(id => id.trim());
  if (!ids.length && list.length) throw new Error('Missing model IDs');
  return [...new Set(ids)].sort();
}

// Equivalent aliases must be declared explicitly. A dated snapshot of an
// unversioned ID is common and does not by itself indicate substitution.
export function matchesModel(target, reported) {
  if (!reported || typeof reported !== 'string') return true;
  const aliases = target.providerConfig.aliases;
  const canonical = id => (Object.hasOwn(aliases, id) ? aliases[id] : id).toLowerCase();
  const expected = canonical(target.model);
  return canonical(reported) === expected || canonical(reported.replace(/-\d{4}-\d\d-\d\d$/, '')) === expected;
}

// A liveness probe exercises the actual model endpoint, with no tools or
// customer history. Any non-empty generated text is sufficient.
export async function checkAvailability(target, family, timeout) {
  const responses = family === 'responses';
  const input = [{ role: 'user', content: 'Reply OK.' }];
  const start = performance.now();
  const data = await upstreamJSON(target.providerConfig, responses ? '/responses' : '/chat/completions', {
    model: target.model,
    ...(responses ? { input, stream: true, store: false, max_output_tokens: 128 }
      : { messages: input, stream: false, max_completion_tokens: 128 }),
  }, Math.min(timeout, 30000));
  if (!matchesModel(target, data?.model)) return { error: '返回模型与请求不符', mismatch: true };
  const text = responses
    ? data?.output?.find?.(item => item.type === 'message')?.content?.find?.(c => c.type === 'output_text')?.text
    : data?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('No generated text');
  return { latency_ms: Math.round(performance.now() - start) };
}

// No user prompt is sent to the evaluator. Only the aggregate score is stored.
export async function checkQuality(target, timeout) {
  const a = randomInt(21, 61);
  const b = randomInt(11, 20);
  const code = String(randomInt(10000, 99999));
  const tests = [
    [`Compute ${a} * ${b} - 7. Reply only with the integer.`, String(a * b - 7)],
    [`Reverse the digits of ${code}. Keep leading zeroes. Output only the reversed digits.`, [...code].reverse().join('')],
    [`Rows: A=${a}, B=${a + 6}, C=${a - 3}. Output only the row letters in increasing order of value, no separators.`, 'CAB'],
  ];
  let score = 0;
  const start = performance.now();
  for (const [content, answer] of tests) {
    const result = await upstreamJSON(target.providerConfig, '/chat/completions', {
      model: target.model, messages: [{ role: 'user', content }], stream: false,
    }, timeout);
    if (typeof result?.model !== 'string' || !result.model.trim()) {
      return { status: 'blocked', reason: '质检未返回模型名', checked_at: Date.now() };
    }
    if (!matchesModel(target, result.model)) {
      return { status: 'blocked', reason: '返回模型与请求不符', checked_at: Date.now() };
    }
    const output = result?.choices?.[0]?.message?.content;
    if (typeof output === 'string' && output.trim() === answer) score++;
  }
  return {
    score, status: score === tests.length ? 'passed' : 'blocked',
    reason: `基础题 ${score}/${tests.length}`, checked_at: Date.now(),
    latency_ms: Math.round((performance.now() - start) / tests.length),
  };
}

/** Two synthetic turns with an optional, explicitly authorized compatibility attempt. */
export async function checkCoding(target, family, timeout, attempt = { request_count: 0 }, onRequest, textTools = false, autoFallback = false) {
  const responses = family === 'responses';
  let adapted = textTools;
  const call = async (input, force) => {
    const fn = {
      name: 'read_symbol', description: 'Look up a symbol in the example project.',
      parameters: { type: 'object', properties: { symbol: { type: 'string' } },
        required: ['symbol'], additionalProperties: false }, strict: true,
    };
    const tool = responses ? { type: 'function', ...fn } : { type: 'function', function: fn };
    const choice = responses ? { type: 'function', name: fn.name } : { type: 'function', function: { name: fn.name } };
    const send = body => {
      attempt.request_count++;
      onRequest?.();
      return upstreamJSON(target.providerConfig, responses ? '/responses' : '/chat/completions', body, timeout);
    };
    const request = {
      model: target.model, tools: [tool], tool_choice: force ? choice : 'none',
      ...(responses ? { input, stream: true, store: false, max_output_tokens: 1024 }
        : { messages: input, stream: false, max_completion_tokens: 1024 }),
    };
    if (!adapted && !target.tools) return send(request);
    const { automaticTools, prepareTools, runTools } = await import('./tool-groups.js');
    const { chatResponse } = await import('./chat-bridge.js');
    // Test the same text-only adapter. No configured tool can run during a check.
    const plan = prepareTools({ ...(target.tools ?? automaticTools), client: [], server: [] }, request, !responses);
    const data = await runTools(plan, target, responses, send);
    return responses ? data : (await chatResponse(Response.json(data), target, request, {})).json();
  };
  const symbol = 'cache_' + randomInt(100000, 999999);
  const delta = randomInt(13, 99);
  const n = randomInt(10, 99);
  const lines = Array.from({ length: 720 }, (_, i) => 'export const sample_' + i + ' = (x) => x + ' + (i % 67) + ';');
  lines.splice(randomInt(120, 530), 0, '// ACTIVE_SYMBOL=' + symbol + ' OFFSET=' + delta);
  const input = [
    { role: 'user', content: 'Remember the ACTIVE_SYMBOL and OFFSET in this source.\n' + lines.join('\n') },
    { role: 'assistant', content: 'Ready.' },
    { role: 'user', content: 'Call read_symbol with ACTIVE_SYMBOL exactly. Then evaluate the returned JavaScript function at OFFSET. Reply only with the integer.' },
  ];
  const start = performance.now();
  const result = (status, reason) => ({
    status, reason, checked_at: Date.now(), context_chars: input[0].content.length,
    latency_ms: Math.round((performance.now() - start) / attempt.request_count),
    ...(adapted ? { tool_mode: 'text' } : {}),
  });
  const verify = output => {
    if (output?.error || output?.status === 'failed') throw new Error('API error');
    if (output?.status === 'incomplete' || output?.choices?.[0]?.finish_reason === 'length') {
      throw new Error('Incomplete response');
    }
    if (!output?.model || typeof output.model !== 'string') return result('blocked', '未报告模型名');
    if (!matchesModel(target, output.model)) return { ...result('blocked', '返回模型与请求不符'), mismatch: true };
  };
  const checkTurn = async (turn, force) => {
    try { return await call(turn, force); }
    catch (e) {
      if (e.toolOutput) return { verdict: result('blocked', e.message) };
      if (e.mismatch) return { verdict: { ...result('blocked', '返回模型与请求不符'), mismatch: true } };
      throw e;
    }
  };
  let first;
  try { first = await checkTurn(input, true); }
  catch (error) {
    if (!autoFallback || adapted || target.tools || error.apiCode !== 'unsupported_tool') throw error;
    adapted = true;
  }
  const toolCalls = data => responses ? data.output?.filter(item => item.type === 'function_call') : data.choices?.[0]?.message?.tool_calls;
  if (autoFallback && !adapted && !target.tools && !first?.verdict && !verify(first) && !toolCalls(first)?.length &&
      (responses ? first.output?.some(item => item.type === 'message' && item.content?.some(part => part.type === 'output_text' && part.text))
        : first.choices?.[0]?.message?.content)) adapted = true;
  if (adapted && !textTools) first = await checkTurn(input, true);
  if (first?.verdict) return first.verdict;
  const issue = verify(first);
  if (issue) return issue;
  const message = first.choices?.[0]?.message;
  const calls = toolCalls(first);
  const tool = calls?.[0];
  const fn = responses ? tool : tool?.function;
  const id = responses ? tool?.call_id : tool?.id;
  if (calls?.length !== 1 || !id || fn?.name !== 'read_symbol') return result('blocked', '工具调用缺失或名称错误');
  let args;
  try { args = JSON.parse(fn.arguments); } catch { return result('blocked', '工具参数不是有效 JSON'); }
  if (args?.symbol !== symbol || Object.keys(args).length !== 1) return result('blocked', '长上下文取值或工具参数错误');
  const code = 'x => (x % 7) * 3 + ' + n;
  const next = responses
    ? [...input, ...first.output, { type: 'function_call_output', call_id: id, output: code }]
    : [...input, message, { role: 'tool', tool_call_id: id, content: code }];
  const second = await checkTurn(next, false);
  if (second?.verdict) return second.verdict;
  const secondIssue = verify(second);
  if (secondIssue) return secondIssue;
  const text = responses
    ? second.output?.find(o => o.type === 'message')?.content?.find(c => c.type === 'output_text')?.text
    : second.choices?.[0]?.message?.content;
  return typeof text === 'string' && text.trim() === String(delta % 7 * 3 + n)
    ? result('passed', '工具、多轮上下文、代码推理通过')
    : result('blocked', '工具回传或代码推理未通过');
}
