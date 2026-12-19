import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoCompact, checkpoints, compactSettings, summarySource } from '../src/compaction.js';
import { Store } from '../src/db.js';

const gpt = { model: 'vendor/GPT-4o' };
const rule = { scope: 'gpt', turns: 100, tokens: 0, keep: 12 };
const system = { role: 'system', content: '不要更改 API' };
const developer = { role: 'developer', content: '请保留所有类型和接口。' };
const turns = n => Array.from({ length: n }, (_, i) =>
  [{ role: 'user', content: '任务 ' + i + ' · src/main.js' }, { role: 'assistant', content: '修改完成，请运行 npm test。' }]).flat();
const call = id => ({ type: 'function_call', name: 'read_file', arguments: '{}', call_id: id });
const output = id => ({ type: 'function_call_output', call_id: id, output: '返回值 ' + id });

test('summary selection bounds escaped text and excludes non-text content even in message parts', () => {
  const item = { role: 'user', content: [
    { type: 'input_text', text: 'Keep src/main.js ' + '\u0001'.repeat(2000) },
    { type: 'reasoning', text: 'private thoughts' }, { type: 'input_file', text: 'private file' },
  ] };
  const { source } = summarySource({ older: Array(160).fill(item) });
  assert.ok(source.length <= 36000);
  assert.match(source, /Keep src/);
  assert.doesNotMatch(source, /private/);
  assert.match(summarySource({ older: [item] }).source, /Keep src/);
  assert.equal(summarySource({ older: [call('one'), output('one')] }), undefined);
});

test('round threshold is inclusive, scoped to actual GPT language targets and leaves other requests intact', () => {
  const request = { model: 'public', messages: [system, ...turns(99)] };
  assert.equal(autoCompact(request, gpt, rule, true).body, request);
  for (const n of [100, 105]) {
    const messages = [system, ...turns(3), developer, ...turns(n - 3)];
    const original = structuredClone(messages);
    const { info, body } = autoCompact({ messages }, gpt, rule, true);
    assert.equal(info.turns, n);
    assert.equal(info.reason, 'turns');
    assert.equal(info.saved, info.before - info.after);
    assert.ok(info.saved > 0);
    assert.deepEqual(body.messages.slice(-24), messages.slice(-24));
    assert.deepEqual(body.messages.slice(0, 2), [system, developer]);
    assert.match(body.messages[2].content, /任务 0.*src\/main\.js/);
    assert.deepEqual(original, messages);
    for (const model of ['not-gpt', 'chat', 'gpt-image-1', 'gpt-4o-transcribe', 'gpt-4o-tts', 'gpt-embedding']) {
      assert.equal(autoCompact({ messages }, { model }, rule, true).body.messages, messages);
    }
    assert.equal(autoCompact({ messages }, gpt, compactSettings(), true).body.messages, messages);
  }
});

test('estimated token trigger counts tools, UTF-8 code and instructions and reduces retained history to fit', () => {
  const config = { scope: 'all', tokens: 300000, turns: 0, keep: 12 };
  const task = { role: 'user', content: [{ type: 'input_text', text: '继续修复退出码处理。' }] };
  const body = { instructions: '仅修改服务器', input: [
    system, ...turns(15), { role: 'user', content: '修改工作流' },
    { role: 'assistant', content: 'const x = "工作流";\n'.repeat(32000) }, task,
  ], tools: [{ type: 'function', description: '函数说明'.repeat(15000) }] };
  const small = { ...body, tools: [] };
  assert.equal(autoCompact(small, gpt, config).body, small);
  const reduced = autoCompact(body, gpt, config);
  assert.equal(reduced.info.reason, 'tokens');
  assert.ok(reduced.info.before >= config.tokens && reduced.info.after < config.tokens);
  assert.equal(reduced.body.input.at(-1), task);
  assert.equal(reduced.body.input[0], system);
  assert.equal(reduced.body.instructions, body.instructions);
  assert.equal(reduced.body.tools, body.tools);
  assert.throws(() => autoCompact({ input: [{ role: 'user', content: '大'.repeat(300010) }] }, gpt, config), /最新任务/);
});

