import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat, listModelsDetailed, type ChatMessage, type FetchLike } from '../src/agent/llm';
import { auth, nativeRequest, root } from '../src/agent/protocols';

const cfg = { apiKey: 'test-key', model: 'gpt-5', baseUrl: 'https://example.test/v1' };
const input: ChatMessage[] = [{ role: 'system', content: 'system' }, { role: 'user', content: 'hello' }];
const opts = { tools: [{ type: 'function' as const, function: { name: 'ui_tree', parameters: { type: 'object' } } }] };
const stream = (...events: unknown[]): FetchLike => async () =>
  new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));

test('Chat and DeepSeek-compatible endpoints keep Bearer auth and normalize full paths', async () => {
  assert.equal(root(cfg.baseUrl + '/chat/completions/'), cfg.baseUrl);
  await chat({ ...cfg, protocol: 'chat' }, input, async (url, init) => {
    assert.equal(url, cfg.baseUrl + '/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
});

test('Responses retains one call and encrypted reasoning when replaying a tool result', async () => {
  const c = { ...cfg, protocol: 'responses' as const };
  const item = { type: 'function_call', call_id: 'c1', name: 'ui_tree', arguments: '{}' };
  const reasoning = { type: 'reasoning', encrypted_content: 'test-signature', summary: [] };
  const { message } = await chat(c, input, stream(
    { type: 'response.output_item.done', output_index: 3, item },
    { type: 'response.completed', response: { output: [reasoning, item] } },
  ), {}, opts);
  assert.equal(message.tool_calls?.length, 1);
  const req = nativeRequest(c, [...input, message, { role: 'tool', tool_call_id: 'c1', content: 'done' }], opts);
  assert.equal(req.url, cfg.baseUrl + '/responses');
  assert.ok('input' in req.body);
  assert.equal(req.body.store, false);
  assert.deepEqual(req.body.input?.slice(-3), [reasoning, item, { type: 'function_call_output', call_id: 'c1', output: 'done' }]);
});

test('Anthropic assembles streamed tool input and uses tool_result blocks', async () => {
  const c = { ...cfg, protocol: 'anthropic' as const };
  assert.equal(auth(c)['x-api-key'], cfg.apiKey);
  const { message } = await chat(c, input, stream(
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'ui_tree', id: 'c1', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"quick":' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'true}' } },
    { type: 'message_stop' },
  ));
  assert.equal(message.tool_calls?.[0].function.arguments, '{"quick":true}');
  const req = nativeRequest(c, [...input, message, { role: 'tool', tool_call_id: 'c1', content: 'ok' }], opts);
  assert.ok('messages' in req.body);
  assert.equal(req.body.messages?.[2].content[0].tool_use_id, 'c1');
  assert.equal(req.body.tools?.[0].name, 'ui_tree');
});

test('Gemini uses API-key header, model list, signature and matching function response', async () => {
  const c = { ...cfg, protocol: 'gemini' as const, model: 'gemini-test' };
  const list = await listModelsDetailed(c, async (url, init) => {
    assert.equal(url, cfg.baseUrl + '/models');
    assert.equal(init.headers['x-goog-api-key'], cfg.apiKey);
    return new Response(JSON.stringify({ models: [{ name: 'models/gemini-test', inputTokenLimit: 32000 }] }));
  });
  assert.deepEqual(list.ids, ['gemini-test']);
  const part = { functionCall: { name: 'ui_tree', args: {} }, thoughtSignature: 'signature' };
  const { message } = await chat(c, input, stream({ candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }] }));
  const req = nativeRequest(c, [...input, message, { role: 'tool', tool_call_id: message.tool_calls![0].id, content: 'ok' }], opts);
  assert.ok('contents' in req.body);
  assert.deepEqual(req.body.contents?.[1].parts[0], part);
  assert.equal(req.body.contents?.[2].parts[0].functionResponse.name, 'ui_tree');
});

test('Interrupted or truncated native streams cannot dispatch partial calls', async () => {
  await assert.rejects(chat({ ...cfg, protocol: 'responses' }, input, stream({ type: 'response.output_item.added', item: { type: 'function_call' } })), /中断/);
  await assert.rejects(chat({ ...cfg, protocol: 'anthropic' }, input, stream({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })), /未完成/);
});
