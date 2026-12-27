import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {NativeControl,nativeErrorCode} from '../src/core/native-control.mjs';

const target={windowId:13,ownerPid:41,bundleId:'fixture.app',path:'/Applications/Fixture.app',
  bounds:{x:-630,y:90,width:510,height:350}};
const permit=()=>({expiresAt:Date.now()+4000});
const stamp=n=>String(n).repeat(64);
const before={ready:true,context:stamp(1),focus:stamp(2),activity:stamp(3),editor:stamp(4),moves:13};
const select={action:'select_text',mode:'all'};
const type={action:'type',text:'青空 🌿'};
const modes=['all','start','end','extend_start','extend_end','collapse_start','collapse_end'];

async function fixture(t, {permissions=['observe','interact'],protocol={},read={},respond,textSelection=true}={}) {
  const calls=[];
  let proof={...before};
  const host=new NativeControl(()=>{},async input=>{
    if(input.action==='targets')return {targets:[target],observationProtocol:1,inputProtocol:1,
      textSelectionProtocol:1,...protocol};
    calls.push(input);
    if(input.action==='observe') {
      if(input.output)writeFileSync(input.output,'synthetic');
      return {bounds:target.bounds,geometry:'fixed',view:input.view,inputProof:{...proof},
        appFrontmost:true,windowFocused:true,signature:{tiles:['PRIVATE']},...read};
    }
    if(input.action==='select_text') {
      proof={...proof,editor:stamp(5)};
      if(respond)return respond(input);
      const selected=['all','extend_start','extend_end'].includes(input.mode);
      return {verified:true,executed:true,selected,editorStamp:proof.editor,offset:12,length:100,value:'PRIVATE'};
    }
    return {executed:true};
  });
  t.after(()=>host.stop());
  const binding=await host.start({...target,permissions,textSelection,permit:permit()});
  return {
    host,binding,calls,change:update=>{proof={...proof,...update};},status:read,
    read:(view='status',extras={})=>host.observe(permit(),binding.bindingId,{view,...extras}),
    act:(version,command=select)=>host.action(command,permit(),version,binding.bindingId),
  };
}

test('only a negotiated status in a guarded interactive window can select text',async t=>{
  for(const options of [{permissions:['observe']},{textSelection:false},{textSelection:1},{textSelection:'yes'},
    ...[{inputProtocol:0},{observationProtocol:0},
    {textSelectionProtocol:undefined},{textSelectionProtocol:true},{textSelectionProtocol:2},
    {textSelectionProtocol:'1'}].map(protocol=>({protocol}))]) {
    const {binding,act,calls,read}=await fixture(t,options);
    assert.equal(binding.textSelectionProtocol,undefined);
    const row=await read('status',{readSelection:true});
    assert.equal(calls[0].readSelection,undefined);
    assert.equal(row.selectable,undefined);
    await assert.rejects(act(row.version),/DENIED/);
    assert.equal(calls.length,1);
  }
});

test('every selection mode requires an independent fresh status before the same field can be typed into',async t=>{
  for (const mode of modes) {
    const {binding,host,act,read,calls}=await fixture(t);
    assert.equal(binding.textSelectionProtocol,1);
    const initial=await read();
    assert.equal(initial.selectable,true);
    assert.equal(calls[0].readSelection,true);
    assert.equal(calls[0].output,undefined);
    assert.doesNotMatch(JSON.stringify(initial),/PRIVATE|editor|inputProof|length|offset/);
    const receipt=await act(initial.version,{...select,mode});
    assert.deepEqual(receipt,{executed:true,verified:true,selected:['all','extend_start','extend_end'].includes(mode)});
    assert.equal(calls[1].inputProof.editor,before.editor);
    assert.equal(calls[1].inputLease,true);
    assert.equal(calls[1].mode,mode);
    await assert.rejects(act(initial.version,type),/STALE/);
    await assert.rejects(act(host.version,type),/STALE/);
    const checked=await read();
    assert.equal(checked.selectable,true);
    assert.equal((await act(checked.version,type)).executed,true);
    assert.equal(calls.at(-1).replaceSelection,true);
    assert.equal(calls.at(-1).inputProof.editor,stamp(5));
    assert.deepEqual(calls.map(c=>c.action),['observe','select_text','observe','type']);
    await assert.rejects(act(checked.version,type),/STALE/);
    await host.stop();
    assert.equal(host.selection,undefined);
  }
});

