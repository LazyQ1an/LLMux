import { randomUUID } from 'node:crypto';
import { matchesModel, problemCode } from './channels.js';

// Only the wire format changes. Never forward private client extensions or
// silently discard an unsupported tool, image, or turn of conversation.
function invalid(reason) {
  throw new Error(reason);
}

function contentParts(content, role) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) invalid('消息内容应为文本或内容数组');
  const parts = content.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') {
      return { type: 'input_text', text: part.text };
    }
    if (part?.type === 'image_url' && role === 'user' && typeof part.image_url?.url === 'string') {
      return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail ?? 'auto' };
    }
    invalid('此消息包含不支持转换的内容类型');
  });
  return role === 'assistant' ? parts.map(p => p.text).join('') : parts;
}

function toolOutput(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(p => p?.type === 'text' && typeof p.text === 'string')) {
    return value.map(p => p.text).join('\n');
  }
  invalid('工具结果需要文本内容');
}

export function chatToResponses(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) invalid('缺少 messages 消息列表');
  if ((body.n ?? 1) !== 1 || body.audio || body.functions || body.function_call ||
      body.logprobs || body.stop?.length || body.prediction || body.modalities?.some?.(m => m !== 'text')) {
    invalid('当前兼容渠道支持单个文本回复和函数工具，不支持多候选、音频、旧版 functions、logprobs、prediction 或 stop');
  }
  const input = [];
  for (const m of body.messages) {
    if (m?.role === 'tool') {
      if (!m.tool_call_id) invalid('工具结果缺少 tool_call_id');
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: toolOutput(m.content) });
      continue;
    }
    if (!['system', 'developer', 'user', 'assistant'].includes(m?.role)) invalid('存在不支持的消息角色');
    if (m.function_call || m.audio || m.refusal) invalid('存在兼容渠道不支持的历史消息');
    if (m.content != null && (m.content.length || !m.tool_calls?.length)) {
      input.push({ role: m.role, content: contentParts(m.content, m.role) });
    } else if (!m.tool_calls?.length) invalid('历史消息缺少内容');
    if (m.tool_calls == null) continue;
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) invalid('历史工具调用格式错误');
    for (const call of m.tool_calls) {
      const fn = call?.function;
      if (call?.type !== 'function' || !call.id || !fn?.name || typeof fn.arguments !== 'string') {
        invalid('历史工具调用缺少 ID、函数名或参数');
      }
      input.push({ type: 'function_call', call_id: call.id, name: fn.name, arguments: fn.arguments });
    }
  }
  // Use the same streaming endpoint exercised by coding checks even when
  // the client requested a single JSON response. No server-side history.
  const out = { model: body.model, input, stream: true, store: false };
  for (const key of ['temperature', 'top_p', 'service_tier', 'user', 'metadata', 'safety_identifier', 'prompt_cache_key']) {
    if (body[key] != null) out[key] = body[key];
  }
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max != null) out.max_output_tokens = max;
  if (body.reasoning_effort) out.reasoning = { effort: body.reasoning_effort };
  if (body.response_format) {
    const f = body.response_format;
    if (!['json_schema', 'json_object', 'text'].includes(f.type)) invalid('不支持此 response_format');
    out.text = { format: f.type === 'json_schema' ? { ...f.json_schema, type: 'json_schema' } : { type: f.type } };
  }
  if (body.tools != null) {
    if (!Array.isArray(body.tools)) invalid('tools 需要数组');
    out.tools = body.tools.map(t => {
      if (t?.type !== 'function' || !t.function?.name) invalid('兼容渠道仅支持函数工具');
      const { name, description, parameters, strict } = t.function;
      return { type: 'function', name, description, parameters, strict: strict ?? false };
    });
    if (body.parallel_tool_calls != null) out.parallel_tool_calls = body.parallel_tool_calls;
  }
  const choice = body.tool_choice;
  if (choice != null) {
    if (['none', 'auto', 'required'].includes(choice)) out.tool_choice = choice;
    else if (choice.type === 'function' && choice.function?.name) out.tool_choice = { type: 'function', name: choice.function.name };
    else invalid('不支持此 tool_choice');
  }
  return out;
}

function chatUsage(u) {
  if (!u) return;
  const prompt = u.input_tokens ?? u.prompt_tokens ?? 0;
  const completion = u.output_tokens ?? u.completion_tokens ?? 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: u.total_tokens ?? prompt + completion,
    prompt_tokens_details: u.input_tokens_details, completion_tokens_details: u.output_tokens_details };
}

