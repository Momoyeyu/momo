import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function child(t) {
  // Protocol fixtures must never inherit the native smoke test's real helper.
  const env = { ...process.env };
  delete env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  const processHandle = spawn(process.execPath, [fileURLToPath(new URL('../src/index.mjs', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], pending = new Map();
  let stderr = '';
  processHandle.stderr.on('data', data => { stderr += data; });
  createInterface({ input: processHandle.stdout }).on('line', line => {
    const message = JSON.parse(line); messages.push(message);
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  });
  t.after(() => { if (processHandle.exitCode === null) processHandle.kill('SIGKILL'); });
  const token = 'pipe-test-token-'.repeat(3);
  const req = (method, params = {}, timeoutMs = 7000) => new Promise((resolve, reject) => {
    const id = randomUUID();
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, timeoutMs);
    pending.set(id, message => { clearTimeout(timeout); message.ok ? resolve(message.result) : reject(Object.assign(new Error(message.error.message), { code: message.error.code, validation: message.error.validation })); });
    processHandle.stdin.write(`${JSON.stringify({ v: 1, id, token, method, params })}\n`);
  });
  return { processHandle, messages, req, token, stderr: () => stderr };
}

test('stdio EOF cancels the owned MCP child and host exits', { timeout: 30000 }, async t => {
  const { processHandle, req, token, stderr } = child(t);
  const { hostInstance } = await req('hello', { coreInstance: 'parent', token });
  await req('heartbeat', { activityEpoch: 1 });
  // The real coordinator renews the lease while an MCP server starts.
  const timer = setInterval(() => {
    void req('heartbeat', {activityEpoch: 1}).catch(error => t.diagnostic(error.message));
  }, 1000);
  try {
    await req('plugins.configure', { plugins: [{ id: 'echo', type: 'mcp', transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))] }] }, 16000);
  } finally {
    clearInterval(timer);
  }
  const { tools } = await req('plugins.listTools');
  assert.equal(tools.length, 2);
  const response = await req('plugins.callTool', { name: 'echo__echo', permit: { coreInstance: 'parent', hostInstance, activityEpoch: 1, runId: 'run', commandId: 'pid-check', expiresAt: Date.now() + 5000 } });
  const childPid = JSON.parse(response.result.content[0].text).pid;
  const exit = once(processHandle, 'exit', {signal: AbortSignal.timeout(5000)});
  processHandle.stdin.end();
  const [code] = await exit;
  assert.equal(code, 0);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.equal(stderr(), '');
});

test('independent watchdog stops ticks when parent remains alive but stops heartbeats', { timeout: 5000 }, async t => {
  const { processHandle, messages, req, token } = child(t);
  const { hostInstance } = await req('hello', { coreInstance: 'parent', token, heartbeatMs: 300 });
  await req('heartbeat', { activityEpoch: 1 });
  await req('plugins.configure', { plugins: [{ id: 'virtual', type: 'virtual' }] });
  await req('virtual.activityStart', { permit: { coreInstance: 'parent', hostInstance, activityEpoch: 1, runId: 'run', commandId: 'command', expiresAt: Date.now() + 5000 }, tickMs: 10 });
  await wait(600);
  const ticks = messages.filter(message => message.event === 'activity.tick').length;
  assert.ok(ticks > 0);
  await wait(200);
  assert.equal(messages.filter(message => message.event === 'activity.tick').length, ticks);
  assert.ok(messages.some(message => message.event === 'host.paused'));
  const exit = once(processHandle, 'exit');
  await req('shutdown');
  await exit;
});

test('native resource failures retain a bounded code over the pipe', async t => {
  const {req,token} = child(t);
  await req('hello', {coreInstance:'native-diagnostics',token});
  await assert.rejects(req('native.targets'), error => error.code === 'NATIVE_RESOURCE_NOT_PREPARED');
  await req('shutdown');
});