test('stale range, changed focus, movement, physical input or hidden window invalidate the continuation',async t=>{
  for (const changes of [
    {proof:{focus:stamp(6)}},{proof:{editor:stamp(6)}},{proof:{context:stamp(6)}},
    {proof:{ready:false}},{proof:{activity:stamp(6)}},{proof:{moves:16}},
    {status:{appFrontmost:false}},{status:{windowFocused:false}},{status:{geometry:'other'}},
    {status:{focusStatus:'unavailable'}},{status:{focusStatus:'background'}},
  ]) {
    const {change,read,act,calls,status}=await fixture(t);
    await act((await read()).version);
    if(changes.proof)change(changes.proof);
    if(changes.status)Object.assign(status,changes.status);
    await assert.rejects(read(),/FOCUS_CHANGED|USER_TAKEOVER/);
    change({...before,editor:stamp(5)});
    for(const key of Object.keys(status))delete status[key];
    await assert.rejects(read(),/FOCUS_CHANGED/);
    assert.ok(!calls.some(c=>c.action==='type'));
  }
});

test('unverified or hidden fields and image reads cannot lend a selection',async t=>{
  for(const [view,malformed] of [['window',{}],['overview',{}],['status',{editor:undefined}],
     ['status',{ready:false}],['status',{editor:'short'}],['status',{focus:'unknown'}],
     ['status',{activity:undefined}],['status',{moves:-1}],['status',{context:true}]]) {
    const {read,act,calls,change}=await fixture(t,{read:{selectable:true}});
    change(malformed);
    const seen=await read(view);
    assert.equal(seen.selectable,undefined);
    await assert.rejects(act(seen.version),/FOCUS|TAKEOVER|STALE/);
    assert.equal(calls.length,1);
  }
});

test('selection cannot contain text, arbitrary coordinates, raw ranges, or a keyboard shortcut',async t=>{
  const {calls,read,act}=await fixture(t);
  const seen=await read();
  for(const mode of [null,3,[],true,{},'delete','replace','select-all','left','next','copy','paste']) {
    await assert.rejects(act(seen.version,{...select,mode}),/DENIED/);
  }
  for(const key of ['text','key','modifiers','offset','length','editor','editorStamp','x','toX','query',
                     'replaceSelection','actionSpeed','inputProof','readSelection','after']) {
    await assert.rejects(act(seen.version,{...select,[key]:'hidden'}),/DENIED/);
    if (key!=='text')await assert.rejects(act(seen.version,{...type,[key]:'hidden'}),/DENIED/);
  }
  assert.equal(calls.length,1);
  await act(seen.version);
  const next=await read();
  await assert.rejects(act(next.version,{action:'key',key:'enter'}),/DENIED/);
  assert.ok(!calls.some(c=>c.action==='key'));
});

test('an uncertain selection cannot become plain typing after another read',async t=>{
  assert.equal(nativeErrorCode(Error('SELECTION_UNCONFIRMED')),'SELECTION_UNCONFIRMED');
  const accepted={executed:true,verified:true,selected:true,editorStamp:stamp(5)};
  for(const bad of [{verified:false},{executed:false},{executed:1},{selected:1},{editorStamp:null},
                     {editorStamp:stamp(4)},'disconnect']) {
    const {read,act,calls}=await fixture(t,{respond:()=>{
      if(bad==='disconnect')throw Error('REVOKED');
      return {...accepted,...bad};
    }});
    await assert.rejects(act((await read()).version),/SELECTION_UNCONFIRMED|REVOKED/);
    await assert.rejects(read(),/FOCUS_CHANGED/);
    assert.ok(!calls.some(c=>c.action==='type'));
  }
});

test('a field without selection support still follows the established ordinary typing path',async t=>{
  const {read,act,calls,change}=await fixture(t);
  change({editor:undefined});
  await act((await read()).version,type);
  assert.equal(calls.at(-1).replaceSelection,undefined);
});

test('an empty or already-selected field still needs an unchanged editor and a published new status',async t=>{
  for (const selected of [true,false]) {
    const {read,act,change,calls}=await fixture(t,{respond:()=>({
      executed:false,verified:true,selected,editorStamp:before.editor,
    })});
    const initial=await read();
    const row=await act(initial.version);
    assert.deepEqual(row,{executed:false,verified:true,selected});
    change(before);
    const fresh=await read();
    assert.notEqual(fresh.version,initial.version);
    await act(fresh.version,type);
    assert.equal(calls.at(-1).replaceSelection,true);
  }
});

test('a late selection cannot create a replacement on a new binding',async t=>{
  let release, arrived;
  const pending=new Promise(resolve=>{release=resolve;});
  const entered=new Promise(resolve=>{arrived=resolve;});
  const {host,read,act}=await fixture(t,{respond:()=>{arrived();return pending;}});
  const first=await read();
  const retired=assert.rejects(act(first.version),/REVOKED/);
  await entered;
  const replacement=await host.start({...target,textSelection:true,permissions:['observe','interact'],permit:permit()});
  release({executed:true,verified:true,selected:true,editorStamp:stamp(5)});
  await retired;
  assert.equal(host.binding.bindingId,replacement.bindingId);
  assert.equal(host.inputProof,null);
  await assert.rejects(host.action(type,permit(),first.version,replacement.bindingId),/STALE/);
});
