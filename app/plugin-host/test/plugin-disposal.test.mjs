import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginHost } from '../src/core/host.mjs';
import { McpSession } from '../src/core/mcp/session.mjs';

function fixture(transport, config = {}) {
  const host = new PluginHost({ stopTimeoutMs: 30 });
  const mcp = new McpSession(config, { onClose() {}, onCatalogChanged() {} });
  mcp.transport = transport;
  const plugin = { id: 'external', config: { type: 'mcp', ...config }, enabled: true, connected: true, controllers: new Set(), tools: [], mcp };
  host.plugins.set(plugin.id, plugin);
  return { host, plugin };
}

test('failed close retains disabled ownership and allows retry', async () => {
  let broken = true;
  const { host, plugin } = fixture({ async close() { if (broken) throw new Error('private'); } });
  await assert.rejects(host.configure({ plugins: [] }, host.configRevision), { code: 'PLUGIN_STOP' });
  assert.equal(host.plugins.get('external'), plugin);
  assert.equal(plugin.enabled, false);
  broken = false;
  await host.configure({ plugins: [] }, host.configRevision);
  assert.equal(host.plugins.size, 0);
  await host.close();
});

test('stdio close cannot claim success while captured process is alive', async () => {
  const { host, plugin } = fixture({ pid: process.pid, async close() {} }, { transport: 'stdio' });
  await assert.rejects(host.configure({ plugins: [] }, host.configRevision), { code: 'PLUGIN_STOP' });
  assert.equal(host.plugins.get('external'), plugin);
  assert.equal(plugin.mcp.closingPid, process.pid);
  // Test-only release: this fixture used our own pid, never a real child.
  plugin.mcp.closingPid = null;
  await host.configure({ plugins: [] }, host.configRevision);
  await host.close();
});

test('MCP executable paths use filesystem bounds, not the opaque ID limit', async () => {
  const command = 'C:\\Program Files\\' + '测试 tools\\'.repeat(22) + 'server.exe';
  assert.ok(command.length > 200 && command.length < 260);
  const session = new McpSession({ transport:'stdio', command }, { onClose() {}, onCatalogChanged() {} });
  // Inspect the boundary before spawn. The fixture is a path, not a real program.
  session.client.connect = async () => {};
  session.client.listTools = async () => ({ tools: [] });
  try {
    assert.deepEqual(await session.connect(), []);
  } finally {
    await session.close(1000);
  }
  for (const fields of [{command:' '}, {command:'bad\0path'}, {cwd:'bad\0dir'}, {args:['bad\0arg']}, {command:'a'.repeat(32768)}]) {
    const bad = new McpSession({transport:'stdio', command, ...fields}, {onClose() {}, onCatalogChanged() {}});
    bad.client.connect = async () => assert.fail('invalid paths cannot reach the transport');
    await assert.rejects(bad.connect(), {code:'CONFIG'});
  }
});