async function enableMinecraft(req) {
  const modRoot = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
  const modEntrypoint = fileURLToPath(new URL('../src/minecraft-adapter.mjs', import.meta.url));
  const entryHash = createHash('sha256').update(await readFile(modEntrypoint)).digest('hex');
  await req('mods.configure', { id: 'momo.minecraft', binding: { modRoot, modEntrypoint, entryHash } });
}

test('Minecraft argument rejections keep their known outcome over the real pipe', async t => {
  const {req,token} = child(t);
  await req('hello', {coreInstance:'minecraft-diagnostics',token});
  await assert.rejects(req('minecraft.submit'), { code: 'MOD_DISABLED' });
  await enableMinecraft(req);
  await assert.rejects(req('minecraft.submit', {taskId:'bad-input',skill:'plan',args:{steps:[]},permission:{world:'w',account:'a'}}), error => error.code === 'MINECRAFT_INPUT');
  await req('shutdown');
});

test('concurrent Minecraft dispatch preserves no-effect busy rejection over stdio', async t => {
  let release,arrived;
  const dispatched=new Promise(resolve=>{arrived=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const server=createServer(async(request,response)=>{
    let body='';for await(const part of request)body+=part;
    const command=JSON.parse(body);
    if(command.type==='submit'){arrived();await gate;}
    response.end(JSON.stringify({...command,observedAt:Date.now(),taskProtocol:1,skills:['navigate'],stopped:true,heldControls:0,accepted:true,task:{taskId:command.taskId,state:'queued'}}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{release();server.close();});
  const {req,token}=child(t);
  await req('hello',{coreInstance:'busy-game',token});await req('heartbeat',{activityEpoch:1});
  await enableMinecraft(req);
  await req('minecraft.configure',{port:server.address().port,token:'fixture-token-'.repeat(3)});
  const permission={world:'w',account:'a',activityEpoch:1};
  await req('minecraft.capabilities',{permission});
  const task={permission,taskId:'one',skill:'navigate',args:{x:1,y:64,z:2}};
  const first=req('minecraft.submit',task);await dispatched;
  await assert.rejects(req('minecraft.submit',{...task,taskId:'two'}),error=>error.code==='MINECRAFT_BUSY');
  release();await first;await req('shutdown');
});

test('Minecraft schema detail survives the real pipe before any task dispatch',async t=>{
 const commands=[];
 const server=createServer(async(request,response)=>{
  let body='';for await(const part of request)body+=part;const command=JSON.parse(body);commands.push(command.type);
  response.end(JSON.stringify({...command,taskProtocol:1,skills:['selectItem','plan'],stopped:true,heldControls:0}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const {req,token}=child(t);await req('hello',{coreInstance:'schema-detail',token});await req('heartbeat',{activityEpoch:1});
 await enableMinecraft(req);
  await req('minecraft.configure',{port:server.address().port,token:'fixture-token-'.repeat(3)});
 const permission={world:'w',account:'a',activityEpoch:1};await req('minecraft.capabilities',{permission});
 await assert.rejects(req('minecraft.submit',{permission,taskId:'invalid-slot',skill:'selectItem',args:{item:'minecraft:stone',hotbar:36}}),error=>{
  assert.equal(error.code,'MINECRAFT_INPUT');assert.deepEqual(error.validation,{path:'args.hotbar',rule:'integer',minimum:0,maximum:8});return true;
 });
 assert.equal(commands.includes('submit'),false);await req('shutdown');
});

test('invalid frames receive a protocol rejection without stopping the owned host', async t => {
  const { processHandle, messages, req, token, stderr } = child(t);
  await req('hello', { coreInstance: 'invalid-frame-fixture', token });
  processHandle.stdin.write('[incomplete\nnull\n');
  const result = await req('status');
  assert.equal(typeof result.hostInstance, 'string');
  assert.deepEqual(messages.filter(message => message.id === null), [
    { v: 1, id: null, ok: false, error: { code: 'PROTOCOL', message: 'Invalid protocol message' } },
    { v: 1, id: null, ok: false, error: { code: 'PROTOCOL', message: 'Invalid protocol envelope' } },
  ]);
  assert.equal(stderr(), '');
  await req('shutdown');
});
