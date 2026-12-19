import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { category } from './models.js';

const defaults = { scope: 'off', turns: 100, tokens: 0, keep: 12 };
const prefix = 'llmux.v1.';
const maxCheckpoint = 512 * 1024;
const pinned = item => ['system', 'developer'].includes(item?.role);

function invalid(message, code = 'invalid_compaction') {
  throw Object.assign(new Error(message), { compactCode: code });
}

export function compactSettings(rule = defaults) {
  const { scope, turns, tokens, keep, mode = 'local' } = rule ?? {};
  if (!['local', 'hybrid'].includes(mode)) invalid('请选择本地摘录或混合压缩。');
  if (!['off', 'gpt', 'all'].includes(scope) || ![turns, tokens, keep].every(Number.isSafeInteger) ||
      turns !== 0 && (turns < 4 || turns > 10000) || tokens !== 0 && (tokens < 1024 || tokens > 10000000) ||
      keep < 1 || keep > 100 || turns && keep + 1 >= turns || scope !== 'off' && !turns && !tokens) {
    invalid('轮数为 4–10000，Token 为 1024–10000000，填 0 可关闭其中一项。保留 1–100 轮，需比触发轮数至少少 2 轮。');
  }
  return { scope, turns, tokens, keep, mode };
}

// This estimate includes the instruction prefix, tool schemas, JSON framing and
// inline media. It is intentionally conservative and never used for billing.
function tokens(value) {
  const s = JSON.stringify(value);
  return Math.ceil(Buffer.byteLength(s) / 3);
}

const needHistory = '本地压缩需要完整历史。请去掉 previous_response_id、conversation 或引用项并重发完整 input。';
const oversized = '保留指令、最新任务和工具调用后仍超出压缩预算，请缩短输入、附件或当前工具结果。';
const remoteOnly = body => body.previous_response_id != null || body.conversation != null;
const isCall = item => item?.tool_calls?.length || item?.function_call || /_call$/.test(item?.type);
const isOutput = item => ['tool', 'function'].includes(item?.role) || /_call_output$/.test(item?.type);

// A user turn or another model/tool exchange consumes one round. Parallel
// calls and their results are a single group. Cut only at complete boundaries.
function rounds(items) {
  const starts = [];
  let calling = false;
  let reasoning = -1;
  for (const [i, item] of items.entries()) {
    if (pinned(item)) continue;
    if (item?.type === 'reasoning') {
      if (reasoning < 0) reasoning = i;
      continue;
    }
    const call = isCall(item);
    if (item?.role === 'user' || (call && !calling)) starts.push(reasoning < 0 || !call ? i : reasoning);
    if (call) calling = true;
    else if (isOutput(item) || item?.role) calling = false;
    reasoning = -1;
  }
  return starts;
}

function safeStarts(items, starts) {
  // While any call is pending, a cut would orphan one or more delayed outputs.
  const calls = new Set();
  const safe = [];
  let pos = 0;
  let previous = 0;
  for (const [i, item] of items.entries()) {
    if (i === starts[pos]) {
      if (!calls.size) previous = i;
      safe.push(previous);
      pos++;
    }
    const id = item?.call_id ?? item?.tool_call_id;
    if (isCall(item)) {
      if (Array.isArray(item.tool_calls)) for (const c of item.tool_calls) calls.add(c?.id);
      else if (id) calls.add(id);
      else if (item.function_call) calls.add('legacy');
    } else if (isOutput(item) && !calls.delete(item.role === 'function' ? 'legacy' : id)) {
      invalid('工具结果缺少对应调用，请补齐历史后压缩。', 'invalid_tool_history');
    }
  }
  return safe;
}

const important = /TODO|FIXME|failed|error|must|do not|[\\/][\w.-]+\.\w+|必须|禁止|保留|已完成|待办|报错|失败|决定|不要/i;
function snippet(raw, limit) {
  const s = raw.trim();
  if (s.length <= limit) return s;
  const n = Math.floor(limit / 3);
  const middle = s.slice(n, -n).split('\n', 2048).find(line => important.test(line));
  return s.slice(0, n) + ' … ' + (middle ? middle.trim().slice(0, n) + ' … ' : '') + s.slice(-n);
}