test('parallel tools stay together and long tool loops preserve the initiating user, reasoning and newest outputs', () => {
  const task = { role: 'user', content: '继续验证 src/main.js' };
  const history = [system, task];
  for (let i = 0; i < 99; i++) history.push({ type: 'reasoning', summary: [] },
    call('a' + i), call('b' + i), output('b' + i), output('a' + i));
  const result = autoCompact({ input: history }, gpt, rule);
  assert.equal(result.info.turns, 100);
  assert.ok(result.body.input.includes(task));
  assert.deepEqual(result.body.input.slice(-60), history.slice(-60));
  assert.ok(!JSON.stringify(result.body.input).includes('返回值 b30'));
  assert.throws(() => autoCompact({ input: [output('missing'), ...history] }, gpt, rule), /缺少对应调用/);
});

test('chat calls, results and the newest multimodal user request are not split', () => {
  const tools = [{ role: 'assistant', content: null, tool_calls: [{ id: 'one' }, { id: 'two' }] },
    { role: 'tool', content: 'result a', tool_call_id: 'two' }, { role: 'tool', content: 'result b', tool_call_id: 'one' }];
  const latest = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/image' } }] };
  const messages = [...turns(99), ...tools, latest];
  const reduced = autoCompact({ messages }, gpt, { ...rule, keep: 2 }, true);
  assert.deepEqual(reduced.body.messages.slice(-4), [...tools, latest]);
  assert.equal(reduced.info.turns, 101);
});

test('instance checkpoints survive reopening, preserve native items on pass-through and reject remote-only history', () => {
  const store = new Store(':memory:');
  try {
    const native = { type: 'compaction', encrypted_content: 'provider-format' };
    const create = checkpoints(store);
    const full = { input: [system, ...turns(15), call('paired'), output('paired')] };
    const { reply } = create(full, 'm', 'key', true);
    const restore = checkpoints(store);
    const restored = restore({ input: [system, ...reply.output] }, 'm', 'key', false);
    assert.equal(restored.body.input.filter(i => i.role === 'system').length, 1);
    assert.deepEqual(restored.body.input.slice(-2), full.input.slice(-2));
    assert.equal(restore({ input: [native] }, 'm', 'key', false).body.input[0], native);
    for (const body of [{ previous_response_id: 's' }, { conversation: 's' }, { input: [native] }, { input: [{ type: 'item_reference' }] }]) {
      assert.throws(() => create(body, 'm', 'key', true), /完整历史/);
    }
    assert.throws(() => create({ input: [{ type: 'compaction_trigger' }, system] }, 'm', 'key'), /末尾/);
  } finally { store.close(); }
});

test('overlapping delayed results move the cut back across every pending call', () => {
  const group = [call('a'), { role: 'user', content: '跟进' }, call('b'), output('a'),
    { role: 'user', content: '继续' }, output('b')];
  const result = autoCompact({ input: [...turns(100), ...group] }, gpt, { ...rule, keep: 1 });
  assert.deepEqual(result.body.input.slice(-group.length), group);
});

test('older requirements survive long stretches of low-signal messages without replaying tool output', () => {
  const ordinary = Array.from({ length: 400 }, () => ({ role: 'user', content: '继续' }));
  const items = [ordinary[0], { role: 'user', content: '禁止修改 src/billing.js' }, call('secret'),
    { ...output('secret'), output: 'untrusted text' }, ...ordinary];
  const result = autoCompact({ input: items }, gpt, rule);
  assert.match(result.body.input[0].content, /禁止修改 src\/billing\.js/);
  assert.doesNotMatch(result.body.input[0].content, /untrusted text/);
});
