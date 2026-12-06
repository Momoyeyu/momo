import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { CallToolResultSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { setTimeout as delay } from 'node:timers/promises';
import { fail, opaque } from '../host-protocol.mjs';

function transportFor(config) {
  if (config.transport === 'stdio') {
    if (!opaque(config.command) ||
        (config.args && (!Array.isArray(config.args) || config.args.some(value => typeof value !== 'string')))) {
      fail('CONFIG', 'Invalid MCP command');
    }
    const transport = new StdioClientTransport({
      command: config.command, args: config.args ?? [], env: config.env, cwd: config.cwd, stderr: 'pipe',
    });
    // The SDK inherits a minimal OS environment. Child stderr can contain private data.
    transport.stderr?.resume();
    return transport;
  }
  let url;
  try { url = new URL(config.url); }
  catch { fail('CONFIG', 'Invalid MCP service address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    fail('CONFIG', 'Invalid MCP service address');
  }
  const options = { requestInit: { headers: config.headers ?? {} } };
  if (config.transport === 'sse') return new SSEClientTransport(url, options);
  if (config.transport === 'streamable-http') return new StreamableHTTPClientTransport(url, options);
  fail('CONFIG', 'Unsupported MCP transport');
}

function timeout(value) {
  return Math.min(Number(value) || 15000, 60000);
}

/** Owns one SDK connection. The host owns grants, catalogs and execution receipts. */
export class McpSession {
  constructor(config, { onClose, onCatalogChanged }) {
    this.config = config;
    this.client = new Client({ name: 'momo-plugin-host', version: '0.1.0' }, { capabilities: {} });
    this.client.onclose = onClose;
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, onCatalogChanged);
  }

  async connect() {
    this.transport = transportFor(this.config);
    await this.client.connect(this.transport, {
      timeout: timeout(this.config.connectTimeoutMs ?? this.config.timeoutMs),
    });
    return this.listTools();
  }

  async listTools() {
    const tools = [];
    const cursors = new Set();
    const deadline = timeout(this.config.connectTimeoutMs ?? this.config.timeoutMs);
    let cursor;
    do {
      const page = await this.client.listTools(cursor ? { cursor } : {}, { timeout: deadline });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (tools.length > 512 || (cursor && cursors.has(cursor)) || cursors.size > 50) {
        fail('MCP_CATALOG', 'MCP tool catalog exceeds supported size');
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) {
      fail('MCP_CATALOG', 'MCP tool catalog contains duplicate names');
    }
    return tools;
  }

  callTool(name, args, signal) {
    return this.client.callTool({ name, arguments: args }, CallToolResultSchema, {
      signal, timeout: timeout(this.config.timeoutMs),
    });
  }

  async close(stopTimeoutMs) {
    // Retain the original PID across retries, even if SDK close cleared it.
    if (this.config.transport === 'stdio' && this.closingPid === undefined) {
      this.closingPid = this.transport?.pid ?? null;
    }
    let failed = false;
    try { await this.client.close(); } catch { failed = true; }
    try { await this.transport?.close(); } catch { failed = true; }

    if (this.closingPid) {
      const deadline = Date.now() + stopTimeoutMs;
      let exited = false;
      do {
        // Signal zero observes the process. No destructive action uses the saved PID.
        try { process.kill(this.closingPid, 0); }
        catch (error) { if (error.code === 'ESRCH') exited = true; }
        if (exited) break;
        await delay(25);
      } while (Date.now() < deadline);
      if (!exited) failed = true;
    }

    if (failed) fail('PLUGIN_STOP', 'Plugin transport stop could not be confirmed');
  }
}
