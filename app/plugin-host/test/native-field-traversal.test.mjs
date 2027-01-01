import assert from 'node:assert/strict';
import {test} from 'node:test';
import {NativeControl} from '../src/core/native-control.mjs';

const id = n => n.toString(16).padStart(64, '0');
const permit = () => ({expiresAt:Date.now()+4000});
const target = {windowId:1,ownerPid:2,bundleId:'fixture.app',path:'/Form.app',bounds:{x:6,y:6,width:800,height:480}};
const select = {action:'select_text',mode:'all'};
const replace = {action:'type',text:'June',continueField:true};
const tab = {action:'key',key:'tab'};

async function setup(t, protocol=2) {
  const fields = {focus:id(10), editor:id(20), field:id(1), moves:0, activity:id(111),context:id(101),ready:true};
  const writes=[];
  let stamp=20;
  const flags={};
  const host=new NativeControl(()=>{},async input=>{
    switch(input.action) {
      case 'targets':return {targets:[target],observationProtocol:1,inputProtocol:1,
        textSelectionProtocol:1,fieldTraversalProtocol:protocol};
      case 'observe':return {bounds:target.bounds,geometry:'stable',inputProof:{...fields},view:'status',
        windowFocused:true,appFrontmost:true,fieldStep:'spoof',fieldDestination:id(404)};
      case 'select_text':
        writes.push('select');
        fields.editor=id(++stamp);
        return {executed:true,selected:true,verified:true,editorStamp:fields.editor};
      case 'type':
        assert.ok(input.replaceSelection);
        writes.push('type');
        fields.editor=id(++stamp);
        return {executed:true,editorStamp:flags.omit ? undefined : fields.editor,value:'PRIVATE'};
      case 'key':
        assert.ok(input.fieldNavigation);
        writes.push(input.key);
        const fieldDestination=flags.omitDestination ? undefined : {field:id(stamp+3),focus:id(stamp+1)};
        if (!flags.stuck) {
          fields.focus=id(++stamp);
          fields.editor=id(++stamp);
          fields.field=id(++stamp);
        }
        return {executed:true,fieldDestination};
      default:assert.fail(input.action);
    }
  });
  t.after(()=>host.stop());
  const binding=await host.start({...target,permissions:['observe','interact'],textSelection:true,permit:permit()});
  const read=()=>host.observe(permit(),binding.bindingId,{view:'status'});
  const act=(row,cmd)=>host.action(cmd,permit(),row.version,binding.bindingId);
  const step=async cmd=>{
    const row=await read();
    return act(row,cmd);
  };
  return {fields,flags,act,read,step,binding,writes};
}

test('one status per select, insertion and focus change, without disclosing identifiers',async t=>{
  const {read,act,writes,binding}=await setup(t);
  assert.equal(binding.fieldTraversalProtocol,2);
  let status=await read();
  assert.equal(status.fieldStep,undefined);
  assert.equal(status.fieldDestination,undefined);
  for(let n=0;n<3;n++){
    const chosen=await act(status,select);
    assert.deepEqual(chosen,{executed:true,selected:true,verified:true});
    const selected=await read();
    assert.equal(selected.fieldStep,'replace');
    const done=await act(selected,replace);
    assert.doesNotMatch(JSON.stringify(done),/editorStamp|value|PRIVATE/);
    await assert.rejects(act(selected,replace),/STALE/);
    const confirmed=await read();
    assert.equal(confirmed.fieldStep,'navigate');
    assert.doesNotMatch(JSON.stringify(confirmed),/inputProof|context|[a-f0-9]{64}/);
    if(n<2){
      const moved=await act(confirmed,tab);
      assert.deepEqual(moved,{executed:true,verified:false});
      status=await read();
      assert.equal(status.fieldStep,'select');
    }
  }
  assert.deepEqual(writes,['select','type','tab','select','type','tab','select','type']);
});

test('legacy helpers, incomplete evidence and disallowed requests cannot enter a sequence',async t=>{
  for(const value of [0,1,3,'2',true,null]){
    const {step,read,act,writes,binding}=await setup(t,value);
    assert.equal(binding.fieldTraversalProtocol,undefined);
    await step(select);
    const s=await read();
    assert.equal(s.fieldStep,undefined);
    await assert.rejects(act(s,replace),/ACTION_DENIED/);
    assert.deepEqual(writes,['select']);
  }
  for(const kind of ['missing','no-selection','partial','spoofed']){
    const {fields,read,act,step,writes}=await setup(t);
    if(kind==='missing')delete fields.field;
    if(kind!=='no-selection')await step({...select,mode:kind==='partial'?'extend_end':'all'});
    const s=await read();
    await assert.rejects(act(s,kind==='spoofed'?{...replace,continueField:1}:replace),/ACTION_DENIED/);
    assert.ok(!writes.includes('type'));
  }
});

test('a stale editor cannot supply navigation or be written twice',async t=>{
  for(const field of ['field','focus','context','editor','activity','moves','omit']){
    const {step,read,flags,fields,writes}=await setup(t);
    await step(select);
    if(field==='omit'){
      flags.omit=true;
      await assert.rejects(step(replace),/SELECTION_UNCONFIRMED/);
    }else{
      await step(replace);
      fields[field]=field==='moves'?3:id(999);
      await assert.rejects(read(),/FOCUS_CHANGED|USER_TAKEOVER/);
    }
    assert.deepEqual(writes,['select','type']);
  }
  for(const cmd of [{...tab,key:'enter'},{...tab,key:'delete'},select,replace,{action:'type',text:'again'}]){
    const {step,writes}=await setup(t);
    await step(select);
    await step(replace);
    await assert.rejects(step(cmd),/ACTION_DENIED/);
    assert.deepEqual(writes,['select','type']);
  }
});

test('navigation must lead to a different, eligible, previously unedited field',async t=>{
  const lost=await setup(t);
  await lost.step(select);
  await lost.step(replace);
  lost.flags.omitDestination=true;
  await assert.rejects(lost.step(tab),/SELECTION_UNCONFIRMED/);
  await assert.rejects(lost.read(),/FOCUS_CHANGED/);
  for(const kind of ['stuck','same-id','no-id','visited','redirect','duplicate-id','skips-select','edited-after-navigation']){
    const {read,step,act,flags,fields,writes}=await setup(t);
    await step(select);
    await step(replace);
    if(kind==='stuck')flags.stuck=true;
    await step(tab);
    if(kind==='visited'){
      await step(select);
      await step(replace);
      await step({...tab,key:'shiftTab'});
    }
    if(kind==='same-id'||kind==='visited')fields.field=id(1);
    if(kind==='redirect'){
      // An ordinary identified editor, but the page redirected Tab past the requested neighbour.
      fields.field=id(777);
      fields.focus=id(778);
      fields.editor=id(779);
    }
    if(kind==='no-id')delete fields.field;
    if(kind==='duplicate-id')fields.focus=id(999);
    if(kind==='skips-select'||kind==='edited-after-navigation'){
      const row=await read();
      const invalid=kind==='skips-select'?{action:'type',text:'oops'}:{...select,mode:'end'};
      await assert.rejects(act(row,invalid),/ACTION_DENIED/);
    }else await assert.rejects(read(),/FOCUS_CHANGED|SELECTION_UNCONFIRMED/);
    assert.equal(writes.at(-1),kind==='visited'?'shiftTab':'tab');
  }
});