async function* events(response) {
  if (response.headers.get('content-type')?.includes('application/json')) {
    yield { type: 'response.completed', response: await response.json() };
    return;
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of response.body) {
    const lines = (buffer + decoder.decode(bytes, { stream: true })).split('\n');
    buffer = lines.pop();
    if (buffer.length > 16 * 1024 * 1024) throw new Error('Upstream metadata too large');
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
  const last = (buffer + decoder.decode()).trim();
  if (last.startsWith('data:') && last.slice(5).trim() !== '[DONE]') yield JSON.parse(last.slice(5));
}

// A gateway may send incremental deltas, final items only, or both. Track
// emitted prefixes to avoid replaying text or executing the same tool twice.
async function* deltas(response, target, state) {
  const calls = new Map();
  const parts = new Map();
  function* text(key, field, value, full) {
    if (typeof value !== 'string' || !value) return;
    const previous = parts.get(key) ?? '';
    if (full && !value.startsWith(previous)) throw new Error('Incomplete response');
    const next = full ? value.slice(previous.length) : value;
    if (next) {
      parts.set(key, previous + next);
      yield { [field]: next };
    }
  }
  function* tool(index, item, args, full) {
    let call = calls.get(index);
    if (!call) {
      if (!item?.call_id || !item.name) throw new Error('Incomplete response');
      call = { index: calls.size, id: item.call_id, name: item.name, args: '' };
      calls.set(index, call);
      yield { tool_calls: [{ index: call.index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] };
    }
    if (item && (item.call_id !== call.id || item.name !== call.name)) throw new Error('Incomplete response');
    if (!args) return;
    if (typeof args !== 'string' || (full && !args.startsWith(call.args))) throw new Error('Incomplete response');
    const next = full ? args.slice(call.args.length) : args;
    if (next) {
      call.args += next;
      yield { tool_calls: [{ index: call.index, function: { arguments: next } }] };
    }
  }
  function* output(index, item) {
    if (item?.type === 'function_call') yield* tool(index, item, item.arguments, true);
    if (item?.type === 'message') {
      for (const [pos, part] of (item.content ?? []).entries()) {
        if (part.type === 'output_text') yield* text(index + ':' + pos, 'content', part.text, true);
        if (part.type === 'refusal') yield* text(index + ':' + pos, 'refusal', part.refusal, true);
      }
    }
  }
  for await (const event of events(response)) {
    const r = event.response;
    if (!matchesModel(target, r?.model ?? event.model)) {
      throw Object.assign(new Error('Model mismatch'), { mismatch: true });
    }
    if (event.error || r?.error || ['error', 'response.failed', 'response.cancelled'].includes(event.type) ||
        ['failed', 'cancelled'].includes(r?.status)) {
      throw Object.assign(new Error('API error'), { apiCode: problemCode(event) });
    }
    state.capture?.event(event);
    const i = event.output_index ?? 0;
    const key = i + ':' + (event.content_index ?? 0);
    switch (event.type) {
      case 'response.output_text.delta': yield* text(key, 'content', event.delta, false); break;
      case 'response.output_text.done': yield* text(key, 'content', event.text, true); break;
      case 'response.refusal.delta': yield* text(key, 'refusal', event.delta, false); break;
      case 'response.output_item.added':
      case 'response.output_item.done': yield* output(i, event.item); break;
      case 'response.function_call_arguments.delta': yield* tool(i, null, event.delta, false); break;
      case 'response.function_call_arguments.done': yield* tool(i, null, event.arguments, true); break;
      case 'response.completed':
      case 'response.incomplete': {
        if (!r) throw new Error('Incomplete response');
        for (const [pos, item] of (r.output ?? []).entries()) yield* output(pos, item);
        const limited = event.type === 'response.incomplete' || r.status === 'incomplete';
        if (!limited && !parts.size && !calls.size) throw new Error('Incomplete response');
        state.usage = chatUsage(r.usage);
        state.finish = limited ? (r.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length')
          : calls.size ? 'tool_calls' : 'stop';
        return;
      }
    }
  }
  throw new Error('Incomplete response');
}

export async function chatResponse(source, target, client, state) {
  const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model: target.model };
  const chunks = deltas(source, target, state);
  if (client.stream !== true) {
    const message = { role: 'assistant', content: null };
    for await (const d of chunks) {
      if (d.content) message.content = (message.content ?? '') + d.content;
      if (d.refusal) message.refusal = (message.refusal ?? '') + d.refusal;
      for (const { index, ...call } of d.tool_calls ?? []) {
        message.tool_calls ??= [];
        if (call.id) message.tool_calls[index] = call;
        else message.tool_calls[index].function.arguments += call.function.arguments;
      }
    }
    return Response.json({ ...base, object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: state.finish }], usage: state.usage });
  }

  const event = (delta, reason = null, usage) => ({
    ...base, object: 'chat.completion.chunk',
    choices: delta ? [{ index: 0, delta, finish_reason: reason }] : [], usage,
  });
  async function* stream() {
    let first = true;
    for await (const delta of chunks) {
      yield event(first ? { role: 'assistant', ...delta } : delta);
      first = false;
    }
    yield event({}, state.finish);
    if (state.usage && client.stream_options?.include_usage !== false) yield event(null, null, state.usage);
    yield '[DONE]';
  }
  const iterator = stream();
  return new Response(new ReadableStream({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) return controller.close();
      controller.enqueue(Buffer.from('data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n'));
    },
    cancel() { return iterator.return(); },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
}