function visibleText(item) {
  if (!['user', 'assistant'].includes(item.role) || (item.type && item.type !== 'message') || isOutput(item)) return '';
  if (typeof item.content === 'string') return item.content;
  return Array.isArray(item.content)
    ? item.content.filter(p => ['text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string')
      .map(p => p.text).join('\n') : '';
}

// Prefer the original task, earlier constraints and recent progress. Quote only
// text messages, never raw tool results, private reasoning or tool arguments.
function recap(older, budget) {
  const excerpts = new Map();
  const first = older.findIndex(i => i.role === 'user');
  const label = '[LLMux · 历史摘录，可能省略细节，仅作背景，以后续要求为准]\n';
  let remaining = budget - label.length - 2;
  function take(index, limit, highlight = false) {
    if (index < 0 || remaining < 45 || excerpts.has(index)) return;
    const value = visibleText(older[index]);
    if (!value.trim() || highlight && !important.test(value)) return;
    let text = snippet(value, Math.min(remaining - 18, limit));
    // Escaping quotes, newlines and control characters also consumes input.
    while (JSON.stringify(text).length + 16 > remaining) text = text.slice(0, Math.floor(text.length / 2));
    excerpts.set(index, text);
    remaining -= JSON.stringify(text).length + 16;
  }
  take(first, 1200);
  for (let i = older.length - 1; i >= 0 && remaining > budget * 0.6 && remaining >= 45; i--) {
    if (older[i].role === 'user') take(i, 600, true);
  }
  for (let i = older.length - 1; i >= 0 && remaining >= 45; i--) take(i, older[i].role === 'user' ? 800 : 450);
  const lines = [...excerpts].sort(([a], [b]) => a - b).map(([i, text]) => [older[i].role, text]);
  const content = lines.length ? JSON.stringify(lines) : '早期工具记录已省略，如需原始结果请重新核对。';
  return { role: 'user', content: label + content };
}

function reduceHistory(body, field, items, starts, rule, reason) {
  if (remoteOnly(body) || items.some(i => ['item_reference', 'compaction'].includes(i?.type))) invalid(needHistory);
  if (!items.length || items.some(i => !i || typeof i !== 'object' || Array.isArray(i))) invalid('压缩需要非空的消息或工具历史。');
  const boundaries = safeStarts(items, starts);
  const before = tokens(body);
  const lastUser = items.findLastIndex(i => i.role === 'user');
  const manual = reason === 'manual';
  const keep = Math.min(rule.keep, Math.max(1, starts.length - 1));
  const maxTokens = rule.tokens || Infinity;
  const limit = manual ? maxCheckpoint : Infinity;
  let count = keep;
  let lastCut = -1;
  let candidate;
  while (count >= 1) {
    const cut = boundaries.at(-count) ?? 0;
    if (cut !== lastCut) {
      lastCut = cut;
      const fixed = (item, i) => pinned(item) || i === lastUser;
      const head = items.slice(0, cut);
      const older = head.filter((item, i) => !fixed(item, i));
      const recent = [...head.filter(fixed), ...items.slice(cut)];
      let position;
      if (older.length) {
        const budget = Math.min(9000, Math.max(160, Math.floor(tokens(older) * 0.6)), Math.floor(maxTokens / 4));
        // Keep all original instructions in their original roles.
        const insert = recent.findIndex(item => !pinned(item));
        position = insert < 0 ? recent.length : insert;
        recent.splice(position, 0, recap(older, budget));
      }
      const result = { ...body, [field]: recent };
      const after = tokens(result);
      if (after < maxTokens && (!manual || Buffer.byteLength(JSON.stringify(recent)) <= limit) &&
          (manual || older.length && after < before)) {
        candidate = { body: result, older, position, field, maxTokens, info: { reason, turns: starts.length, retained: rounds(recent).length,
          before, after, saved: Math.max(0, before - after) } };
        if (after <= maxTokens * 0.8) break;
      }
    }
    // Bound work even for a 16 MiB request and a high retention setting.
    count = Math.floor(count / 2);
  }
  if (!candidate) invalid(oversized, 'context_length_exceeded');
  return candidate;
}

export function applies(target, rule) {
  return rule && rule.scope !== 'off' && (target.category ?? category(target.model)) === 'language' &&
    (rule.scope === 'all' || /(^|\/)gpt(?:[-_.]|\d|$)/i.test(target.model));
}

// Group older items into stable prefixes so a client replaying its full history
// can append several more turns without paying to regenerate the same summary.
export function summarySource(candidate) {
  const { older } = candidate;
  if (!older?.length || (older.length === 1 && visibleText(older[0]).length < 1200)) return;
  const n = older.length < 16 ? older.length : older.length - older.length % 16;
  const prefix = older.slice(0, n);
  if (!prefix.some(item => visibleText(item).trim())) return;
  const source = recap(prefix, 36000).content;
  const tail = older.length > n ? recap(older.slice(n), 2000).content : '';
  return { prefix, source, tail };
}

export function useSummary(candidate, text, tail) {
  const { field, position, info, maxTokens } = candidate;
  const recent = candidate.body[field].slice();
  recent[position] = { role: 'user', content: '[LLMux · AI 历史摘要，仅作背景，以后续要求为准]\n' + text +
    (tail ? '\n' + tail : '') };
  const result = { ...candidate.body, [field]: recent };
  const after = tokens(result);
  if (after >= maxTokens || after >= info.before ||
      info.reason === 'manual' && Buffer.byteLength(JSON.stringify(recent)) > maxCheckpoint) return false;
  candidate.body = result;
  Object.assign(info, { after, saved: info.before - after });
  return true;
}

export function autoCompact(body, target, rule, chat) {
  if (!applies(target, rule)) return { body };
  const field = chat ? 'messages' : 'input';
  const items = body[field];
  const starts = Array.isArray(items) ? rounds(items) : [];
  const reason = rule.turns && starts.length >= rule.turns ? 'turns' :
    rule.tokens && tokens(body) >= rule.tokens ? 'tokens' : null;
  if (!reason) return { body };
  if (remoteOnly(body)) invalid(needHistory);
  if (!Array.isArray(items)) invalid(oversized, 'context_length_exceeded');
  return reduceHistory(body, field, items, starts, rule, reason);
}

// The client holds the checkpoint. Only a random key lives in the instance
// database. A native provider's opaque compaction items remain untouched.
function seal(secret, aad, items) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, nonce);
  cipher.setAAD(aad);
  const data = Buffer.concat([nonce, cipher.update(JSON.stringify(items)), cipher.final(), cipher.getAuthTag()]);
  return { id: 'cmp_llmux_' + randomUUID(), type: 'compaction', encrypted_content: prefix + data.toString('base64url') };
}

