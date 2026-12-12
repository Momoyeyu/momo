import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));

async function buildPackage(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'momo-mcp-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const core = path.join(directory, 'src/core');
  await cp(path.join(root, 'src/core'), core, {recursive:true});
  await promisify(execFile)(process.execPath, [path.join(root, 'scripts/bundle-mcp.mjs'), directory]);
  return import(pathToFileURL(path.join(core, 'mcp/session.mjs')).href);
}

function resultFor({method, params}) {
  if (method === 'initialize') return {
    protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'test', version:'1.0.0'},
  };
  if (method === 'tools/list') return {tools:[{name:'echo', inputSchema:{type:'object'}}]};
  if (method === 'tools/call') return {content:[{type:'text',text:params.arguments.text}]};
  throw Error('Unexpected loopback request: ' + method);
}

/** Both supported HTTP transports, without any external provider. */
async function serve(t) {
  let events;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/sse') {
      events = response;
      response.writeHead(200, {'Content-Type':'text/event-stream'});
      response.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const value = JSON.stringify({jsonrpc:'2.0', id:message.id, result:resultFor(message)});
    if (request.url === '/messages') {
      response.writeHead(202).end();
      events.write('event: message\ndata: ' + value + '\n\n');
    } else {
      response.writeHead(200, {'Content-Type':'application/json'}).end(value);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

test('the packaged MCP client handles stdio, streamable HTTP and SSE without node_modules', {timeout:20000}, async t => {
  const { McpSession } = await buildPackage(t);
  const url = await serve(t);
  for (const config of [
    {transport:'stdio', command:process.execPath, args:[path.join(root, 'test/fixtures/mcp-server.mjs')]},
    {transport:'streamable-http', url:url+'/mcp'},
    {transport:'sse', url:url+'/sse'},
  ]) {
    await t.test(config.transport, async () => {
      const client = new McpSession({...config, timeoutMs:4000}, {onClose() {}, onCatalogChanged() {}});
      try {
        const tools = await client.connect();
        assert.ok(tools.some(item => item.name === 'echo'));
        const result = await client.callTool('echo', {text:'hello'}, new AbortController().signal);
        const text = result.content[0].text;
        assert.equal(config.transport === 'stdio' ? JSON.parse(text).text : text, 'hello');
      } finally {
        await client.close(2000);
      }
    });
  }
});
