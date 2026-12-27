import assert from 'node:assert/strict';
import {appendFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {NativeControl} from '../src/core/native-control.mjs';

const target = {
  bundleId:'fixture.guide', path:'/Applications/Fixture.app', ownerPid:42, windowId:12,
  bounds:{x:-320, y:100, width:320, height:280},
};
const permit = () => ({expiresAt:Date.now()+4000});
const result = {indicated:true,executed:false,verified:false};

async function fake(t, mode='normal') {
  const root = mkdtempSync(join(tmpdir(),'momo-guide-lease-'));
  const binary = join(root,'mock');
  const original = process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  process.env.MOMO_NATIVE_CONTROL_EXECUTABLE = binary;
  const host = new NativeControl(()=>{});
  t.after(async()=>{
    try { await host.stop(); }
    finally {
      if (original === undefined) delete process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
      else process.env.MOMO_NATIVE_CONTROL_EXECUTABLE = original;
      rmSync(root,{recursive:true,force:true});
    }
  });
  // Launch a child only for the command under test. Never inspect the
  // machine's installed helper, windows, system grants or current input.
  const originalInvoke=host.invoke.bind(host);
  host.invoke=async input=>{
    if (!['targets','observe','screen'].includes(input.action)) return originalInvoke(input);
    appendFileSync(binary+'.log',input.action+'\n');
    if (input.action==='targets') return {targets:[target],observationProtocol:1,inputProtocol:1,
      controlProtocol:1,pointProtocol:1,guideProtocol:1,guidePathProtocol:1,guideAckProtocol:mode==='old'?0:1};
    const base={bounds:target.bounds,geometry:'fixed',inputProof:{ready:true}};
    if (input.view==='control') return {...base,view:'control',match:'unique',
      role:'AXButton',enabled:true,controlToken:'a'.repeat(64)};
    writeFileSync(input.output,'synthetic');
    return {...base,signature:{w:640,h:560,tiles:['proof']}};
  };
  writeFileSync(binary, '#!/usr/bin/env node\nconst mode=' + JSON.stringify(mode) + ';\n' + String.raw`
const {appendFileSync}=require('node:fs');
const log=message=>appendFileSync(__filename+'.log',message+'\n');
const answer=row=>process.stdout.write(JSON.stringify(row)+'\n');
let wire='',armed=false,held=false;
function handle() {
  if (armed) return;
  armed=true;
  const request=JSON.parse(wire);
  log(request.action);
  if (mode==='old') {
    if ('guideAckProtocol' in request) return process.exit(4);
    answer({indicated:true,executed:false});
    log('old-close');
    return process.exit(0);
  }
  if (mode==='input') {
    if ('guideAckProtocol' in request) return process.exit(4);
    answer({guideDrawn:1});
    return process.exit(0);
  }
  if (request.guideAckProtocol!==1) return process.exit(5);
  if (mode==='denied') {answer({error:'STALE_OBSERVATION'});return process.exit(1);}
  if (mode==='fake') {answer({indicated:true,executed:false});return process.exit(0);}
  if (mode==='bad') {answer({guideDrawn:1,private:'untrusted'});return process.exit(0);}
  held=true;
  if (mode==='blocked') {log('pending');return;}
  log('draw');
  process.stdout.write('{"guide');
  setTimeout(()=>process.stdout.write('Drawn":1}\n'),10);
  // An early result must not wait for process exit. A late timeout makes an
  // accidentally synchronous implementation fail deterministically.
  setTimeout(()=>process.exit(6),3000);
}
process.stdin.on('data',chunk=>{
  wire+=chunk;
  if (wire.endsWith('\n')) handle();
});
process.stdin.on('end',()=>{
  handle();
  if (held && mode!=='hung') {log('closed');process.exit(0);}
});
`,{mode:0o700});
  const {bindingId} = await host.start({...target,permissions:['observe','interact'],permit:permit()});
  const read = (view='overview') => host.observe(permit(),bindingId,{view,query:'Grid'});
  const send = async (action='guide') => {
    const control = action==='point'||action==='press';
    const {version} = await read(control?'control':'overview');
    if (action==='route') return host.action({action:'guide',shape:'path',
      points:[{x:30,y:45},{x:105,y:45},{x:105,y:125}]},permit(),version,bindingId);
    const args = control ? {action} : {action,shape:'circle',x:34,y:18};
    return host.action(args,permit(),version,bindingId);
  };
  return {host,read,send,log:()=>readFileSync(binary+'.log','utf8').trimEnd().split('\n')};
}

const isolated = {skip:process.platform!=='darwin',timeout:15000};
for (const action of ['point','guide','route']) {
  test(action+' returns on draw and stop waits for the real helper exit',isolated,async t=>{
    const {host,send,log}=await fake(t);
    assert.deepEqual(await send(action),result);
    assert.equal(host.children.size,1);
    assert.equal(log().at(-1),'draw');
    const [child]=host.children;
    await host.stop();
    assert.ok(child.signalCode==='SIGKILL'||(child.exitCode===0 && log().at(-1)==='closed'));
    assert.equal(host.children.size,0);
  });
}

for (const kind of ['observe','screen']) {
  test(kind+' dismisses the previous guide before taking a new image',isolated,async t=>{
    const {host,send,read,log}=await fake(t);
    assert.deepEqual(await send(),result);
    const [child]=host.children;
    if (kind==='screen') await host.screen(permit());
    else await read();
    assert.ok(child.signalCode==='SIGKILL'||(child.exitCode===0 && log().at(-2)==='closed'));
    assert.equal(log().at(-1),kind);
    assert.equal(host.children.size,0);
  });
}

test('revoke before drawing produces no acknowledgement and no orphan',isolated,async t=>{
  const {host,send,log}=await fake(t,'blocked');
  const pending=assert.rejects(send(),/REVOKED|NATIVE_HELPER_FAILED/);
  const end=Date.now()+6500;
  while (log().at(-1)!=='pending' && Date.now()<end) await delay(10);
  assert.equal(log().at(-1),'pending');
  await host.stop();
  await pending;
  assert.equal(log().at(-1),'closed');
  assert.equal(host.children.size,0);
});

test('a hung no-input overlay cannot outlive its display deadline',isolated,async t=>{
  const {host,send}=await fake(t,'hung');
  assert.deepEqual(await send(),result);
  const end=Date.now()+2300;
  while (host.children.size && Date.now()<end) await delay(30);
  assert.equal(host.children.size,0);
});

for (const mode of ['denied','fake','bad','input']) {
  test('an acknowledgement cannot be forged by '+mode,isolated,async t=>{
    const {send}=await fake(t,mode);
    await assert.rejects(send(mode==='input'?'press':'guide'),
      mode==='denied'?/STALE_OBSERVATION/:/NATIVE_HELPER_FAILED/);
  });
}

test('a legacy point helper acknowledges only on exit',isolated,async t=>{
  const {host,send,log}=await fake(t,'old');
  assert.deepEqual(await send('point'),result);
  assert.equal(log().at(-1),'old-close');
  assert.equal(host.children.size,0);
});
