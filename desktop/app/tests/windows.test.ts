import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { migrateProfile } from '../src/electron/profile';
import { withNativeScreen } from '../src/renderer/agent/nativeScreen';

test('migration imports only durable data, preserves originals and never resurrects deleted keys', (t) => {
  const base = fs.mkdtempSync(path.resolve('.p2d-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const old = path.join(base, 'old');
  const data = path.join(base, 'data');
  fs.mkdirSync(path.join(old, 'agent', 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(data, 'agent'), { recursive: true });
  fs.writeFileSync(path.join(old, 'agent', 'keys.json'), 'sample');
  fs.writeFileSync(path.join(old, 'agent', 'conversations', '1.json'), 'old');
  fs.writeFileSync(path.join(old, 'Local State'), 'keyring');
  fs.writeFileSync(path.join(old, 'agent-token-1234'), 'skip');
  fs.writeFileSync(path.join(data, 'agent', 'config.json'), 'current');
  fs.writeFileSync(path.join(old, 'agent', 'config.json'), 'outdated');
  migrateProfile(data, [old]);
  const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
  assert.equal(read(data, 'agent', 'keys.json'), 'sample');
  assert.equal(read(data, 'browser', 'Local State'), 'keyring');
  assert.equal(read(data, 'agent', 'config.json'), 'current');
  assert.equal(read(data, 'agent', 'conversations', '1.json'), 'old');
  assert.ok(!fs.existsSync(path.join(data, 'agent-token-1234')));
  fs.unlinkSync(path.join(data, 'agent', 'keys.json'));
  migrateProfile(data, [old]);
  assert.ok(!fs.existsSync(path.join(data, 'agent', 'keys.json')));
  assert.equal(read(old, 'agent', 'keys.json'), 'sample');
});

function fixture() {
  const calls: string[] = [];
  const tools = {
    list: () => ['ui_tree', 'ui_act', 'screen_capture'].map(name => ({ name, description: name, inputSchema: { type: 'object' as const } })),
    async call(name: string, args: Record<string, unknown>) {
      calls.push(name);
      if (name === 'ui_tree') assert.equal(args.quick, true);
      return { content: [{ type: 'text' as const, text: name }] };
    },
  };
  return { calls, tools };
}

test('native mode suppresses capture and attaches the resulting controls without replaying the action', async () => {
  const { calls, tools } = fixture();
  const api = withNativeScreen(tools, 'native', '截图');
  assert.ok(!api.list().some(t => t.name === 'screen_capture'));
  assert.ok((await api.call('screen_capture', {})).isError);
  const result = await api.call('ui_act', { action: 'click', window: 'fixture' });
  assert.equal(result.content.length, 2);
  assert.deepEqual(calls, ['ui_act', 'ui_tree']);
});

test('auto reads the tree first, with a visual fallback and explicit screenshot requests', async () => {
  const { calls, tools } = fixture();
  const api = withNativeScreen(tools, 'auto', '看看窗口');
  assert.ok(!api.list().some(t => t.name === 'screen_capture'));
  await api.call('screen_capture', {});
  assert.deepEqual(calls, ['ui_tree']);
  assert.ok(api.list().some(t => t.name === 'screen_capture'));
  await withNativeScreen(tools, 'auto', '截图').call('screen_capture', {});
  assert.deepEqual(calls, ['ui_tree', 'screen_capture']);
});