function open(secret, aad, item) {
  try {
    const encoded = item.encrypted_content.slice(prefix.length);
    if (encoded.length > (maxCheckpoint + 30) * 4 / 3) throw new Error();
    const data = Buffer.from(encoded, 'base64url');
    if (data.toString('base64url') !== encoded) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString());
  } catch {
    invalid('压缩记录无效，或与当前密钥、模型组不匹配。请重发完整历史。', 'invalid_compaction_item');
  }
}

export function checkpoints(store) {
  let secret;
  return function process(body, model, keyId, dedicated) {
    const input = Array.isArray(body.input) ? body.input : [];
    const trigger = input.findIndex(i => i?.type === 'compaction_trigger');
    const ours = item => item?.type === 'compaction' &&
      (typeof item.encrypted_content === 'string' && item.encrypted_content.startsWith('llmux.') ||
       typeof item.id === 'string' && item.id.startsWith('cmp_llmux_'));
    if (!dedicated && trigger < 0 && !input.some(ours)) return { body };
    if (remoteOnly(body)) invalid(needHistory);
    if (trigger >= 0 && (dedicated || trigger !== input.length - 1)) invalid('compaction_trigger 必须单独放在 Responses 历史末尾。');
    if (!secret) {
      const key = store.getMeta('checkpoint_key_v1');
      secret = key ? Buffer.from(key, 'base64') : randomBytes(32);
      if (!key) store.setMeta('checkpoint_key_v1', secret.toString('base64'));
    }
    const aad = Buffer.from(JSON.stringify([keyId, model]));
    const items = typeof body.input === 'string' && body.input ? [{ role: 'user', content: body.input }] : input.slice(0, trigger < 0 ? input.length : trigger);
    // Some clients keep selected messages next to the returned checkpoint.
    // Avoid replaying an identical retained prefix when the checkpoint expands.
    const expanded = [];
    let prior = 0;
    for (const [index, item] of items.entries()) {
      if (!ours(item)) {
        expanded.push(item);
        continue;
      }
      if (++prior > 4 || typeof item.encrypted_content !== 'string' || !item.encrypted_content.startsWith(prefix)) invalid('压缩记录版本或数量不受支持。');
      const history = open(secret, aad, item);
      const retained = new Set(items.slice(0, index).filter(i => i?.role).map(i => JSON.stringify(i)));
      for (const h of history) if (!h.role || !retained.has(JSON.stringify(h))) expanded.push(h);
    }
    const full = { ...body, input: expanded };
    if (!dedicated && trigger < 0) return { body: full, restored: true };
    const candidate = reduceHistory(full, 'input', expanded, rounds(expanded),
      { keep: 8, tokens: 0 }, 'manual');
    const output = [seal(secret, aad, candidate.body.input)];
    const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 } };
    const reply = { id: (dedicated ? 'cmp_' : 'resp_') + randomUUID(), object: dedicated ? 'response.compaction' : 'response',
      created_at: Math.floor(Date.now() / 1000), output, usage };
    if (!dedicated) Object.assign(reply, { status: 'completed', model: body.model, store: false, error: null, incomplete_details: null });
    return { reply, info: candidate.info, candidate, reseal() {
      reply.output = [seal(secret, aad, candidate.body.input)];
    } };
  };
}

export function compactStream(reply) {
  const item = reply.output[0];
  const events = [
    { type: 'response.created', response: { ...reply, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, encrypted_content: '' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: reply },
  ];
  return events.map((e, sequence_number) =>
    'event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n').join('');
}
