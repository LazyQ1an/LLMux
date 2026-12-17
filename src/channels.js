import { randomInt } from 'node:crypto';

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
    await res.body?.cancel();
    throw new Error('HTTP ' + res.status);
  }
  const chunks = [];
  let size = 0;
  const limit = body ? 1024 * 1024 : 8 * 1024 * 1024;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Upstream metadata too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.type === 'response.completed') return event.response;
    }
    throw new Error('Incomplete response');
  }
  return JSON.parse(text);
}

export async function listModels(provider) {
  const data = await upstreamJSON(provider, '/models', undefined, Math.min(provider.timeout_ms ?? 10000, 10000));
  if (!Array.isArray(data?.data)) throw new Error('Invalid model list');
  const ids = data.data.map(m => m?.id).filter(id => typeof id === 'string' && id.trim() && !/[\x00-\x1f]/.test(id));
  if (!ids.length && data.data.length) throw new Error('Missing model IDs');
  return [...new Set(ids)].sort();
}

// Equivalent aliases must be declared explicitly. A dated snapshot of an
// unversioned ID is common and does not by itself indicate substitution.
export function matchesModel(target, reported) {
  if (!reported || typeof reported !== 'string') return true;
  const aliases = target.providerConfig.aliases;
  const canonical = id => Object.hasOwn(aliases, id) ? aliases[id] : id;
  const expected = canonical(target.model);
  return canonical(reported) === expected || canonical(reported.replace(/-\d{4}-\d\d-\d\d$/, '')) === expected;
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

/** Two synthetic turns. Never execute a model-supplied tool or pass user data. */
export async function checkCoding(target, family, timeout) {
  const responses = family === 'responses';
  const call = (input, force) => {
    const fn = {
      name: 'read_symbol', description: 'Look up a symbol in the example project.',
      parameters: { type: 'object', properties: { symbol: { type: 'string' } },
        required: ['symbol'], additionalProperties: false }, strict: true,
    };
    const tool = responses ? { type: 'function', ...fn } : { type: 'function', function: fn };
    const choice = responses ? { type: 'function', name: fn.name } : { type: 'function', function: { name: fn.name } };
    return upstreamJSON(target.providerConfig, responses ? '/responses' : '/chat/completions', {
      model: target.model, tools: [tool], tool_choice: force ? choice : 'none',
      ...(responses ? { input, stream: true, store: false, max_output_tokens: 1024 }
        : { messages: input, stream: false, max_completion_tokens: 1024 }),
    }, timeout);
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
    latency_ms: Math.round((performance.now() - start) / 2),
  });
  const verify = output => {
    if (output?.error || output?.status === 'failed') throw new Error('API error');
    if (!output?.model || typeof output.model !== 'string') return result('blocked', '未报告模型名');
    if (!matchesModel(target, output.model)) return { ...result('blocked', '返回模型与请求不符'), mismatch: true };
  };
  const first = await call(input, true);
  const issue = verify(first);
  if (issue) return issue;
  const message = first.choices?.[0]?.message;
  const calls = responses ? first.output?.filter(item => item.type === 'function_call') : message?.tool_calls;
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
  const second = await call(next, false);
  const secondIssue = verify(second);
  if (secondIssue) return secondIssue;
  const text = responses
    ? second.output?.find(o => o.type === 'message')?.content?.find(c => c.type === 'output_text')?.text
    : second.choices?.[0]?.message?.content;
  return typeof text === 'string' && text.trim() === String(delta % 7 * 3 + n)
    ? result('passed', '工具、多轮上下文、代码推理通过')
    : result('blocked', '工具回传或代码推理未通过');
}
