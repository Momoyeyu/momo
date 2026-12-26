import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindPluginPort } from '../src/core/utility.mjs';

const primary = 'a'.repeat(32);
const probe = 'b'.repeat(32);

class Port extends EventEmitter {
  start() {}
  close() { this.emit('close'); }
  postMessage(frame) { this.emit('response', frame); }
  request(channel, op, packet) {
    this.emit('message', { data: { type:'worker', worker:'plugin', channel, op, packet } });
  }
}

function session(port, channel, coreInstance) {
  const token = randomUUID();
  const pending = new Map();
  port.on('response', frame => {
    if (frame.channel !== channel) return;
    const packet = frame.packet;
    pending.get(packet.id)?.(packet);
    pending.delete(packet.id);
  });
  port.request(channel, 'open');
  function request(method, params = {}, credential = token) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      pending.set(id, packet => packet.ok ? resolve(packet.result) : reject(packet.error));
      port.request(channel, 'send', { v:1, id, token:credential, method, params });
    });
  }
  return { request, token, hello:() => request('hello', { coreInstance, token }) };
}

test('the utility drains a previously retired MCP host and keeps primary credentials independent',
  { timeout:25000 }, async t => {
    const port = new Port();
    const stop = bindPluginPort(port);
    t.after(stop);
    const player = session(port, primary, 'player');
    const trial = session(port, probe, 'trial');
    const [owner, temporary] = await Promise.all([player.hello(), trial.hello()]);
    assert.notEqual(owner.hostInstance, temporary.hostInstance);
    await player.request('heartbeat', {activityEpoch:1});
    await trial.request('heartbeat', {activityEpoch:2});
    await assert.rejects(player.request('status', {}, trial.token), {code:'UNAUTHORIZED'});
    const fixture = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
    // Keep each independent scope live through SDK startup, as in the app.
    const timer = setInterval(() => {
      void player.request('heartbeat', {activityEpoch:1}).catch(error => t.diagnostic(error.message));
      void trial.request('heartbeat', {activityEpoch:2}).catch(error => t.diagnostic(error.message));
    }, 1000);
    try {
      await trial.request('plugins.configure', {plugins:[{
        type:'mcp', id:'echo', transport:'stdio', command:process.execPath, args:[fixture],
      }]});
    } finally {
      clearInterval(timer);
    }
    await trial.request('plugins.listTools');
    const response = await trial.request('plugins.callTool', {name:'echo__echo', permit:{
      coreInstance:'trial', hostInstance:temporary.hostInstance, runId:'run', activityEpoch:2,
      commandId:randomUUID(), expiresAt:Date.now()+5000,
    }});
    const pid = JSON.parse(response.result.content[0].text).pid;
    port.request(probe, 'close');
    assert.equal((await player.request('status')).hostInstance, owner.hostInstance);
    await player.request('shutdown');
    port.request(primary, 'close');
    await Promise.all([stop(), stop()]);
    assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
  });

test('port loss waits for every pending close and suppresses late replies from a retired scope', async () => {
  const port = new Port();
  const replies = [];
  port.on('response', frame => replies.push(frame));
  const hosts = [];
  const stop = bindPluginPort(port, send => {
    const drain = Promise.withResolvers();
    const host = {send, drain, calls:0};
    hosts.push(host);
    return {receive:send, close:() => { host.calls++; return drain.promise; }};
  });
  port.request(primary, 'open');
  port.request(primary, 'close');
  port.request(primary, 'open');
  hosts[0].send({ok:false});
  hosts[1].send({ok:true});
  assert.deepEqual(replies.map(item => item.packet), [{ok:true}]);
  port.close();
  let done = false;
  const drained = stop().then(() => { done = true; });
  hosts[1].drain.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  hosts[0].drain.resolve();
  await drained;
  assert.equal(done, true);
  assert.deepEqual(hosts.map(host => host.calls), [1,1]);
});
