import { randomUUID } from 'node:crypto';
import { matchesModel, readUpstreamJSON } from './channels.js';
import { toolsSSE } from './tool-groups.js';

function parts(content, role) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error('消息缺少 content');
  return content.map(part => {
    if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (role === 'user' && part?.type === 'input_image' && typeof part.image_url === 'string') {
      return { type: 'image_url', image_url: { url: part.image_url, detail: part.detail } };
    }
    throw new Error('仅能转换文本和带 URL 的用户图片，请选择原生 Responses 渠道');
  });
}

// Only full-history requests can move between stateful and stateless APIs.
export function responsesToChat(body) {
  if (body.previous_response_id || body.conversation || body.background || body.store === true ||
      body.prompt || body.include?.length || body.truncation === 'auto' || body.reasoning?.summary ||
      body.text?.verbosity || body.max_tool_calls != null || body.context_management?.length) {
    throw new Error('会话存储、后台任务和 Responses 专属参数需要原生渠道，请改发完整历史');
  }
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input) || !input.length) throw new Error('缺少 input 消息列表');
  const messages = [];
  if (body.instructions != null) messages.push({ role: 'system', content: parts(body.instructions, 'system') });
  const pending = new Set();
  for (const item of input) {
    if (item?.type === 'function_call') {
      if (!item.name || !item.call_id || pending.has(item.call_id) || typeof item.arguments !== 'string') {
        throw new Error('工具历史需要完整的函数名、参数和唯一 call_id');
      }
      if (!pending.size) messages.push({ role: 'assistant', content: null, tool_calls: [] });
      if (!messages.at(-1).tool_calls) throw new Error('请按轮次发送并行工具调用和工具结果');
      pending.add(item.call_id);
      messages.at(-1).tool_calls.push({ type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } });
    } else if (item?.type === 'function_call_output') {
      if (!pending.delete(item.call_id)) throw new Error('工具结果缺少对应的 function_call，请发送完整历史');
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: parts(item.output, 'tool') });
    } else if ((!item?.type || item.type === 'message') && ['user', 'assistant', 'developer', 'system'].includes(item?.role)) {
      if (pending.size) throw new Error('历史工具调用缺少对应结果');
      messages.push({ role: item.role, content: parts(item.content, item.role) });
    } else throw new Error('包含无法转换的历史项目，请使用原生 Responses 渠道');
  }
  if (pending.size) throw new Error('历史工具调用缺少对应结果');
  const out = { model: body.model, messages, stream: false };
  for (const key of ['temperature', 'top_p', 'service_tier', 'user', 'metadata', 'parallel_tool_calls', 'safety_identifier', 'prompt_cache_key']) {
    if (body[key] != null) out[key] = body[key];
  }
  if (body.max_output_tokens != null) out.max_tokens = body.max_output_tokens;
  if (body.reasoning?.effort) out.reasoning_effort = body.reasoning.effort;
  if (body.text?.format) {
    const { type, ...schema } = body.text.format;
    if (!['text', 'json_object', 'json_schema'].includes(type)) throw new Error('无法转换 text.format');
    out.response_format = type === 'json_schema' ? { type, json_schema: schema } : { type };
  }
  if (body.tools != null) {
    if (!Array.isArray(body.tools)) throw new Error('tools 需要数组');
    out.tools = body.tools.map(t => {
      if (t?.type !== 'function' || !t.name) throw new Error('仅支持函数工具，托管工具需要原生渠道');
      const { name, description, parameters, strict } = t;
      return { type: 'function', function: { name, description, parameters, strict } };
    });
  }
  const choice = body.tool_choice;
  if (choice != null) {
    if (['auto', 'none', 'required'].includes(choice)) out.tool_choice = choice;
    else if (choice.type === 'function' && choice.name) out.tool_choice = { type: 'function', function: { name: choice.name } };
    else throw new Error('无法转换 tool_choice');
  }
  return out;
}

export async function responsesReply(source, target, client, capture) {
  const data = await readUpstreamJSON(source, 16 * 1024 * 1024);
  if (!matchesModel(target, data.model)) throw Object.assign(new Error('Model mismatch'), { mismatch: true });
  capture?.collect(data);
  const choice = data.choices?.[0];
  const msg = choice?.message;
  const output = [];
  const truncated = ['length', 'content_filter'].includes(choice?.finish_reason);
  const status = truncated ? 'incomplete' : 'completed';
  if (typeof msg?.content === 'string' && msg.content || msg?.refusal) {
    output.push({ id: 'msg_' + randomUUID(), role: 'assistant', type: 'message', status,
      content: msg.refusal ? [{ type: 'refusal', refusal: msg.refusal }] : [{ type: 'output_text', text: msg.content, annotations: [] }] });
  }
  for (const call of msg?.tool_calls ?? []) {
    if (!call?.id || !call.function?.name || typeof call.function.arguments !== 'string' || truncated) throw new Error('Incomplete response');
    output.push({ id: 'fc_' + randomUUID(), type: 'function_call', call_id: call.id,
      name: call.function.name, arguments: call.function.arguments, status });
  }
  if (!output.length) throw new Error('Incomplete response');
  const u = data.usage;
  const result = { id: 'resp_' + randomUUID(), object: 'response', status, model: target.model,
    created_at: data.created ?? Math.floor(Date.now() / 1000), output, store: false,
    incomplete_details: truncated ? { reason: choice.finish_reason === 'length' ? 'max_output_tokens' : 'content_filter' } : null,
    usage: u && { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens, total_tokens: u.total_tokens,
      input_tokens_details: u.prompt_tokens_details, output_tokens_details: u.completion_tokens_details } };
  return client.stream === true ? toolsSSE(result) : Response.json(result);
}
