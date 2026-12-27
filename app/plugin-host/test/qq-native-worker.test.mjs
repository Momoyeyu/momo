import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createNativeWorker } = require('../src/qq-native-worker.cjs');

function fixture({onIdentity,dataRoot='/private/tmp/momo-worker-test',autoCommit=true} = {}) {
  const frames = [], calls = []; let loginListener, sessionListener, depends, msgListener;
  const profile = { getUinByUid: () => new Map([['u_self', '123456'], ['u_peer', '654321']]), getUidByUin: () => new Map([['654321', 'u_peer']]) };
  const buddy = { isBuddy: () => true };
  const uix = { getUin: () => ({ uinInfo: new Map([['u_peer', '654321']]) }) };
  const msg = { addKernelMsgListener: value => { msgListener = value; }, generateMsgUniqueId: () => '90001', sendMsg: async (...args) => { calls.push(['send', ...args]); return { result: 0 }; } };
  const session = { init: (config, dependency, dispatcher, listener) => { calls.push(['session', config]); depends=dependency; sessionListener=listener; }, getUixConvertService: () => uix, getProfileService: () => profile, getBuddyService: () => buddy, getMsgService: () => msg, getMSFService: () => ({ getServerTime: () => '1000' }) };
  const login = { initConfig: config => calls.push(['login', config]), addKernelLoginListener: listener => { loginListener=listener; }, connect: () => { calls.push(['connect']); queueMicrotask(() => loginListener.onLoginConnected()); return true; }, getQRCodePicture: () => { calls.push(['qr']); return true; }, abortPolling: () => {}, cancel: () => {}, getMachineGuid: () => '0123456789abcdef0123456789abcdef' };
  const nativeStartup = { start: () => calls.push(['start']) };
  const api = { NodeIO3MiscService: {get:()=>({addO3MiscListener:listener=>calls.push(['dispatcher',listener])})}, NodeIQQNTWrapperEngine: { get: () => ({ initWithDeskTopConfig: config => calls.push(['engine', config]) }) }, NodeIKernelLoginService: { get: () => login }, NodeIQQNTStartupSessionWrapper: { create: () => nativeStartup }, NodeIQQNTWrapperSession: { getNTWrapperSession: () => session } };
  const worker = createNativeWorker({ api, dataRoot, send: frame => {frames.push(frame);if(autoCommit&&frame.event==='channelReady')queueMicrotask(()=>void worker.request('commitChannel',{attemptId:frame.data.attemptId,echo:frame.data.echo}).catch(()=>{}));}, now: () => 1000, onIdentity });
  const auth = async () => { await worker.request('prepare', { attemptId: 'a' }); await worker.request('connect', { attemptId: 'a' }); loginListener.onQRCodeLoginSucceed({ uin: '123456', uid: 'u_self' }); await new Promise(r=>setImmediate(r)); sessionListener.onOpentelemetryInit({ is_init: true }); depends.onMSFStatusChange(2, 1); await new Promise(resolve => setImmediate(resolve)); };
  return { worker, frames, calls, profile, buddy, uix, msg, nativeStartup, nativeLogin:login, nativeSession:session, login: () => loginListener, session: () => sessionListener, depends: () => depends, messages: () => msgListener, auth };
}
const expectNativeRejected=async(f,request,code)=>{await f.worker.request('onebot',request);const result=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo===request.echo)?.data;assert.equal(result?.status,'failed');assert.equal(result?.data.errorCode,code);};
const inboundRecord=(overrides={})=>({chatType:1,peerUid:'u_peer',senderUid:'u_peer',msgId:'100',msgTime:'1',elements:[{elementType:1,textElement:{content:'private-text'}}],...overrides});
const inboundEvents=f=>f.frames.filter(frame=>frame.event==='onebot'&&frame.data.post_type==='message');
test('an explicitly allowed joined group beyond the first index page still receives prompt scope',async t=>{
  const {QQChannel}=await import('../src/channels.mjs');
  const f=fixture();await f.auth();let groupListener;
  const groups=Array.from({length:51},(_,index)=>({groupCode:String(700000+index),groupName:'Joined '+index,memberRole:2}));
  const target='group:'+groups.at(-1).groupCode;
  f.nativeSession.getGroupService=()=>({
    addKernelGroupListener:listener=>{groupListener=listener;},
    getGroupList:()=>{queueMicrotask(()=>groupListener.onGroupListUpdate(0,groups));},
  });
  const observers=new Set();let cursor=f.frames.length;
  const native={
    status:()=>({connected:true,actualSelfId:'123456'}),
    onNativeEvent:listener=>{observers.add(listener);return()=>observers.delete(listener);},
    channelQuiescent:()=>true,
    requestChannel:async(action,params,echo)=>{
      await f.worker.request('onebot',{action,params,echo});
      for(const frame of f.frames.slice(cursor))if(frame.event==='onebot')for(const observer of observers)observer(frame.data);
      cursor=f.frames.length;
    },
  };
  const adapter=new QQChannel({id:'momo-qq',type:'qq',transport:'managed',accountId:'qq-main',expectedSelfId:'123456',policyRevision:1,permissions:{receive:true,reply:true,groups:true},allowlistEnabled:false,allowlist:[],groupAllowlist:[groups.at(-1).groupCode]}, {nativeRuntime:native});
  t.after(()=>adapter.close());await adapter.connect();
  await adapter.verifyPromptScope(target);
});
test('permission withdrawal during native recipient lookup prevents an unsubmitted send',async t=>{
 const {QQChannel}=await import('../src/channels.mjs');
 const f=fixture();await f.auth();const observers=new Set();let cursor=f.frames.length,finishLookup;
 const native={cancelChannel:echo=>f.worker.request('cancelChannel',{attemptId:'a',echo}),status:()=>({connected:true,actualSelfId:'123456'}),onNativeEvent:listener=>{observers.add(listener);return()=>observers.delete(listener);},channelQuiescent:()=>true,requestChannel:async(action,params,echo)=>{
  await f.worker.request('onebot',{action,params,echo});
  for(const frame of f.frames.slice(cursor))if(frame.event==='onebot')for(const observer of observers)observer(frame.data);
  cursor=f.frames.length;
 }};
 const adapter=new QQChannel({id:'momo-qq',type:'qq',transport:'managed',accountId:'qq-main',expectedSelfId:'123456',policyRevision:1,permissions:{receive:true,reply:true,proactive:true},allowlistEnabled:false,allowlist:[],proactivePolicy:{recipientIds:['654321'],maxPerHour:6,minIntervalSeconds:0,quietStart:0,quietEnd:0}}, {nativeRuntime:native});
 t.after(()=>adapter.close());await adapter.connect();
 f.profile.getUidByUin=()=>new Promise(resolve=>{finishLookup=resolve;});
 const pending=adapter.action('private.send',{peerId:'654321',text:'withdrawn before actual submission'},{commandId:'review-withdrawn-native'});pending.catch(()=>{});
 for(let index=0;index<10&&!finishLookup;index++)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(typeof finishLookup,'function');
 adapter.config.permissions.proactive=false;await adapter.close();
 await assert.rejects(pending,{code:'OUTCOME_UNKNOWN'});
 finishLookup(new Map([['654321','u_peer']]));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.calls.filter(row=>row[0]==='send').length,0,'withdrawn native preparation must never become a new external side effect');
});
test('UID-only private messages resolve missing, empty and zero UINs using the native UixConvert map',async()=>{
  const f=fixture();await f.auth();let lookups=0;
  f.uix.getUin=uids=>{lookups++;assert.deepEqual(uids,['u_peer']);return{uinInfo:new Map([['u_peer','654321']])};};
  for(const [index,value] of [undefined,'','0','000'].entries())f.messages().onRecvMsg([inboundRecord({msgId:String(100+index),senderUin:value,peerUin:value})]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lookups,2); // immediate callback plus the three snapshots queued behind it
  assert.equal(inboundEvents(f).length,4);
  assert.ok(inboundEvents(f).every(frame=>frame.data.user_id==='654321'&&frame.data.sender.user_id==='654321'));
});
test('UID normalization preserves callback order and snapshots text before asynchronous resolution',async()=>{
  const f=fixture();await f.auth();let finish;
  f.uix.getUin=()=>new Promise(resolve=>{finish=resolve;});
  const first=inboundRecord({elements:[{elementType:1,textElement:{content:'first'}}]});
  f.messages().onRecvMsg([first]);
  f.messages().onRecvMsg([inboundRecord({msgId:'101',peerUin:'654321',senderUin:'654321',elements:[{elementType:1,textElement:{content:'second'}}]})]);
  assert.equal(inboundEvents(f).length,0);
  first.elements[0].textElement.content='mutated-after-callback';
  finish({uinInfo:new Map([['u_peer','654321']])});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(frame=>frame.data.raw_message),['first','second']);
});
test('UID normalization rejects malformed mappings and conflicting or untrusted identities',async()=>{
  const cases=[
    {result:{}},{result:{uinInfo:new Map()}},{result:{uinInfo:new Map([['u_other','654321']])}},
    {result:{uinInfo:new Map([['u_peer',654321]])}},{result:{uinInfo:new Map([['u_peer','123456']])}},
    {record:{peerUin:'111111'}},{record:{senderUin:654321}},{record:{peerUin:null}},
    {record:{senderUid:'u_other'}},{record:{chatType:2}},{friend:false},
  ];
  for(const item of cases){
    const f=fixture();await f.auth();
    f.uix.getUin=()=>item.result??{uinInfo:new Map([['u_peer','654321']])};
    if(item.friend===false)f.buddy.isBuddy=()=>false;
    f.messages().onRecvMsg([inboundRecord(item.record)]);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(inboundEvents(f).length,0);
  }
});
test('UID lookup completion rechecks cancellation and friendship before any delivery',async()=>{
  for(const revoke of ['cancel','friend']){
    const f=fixture();await f.auth();let finish;
    f.uix.getUin=()=>new Promise(resolve=>{finish=resolve;});
    f.messages().onRecvMsg([inboundRecord()]);
    if(revoke==='cancel')await f.worker.request('cancel',{attemptId:'a'});else f.buddy.isBuddy=()=>false;
    finish({uinInfo:new Map([['u_peer','654321']])});await new Promise(resolve=>setImmediate(resolve));
    assert.equal(inboundEvents(f).length,0);
  }
});
test('bursts preserve the first 512 normalized messages and resume after draining without logging content',async()=>{
  const f=fixture();await f.auth();let finish,lookups=0;
  const pending=new Promise(resolve=>{finish=resolve;});
  f.uix.getUin=()=>{lookups++;return pending;};
  const records=Array.from({length:513},(_,index)=>inboundRecord({msgId:String(100+index)}));
  f.messages().onRecvMsg(records);
  assert.equal(lookups,1);
  assert.ok(f.frames.some(frame=>frame.event==='diagnostic'&&frame.data.phase==='inbound_rejected'&&frame.data.code===12));
  finish({uinInfo:new Map([['u_peer','654321']])});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(e=>e.data.message_id), records.slice(0,512).map(r=>r.msgId));
  assert.equal(lookups,4);
  f.messages().onRecvMsg(records.slice(511));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(inboundEvents(f).length,513);
  assert.ok(!JSON.stringify(f.frames.filter(frame=>frame.event==='diagnostic')).includes('private-text'));
});

test('100 simultaneous groups use one roster, one numeric ID batch and one remark batch, preserving sender and order',async()=>{
  const f=fixture();await f.auth();
  const records=Array.from({length:100},(_,i)=>inboundRecord({
    chatType:2,peerUid:String(40000+i),senderUid:'u_'+i,senderUin:String(50000+i),
    sendNickName:'Same name',sendMemberName:'Same card',msgId:'100',
    elements:[{elementType:1,textElement:{content:'row '+i}}]
  }));
  let listener,identities=0,groups=0,remarks=0,joined=records.slice();
  f.nativeSession.getGroupService=()=>({
    addKernelGroupListener:l=>{listener=l;},
    getGroupList:()=>{groups++;queueMicrotask(()=>listener.onGroupListUpdate(0,joined.map(r=>({groupCode:r.peerUid}))));},
  });
  f.uix.getUin=uids=>{identities++;return {uinInfo:new Map(uids.map(uid=>[uid,String(50000+Number(uid.slice(2))) ]).reverse())};};
  f.buddy.isBuddy=uid=>Number(uid.slice(2))%2===0;
  f.buddy.getBuddyRemark=uids=>{remarks++;return new Map(uids.map(uid=>[uid,'remark '+uid]));};
  f.messages().onRecvMsg([...records,...records]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual([identities,groups,remarks],[1,1,1]);
  const events=inboundEvents(f).map(e=>e.data);
  assert.equal(events.length,100);
  for (const [i,event] of events.entries()) {
    assert.equal(event.user_id,records[i].senderUin);
    assert.equal(event.sender.remark,i%2===0?'remark u_'+i:undefined);
    assert.equal(event.group_id,records[i].peerUid);
    assert.equal(event.raw_message,'row '+i);
  }
  joined=records.slice(1);
  f.messages().onRecvMsg(records.slice(0,3).map((r,i)=>({...r,msgId:'101',senderUin:i===1?'987654':r.senderUin})));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(groups,2);
  assert.equal(inboundEvents(f).length,101);
  assert.equal(inboundEvents(f).at(-1).data.user_id,'50002');
});

test('overlong and empty private text retain their authenticated envelope and never hide later messages',async()=>{
  const f=fixture();await f.auth();
  const text=(msgId,content)=>inboundRecord({msgId,elements:[{elementType:1,elementId:'77',textElement:{content}}]});
  f.messages().onRecvMsg([text('21','早'.repeat(32001)), text('22','  '), text('23','after')]);
  await new Promise(resolve=>setImmediate(resolve));
  const received=inboundEvents(f).map(frame=>frame.data);
  assert.deepEqual(received.map(event=>event.message_id),['21','22','23']);
  assert.ok(received[0].raw_message.startsWith('早') && received[0].raw_message.length<=16000);
  assert.equal(received[0].message_parts.at(-1).type,'truncated');
  assert.equal(received[0].message_parts[0].elementId,'77');
  assert.match(received[1].raw_message,/空白/);
  assert.equal(received[2].raw_message,'after');
});

test('a large mixed callback cannot pin enough bytes to evict older pending deliveries',async()=>{
  const f=fixture();await f.auth();
  let finish;
  const waiting=new Promise(resolve=>{finish=resolve;});
  f.uix.getUin=()=>waiting;
  const records=Array.from({length:200},(_,i)=>inboundRecord({msgId:String(i+1),
    elements:[{elementType:1,textElement:{content:'大'.repeat(15000)}}]}));
  f.messages().onRecvMsg(records);
  finish({uinInfo:new Map([['u_peer','654321']])});
  await new Promise(resolve=>setImmediate(resolve));
  const received=inboundEvents(f);
  assert.ok(received.length>0 && received.length<records.length);
  assert.ok(f.frames.some(frame=>frame.event==='diagnostic'&&frame.data.code===12));
  assert.equal(received.at(0).data.message_id,'1');
  f.messages().onRecvMsg([inboundRecord({msgId:'after'})]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(inboundEvents(f).at(-1).data.message_id,'after');
});

test('10k incoming messages cannot retire the session or make a send replayable',async()=>{
  const f=fixture();await f.auth();
  const action={action:'send_private_msg',echo:'kept',params:{user_id:'654321',message:'Once'}};
  await f.worker.request('onebot',action);
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:2,msgId:'88'}]);
  let received=0;
  for(let base=1;base<=10001;base+=100){
    f.messages().onRecvMsg(Array.from({length:100},(_,i)=>inboundRecord({
      peerUin:'654321',senderUin:'654321',msgId:String(base+i)})));
    await new Promise(resolve=>setImmediate(resolve));
    received+=inboundEvents(f).length;
    f.frames.length=0;
  }
  assert.equal(received,10100);
  assert.equal((await f.worker.request('status')).connected,true);
  await f.worker.request('onebot',action);
  assert.equal(f.calls.filter(c=>c[0]==='send').length,1);
  await f.worker.request('onebot',{...action,echo:'next'});
  assert.equal(f.calls.filter(c=>c[0]==='send').length,2);
});
test('UID lookup deadlines release later messages and ignore a late native map',async t=>{
  const f=fixture();await f.auth();let expire,finish;
  t.mock.method(globalThis,'setTimeout',(callback,milliseconds)=>{assert.equal(milliseconds,10000);expire=callback;return{unref(){}};});
  f.uix.getUin=()=>new Promise(resolve=>{finish=resolve;});
  f.messages().onRecvMsg([inboundRecord(),inboundRecord({msgId:'101',peerUin:'654321',senderUin:'654321'})]);
  expire();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(frame=>frame.data.message_id),['101']);
  finish({uinInfo:new Map([['u_peer','654321']])});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(frame=>frame.data.message_id),['101']);
});
test('serialized UID lookups never reuse another contact identity or deduplicate another conversation',async()=>{
  const f=fixture();await f.auth();
  f.uix.getUin=([uid])=>({uinInfo:new Map([[uid,uid==='u_peer'?'654321':'765432']])});
  f.messages().onRecvMsg([inboundRecord(),inboundRecord({peerUid:'u_other',senderUid:'u_other'})]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(frame=>frame.data.user_id),['654321','765432']);
});
test('a synchronous friendship callback cannot deliver a message after revoking the account',async()=>{
  const f=fixture();await f.auth();let checks=0;
  f.buddy.isBuddy=()=>{if(++checks===2)void f.worker.request('cancel',{attemptId:'a'});return true;};
  f.messages().onRecvMsg([inboundRecord()]);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(inboundEvents(f).length,0);
});
test('prepare initializes only explicit private paths and does not connect or request a QR', async () => {
  const f=fixture(); await f.worker.request('prepare',{attemptId:'a'});
  assert.equal(f.calls.some(c=>['connect','qr'].includes(c[0])),false);
  assert.equal(f.calls.find(c=>c[0]==='engine')[1].global_path_config.desktopGlobalPath,'/private/tmp/momo-worker-test/global');
  assert.equal(f.calls.find(c=>c[0]==='login')[1].commonPath,'/private/tmp/momo-worker-test/global');
});
test('a native connection callback is not authentication; QR is explicit and PNG validated', async () => {
  const f=fixture(); await f.worker.request('prepare',{attemptId:'a'}); await f.worker.request('connect',{attemptId:'a'});
  assert.equal(f.frames.some(f=>f.event==='connected'),false); assert.equal(f.calls.some(c=>c[0]==='qr'),false);
  await f.worker.request('requestQr',{attemptId:'a'});
  f.login().onQRCodeGetPicture({pngBase64QrcodeData:Buffer.from([137,80,78,71,13,10,26,10,1]).toString('base64')});
  assert.equal(f.frames.at(-1).event,'qr'); assert.equal(f.frames.at(-1).data.attemptId,'a');
  f.login().onQRCodeGetPicture({pngBase64QrcodeData:Buffer.from('<svg/>').toString('base64')});
  assert.equal(f.frames.at(-1).data.status,'error');
});
test('one native process cannot reassign callback ownership to another attempt', async () => {
  const f=fixture(); await f.worker.request('prepare',{attemptId:'a'});
  await assert.rejects(f.worker.request('prepare',{attemptId:'b'}),e=>e.code==='FRESH_PROCESS_REQUIRED');
  await f.worker.request('cancel',{attemptId:'a'}); const count=f.frames.length;
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});
  assert.equal(f.frames.length,count);
});
test('native transport and generic session notifications alone cannot authenticate an account', async () => {
  const f=fixture(); await f.worker.request('prepare',{attemptId:'a'}); await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'}); await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.some(f=>f.event==='connected'),false);
  f.depends().onMSFStatusChange(2,1);f.session().onSessionInitComplete();await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.some(f=>f.event==='connected'),false);
  f.session().onOpentelemetryInit({is_init:true});await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.find(f=>f.event==='connected').data.selfId,'123456');
  assert.equal(f.calls.find(c=>c[0]==='session')[1].desktopPathConfig.account_path,'/private/tmp/momo-worker-test');
});
test('private ingress rejects mismatched audiences but retains an unreadable file notice', async () => {
  const f=fixture(); await f.auth(); const base={chatType:1,peerUin:'654321',senderUin:'654321',peerUid:'u_peer',senderUid:'u_peer',msgId:'100',msgTime:'1',elements:[{elementType:1,textElement:{content:'hello'}}]};
  f.messages().onRecvMsg([base,{...base,msgId:'101',chatType:2},{...base,msgId:'102',senderUin:'123456'},{...base,msgId:'103',elements:[{elementType:3}]}]);
  const inbox=f.frames.filter(f=>f.event==='onebot'&&f.data.post_type==='message'); assert.equal(inbox.length,2); assert.equal(inbox[0].data.raw_message,'hello');assert.match(inbox[1].data.raw_message,/QQ文件/);
});
test('native message listener supplies stable harmless callbacks for unused SDK slots', async () => {
  const f=fixture();await f.auth();
  assert.equal(typeof f.messages().onRecvMsgSvrRspTransInfo,'function');
  assert.equal(f.messages().onRecvMsgSvrRspTransInfo,f.messages().onRecvMsgSvrRspTransInfo);
  const before=f.frames.length;
  f.messages().onRecvMsgSvrRspTransInfo({private:'native-data'});
  assert.equal(f.frames.length,before);
});
test('a native send acceptance is not a delivery receipt; only matched server status confirms', async () => {
  const f=fixture(); await f.auth(); const request={action:'send_private_msg',echo:'command1',params:{user_id:'654321',message:'answer'}};
  await f.worker.request('onebot',request); assert.equal(f.frames.some(f=>f.event==='onebot'&&f.data.echo==='command1'),false);
  const send=f.calls.find(c=>c[0]==='send'); assert.equal(send[2].chatType,1); assert.equal(send[2].peerUid,'u_peer');
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_wrong',sendStatus:2,msgId:'88'}]);
  assert.equal(f.frames.some(f=>f.event==='onebot'&&f.data.echo==='command1'),false);
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:2,msgId:'88'}]);
  assert.equal(f.frames.find(f=>f.event==='onebot'&&f.data.echo==='command1').data.data.message_id,'88');
  await f.worker.request('onebot',request); assert.equal(f.calls.filter(c=>c[0]==='send').length,1);
});
test('a matched success wins over failure rows in either batch order, including after cancellation',async()=>{
  for(const statuses of [[0,2],[2,0]]){
    const f=fixture();await f.auth();
    await f.worker.request('onebot',{action:'send_private_msg',echo:'batch-receipt',params:{user_id:'654321',message:'answer'}});
    await f.worker.request('cancel',{attemptId:'a'});
    const rows=statuses.map(sendStatus=>({guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus,msgId:'88'}));
    f.messages().onMsgInfoListUpdate(rows);
    f.messages().onMsgInfoListUpdate(rows);
    const receipts=f.frames.filter(frame=>frame.event==='onebot'&&frame.data.echo==='batch-receipt');
    assert.equal(receipts.length,1);assert.equal(receipts[0].data.status,'ok');
    assert.equal(receipts[0].data.data.message_id,'88');
  }
});
test('malformed or mismatched receipt rows cannot crash the listener or settle another send',async()=>{
  const f=fixture();await f.auth();
  await f.worker.request('onebot',{action:'send_private_msg',echo:'strict-receipt',params:{user_id:'654321',message:'answer'}});
  const valid={guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:2,msgId:'88'};
  const malicious={...valid};Object.defineProperty(malicious,'msgId',{get(){throw Error('private-receipt-detail');}});
  assert.doesNotThrow(()=>f.messages().onMsgInfoListUpdate([
    null,undefined,'invalid',[],malicious,
    {...valid,guildId:'another-command'},{...valid,senderUid:'u_other'},
    {...valid,peerUid:'u_other'},{...valid,chatType:2},{...valid,sendStatus:'2'},
    {...valid,msgId:null},{...valid,msgId:''},{...valid,msgId:'x'.repeat(201)},
    {...valid,senderUid:'u_other',sendStatus:0},
  ]));
  assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.echo==='strict-receipt'),false);
  f.messages().onMsgInfoListUpdate([valid]);
  assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo==='strict-receipt').data.data.message_id,'88');
  assert.equal(JSON.stringify(f.frames).includes('private-receipt-detail'),false);
});
test('the first valid matched success supplies the receipt and an isolated matched failure stays failure',async()=>{
  for(const success of [true,false]){
    const f=fixture();await f.auth();
    await f.worker.request('onebot',{action:'send_private_msg',echo:'terminal-receipt',params:{user_id:'654321',message:'answer'}});
    const row={guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:0};
    f.messages().onMsgInfoListUpdate(success?[row,{...row,sendStatus:2,msgId:'88'},{...row,sendStatus:2,msgId:'99'}]:[row]);
    const receipt=f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo==='terminal-receipt').data;
    assert.equal(receipt.status,success?'ok':'failed');
    assert.deepEqual(receipt.data,success?{message_id:'88'}:{});
  }
});
test('cancellation during recipient lookup prevents native submission', async () => {
  const f=fixture(); await f.auth(); let resolve;
  f.profile.getUidByUin=()=>new Promise(r=>{resolve=r;});
  const pending=f.worker.request('onebot',{action:'send_private_msg',echo:'cancelled',params:{user_id:'654321',message:'answer'}});
  await new Promise(r=>setImmediate(r)); await f.worker.request('cancel',{attemptId:'a'});
  resolve(new Map([['654321','u_peer']]));
  await assert.rejects(pending,e=>e.code==='ATTEMPT_CANCELLED');
  assert.equal(f.calls.some(c=>c[0]==='send'),false);
});
test('no-sequence local acceptance cannot masquerade as a server delivery receipt', async () => {
  const f=fixture(); await f.auth();
  await f.worker.request('onebot',{action:'send_private_msg',echo:'pending',params:{user_id:'654321',message:'answer'}});
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:3,msgId:'88'}]);
  assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.echo==='pending'),false);
  await f.worker.request('cancel',{attemptId:'a'});
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:2,msgId:'88'}]);
  assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo==='pending').data.data.message_id,'88');
});
test('private cached login resumes only an explicitly pinned matching account', async () => {
  const f=fixture(); let attempted=0;
  f.nativeLogin.getLoginList=async()=>({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  f.nativeLogin.quickLoginWithUin=async uin=>{attempted++;assert.equal(uin,'123456');return{result:'0'};};
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await f.worker.request('connect',{attemptId:'a'});
  await f.worker.request('requestQr',{attemptId:'a'});
  assert.equal(attempted,1); assert.equal(f.calls.some(c=>c[0]==='qr'),false);
  assert.equal(f.frames.some(frame=>frame.event==='connected'),false);
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  f.session().onOpentelemetryInit({is_init:true});f.depends().onMSFStatusChange(2,1);await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.at(-1).data.selfId,'123456');
});
test('disconnect during the owned identity commit cannot authenticate a stale session', async () => {
  let resolve;const f=fixture({onIdentity:()=>new Promise(r=>{resolve=r;})});
  await f.auth();f.depends().onMSFStatusChange(1,2);
  resolve(new Map([['u_self','123456']]));await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,false);
  assert.equal(f.frames.some(frame=>frame.event==='connected'),false);
});
test('a malformed native submission result remains unknown until a genuine receipt', async () => {
  const f=fixture();await f.auth();f.msg.sendMsg=async()=>undefined;
  await f.worker.request('onebot',{action:'send_private_msg',echo:'ambiguous',params:{user_id:'654321',message:'answer'}});
  assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.echo==='ambiguous'),false);
  f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',sendStatus:2,msgId:'88'}]);
  assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo==='ambiguous').data.data.message_id,'88');
});
test('private strangers and unavailable friendship checks cannot enter the brain or receive a send', async () => {
  for(const check of [()=>false,undefined,()=>{throw Error('unavailable');}]){
    const f=fixture();await f.auth();f.buddy.isBuddy=check;
    f.messages().onRecvMsg([{chatType:1,peerUin:'654321',senderUin:'654321',peerUid:'u_peer',senderUid:'u_peer',msgId:'100',msgTime:'1',elements:[{elementType:1,textElement:{content:'stranger'}}]}]);
    assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.post_type==='message'),false);
    await assert.rejects(f.worker.request('onebot',{action:'send_private_msg',echo:'stranger',params:{user_id:'654321',message:'answer'}}),e=>e.code==='PEER_UNVERIFIED');
    assert.equal(f.calls.some(call=>call[0]==='send'),false);
  }
});
test('removing a friend during native correlation allocation prevents submission', async () => {
  const f=fixture();await f.auth();let resolve;
  f.msg.generateMsgUniqueId=()=>new Promise(r=>{resolve=r;});
  const pending=f.worker.request('onebot',{action:'send_private_msg',echo:'removed',params:{user_id:'654321',message:'answer'}});
  await new Promise(r=>setImmediate(r));f.buddy.isBuddy=()=>false;resolve('90001');
  await assert.rejects(pending,e=>e.code==='PEER_UNVERIFIED');
  assert.equal(f.calls.some(call=>call[0]==='send'),false);
});
test('phase diagnostics contain no native payload, account identity or QR material', async () => {
  const f=fixture();await f.auth();f.login().onLoginFailed({ticket:'private-test-ticket',message:'private-native-detail'});
  const events=f.frames.filter(frame=>frame.event==='diagnostic');
  assert.ok(events.some(frame=>frame.data.phase==='session_init'));
  assert.ok(events.some(frame=>frame.data.phase==='identity_end'));
  assert.ok(events.every(frame=>Object.keys(frame.data).every(key=>['attemptId','phase','elapsedMs','code'].includes(key))));
  assert.ok(!/private-test-ticket|private-native-detail|123456|u_self|base64/.test(JSON.stringify(events)));
});

const withinControlDeadline = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('transport ACK waited for cached login')), 30))]);
test('cached-list recovery cannot hold the transport ACK or start a QR beside pending recovery', async () => {
  const f=fixture();let resolve;
  f.nativeLogin.getLoginList=()=>new Promise(r=>{resolve=r;});
  f.nativeLogin.quickLoginWithUin=()=>{throw new Error('cancelled recovery must not run');};
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await withinControlDeadline(f.worker.request('connect',{attemptId:'a'}));
  await f.worker.request('requestQr',{attemptId:'a'});
  assert.equal(f.calls.some(c=>c[0]==='qr'),false);
  await f.worker.request('cancel',{attemptId:'a'});
  resolve({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.some(frame=>frame.event==='connected'),false);
});
test('a pending quick-login promise cannot block a genuine native authentication callback', async () => {
  const f=fixture();
  f.nativeLogin.getLoginList=async()=>({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  f.nativeLogin.quickLoginWithUin=()=>new Promise(()=>{});
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await withinControlDeadline(f.worker.request('connect',{attemptId:'a'}));
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  f.session().onOpentelemetryInit({is_init:true});f.depends().onMSFStatusChange(2,1);
  await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,true);
});
test('explicit fresh QR never starts cached login and duplicate transport callbacks do not re-request it', async () => {
  const f=fixture();let cacheCalls=0;
  f.nativeLogin.getLoginList=()=>{cacheCalls++;return new Promise(()=>{});};
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456',restoreSession:false});
  await withinControlDeadline(f.worker.request('connect',{attemptId:'a'}));
  await f.worker.request('requestQr',{attemptId:'a'});f.login().onLoginConnected();
  await f.worker.request('requestQr',{attemptId:'a'});
  assert.equal(cacheCalls,0);assert.equal(f.calls.filter(c=>c[0]==='qr').length,1);
});
test('cached acceptance alone does not prove the authenticated account identity', async () => {
  const f=fixture();
  f.nativeLogin.getLoginList=async()=>({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  f.nativeLogin.quickLoginWithUin=async()=>({result:'0'});
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await f.worker.request('connect',{attemptId:'a'});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.some(c=>c[0]==='session'),false);
});
test('an explicit offline notification wins over a stale native status getter', async () => {
  let resolve;const f=fixture({onIdentity:()=>new Promise(r=>{resolve=r;})});
  f.nativeSession.getMSFService=()=>({getMsfStatus:()=>2});
  await f.auth();f.depends().onMSFStatusChange(1,2);
  resolve(new Map([['u_self','123456']]));await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,false);
});
test('native success callback unwinds before session initialization and cancellation can withdraw it', async () => {
  const f=fixture();
  await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});
  assert.equal(f.calls.some(c=>c[0]==='session'),false);
  await f.worker.request('cancel',{attemptId:'a'});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.some(c=>c[0]==='session'),false);
});
test('late QR and scan callbacks cannot demote an authenticated initialization', async () => {
  const f=fixture();await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});
  const count=f.frames.length;
  f.login().onQRCodeSessionUserScaned();
  f.login().onQRCodeGetPicture({pngBase64QrcodeData:Buffer.from([137,80,78,71,13,10,26,10,1]).toString('base64')});
  assert.equal(f.frames.length,count);
  await f.worker.request('cancel',{attemptId:'a'});
});
test('a quick-login error accompanying result zero falls back to a fresh QR without exposing the error', async () => {
  const f=fixture();
  f.nativeLogin.getLoginList=async()=>({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  f.nativeLogin.quickLoginWithUin=async()=>({result:'0',loginErrorInfo:{errMsg:'private native explanation'}});
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await f.worker.request('connect',{attemptId:'a'});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.filter(c=>c[0]==='qr').length,1);
  assert.equal(JSON.stringify(f.frames).includes('private native explanation'),false);
});
test('genuine native authentication wins over a late cached-login error result', async () => {
  const f=fixture();let resolve;
  f.nativeLogin.getLoginList=async()=>({LocalLoginInfoList:[{uin:'123456',uid:'u_self',isQuickLogin:true}]});
  f.nativeLogin.quickLoginWithUin=()=>new Promise(r=>{resolve=r;});
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});
  await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});
  resolve({result:'0',loginErrorInfo:{errMsg:'private late explanation'}});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.some(c=>c[0]==='qr'),false);
  await f.worker.request('cancel',{attemptId:'a'});
});

test('native event dispatcher is registered before engine initialization and does not manufacture O3 data', async () => {
  const f=fixture();await f.worker.request('prepare',{attemptId:'a'});
  const dispatcher=f.calls.findIndex(c=>c[0]==='dispatcher'),engine=f.calls.findIndex(c=>c[0]==='engine');
  assert.ok(dispatcher>=0&&dispatcher<engine);
  assert.deepEqual(Object.keys(f.calls[dispatcher][1]),['getOnAmgomDataPiece']);
  assert.equal(f.calls[dispatcher][1].getOnAmgomDataPiece(),undefined);
});

test('native account readiness does not require finding self in the friend cache or an initial MSF-connected callback', async () => {
  const f=fixture();f.profile.getUinByUid=()=>{throw Error('friend cache is not self identity');};
  await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  f.depends().onMSFStatusChange(1,0);f.session().onSessionInitComplete();await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,false,'session notification alone is not native readiness');
  f.session().onOpentelemetryInit({is_init:true});await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,true);
  await f.worker.request('onebot',{action:'get_login_info',echo:'self'});
  assert.equal(f.frames.find(x=>x.event==='onebot'&&x.data.echo==='self').data.data.user_id,'123456');
});
test('positive native readiness cannot overtake a pending startup return', async () => {
  const f=fixture();let finish;f.nativeStartup.start=()=>new Promise(r=>{finish=r;});
  await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  f.session().onOpentelemetryInit({is_init:true});f.depends().onMSFStatusChange(2,1);await new Promise(r=>setImmediate(r));
  assert.equal((await f.worker.request('status')).connected,false);
  finish();await new Promise(r=>setImmediate(r));assert.equal((await f.worker.request('status')).connected,true);
});
test('native startup rejection never publishes a connected account', async () => {
  const f=fixture();let reject;f.nativeStartup.start=()=>new Promise((_,r)=>{reject=r;});
  await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  f.session().onOpentelemetryInit({is_init:true});reject(Error('private-start-detail'));await new Promise(r=>setImmediate(r));
  assert.equal(f.frames.some(x=>x.event==='connected'),false);
  assert.equal(f.frames.filter(x=>x.event==='state').at(-1).data.status,'error');
  assert.equal(JSON.stringify(f.frames).includes('private-start-detail'),false);
});
test('a mismatched native login identity cannot initialize or publish a session', async () => {
  const f=fixture();await f.worker.request('prepare',{attemptId:'a',expectedSelfId:'123456'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'654321',uid:'u_peer'});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.some(c=>c[0]==='session'),false);assert.equal(f.frames.some(x=>x.event==='connected'),false);
  assert.equal(f.frames.filter(x=>x.event==='state').at(-1).data.code,'ACCOUNT_MISMATCH');
});
test('synchronous native initialization failure withdraws startup before dispatch', async () => {
  const f=fixture();f.nativeSession.init=(_config,_depends,_dispatcher,listener)=>listener.onOpentelemetryInit({is_init:false});
  await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(r=>setImmediate(r));
  assert.equal(f.calls.some(c=>c[0]==='start'),false);
  assert.equal(f.frames.some(x=>x.event==='connected'),false);
});

test('cancellation fences a pending startup completion after positive native readiness', async () => {
  const f=fixture();let finish;
  f.nativeStartup.start=()=>new Promise(resolve=>{finish=resolve;});
  await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(resolve=>setImmediate(resolve));
  f.session().onOpentelemetryInit({is_init:true});
  assert.equal((await f.worker.request('status')).connected,false);
  await f.worker.request('cancel',{attemptId:'a'});
  finish();await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.worker.request('status')).connected,false);
  assert.equal(f.frames.some(frame=>frame.event==='connected'),false);
  await assert.rejects(f.worker.request('onebot',{action:'get_login_info',echo:'cancelled-startup'}),{code:'PLUGIN_UNAVAILABLE'});
});

test('an initial-looking MSF snapshot after connection withdraws account access', async () => {
  const f=fixture();await f.worker.request('prepare',{attemptId:'a'});await f.worker.request('connect',{attemptId:'a'});
  f.login().onQRCodeLoginSucceed({uin:'123456',uid:'u_self'});await new Promise(resolve=>setImmediate(resolve));
  f.depends().onMSFStatusChange(1,0);f.session().onOpentelemetryInit({is_init:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.worker.request('status')).connected,true);
  f.depends().onMSFStatusChange(1,0);await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.worker.request('status')).connected,false);
  assert.equal(f.frames.filter(frame=>frame.event==='state').at(-1).data.status,'disconnected');
  await assert.rejects(f.worker.request('onebot',{action:'get_login_info',echo:'offline'}),{code:'PLUGIN_UNAVAILABLE'});
});

test('cancellation before the awaited login-info reply emits no stale identity response', async () => {
  const f=fixture();await f.auth();
  const reply=f.worker.request('onebot',{action:'get_login_info',echo:'cancelled-identity'});
  assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.echo==='cancelled-identity'),false);
  await f.worker.request('cancel',{attemptId:'a'});
  await assert.rejects(reply,{code:'ATTEMPT_CANCELLED'});
  assert.equal(f.frames.some(frame=>frame.event==='onebot'&&frame.data.echo==='cancelled-identity'),false);
});

test('native contacts and bounded history return reviewed fields only',async()=>{
 const f=fixture();await f.auth();
 f.buddy.getBuddyListV2=async(...args)=>{assert.deepEqual(args,['0',true,0]);return{result:0,data:[{buddyUids:['u_self','u_peer']}]};};
 f.profile.getCoreAndBaseInfo=async()=>new Map([['u_self',{coreInfo:{uin:'123456',uid:'u_self',nick:'Self',remark:''}}],['u_peer',{coreInfo:{uin:'654321',uid:'u_peer',nick:'Peer',remark:'Known'},baseInfo:{phoneNum:'never'},secret:'never'}]]);
 await f.worker.request('onebot',{action:'contacts.list',params:{limit:10},echo:'contacts'});
 assert.deepEqual(f.frames.find(v=>v.data?.echo==='contacts').data.data,{contacts:[{peerId:'654321',name:'Peer',remark:'Known'}]});
 f.msg.getMsgsIncludeSelf=async(peer,id,count,reverse)=>{assert.deepEqual(peer,{chatType:1,peerUid:'u_peer',guildId:''});assert.equal(count,2);return{result:0,msgList:[{chatType:1,peerUid:'u_peer',senderUid:'u_peer',senderUin:'654321',msgId:'old',msgTime:'1',elements:[{elementType:1,textElement:{content:'past'}}]}]};};
 await f.worker.request('onebot',{action:'history.list',params:{peerId:'654321',limit:2},echo:'history'});
 assert.equal(f.frames.find(v=>v.data?.echo==='history').data.data.messages[0].text,'past');
});

test('native group queries require real membership and management checks role before dispatch',async()=>{
 const f=fixture();await f.auth();let listener;const calls=[];
 const groups={addKernelGroupListener:l=>{listener=l;},getGroupList:()=>{queueMicrotask(()=>listener.onGroupListUpdate(0,[{groupCode:'777777',groupName:'Test',memberRole:2,memberCount:2}]));return{result:0};},getAllMemberList:async()=>({errCode:0,result:{infos:new Map([['u_self',{uid:'u_self',uin:'123456',role:2}],['u_peer',{uid:'u_peer',uin:'654321',role:2}]])}}),setGroupShutUp:async()=>{calls.push('mute');return{result:0};}};
 f.nativeSession.getGroupService=()=>groups;
 await f.worker.request('onebot',{action:'groups.list',params:{},echo:'groups'});
 assert.equal(f.frames.find(v=>v.data?.echo==='groups').data.data.groups[0].peerId,'group:777777');
 await expectNativeRejected(f,{action:'groups.manage',params:{peerId:'group:777777',operation:'muteAll',enabled:true},echo:'admin'},'FORBIDDEN');
 assert.deepEqual(calls,[]);
 await expectNativeRejected(f,{action:'group.send',params:{peerId:'group:888888',text:'wrong group'},echo:'unjoined'},'PEER_UNVERIFIED');
});

test('native group message send waits for matched group receipt and scopes ingress',async()=>{
 const f=fixture();await f.auth();let listener;
 f.nativeSession.getGroupService=()=>({addKernelGroupListener:l=>{listener=l;},getGroupList:()=>{queueMicrotask(()=>listener.onGroupListUpdate(0,[{groupCode:'777777',groupName:'Test',memberRole:2}]));return{result:0};}});
 f.messages().onRecvMsg([inboundRecord({chatType:2,peerUid:'777777',senderUid:'u_peer',senderUin:'654321',msgId:'group-1'})]);await new Promise(r=>setImmediate(r));
 assert.equal(inboundEvents(f)[0].data.message_type,'group');assert.equal(inboundEvents(f)[0].data.group_id,'777777');
 await f.worker.request('onebot',{action:'group.send',params:{peerId:'group:777777',text:'hello group'},echo:'group-send'});
 assert.equal(f.frames.filter(frame=>frame.event==='onebot'&&frame.data?.echo==='group-send').length,0);
 const sent=f.calls.find(row=>row[0]==='send');assert.equal(sent[2].chatType,2);assert.equal(sent[2].peerUid,'777777');
 f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'777777',chatType:1,sendStatus:2,msgId:'false-private'}]);assert.equal(f.frames.filter(frame=>frame.event==='onebot'&&frame.data?.echo==='group-send').length,0);
 f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'777777',chatType:2,sendStatus:2,msgId:'true-group'}]);assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='group-send').data.data.message_id,'true-group');
});

test('native pending friend requests are exact, UID verified and approval confirms friendship',async()=>{
 const f=fixture();await f.auth();let listener,approved=false;const actions=[];
 f.buddy.isBuddy=()=>approved;
 f.buddy.addKernelBuddyListener=l=>{listener=l;};
 f.buddy.getBuddyReq=()=>{queueMicrotask(()=>listener.onBuddyReqChange({buddyReqs:[{friendUid:'u_peer',reqTime:'123',friendNick:'Peer',extWords:'hello',isDecide:approved,isInitiator:false}]}));return{result:0};};
 f.buddy.approvalFriendRequest=async value=>{actions.push(value);approved=true;};
 await f.worker.request('onebot',{action:'friends.listRequests',params:{},echo:'requests'});
 assert.deepEqual(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='requests').data.data.requests,[{peerId:'654321',requestId:'u_peer:123',name:'Peer',message:'hello'}]);
 await expectNativeRejected(f,{action:'friends.respond',params:{peerId:'999999',requestId:'u_peer:123',approve:true},echo:'wrong-request'},'PEER_UNVERIFIED');assert.equal(actions.length,0);
 await f.worker.request('onebot',{action:'friends.respond',params:{peerId:'654321',requestId:'u_peer:123',approve:true},echo:'approved'});
 assert.deepEqual(actions,[{friendUid:'u_peer',reqTime:'123',accept:true}]);assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='approved').data.data.operationStatus,'confirmed');
});

test('native media uses isolated bytes, image elements and exact scoped download references',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-media-test-')));t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
 const f=fixture({dataRoot});await f.auth();
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhb8AAAAASUVORK5CYII=','base64');
 await f.worker.request('onebot',{action:'media.send',params:{peerId:'654321',name:'photo.png',mime:'image/png',dataBase64:png.toString('base64')},echo:'media-send'});
 const send=f.calls.find(row=>row[0]==='send'),picture=send[3][0].picElement;
 assert.equal(send[3][0].elementType,2);assert.equal(picture.picWidth,1);assert.equal(picture.picHeight,1);assert.deepEqual(fs.readFileSync(picture.sourcePath),png);
 assert.ok(picture.sourcePath.startsWith(dataRoot+'/outbox/'));
 f.messages().onMsgInfoListUpdate([{guildId:'90001',senderUid:'u_self',peerUid:'u_peer',chatType:1,sendStatus:2,msgId:'sent-image'}]);assert.equal(fs.existsSync(picture.sourcePath),false);
 f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',elements:[{elementType:2,elementId:'elem',picElement:{fileName:'photo.png',fileSize:String(png.length)}}]}]});
 const downloads=[];f.msg.downloadRichMedia=args=>{downloads.push(args);fs.writeFileSync(args.filePath,png,{mode:0o600});queueMicrotask(()=>f.messages().onRichMediaDownloadComplete({msgId:args.msgId,msgElementId:args.elementId,fileErrCode:'0',filePath:args.filePath}));};
 await expectNativeRejected(f,{action:'media.fetch',params:{peerId:'654321',messageId:'received',elementId:'wrong'},echo:'bad-download'},'PEER_UNVERIFIED');assert.equal(downloads.length,0);
 await f.worker.request('onebot',{action:'media.fetch',params:{peerId:'654321',messageId:'received',elementId:'elem'},echo:'download'});
 const result=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='download').data.data;assert.equal(result.mime,'image/png');assert.equal(result.dataBase64,png.toString('base64'));assert.equal(fs.existsSync(downloads[0].filePath),false);
 await expectNativeRejected(f,{action:'media.send',params:{peerId:'654321',name:'../secret',mime:'text/plain',dataBase64:'YQ=='},echo:'path'},'INPUT');
});

test('WebP accepted by the attachment library can be submitted as native image media',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-webp-test-')));t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
 const f=fixture({dataRoot});await f.auth();
 const webp=fs.readFileSync(new URL('../../frontend/public/brand/momo-presence-v2.webp',import.meta.url));
 assert.equal(webp.toString('ascii',8,12),'WEBP');
 await f.worker.request('onebot',{action:'media.send',params:{peerId:'654321',name:'picture.webp',mime:'image/webp',dataBase64:webp.toString('base64')},echo:'webp-send'});
 const sent=f.calls.find(row=>row[0]==='send');assert.ok(sent,'accepted WebP must reach the native send boundary');
 assert.equal(sent[3][0].elementType,2);
});

test('native management performs only reviewed operations as a verified group administrator',async()=>{
 const f=fixture();await f.auth();let listener;const calls=[];
 f.nativeSession.getGroupService=()=>({addKernelGroupListener:l=>{listener=l;},getGroupList:()=>{queueMicrotask(()=>listener.onGroupListUpdate(0,[{groupCode:'777777',groupName:'Test',memberRole:3}]));return{result:0};},getAllMemberList:async()=>({errCode:0,result:{infos:new Map([['u_self',{uid:'u_self',uin:'123456',role:3}],['u_peer',{uid:'u_peer',uin:'654321',role:2}],['u_owner',{uid:'u_owner',uin:'765432',role:4}]])}}),setMemberShutUp:async(...args)=>{calls.push(args);return{result:0};}});
 await f.worker.request('onebot',{action:'groups.manage',params:{peerId:'group:777777',operation:'muteMember',memberId:'654321',durationSeconds:30},echo:'mute-member'});
 assert.deepEqual(calls,[['777777',[{uid:'u_peer',timeStamp:30}]]]);
 await expectNativeRejected(f,{action:'groups.manage',params:{peerId:'group:777777',operation:'muteMember',memberId:'765432',durationSeconds:30},echo:'mute-owner'},'FORBIDDEN');
 assert.equal(calls.length,1);
});

test('rejecting a friend request never claims success for a concurrent acceptance',async()=>{
 const f=fixture();await f.auth();let listener,processed=false;
 f.buddy.isBuddy=()=>processed;
 f.buddy.addKernelBuddyListener=l=>{listener=l;};
 f.buddy.getBuddyReq=()=>{queueMicrotask(()=>listener.onBuddyReqChange({buddyReqs:[{friendUid:'u_peer',reqTime:'123',friendNick:'Peer',isDecide:processed,isInitiator:false,isAgreed:processed,reqType:processed?2:1}]}));return{result:0};};
 f.buddy.approvalFriendRequest=async()=>{processed=true;};
 await assert.rejects(f.worker.request('onebot',{action:'friends.respond',params:{peerId:'654321',requestId:'u_peer:123',approve:false},echo:'concurrent-reject'}),e=>e.code==='OUTCOME_UNKNOWN');
 assert.equal(f.frames.filter(frame=>frame.event==='onebot'&&frame.data?.echo==='concurrent-reject').length,0);
});

test('UID-only media messages resolve their sender without dropping attachments',async()=>{
 const f=fixture();await f.auth();
 f.messages().onRecvMsg([inboundRecord({msgId:'image-in',elements:[{elementType:2,elementId:'image-1',picElement:{fileName:'image.png',fileSize:'123'}}]})]);
 await new Promise(resolve=>setImmediate(resolve));const event=inboundEvents(f)[0]?.data;
 assert.equal(event.user_id,'654321');assert.equal(event.message[0].type,'image');assert.equal(event.message[0].data.element_id,'image-1');
});

test('failed native media downloads remove partial bytes and a late completion cleans recreated output',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-media-fail-')));t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
 const f=fixture({dataRoot});await f.auth();let expire,output;
 t.mock.method(globalThis,'setTimeout',(callback)=>{expire=callback;return{unref(){}};});
 f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',elements:[{elementType:3,elementId:'elem',fileElement:{fileName:'note.txt',fileSize:'100'}}]}]});
 f.msg.downloadRichMedia=args=>{output=args.filePath;fs.writeFileSync(output,'partial',{mode:0o600});};
 const pending=f.worker.request('onebot',{action:'media.fetch',params:{peerId:'654321',messageId:'received',elementId:'elem'},echo:'failed-fetch'});
 for(let i=0;i<10&&!expire;i++)await new Promise(resolve=>setImmediate(resolve));assert.ok(output);expire();await assert.rejects(pending,e=>e.code==='TIMEOUT');assert.equal(fs.existsSync(output),false);
 fs.writeFileSync(output,'late-bytes',{mode:0o600});f.messages().onRichMediaDownloadComplete({msgId:'received',msgElementId:'elem',fileErrCode:'0',filePath:output});assert.equal(fs.existsSync(output),false);
});

test('a fresh owned worker cleans its stale media only, preserving unrelated native downloads',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-media-clean-')));t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dataRoot,'outbox'));const stale=path.join(dataRoot,'outbox','momo-media-00000000-0000-4000-8000-000000000000'),other=path.join(dataRoot,'outbox','native-download.txt');fs.writeFileSync(stale,'stale');fs.writeFileSync(other,'keep');
 const f=fixture({dataRoot});await f.worker.request('prepare',{attemptId:'a'});assert.equal(fs.existsSync(stale),false);assert.equal(fs.readFileSync(other,'utf8'),'keep');
});

test('native allowlist projections filter contacts and requests before the first page',async()=>{
 const f=fixture();await f.auth();const uids=Array.from({length:60},(_,index)=>`u_peer${index}`),ids=uids.map((_,index)=>String(600000+index));
 f.buddy.getBuddyListV2=async()=>({result:0,data:[{buddyUids:uids}]});
 f.profile.getUidByUin=async(_from,scope)=>new Map(scope.map(id=>[id,uids[ids.indexOf(id)]]));
 f.profile.getCoreAndBaseInfo=async(_from,selected)=>new Map(selected.map(uid=>[uid,{coreInfo:{uid,uin:ids[uids.indexOf(uid)],nick:uid,remark:''}}]));
 await f.worker.request('onebot',{action:'contacts.list',params:{scopePeerIds:[ids.at(-1)],limit:1},echo:'allowed-contact-page'});
 assert.deepEqual(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='allowed-contact-page').data.data.contacts.map(row=>row.peerId),[ids.at(-1)]);
 let buddyListener;f.buddy.addKernelBuddyListener=listener=>{buddyListener=listener;};
 f.buddy.getBuddyReq=()=>{queueMicrotask(()=>buddyListener.onBuddyReqChange({buddyReqs:uids.map((uid,index)=>({friendUid:uid,reqTime:String(index+100),friendNick:uid,isDecide:false,isInitiator:false}))}));return{result:0};};
 f.uix.getUin=selected=>({uinInfo:new Map(selected.map(uid=>[uid,ids[uids.indexOf(uid)]]))});
 await f.worker.request('onebot',{action:'friends.listRequests',params:{scopePeerIds:[ids.at(-1)],limit:1},echo:'allowed-request-page'});
 assert.deepEqual(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='allowed-request-page').data.data.requests.map(row=>row.peerId),[ids.at(-1)]);
});

test('native cursors count only scoped rows and allow reading subsequent pages',async()=>{
 const f=fixture();await f.auth();const uids=Array.from({length:60},(_,i)=>`u_page${i}`),ids=uids.map((_,i)=>String(800000+i));
 f.buddy.getBuddyListV2=async()=>({result:0,data:[{buddyUids:uids}]});f.profile.getUidByUin=async(_from,scope)=>new Map(scope.map(id=>[id,uids[ids.indexOf(id)]]));
 f.profile.getCoreAndBaseInfo=async(_from,scope)=>new Map(scope.map(uid=>[uid,{coreInfo:{uid,uin:ids[uids.indexOf(uid)],nick:uid,remark:''}}]));
 const scope=[ids[20],ids[59]];
 await f.worker.request('onebot',{action:'contacts.list',params:{scopePeerIds:scope,limit:1},echo:'page-first'});
 const first=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='page-first').data.data;assert.deepEqual(first.contacts.map(row=>row.peerId),[ids[20]]);assert.equal(first.cursor,'1');
 await f.worker.request('onebot',{action:'contacts.list',params:{scopePeerIds:scope,limit:1,cursor:first.cursor},echo:'page-second'});
 const second=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='page-second').data.data;assert.deepEqual(second.contacts.map(row=>row.peerId),[ids[59]]);assert.equal(second.cursor,undefined);
});

test('native preparation alone cannot dispatch; cancellation ACK rejects a later commit',async()=>{
 const f=fixture({autoCommit:false});await f.auth();
 const pending=f.worker.request('onebot',{action:'private.send',params:{peerId:'654321',text:'prepared only'},echo:'prepare-not-send'});
 for(let i=0;i<10&&!f.frames.some(frame=>frame.event==='channelReady');i++)await new Promise(resolve=>setImmediate(resolve));
 assert.ok(f.frames.some(frame=>frame.event==='channelReady'&&frame.data.echo==='prepare-not-send'));
 assert.equal(f.calls.filter(row=>row[0]==='send').length,0);
 assert.deepEqual(await f.worker.request('cancelChannel',{attemptId:'a',echo:'prepare-not-send'}),{attemptId:'a',cancelled:true,submitted:false});await pending;
 await assert.rejects(f.worker.request('commitChannel',{attemptId:'a',echo:'prepare-not-send'}),{code:'ATTEMPT_CANCELLED'});
 assert.equal(f.calls.filter(row=>row[0]==='send').length,0);
 const failure=f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo==='prepare-not-send');assert.equal(failure.data.status,'failed');
});

test('faces, stickers, unknown elements and mixed media are delivered as visible messages',async()=>{
 const f=fixture();await f.auth();
 const elements=[
  [{elementType:6,elementId:'face',faceElement:{faceIndex:14,faceText:'微笑'}}],
  [{elementType:11,elementId:'sticker',marketFaceElement:{faceName:'比心'}}],
  [{elementType:99,elementId:'unknown',privatePath:'/never/expose'}],
  [{elementType:1,textElement:{content:'before'}},{elementType:6,faceElement:{faceIndex:14}},{elementType:2,elementId:'pic',picElement:{fileName:'photo.png'}},{elementType:1,textElement:{content:'after'}}],
 ];
 elements.forEach((parts,index)=>f.messages().onRecvMsg([inboundRecord({msgId:'visible-'+index,elements:parts})]));
 await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
 const events=inboundEvents(f);assert.equal(events.length,4);
 assert.match(JSON.stringify(events[0].data.message),/微笑/);
 assert.match(JSON.stringify(events[1].data.message),/比心/);
 assert.match(JSON.stringify(events[2].data.message),/99/);assert.ok(!JSON.stringify(events).includes('/never/expose'));
 assert.equal(events[3].data.message[0].data.text,'before');
 assert.equal(events[3].data.message.at(-1).data.text,'after');
 assert.ok(events[3].data.message.some(part=>part.type==='image'));
 assert.deepEqual(events[2].data.message_parts,[{type:'unknown',nativeType:99,contentStatus:'unavailable',elementId:'unknown',partIndex:0}]);
 assert.deepEqual(events[3].data.message_parts.map(part=>part.type),['text','face','image','text']);
});

test('native image download accepts the verified message cache path returned by QQNT',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-cache-image-')));t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
 const f=fixture({dataRoot});await f.auth();
 const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhb8AAAAASUVORK5CYII=','base64');
 const cache=path.join(dataRoot,'native-picture.png');fs.writeFileSync(cache,bytes,{mode:0o600});
 f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',elements:[{elementType:2,elementId:'elem',picElement:{fileName:'photo.png',fileSize:String(bytes.length),sourcePath:cache}}]}]});
 f.msg.downloadRichMedia=args=>{queueMicrotask(()=>f.messages().onRichMediaDownloadComplete({msgId:args.msgId,msgElementId:args.elementId,fileErrCode:'0',filePath:cache}));};
 await f.worker.request('onebot',{action:'media.incoming',params:{peerId:'654321',messageId:'received',elementId:'elem'},echo:'cache-download'});
 const result=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='cache-download').data;
 assert.equal(result.status,'ok');assert.equal(result.data.dataBase64,bytes.toString('base64'));assert.ok(fs.existsSync(cache));
 // A native completion must not substitute another file, even inside the account.
 const other=path.join(dataRoot,'other.png');fs.writeFileSync(other,bytes,{mode:0o600});
 f.msg.downloadRichMedia=args=>{queueMicrotask(()=>f.messages().onRichMediaDownloadComplete({msgId:args.msgId,msgElementId:args.elementId,fileErrCode:'0',filePath:other}));};
 await expectNativeRejected(f,{action:'media.incoming',params:{peerId:'654321',messageId:'received',elementId:'elem'},echo:'wrong-cache'},'PROVIDER_REJECTED');
});

test('market and system faces resolve authenticated element artwork, ignoring arbitrary URLs', async t=>{
  const f=fixture();await f.auth();
  const pixels=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  const urls=[];
  t.mock.method(globalThis,'fetch',async url=>{urls.push(url);return new Response(pixels);});
  const hash='a'.repeat(32);
  const elements=[
    {elementType:11, elementId:'market', marketFaceElement:{emojiId:hash,url:'https://evil.test'}},
    {elementType:6, elementId:'face', faceElement:{faceIndex:14}},
    {elementType:27, elementId:'bubble', faceBubbleElement:{yellowFaceInfo:{index:14}}},
    {elementType:15, elementId:'gif', giphyElement:{id:'synthetic123'}},
  ];
  f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',elements}]});
  for (const {elementId} of elements) {
    await f.worker.request('onebot',{action:'media.incoming',params:{peerId:'654321',messageId:'received',elementId},echo:elementId});
    const result=f.frames.find(frame=>frame.event==='onebot'&&frame.data.echo===elementId);
    assert.equal(result?.data.data.dataBase64,pixels.toString('base64'));
    assert.equal(result?.data.data.mime,'image/gif');
  }
  assert.deepEqual(urls,[`https://gxh.vip.qq.com/club/item/parcel/item/aa/${hash}/raw300.gif`,
    'https://qzonestyle.gtimg.cn/qzone/em/e100.gif',
    'https://media.giphy.com/media/synthetic123/giphy.gif']);
});

test('QQ group triggers use typed native elements and retain the actual sender', async () => {
  const f = fixture();
  await f.auth();
  let groupListener;
  f.nativeSession.getGroupService = () => ({
    addKernelGroupListener: listener => { groupListener = listener; },
    getGroupList: () => queueMicrotask(() => groupListener.onGroupListUpdate(0, [{ groupCode: '30003' }])),
  });
  f.buddy.isBuddy = () => false;
  const raw = { chatType: 2, peerUid: '30003', senderUid: 'u_peer', senderUin: '654321',
    msgTime: '1', sendNickName: '同名', sendRemarkName: '好友备注', sendMemberName: '主人', peerName: '试验群' };
  f.messages().onRecvMsg([
    { ...raw, msgId: '300', elements: [{ elementType: 1, textElement: { content: '@momo', atType: 0 } }] },
    { ...raw, msgId: '301', elements: [
      { elementType: 7, replyElement: { replayMsgId: '210', replayMsgSeq: '44', senderUidStr: 'u_self' } },
      { elementType: 1, textElement: { content: '@momo こんにちは', atType: 2, atNtUid: 'u_self' } },
    ] },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  const [simulated, actual] = inboundEvents(f).map(frame => frame.data);
  assert.equal(simulated.mentioned_self, false);
  assert.equal(actual.mentioned_self, true);
  assert.equal(actual.user_id, '654321');
  assert.equal(actual.sender.nickname, '同名');
  assert.equal(actual.sender.card, '主人');
  assert.equal(actual.sender.remark, undefined, 'a nonfriend’s group record must not claim a friend remark');
  assert.equal(actual.reply_message_id, '210');
  assert.equal(actual.reply_sequence, '44');
  assert.equal(actual.quoted_sender_id, '123456');
  assert.equal(actual.quoted_sequence, '44');
});


test('friend remarks arrive as native metadata, separate from nickname and text', async () => {
  const f = fixture();
  await f.auth();
  f.messages().onRecvMsg([inboundRecord({ sendNickName: '昵称', sendRemarkName: '好友备注' })]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(inboundEvents(f)[0].data.sender, { user_id: '654321', nickname: '昵称', remark: '好友备注' });
});

test('QQ friend remark lookup uses the authenticated friend list while contact indexes are cold', async () => {
  const f = fixture();
  await f.auth();
  f.uix.getUid = async () => ({uidInfo:new Map()});
  f.buddy.getBuddyListV2 = async () => ({result:0,data:[{buddyUids:['u_peer']}]});
  f.profile.getUidByUin = () => new Map();
  f.profile.getCoreAndBaseInfo = () => new Map();
  f.buddy.isBuddy = () => false;
  f.buddy.getBuddyRemark = uids => new Map(uids.map(uid=>[uid,'已存在的备注']));
  await f.worker.request('onebot',{action:'contacts.get',echo:'exact-friend',params:{peerId:'654321'}});
  const reply=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='exact-friend').data;
  assert.deepEqual(reply.data,{peerId:'654321',nickname:'',remark:'已存在的备注'});
  f.buddy.getBuddyListV2 = async () => ({result:0,data:[{buddyUids:[]}]});
  await expectNativeRejected(f,{action:'contacts.remark',echo:'stranger-write',params:{peerId:'654321',remark:'试写'}},'PEER_UNVERIFIED');
});

test('conversation names batch verifiable friends and joined groups with the authenticated self profile',async()=>{
  const f=fixture();await f.auth();
  f.profile.getUidByUin = () => new Map();
  f.uix.getUid = () => ({uidInfo:new Map()});
  let friendReads=0;
  f.buddy.getBuddyListV2=()=>{friendReads++;return{result:0,data:[{buddyUids:['u_peer']}]};};
  f.buddy.getBuddyRemark=uids=>new Map(uids.filter(uid=>uid==='u_peer').map(uid=>[uid,'Friend remark']));
  f.buddy.isBuddy=uid=>uid==='u_peer';
  f.profile.getCoreAndBaseInfo=(_source,uids)=>new Map(uids.map(uid=>[uid,{coreInfo:{uid,uin:uid==='u_self'?'123456':'654321',nick:uid==='u_self'?'Signed-in nickname':'Peer nickname'},privateField:'never expose'}]));
  let listener;
  f.nativeSession.getGroupService=()=>({addKernelGroupListener:value=>{listener=value;},getGroupList:()=>queueMicrotask(()=>listener.onGroupListUpdate(0,[{groupCode:'77777',groupName:'Joined group'},{groupCode:'88888',groupName:'Other group'}]))});
  await f.worker.request('onebot',{action:'names.lookup',echo:'names',params:{peerIds:['654321','33333','group:77777']}});
  const result=f.frames.find(frame=>frame.data?.echo==='names').data.data;
  assert.deepEqual(result,{selfId:'123456',selfNickname:'Signed-in nickname',conversations:[
    {peerId:'654321',remark:'Friend remark',nickname:'Peer nickname'},
    {peerId:'group:77777',groupName:'Joined group'},
  ]});
  assert.equal(friendReads,1);
});

test('QQ favorite shelf references are account native, scoped, confirmed and preserve GIF sends', async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path'), crypto=await import('node:crypto');
  const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-qq-favorites-')));
  t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f=fixture({dataRoot});await f.auth();
  const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
  const md5=crypto.createHash('md5').update(bytes).digest('hex');
  const shelf=[];
  f.msg.fetchFavEmojiList=async(start,count,backward,refresh)=>{
    assert.equal(start,'');assert.ok(count>0);assert.equal(backward,true);assert.equal(refresh,true);
    return {result:0,emojiInfoList:shelf.slice(0,count)};
  };
  const dir=path.join(dataRoot,'nt_data','Pic');
  fs.mkdirSync(dir,{recursive:true});
  const source=path.join(dir,'from-peer.gif');fs.writeFileSync(source,bytes);
  f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{
    chatType:1,peerUid:'u_peer',senderUid:'u_peer',senderUin:'654321',msgId:'120',
    elements:[{elementId:'130',elementType:2,picElement:{sourcePath:source,fileSize:String(bytes.length),md5HexStr:md5}}]
  }]});
  let adds=0;
  f.msg.addFavEmoji=async opts=>{
    adds++;assert.equal(opts.md5,md5);assert.deepEqual(fs.readFileSync(opts.emojiPath),bytes);
    shelf.push({md5,desc:'测试动图',resId:'opaque-res',emoOriginalPath:source});
    return null; // Native acceptance must be established by reading the shelf.
  };
  async function action(name,params,echo){
    await f.worker.request('onebot',{action:name,params,echo});
    return f.frames.find(x=>x.event==='onebot'&&x.data?.echo===echo)?.data;
  }
  const input={peerId:'654321',messageId:'120',elementId:'130'};
  const first=await action('stickers.collect',input,'collect');
  const id=first.data.stickerId;assert.match(id,/^[a-f0-9]{64}$/);
  assert.deepEqual((await action('stickers.collect',input,'again')).data,first.data);assert.equal(adds,1);
  assert.deepEqual((await action('stickers.list',{limit:10},'list')).data,{stickers:[{stickerId:id,name:'测试动图'}]});
  const preview=await action('stickers.preview',{stickerId:id},'preview');
  assert.equal(preview.data.mime,'image/gif');assert.deepEqual(Buffer.from(preview.data.dataBase64,'base64'),bytes);
  await expectNativeRejected(f,{action:'stickers.preview',params:{stickerId:'a'.repeat(64)},echo:'missing-preview'},'PEER_UNVERIFIED');
  await expectNativeRejected(f,{action:'stickers.collect',params:{...input,elementId:'404'},echo:'foreign'},'PEER_UNVERIFIED');
  const msg={peerId:'654321',parts:[{type:'sticker',stickerId:id}]};
  await action('message.send',msg,'send-favorite');
  const sent=f.calls.find(x=>x[0]==='send');assert.ok(sent);
  const pic=sent[3][0];assert.equal(pic.elementType,2);
  assert.equal(pic.picElement.picType,2000);assert.equal(pic.picElement.picSubType,1);
  assert.deepEqual(fs.readFileSync(pic.picElement.sourcePath),bytes);
  f.messages().onMsgInfoListUpdate([{chatType:1,peerUid:'u_peer',senderUid:'u_self',guildId:sent[2].guildId,sendStatus:2,msgId:'1234'}]);
  assert.equal(f.frames.find(x=>x.event==='onebot'&&x.data?.echo==='send-favorite').data.data.message_id,'1234');
  shelf.length=0;
  await expectNativeRejected(f,{action:'message.send',params:msg,echo:'deleted-favorite'},'PEER_UNVERIFIED');
  assert.equal(f.calls.filter(x=>x[0]==='send').length,1);
});

test('a content-verified QQ custom sticker uses its local original when the SDK emits no download callback',async t=>{
  const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
  const {createHash}=await import('node:crypto');
  const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-sticker-cache-')));
  t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f=fixture({dataRoot});await f.auth();
  const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  const md5=createHash('md5').update(bytes).digest('hex');
  const dir=path.join(dataRoot,'nt_data','Emoji','emoji-recv','Ori');
  fs.mkdirSync(dir,{recursive:true});
  const sourcePath=path.join(dir,md5+'.gif');fs.writeFileSync(sourcePath,bytes);
  fs.linkSync(sourcePath,path.join(dir,'original.gif'));
  const element={elementType:2,elementId:'sticker-pic',picElement:{picSubType:1,summary:'custom face',
    fileName:md5+'.gif',fileSize:String(bytes.length),md5HexStr:md5,sourcePath}};
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',elements:[element]}]});
  let downloads=0;
  f.msg.downloadRichMedia=opts=>{
    downloads++;fs.writeFileSync(opts.filePath,bytes);
    queueMicrotask(()=>f.messages().onRichMediaDownloadComplete({msgId:opts.msgId,msgElementId:opts.elementId,fileErrCode:0,filePath:opts.filePath}));
  };
  const read=async echo=>{
    await f.worker.request('onebot',{action:'media.incoming',params:{peerId:'654321',messageId:'received',elementId:element.elementId},echo});
    const answer=f.frames.find(frame=>frame.data?.echo===echo);
    assert.equal(answer.data.data.dataBase64,bytes.toString('base64'));
    assert.equal(answer.data.data.mime,'image/gif');
  };
  await read('cached');assert.equal(downloads,0);
  fs.writeFileSync(sourcePath,'partially downloaded');
  await read('corrupt');assert.equal(downloads,1);
  f.messages().onRecvMsg([inboundRecord({msgId:'incoming-pic',elements:[element]})]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(inboundEvents(f).at(-1).data.message_parts[0].type,'sticker');
});

test('vision can use the official market preview if the original is unavailable; collection still requires the original',async t=>{
  const f=fixture();await f.auth();
  const emojiId='a'.repeat(32), elementId='market';
  const pixels=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhb8AAAAASUVORK5CYII=','base64');
  const requests=[];
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(url);
    return url.endsWith('/raw300.gif')?new Response('GIF89a'):new Response(pixels);
  });
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'received',
    elements:[{elementType:11,elementId,marketFaceElement:{emojiId:emojiId.toUpperCase(),faceName:'heart'}}]}]});
  const params={peerId:'654321',messageId:'received',elementId};
  await f.worker.request('onebot',{action:'media.incoming',params,echo:'vision'});
  const result=f.frames.find(frame=>frame.data?.echo==='vision').data;
  assert.equal(result.data.mime,'image/png');
  assert.equal(result.data.dataBase64,pixels.toString('base64'));
  await expectNativeRejected(f,{action:'media.fetch',params,echo:'original'},'PROVIDER_REJECTED');
  assert.ok(requests.every(url=>url.startsWith('https://gxh.vip.qq.com/club/item/parcel/item/aa/'+emojiId+'/')));
});

test('a market favorite sends its authenticated pack element; missing or mismatched key never sends an image', async()=>{
  const f=fixture();await f.auth();
  const row={eId:'a'.repeat(32),epId:'23001',isMarkFace:true,desc:'商城测试'};
  f.msg.fetchFavEmojiList=()=>({result:0,emojiInfoList:[row]});
  await f.worker.request('onebot',{action:'stickers.list',params:{limit:2},echo:'shelf'});
  const [{stickerId}]=f.frames.find(x=>x.data?.echo==='shelf').data.data.stickers;
  const params={peerId:'654321',parts:[{type:'sticker',stickerId}]};
  f.msg.getFavMarketEmoticonInfo=async()=>({emojiId:'b'.repeat(32),emojiPackageId:23001,key:'wrong'});
  await expectNativeRejected(f,{action:'message.send',params,echo:'wrong-market-key'},'PROVIDER_REJECTED');
  assert.equal(f.calls.filter(x=>x[0]==='send').length,0);
  f.msg.getFavMarketEmoticonInfo=async(pack,id)=>({emojiId:id,emojiPackageId:pack,key:'provider-key'});
  await f.worker.request('onebot',{action:'message.send',params,echo:'market'});
  const sent=f.calls.find(x=>x[0]==='send');
  assert.deepEqual(sent[3],[{elementType:11,elementId:'',marketFaceElement:{
    emojiId:row.eId,emojiPackageId:23001,key:'provider-key',faceName:'商城测试'}}]);
  f.messages().onMsgInfoListUpdate([{chatType:1,peerUid:'u_peer',senderUid:'u_self',guildId:sent[2].guildId,sendStatus:2,msgId:'8881'}]);
  assert.equal(f.frames.find(x=>x.event==='onebot'&&x.data?.echo==='market').data.data.message_id,'8881');
});

test('native collection requires shelf confirmation, distinguishes refusal from lost acknowledgement and cleans staging',async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path'), crypto=await import('node:crypto');
  const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-qq-favorite-confirm-')));
  t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f=fixture({dataRoot});await f.auth();
  const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
  const source=path.join(dataRoot,'nt_data','Pic','source.gif');
  fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,bytes);
  f.msg.fetchFavEmojiList=()=>({result:0,emojiInfoList:[]});
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[{chatType:1,peerUid:'u_peer',msgId:'12',elements:[
    {elementType:2,elementId:'13',picElement:{sourcePath:source,fileSize:String(bytes.length),md5HexStr:crypto.createHash('md5').update(bytes).digest('hex')}}
  ]}]});
  let adds=0;
  const params={peerId:'654321',messageId:'12',elementId:'13'};
  f.msg.addFavEmoji=()=>{adds++;return{result:1};};
  await expectNativeRejected(f,{action:'stickers.collect',params,echo:'denied'},'PROVIDER_REJECTED');
  f.msg.addFavEmoji=()=>{adds++;return{result:0};};
  await assert.rejects(f.worker.request('onebot',{action:'stickers.collect',params,echo:'unconfirmed'}),{code:'OUTCOME_UNKNOWN'});
  assert.equal(adds,2);assert.deepEqual(fs.readdirSync(path.join(dataRoot,'outbox')),[]);
  assert.ok(!f.frames.some(x=>x.data?.echo==='unconfirmed'&&x.data?.status==='ok'));
});

test('cloud favorite preview enforces provider origin, digest and real image data',async t=>{
  const f=fixture();await f.auth();
  const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
  const crypto=await import('node:crypto');
  const row={md5:crypto.createHash('md5').update(bytes).digest('hex'),url:'https://p.qpic.cn/test/sticker'};
  let actual=bytes,requests=0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(String(url),'https://p.qpic.cn/test/sticker');
    assert.equal(options.redirect,'error');
    requests++;
    return new Response(actual);
  });
  f.msg.fetchFavEmojiList=()=>({result:0,emojiInfoList:[row]});
  await f.worker.request('onebot',{action:'stickers.list',params:{limit:1},echo:'remote-shelf'});
  const [{stickerId}]=f.frames.find(x=>x.data?.echo==='remote-shelf').data.data.stickers;
  const preview={action:'stickers.preview',params:{stickerId}};
  actual=Buffer.from('not an image');
  await expectNativeRejected(f,{...preview,echo:'invalid-cloud-file'},'PROVIDER_REJECTED');
  actual=Buffer.from(bytes);actual.writeUInt16LE(2,6);
  await expectNativeRejected(f,{...preview,echo:'other-cloud-file'},'PROVIDER_REJECTED');
  row.url='https://example.org/test/sticker';const before=requests;
  await expectNativeRejected(f,{...preview,echo:'foreign-provider'},'PROVIDER_REJECTED');
  assert.equal(requests,before);
  row.url='http://p.qpic.cn/test/sticker';actual=bytes;
  await f.worker.request('onebot',{...preview,echo:'cloud-original'});
  const cloud=f.frames.find(x=>x.data?.echo==='cloud-original').data.data;
  assert.equal(cloud.mime,'image/gif');assert.deepEqual(Buffer.from(cloud.dataBase64,'base64'),bytes);
});

test('merged forwarding reads only the selected native envelope and merges actual conversation records', async () => {
  const f = fixture();
  await f.auth();
  const envelope = inboundRecord({msgId:'201', senderUin:'654321', elements:[
    {elementType:16,elementId:'401',multiForwardMsgElement:{resId:'local-reference'}}]});
  const second = inboundRecord({msgId:'202', senderUin:'654321'});
  f.msg.getMsgsByMsgId = (_peer, ids) => ({result:0,msgList:[envelope,second].filter(row=>ids.includes(row.msgId))});
  const reads = [];
  f.msg.getMultiMsg = (peer,root,parent) => {
    reads.push([peer.peerUid,root,parent]);
    return {result:0,msgList:[inboundRecord({msgId:'560',sendNickName:'Quoted sender'})]};
  };
  const action = async (action,params,echo) => {
    await f.worker.request('onebot',{action,params,echo});
    return f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo===echo)?.data;
  };
  const peek = await action('history.list',{peerId:'654321',messageId:'201',forwardElementId:'401'},'peek');
  assert.deepEqual(reads,[['u_peer','201','201']]);
  assert.equal(peek.data.messages[0].forwarded.items[0].text,'private-text');
  assert.equal(peek.data.messages[0].forwarded.items[0].name,'Quoted sender');
  await expectNativeRejected(f,{action:'history.list',echo:'bad-ref',params:{peerId:'654321',messageId:'202',forwardElementId:'401'}},'PEER_UNVERIFIED');
  let submitted;
  f.msg.multiForwardMsgWithComment = (rows,src,dst,comments,attrs) => {
    submitted={rows,src,dst,comments,attrs}; return {result:0};
  };
  await action('message.send',{peerId:'654321',parts:[{type:'forward',messageIds:['202','201']}]},'forward');
  assert.deepEqual(submitted.rows.map(row=>row.msgId),['202','201']);
  assert.equal(submitted.src.peerUid,'u_peer'); assert.equal(submitted.dst.peerUid,'u_peer');
  assert.equal(f.frames.some(frame=>frame.data?.echo==='forward'&&frame.event==='onebot'),false);
  f.messages().onMsgInfoListUpdate([{guildId:submitted.dst.guildId,senderUid:'u_self',peerUid:'u_peer',chatType:1,sendStatus:2,msgId:'970'}]);
  assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='forward')?.data.data.message_id,'970');
  await expectNativeRejected(f,{action:'message.send',echo:'bad-forward',params:{peerId:'654321',parts:[{type:'forward',messageIds:['999']}]}},'PEER_UNVERIFIED');
});

const mergedPeer = {chatType:2, peerUid:'30003', guildId:''};
const mergedCard = (resId='synthetic-root', elementId='401') =>
  ({elementType:16, elementId, multiForwardMsgElement:{resId}});
const mergedText = content => ({elementType:1, textElement:{content}});
const mergedRow = (msgId,...elements) => ({msgId,elements});
const drainMerged = () => new Promise(resolve=>setImmediate(resolve));
async function mergedFixture(t) {
  const fs = require('node:fs');
  const dataRoot = fs.realpathSync(fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'momo-merge-')));
  t.after(() => fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f = fixture({dataRoot});
  await f.auth();
  let listener, serial = 0;
  f.groups = [{groupCode:mergedPeer.peerUid}];
  f.nativeSession.getGroupService = () => ({
    addKernelGroupListener: value => {listener=value;},
    getGroupList: () => queueMicrotask(() => listener.onGroupListUpdate(0,f.groups)),
  });
  f.envelope = inboundRecord({...mergedPeer,senderUin:'654321',elements:[mergedCard()]});
  f.msg.getMsgsByMsgId = (_peer,ids) => ({result:0,msgList:ids.includes(f.envelope.msgId) ? [f.envelope] : []});
  f.reads = [];
  f.rows = [mergedRow('501',mergedText('first line')),mergedRow('502',mergedCard('child'))];
  f.children = {'502':[mergedRow('503',mergedText('nested line'))]};
  f.msg.getMultiMsg = (peer,root,parent) => {
    f.reads.push([peer,root,parent]);
    return {result:0,msgList:root===parent ? f.rows : f.children[parent]};
  };
  f.params = {peerId:'group:30003',scopePeerIds:['654321'],messageId:f.envelope.msgId,forwardElementId:'401'};
  f.read = async (extra={}, errorCode) => {
    const echo = 'merged-' + ++serial;
    const action = extra.elementId === undefined ? 'history.list' : 'media.fetch';
    await f.worker.request('onebot',{action,params:{...f.params,...extra},echo});
    const replies = f.frames.filter(frame=>frame.event==='onebot' && frame.data?.echo===echo);
    assert.equal(replies.length,1,echo);
    const {status,data} = replies[0].data;
    assert.equal(status,errorCode ? 'failed' : 'ok',echo);
    if (Array.isArray(errorCode)) return assert.ok(errorCode.includes(data.errorCode),echo);
    if (errorCode) return assert.deepEqual(data,{errorCode});
    if (action === 'media.fetch') return data;
    assert.equal(data.messages.length,1);
    assert.equal(data.messages[0].senderId,f.envelope.senderUin);
    return data.messages[0].forwarded;
  };
  return f;
}

test('merged record private callbacks with empty profile mappings retry the converter and reject conflicting IDs', async t=>{
  const f = await mergedFixture(t);
  const direct = inboundRecord({senderUin:'654321',peerUin:'654321',elements:[mergedCard()]});
  const lookups = t.mock.method(f.uix,'getUin');
  for (const [i,value] of ['', '0', undefined, '50005'].entries()) {
    f.profile.getUinByUid = ()=>new Map([['u_peer',value]]);
    f.messages().onRecvMsg([{...direct,msgId:String(100+i)}]);
    await drainMerged();
  }
  assert.deepEqual(inboundEvents(f).map(frame=>frame.data.message_id),['100','101','102']);
  assert.equal(lookups.mock.callCount(),3);
});

test('merged record rejects lookalike XML attributes, other Ark apps and literal card text', async t=>{
  const f = await mergedFixture(t);
  const invalid = [
    '<msg serviceID="1" m_resid="hidden"><title>serviceID="35"</title></msg>',
    '<msg brief="chat serviceID=\'35\'" m_resid="hidden"></msg>',
    '<msg serviceID="35" brief="chat m_resid=\'hidden\'"></msg>',
    '<msg><msg serviceID="35" m_resid="hidden"/></msg>',
    '<msg-other serviceID="35" m_resid="hidden"/>',
    '<msg serviceID="1" serviceID="35" m_resid="hidden"/>',
    '<msg serviceID="35" m_resid="invalid value"/>',
  ];
  const rows = invalid.map((xmlContent,i)=>({...f.envelope,msgId:String(600+i),
    elements:[{elementType:13,elementId:'401',structLongMsgElement:{xmlContent}}]}));
  const lookalike = JSON.stringify({app:'com.tencent.multimsg.other',meta:{detail:{resid:'hidden'}}});
  rows.push({...f.envelope,msgId:'610',elements:[{elementType:10,elementId:'401',arkElement:{bytesData:lookalike}}]},
    {...f.envelope,msgId:'611',elements:[mergedText('<msg serviceID="35" m_resid="hidden"/>')]});
  f.messages().onRecvMsg(rows);
  await drainMerged();
  assert.deepEqual(inboundEvents(f).map(event=>event.data.message_parts[0].type),
    [...invalid.map(()=>'long_message'),'card','text']);
  for (const row of rows) {
    f.envelope = row;
    await f.read({messageId:row.msgId},'PEER_UNVERIFIED');
  }
  assert.deepEqual(f.reads,[]);
});

test('merged record requires consistent native status at both lookups and drops late responses', async t=>{
  const f = await mergedFixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  for (const method of ['getMsgsByMsgId','getMultiMsg']) {
    const original = f.msg[method];
    for (const status of [{result:1,errCode:0},{result:0,errCode:1}]) {
      f.msg[method] = (...args)=>({...original(...args),...status});
      await f.read({},'PROVIDER_REJECTED');
    }
    let finish;
    f.msg[method] = (...args)=>new Promise(resolve=>{finish=()=>resolve(original(...args));});
    const pending = f.read({},'PROVIDER_REJECTED');
    await drainMerged();
    assert.equal(typeof finish,'function',method);
    t.mock.timers.tick(3500);
    await pending;
    finish();
    await drainMerged();
    f.msg[method] = original;
  }
  assert.equal(f.frames.filter(frame=>frame.event==='onebot').length,6);
  assert.equal(f.reads.length,3,'two failed pages and one late page, never a descent from a failed envelope');
  assert.doesNotMatch(JSON.stringify(f.frames),/first line/);
  assert.equal((await f.read()).items[0].text,'first line');
});

test('merged record still opens if an optional friend remark hangs and its late result stays private', async t=>{
  const f = await mergedFixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  let finish;
  f.buddy.getBuddyRemark = ()=>new Promise(resolve=>{finish=resolve;});
  const pending = f.read();
  await drainMerged();
  t.mock.timers.tick(3500);
  await drainMerged();
  const replies = () => f.frames.filter(frame=>frame.event==='onebot');
  const delivered = replies().length;
  finish?.(new Map([['u_peer','late private remark']]));
  assert.equal((await pending).items[0].text,'first line');
  await drainMerged();
  assert.equal(delivered,1,'optional metadata must not delay the page');
  assert.equal(replies().length,1);
  assert.doesNotMatch(JSON.stringify(f.frames),/late private remark/);
});

test('merged record ignores inconsistent group addresses without suppressing a later valid callback', async t=>{
  const f = await mergedFixture(t);
  f.messages().onRecvMsg([{...f.envelope,peerUin:'30004'}]);
  await drainMerged();
  assert.equal(inboundEvents(f).length,0);
  f.messages().onRecvMsg([{...f.envelope,peerUin:'0'}]);
  await drainMerged();
  assert.equal(inboundEvents(f)[0].data.group_id,'30003');
});

test('merged record ingress recognizes Ark bytes, XML and QQNT cards, deduplicates callbacks and rechecks private references', async t=>{
  const f = await mergedFixture(t);
  const ark = detail => JSON.stringify({app:'com.tencent.multimsg',meta:detail,prompt:'chat preview'});
  const cards = [
    {elementType:10,arkElement:{bytesData:ark({detail:{resid:'hidden-ark'}})}},
    {elementType:10,elementId:'0',arkElement:{bytesData:ark({detail:{},detail_1:{resId:'empty-alternate'}})}},
    {elementType:10,arkElement:{bytesData:ark({detail:{resid:'',resId:'mixed-case'}})}},
    {elementType:10,elementId:'0',arkElement:{bytesData:new TextEncoder().encode(ark({detail_1:{resId:'hidden-bytes'}}))}},
    {elementType:13,structLongMsgElement:{xmlContent:'<?xml version="1.0"?>\n<msg m_resid="hidden-xml" serviceID = \'35\'><title>chat &amp; more</title></msg>'}},
    {elementType:13,structLongMsgElement:{resId:'hidden-field',xmlContent:'<msg serviceID="35"/>'}},
    mergedCard('hidden-native',''),
  ];
  const rows = cards.map((card,i)=>({...f.envelope,msgId:String(700+i),elements:[card]}));
  f.messages().onRecvMsg(rows);
  f.messages().onRecvMsg([...rows].reverse());
  await drainMerged();
  f.messages().onRecvMsg(rows);
  await drainMerged();
  const events = inboundEvents(f).map(frame=>frame.data);
  assert.deepEqual(events.map(event=>event.message_id),rows.map(row=>row.msgId));
  assert.deepEqual(f.reads,[],'ingress alone must never read history');
  const handles = events.map(event=>{
    const [part] = event.message_parts;
    assert.equal(part.type,'forward');
    assert.match(part.elementId,/^[A-Za-z0-9_-]{1,160}$/);
    assert.notEqual(part.elementId,'0');
    assert.equal(part.contentStatus,undefined);
    assert.doesNotMatch(event.raw_message,/内容暂无法读取/);
    return part.elementId;
  });
  assert.equal(new Set(handles).size,cards.length);
  for (const [i,card] of cards.entries()) {
    // The history index can assign a real element ID after the callback.
    const messageId = rows[i].msgId;
    f.envelope = {...rows[i], elements:[{...card,elementId:'402'}]};
    assert.equal((await f.read({messageId,forwardElementId:handles[i]})).items[0].text,'first line');
    await f.read({messageId,forwardElementId:handles[(i+1)%handles.length]},'PEER_UNVERIFIED');
  }
  assert.deepEqual(f.reads, rows.map(row=>[mergedPeer,row.msgId,row.msgId]));
  assert.doesNotMatch(JSON.stringify(f.frames),/hidden-/);
});

test('merged record preserves order and repetitions while stripping nested routing, IDs and local remarks', async t=>{
  const f = await mergedFixture(t);
  const quote = {sendNickName:'Rin',sendRemarkName:'private-alias',senderUin:'30009',peerUid:'foreign-chat',
    ...mergedRow('96001',{elementType:7,replyElement:{replayMsgId:'96002',senderUidStr:'u_self'}},
      {elementType:1,textElement:{content:'@momo',atType:2,atNtUid:'u_self'}},mergedText(' copied'))};
  const mixed = mergedRow('96004',{elementType:2,elementId:'711',picElement:{fileName:'map.png'}},
    {elementType:3,elementId:'712',fileElement:{fileName:'memo.txt'}},{elementType:6,faceElement:{faceIndex:14}});
  f.rows = [quote,{...mixed,sendMemberName:'Mia'},f.rows[1],{...quote,msgId:'96003'},
    {...mergedRow('96005',mergedText('Add a memory')),sendNickName:'momo'}];
  const page = await f.read(), nested = await f.read({forwardPath:[2]});
  assert.deepEqual(page.items.map(item=>item.name),['Rin','Mia','','Rin','momo']);
  assert.deepEqual(page.items[0],page.items[3]);
  assert.match(page.items[0].text,/@momo copied/);
  assert.deepEqual(page.items[1].parts.map(part=>part.type),['image','file','face']);
  assert.deepEqual(page.items[1].parts[0].forwardPath,[1]);
  assert.deepEqual(page.items[2].parts[0].forwardPath,[2]);
  assert.equal(page.items[4].text,'Add a memory');
  assert.deepEqual(nested.items,[{name:'',text:'nested line'}]);
  const root = f.params.messageId;
  assert.deepEqual(f.reads,[[mergedPeer,root,root],[mergedPeer,root,root],[mergedPeer,root,'502']]);
  assert.equal(inboundEvents(f).length,0);
  assert.doesNotMatch(JSON.stringify([page,nested]),/private-alias|foreign-chat|30009|9600[1-5]|u_self|123456|messageId|qqId|child|502|503/);
});

test('merged record revalidates the outer conversation and sender on every page and media read', async t=>{
  const f = await mergedFixture(t);
  await f.read({limit:1});
  await f.read({forwardOffset:1,scopePeerIds:[]},'FORBIDDEN');
  await f.read({forwardPath:[1],scopePeerIds:['50005']},'FORBIDDEN');
  await f.read({forwardPath:[0],elementId:'711',scopePeerIds:['10001']},'FORBIDDEN');
  const group = f.envelope;
  for (const change of [{peerUid:'30004'},{chatType:1},{elements:[mergedCard('a'),mergedCard('b','402')]}]) {
    f.envelope = {...group,...change};
    await f.read({},'PEER_UNVERIFIED');
  }
  f.msg.getMsgsByMsgId = ()=>({result:0,msgList:[group,group]});
  await f.read({},'PEER_UNVERIFIED');
  f.groups = [];
  f.msg.getMsgsByMsgId = ()=>assert.fail('an unjoined group must not be queried');
  await f.read({},'PEER_UNVERIFIED');
  assert.equal(f.reads.length,1);
});

test('merged record cannot infer private ownership from a stale forward index', async t=>{
  const f = await mergedFixture(t);
  f.envelope = inboundRecord({elements:[mergedCard()]});
  const params = {peerId:'654321', scopePeerIds:undefined};
  for (const mapped of [undefined,'50005']) {
    f.uix.getUin = () => ({uinInfo:new Map([['u_peer',mapped]])});
    await f.read(params,'PEER_UNVERIFIED');
    await f.read({...params,forwardPath:[0],elementId:'70002'},'PEER_UNVERIFIED');
  }
  assert.deepEqual(f.reads,[]);
});

test('merged record rejects conflicting private and group identities even with no sender allowlist', async t=>{
  const f = await mergedFixture(t);
  const group = f.envelope;
  const direct = {...group,chatType:1,peerUid:'u_peer',peerUin:'654321'};
  for (const [base,scopePeerIds] of [[direct,undefined],[group,['654321']],[group,undefined]]) {
    const params = {peerId:base===direct ? '654321' : 'group:30003',scopePeerIds};
    f.envelope = base;
    assert.equal((await f.read(params)).items[0].text,'first line');
    f.reads.length = 0;
    for (const conflict of [{peerUin:'50005'},{senderUid:'u_self'},{senderUin:'123456'},{senderUin:'50005'}]) {
      f.envelope = {...base,...conflict};
      await f.read(params,['PEER_UNVERIFIED','FORBIDDEN']);
    }
    assert.deepEqual(f.reads,[],'check the sender before opening the card');
  }
});

test('merged record rejects unbound paths, incompatible offsets and excess depth at the worker boundary', async t=>{
  const f = await mergedFixture(t);
  const invalid = [
    {forwardPath:[]},{forwardPath:[-1]},{forwardPath:[1.5]},{forwardPath:[10000]},{forwardPath:[0,1,2,3]},
    {partOffset:0},{beforeMessageId:'100'},{messageSequence:'99'},{forwardOffset:10000},
    {forwardElementId:undefined,forwardPath:[2]},{forwardElementId:undefined,forwardOffset:1},
    {elementId:'70002'},{elementId:'70002',forwardPath:[0,1,2,3,4]},
  ];
  for (const params of invalid) await f.read(params,'INPUT');
  await expectNativeRejected(f,{action:'media.incoming',echo:'not-an-incoming-media',
    params:{...f.params,forwardPath:[1],elementId:'70002'}},'INPUT');
  assert.deepEqual(f.reads,[]);
});

test('merged record never advertises or opens missing, ambiguous, duplicate or cyclic row references', async t=>{
  const f = await mergedFixture(t);
  const child = f.rows[1];
  for (const rows of [[{...child,msgId:undefined}],[child,child],[mergedRow('700',mergedCard())],
      [mergedRow('701',mergedCard('a'),mergedCard('b'))]]) {
    f.rows = rows;
    const {items} = await f.read();
    for (const item of items) for (const part of item.parts) {
      assert.equal(part.contentStatus,'unavailable');
      assert.equal(part.forwardPath,undefined);
    }
    await f.read({forwardPath:[0]},'PEER_UNVERIFIED');
  }
  f.rows = [null,mergedRow('702',mergedText('plain'))];
  for (const index of [0,1,99]) await f.read({forwardPath:[index]},'PEER_UNVERIFIED');
  assert.ok(f.reads.every(([,root,parent])=>root===parent));
});

test('merged record rejects expired data, missing methods and ancestor echoes without leaking provider errors', async t=>{
  const f = await mergedFixture(t);
  const page = f.msg.getMultiMsg;
  for (const method of [undefined,()=>({result:0,msgList:[]}),()=>({result:0,msgList:{}}),
      ()=>({result:4,msgList:[{elements:[mergedText('stale reply')]}]}),
      ()=>{ throw new Error('private failure'); }, async()=>{ throw new Error('private failure'); }]) {
    f.msg.getMultiMsg = method;
    await f.read({},'PROVIDER_REJECTED');
  }
  f.msg.getMultiMsg = page;
  f.children['502'] = f.rows;
  await f.read({forwardPath:[1]},'PEER_UNVERIFIED');
  f.rows = [f.envelope];
  await f.read({},'PEER_UNVERIFIED');
  assert.doesNotMatch(JSON.stringify(f.frames),/private failure|stale reply|first line/);
});

test('merged record cancellation stops traversal before the next nested lookup', async t=>{
  const f = await mergedFixture(t);
  let finish;
  const page = f.msg.getMultiMsg;
  f.msg.getMultiMsg = (...args)=>new Promise(resolve=>{finish=()=>resolve(page(...args));});
  const pending = f.read({forwardPath:[1]},'ATTEMPT_CANCELLED');
  await drainMerged();
  assert.equal(typeof finish,'function');
  await f.worker.request('cancelChannel',{attemptId:'a',echo:'merged-1'});
  finish();
  await pending;
  assert.equal(f.reads.length,1);
  assert.doesNotMatch(JSON.stringify(f.frames),/first line|nested line/);
});

test('merged record includes media labels in its Unicode text budget', async t=>{
  const f = await mergedFixture(t);
  const photos = Array.from({length:10},(_,i)=>({elementType:2,elementId:String(711+i),picElement:{summary:'z'.repeat(160)}}));
  f.rows = [mergedRow('701',...photos,mergedText('x'.repeat(14319)+'😀END'))];
  const [item] = (await f.read()).items;
  assert.equal(item.text.isWellFormed(),true);
  assert.equal(item.truncated,true);
  assert.equal(item.parts.filter(p=>p.type==='image').length,10);
});

test('merged record paginates across oversized UTF-8 text without dropping the following row or exceeding the row cap', async t=>{
  const f = await mergedFixture(t);
  f.rows = [mergedRow('801',mergedText('界'.repeat(14999)+'😀tail')),mergedRow('802',mergedText('next')),f.rows[1]];
  const first = await f.read();
  assert.equal(first.items[0].truncated,true);
  assert.equal(first.items[0].text.isWellFormed(),true);
  assert.equal(first.nextOffset,1);
  const second = await f.read({forwardOffset:first.nextOffset,limit:1});
  assert.equal(second.items[0].text,'next');
  assert.equal(second.nextOffset,2);
  const last = await f.read({forwardOffset:second.nextOffset});
  assert.deepEqual(last.items[0].parts[0].forwardPath,[2]);
  assert.equal(last.nextOffset,undefined);
  await f.read({forwardOffset:3},'INPUT');
  f.rows = Array(10001).fill(f.rows[1]);
  const capped = await f.read({forwardOffset:9999});
  assert.equal(capped.items.length,1);
  assert.equal(capped.truncated,true);
  assert.equal(capped.nextOffset,undefined);
});

test('merged record media verifies every parent, selected row, element and exact download callback at maximum depth', async t=>{
  const f = await mergedFixture(t);
  const fs = require('node:fs');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhb8AAAAASUVORK5CYII=','base64');
  const image = {elementType:2,elementId:'711',picElement:{fileName:'map.png',fileSize:String(png.length)}};
  const media = {msgId:'914',chatType:1,peerUid:'u_quoted',elements:[image]};
  const root = f.params.messageId, parents = [root,'911','912','913'], downloads = [];
  f.rows = [mergedRow('911',mergedCard('a'))];
  f.children = {'911':[mergedRow('912',mergedCard('b'))],'912':[mergedRow('913',mergedCard('c'))],
    '913':[mergedRow('915',mergedCard('too-deep')),media]};
  const path = [0,0,0];
  f.msg.downloadRichMedia = args=>{
    downloads.push(args);
    fs.writeFileSync(args.filePath,png,{mode:0o600});
    const complete = {...mergedPeer,msgId:args.msgId,msgElementId:args.elementId,filePath:args.filePath,fileErrCode:'0'};
    for (const mismatch of [{msgId:root},{msgElementId:'712'},{chatType:1},{peerUid:'u_quoted'}]) {
      f.messages().onRichMediaDownloadComplete({...complete,...mismatch,fileErrCode:'1'});
    }
    f.messages().onRichMediaDownloadComplete(complete);
  };
  const {items} = await f.read({forwardPath:path});
  assert.equal(items[0].parts[0].contentStatus,'unavailable');
  assert.equal(items[0].parts[0].forwardPath,undefined);
  const {forwardPath,elementId} = items[1].parts[0];
  assert.deepEqual(forwardPath,[...path,1]);
  assert.equal(elementId,image.elementId);
  await f.read({forwardPath:[...path,0],elementId},'PEER_UNVERIFIED');
  await f.read({forwardPath,elementId:'712'},'PEER_UNVERIFIED');
  media.elements.push(image);
  await f.read({forwardPath,elementId},'PEER_UNVERIFIED');
  media.elements.pop();
  assert.equal(downloads.length,0);
  f.reads.length = 0;
  const result = await f.read({forwardPath,elementId});
  assert.deepEqual(f.reads,parents.map(parent=>[mergedPeer,root,parent]));
  assert.equal(downloads.length,1);
  const [download] = downloads;
  assert.deepEqual([download.peerUid,download.chatType,download.msgId,download.elementId],['30003',2,'914','711']);
  assert.equal(result.dataBase64,png.toString('base64'));
  assert.equal(fs.existsSync(download.filePath),false);
});

test('native QQ video uses a video element with its scoped file and actual cover, both released on receipt', async t=>{
  const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');
  const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-video-test-')));
  t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f=fixture({dataRoot});await f.auth();
  const mp4=Buffer.from('000000186674797069736f6d0000020069736f6d6d703431','hex');
  const part={type:'video',name:'clip.mp4',mime:'video/mp4',duration:1,width:32,height:32,
    dataBase64:mp4.toString('base64'),thumbBase64:'/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z'};
  await f.worker.request('onebot',{echo:'movie',action:'message.send',params:{peerId:'654321',parts:[part]}});
  const call=f.calls.find(row=>row[0]==='send');
  assert.ok(call);
  const {elementType,videoElement}=call[3][0];
  assert.equal(elementType,5);
  assert.equal(videoElement.fileFormat,2);assert.equal(videoElement.fileTime,1);
  assert.equal(videoElement.thumbWidth,8);
  assert.deepEqual(fs.readFileSync(videoElement.thumbPath.get(0)),Buffer.from(part.thumbBase64,'base64'));
  assert.deepEqual(fs.readFileSync(videoElement.filePath),mp4);
  f.messages().onMsgInfoListUpdate([{guildId:call[2].guildId,senderUid:'u_self',peerUid:'u_peer',chatType:1,sendStatus:2,msgId:'890'}]);
  assert.equal(fs.existsSync(videoElement.filePath),false);assert.equal(fs.existsSync(videoElement.thumbPath.get(0)),false);
});

test('history exposes native send status only for records authored by the authenticated QQ', async () => {
  const f=fixture(); await f.auth();
  f.msg.getMsgsIncludeSelf=peer=>({result:0,msgList:[
    ...[0,1,2,3,77].map((sendStatus,i)=>({...peer,msgId:String(700+i),senderUid:'u_self',senderUin:'123456',sendStatus,elements:[]})),
    {...peer,msgId:'710',senderUid:'u_peer',senderUin:'654321',sendStatus:2,elements:[]},
    {...peer,msgId:'711',senderUid:'u_peer',senderUin:'123456',sendStatus:2,elements:[]},
  ]});
  await f.worker.request('onebot',{action:'history.list',echo:'own-status',params:{peerId:'654321',limit:10}});
  const rows=f.frames.find(x=>x.event==='onebot'&&x.data.echo==='own-status').data.data.messages;
  assert.deepEqual(rows.map(row=>row.nativeSendStatus),[0,1,2,3,undefined,undefined,undefined]);
  assert.equal(rows.at(-1).senderId, '654321', 'the peer UID cannot impersonate the authenticated account');
});

test('native private operations confirm an exact friend from the current roster when indexes are cold', async () => {
  for (const action of ['send_private_msg', 'message.send']) {
    const f = fixture();
    await f.auth();
    f.profile.getUidByUin = () => new Map();
    f.buddy.isBuddy = () => false;
    f.buddy.getBuddyListV2 = () => ({result:0, data:[{buddyUids:['u_peer']}]});
    const params = action === 'message.send'
      ? {peerId:'654321',parts:[{type:'face',faceId:14}]} : {user_id:'654321',message:'hello'};
    await f.worker.request('onebot', {action,params,echo:action});
    const send = f.calls.find(call=>call[0]==='send');
    assert.equal(send?.[2].peerUid, 'u_peer');
    f.messages().onMsgInfoListUpdate([{peerUid:'u_peer',senderUid:'u_self',guildId:send[2].guildId,sendStatus:2,msgId:'901'}]);
    assert.equal(f.frames.find(frame=>frame.event==='onebot' && frame.data?.echo===action).data.data.message_id, '901');
  }
});

test('cold roster membership is checked again before the native send', async () => {
  const f = fixture();
  await f.auth();
  let member = true;
  f.buddy.isBuddy = () => false;
  f.buddy.getBuddyListV2 = () => ({result:0,data:[{buddyUids:member?['u_peer']:[]}]});
  f.msg.generateMsgUniqueId = () => {member=false; return '901';};
  await expectNativeRejected(f, {action:'message.send',echo:'removed-before-send',params:{
    peerId:'654321',parts:[{type:'face',faceId:14}],
  }}, 'PEER_UNVERIFIED');
  assert.equal(member, false);
  assert.equal(f.calls.some(call=>call[0]==='send'), false);
});

test('private inbound accepts a cold friend from the current native roster and then honors removal', async () => {
  const f = fixture();
  await f.auth();
  f.buddy.isBuddy = () => false;
  let member = true;
  f.buddy.getBuddyListV2 = () => ({result:0,data:[{buddyUids:member?['u_peer']:[]}]});
  f.messages().onRecvMsg([inboundRecord({senderUin:'654321',peerUin:'654321',msgId:'55'})]);
  await new Promise(resolve=>setImmediate(resolve));
  member = false;
  f.messages().onRecvMsg([inboundRecord({senderUin:'654321',peerUin:'654321',msgId:'56'})]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inboundEvents(f).map(event=>event.data.message_id), ['55']);
});

test('scoped contact list uses the live buddy roster and exact numbers when profile indexes are cold', async () => {
  const f=fixture(); await f.auth();
  f.buddy.isBuddy=()=>false;
  f.buddy.getBuddyListV2=()=>({result:0,data:[{buddyUids:['u_peer','u_other']}]});
  f.profile.getUidByUin=()=>new Map();
  f.profile.getCoreAndBaseInfo=()=>new Map();
  f.uix.getUin=uids=>({uinInfo:new Map(uids.map(uid=>[uid,uid==='u_peer'?'654321':'555555']))});
  f.buddy.getBuddyRemark=uids=>new Map(uids.map(uid=>[uid,uid==='u_peer'?'Known':'Other']));
  await f.worker.request('onebot',{action:'contacts.list',echo:'scoped-cold-list',params:{scopePeerIds:['654321']}});
  const result=f.frames.find(frame=>frame.event==='onebot' && frame.data?.echo==='scoped-cold-list');
  assert.deepEqual(result.data.data.contacts,[{peerId:'654321',name:'',remark:'Known'}]);
});


test('QQ uploads use the image path allocated by the native media service', async t => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dataRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'momo-qq-upload-')));
  t.after(() => fs.rmSync(dataRoot, {recursive:true, force:true}));
  const f = fixture({dataRoot}); await f.auth();
  let allocated;
  f.msg.getRichMediaFilePathForGuild = request => {
    assert.equal(request.elementType, 2);
    assert.equal(request.elementSubType, 0);
    const parent = path.join(dataRoot, 'account', 'nt_data', 'Pic', 'Ori');
    fs.mkdirSync(parent, {recursive:true});
    allocated = path.join(parent, request.md5HexStr + '.gif');
    return allocated;
  };
  const dataBase64 = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  await f.worker.request('onebot', {action:'media.send', echo:'native-cache', params:{peerId:'654321',name:'test.gif',mime:'image/gif',dataBase64}});
  const picture = f.calls.find(row => row[0] === 'send')[3][0].picElement;
  assert.equal(picture.sourcePath, allocated);
  assert.equal(fs.readFileSync(allocated).toString('base64'), dataBase64);
  assert.equal(picture.picType, 2000);
});


test('QQ opens native recent history first and pages backward past an inclusive anchor', async () => {
  const f=fixture(); await f.auth();
  const record=id=>({chatType:1,peerUid:'u_peer',senderUid:'u_peer',senderUin:'654321',
    msgId:String(id),msgSeq:String(id),msgTime:String(id),elements:[{elementType:1,textElement:{content:'test'}}]});
  f.msg.getAioFirstViewLatestMsgs = async (peer,count) => {
    assert.equal(peer.peerUid,'u_peer'); assert.equal(count,2);
    return {result:0,msgList:[record(3),record(4)],needContinueGetMsg:true};
  };
  f.msg.getMsgsByMsgId = async (peer,ids) => ({result:0,msgList:ids.map(record)});
  f.msg.getMsgsIncludeSelf = async (peer,anchor,count,backward) => {
    assert.equal(peer.peerUid,'u_peer'); assert.equal(count,3);
    if (anchor === '1') return {result:0,msgList:[record(1), record(2)]};
    assert.equal(anchor,'3');
    return {result:0,msgList:backward ? [record(1),record(2),record(3)] : [record(3),record(4)]};
  };
  const read = async (echo,extra) => {
    await f.worker.request('onebot',{action:'history.list',echo,params:{peerId:'654321',limit:2,...extra}});
    return f.frames.find(frame=>frame.data?.echo===echo).data.data;
  };
  const first=await read('first-page',{});
  assert.deepEqual(first.messages.map(row=>row.messageId),['3','4']); assert.equal(first.cursor,'3');
  const previous=await read('previous-page',{beforeMessageId:first.cursor});
  assert.deepEqual(previous.messages.map(row=>row.messageId),['1','2']);
  assert.deepEqual(await read('earliest-page',{beforeMessageId:'1'}), {messages:[]});
});

test('single forward preserves the native source and waits for its own delivery receipt', async () => {
  for (const type of [2,3,10,11,15,16,777]) {
    const f=fixture(); await f.auth();
    const original=inboundRecord({msgId:'251',senderUin:'654321',elements:[{elementType:type,elementId:'631'}]});
    f.msg.getMsgsByMsgId=()=>({result:0,msgList:[original]});
    f.msg.multiForwardMsgWithComment=()=>assert.fail('A single forward must keep its native message type');
    const forwards=[];
    f.msg.forwardMsg=(ids,src,dests,attrs)=>{
      forwards.push({ids,src,dests,attrs}); return {result:0,detailErr:new Map()};
    };
    await f.worker.request('onebot',{action:'message.send',echo:'single',params:{peerId:'654321',parts:[{type:'forward_single',messageId:'251'}]}});
    assert.equal(forwards.length,1);
    assert.deepEqual(forwards[0].ids,['251']);assert.equal(forwards[0].src.peerUid,'u_peer');
    assert.equal(forwards[0].dests.length,1);assert.ok(forwards[0].attrs instanceof Map);
    assert.equal(f.calls.filter(row=>row[0]==='send').length,0);
    assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='single'),undefined);
    f.messages().onMsgInfoListUpdate([{...forwards[0].dests[0],senderUid:'u_self',sendStatus:2,msgId:'952'}]);
    assert.equal(f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='single')?.data.data.message_id,'952');
  }
});

test('single forwarding rejects mismatched source records and reports native per-message failure without a retry', async () => {
  const f=fixture(); await f.auth();
  let submissions=0;
  f.msg.forwardMsg=()=>{submissions++;return {result:0,detailErr:new Map([['251',9]])};};
  const p={peerId:'654321',parts:[{type:'forward_single',messageId:'251'}]};
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[inboundRecord({peerUid:'u_wrong',msgId:'251'})]});
  await expectNativeRejected(f,{action:'message.send',echo:'wrong-source',params:p},'PEER_UNVERIFIED');
  assert.equal(submissions,0);
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:[inboundRecord({senderUin:'654321',msgId:'251'})]});
  await f.worker.request('onebot',{action:'message.send',echo:'rejected',params:p});
  const failed=f.frames.find(frame=>frame.event==='onebot'&&frame.data?.echo==='rejected');
  assert.equal(failed?.data.status,'failed');assert.equal(submissions,1);
});

test('QQ-built merged card uses correlated sendMsg and never retransmits via a second API', async () => {
  const f=fixture();await f.auth();
  f.msg.getMsgsByMsgId=peer=>({result:0,msgList:[{...inboundRecord({msgId:'251',senderUin:'654321'}),...peer}]});
  const card={elementType:10,elementId:'',arkElement:{bytesData:JSON.stringify({
    app:'com.tencent.multimsg',meta:{detail:{resid:'native-opaque-resource',uniseq:'native-record'}}})}};
  f.msg.buildMultiForwardMsg=({srcMsgIds,srcContact})=>{
    assert.deepEqual(srcMsgIds,['251']);assert.equal(srcContact.peerUid,'u_peer');
    return {result:0,rspInfo:{elements:[card]}};
  };
  f.msg.multiForwardMsgWithComment=()=>assert.fail('Never issue a second platform write');
  await f.worker.request('onebot',{action:'message.send',echo:'built',params:{peerId:'654321',parts:[{type:'forward',messageIds:['251']}]}});
  const call=f.calls.find(row=>row[0]==='send');
  assert.ok(call);assert.deepEqual(call[3],[card]);
  f.messages().onMsgInfoListUpdate([{...call[2],senderUid:'u_self',sendStatus:2,msgId:'952'}]);
  assert.equal(f.frames.find(x=>x.event==='onebot'&&x.data.echo==='built').data.data.message_id,'952');
});

test('untagged forward echoes bind to native source IDs and the exact self-authored pending destination', async () => {
  const f=fixture();await f.auth();
  f.msg.getMsgsByMsgId=peer=>({result:0,msgList:[{...inboundRecord({msgId:'251',senderUin:'654321'}),...peer}]});
  f.msg.forwardMsg=()=>({result:0,detailErr:new Map()});
  await f.worker.request('onebot',{action:'message.send',echo:'untagged',params:{peerId:'654321',parts:[{type:'forward_single',messageId:'251'}]}});
  const read=()=>f.frames.find(x=>x.event==='onebot'&&x.data.echo==='untagged')?.data;
  const row={senderUid:'u_self',chatType:1,peerUid:'u_peer',msgId:'800',msgTime:'1',sendStatus:1};
  const source={srcContact:{chatType:1,peerUid:'u_peer'},srcMsgIds:['251']};
  f.messages().onAddSendMsg({...row,auxiliaryElements:[{forwardMsgElement:{...source,srcMsgIds:['252']}}]});
  f.messages().onMsgInfoListUpdate([{...row,sendStatus:2}]);assert.equal(read(),undefined);
  f.messages().onAddSendMsg({...row,msgId:'801',auxiliaryElements:[{forwardMsgElement:source}]});
  f.messages().onMsgInfoListUpdate([{...row,msgId:'801',sendStatus:2,senderUid:'u_wrong'}]);assert.equal(read(),undefined);
  f.messages().onMsgInfoListUpdate([{...row,msgId:'801',sendStatus:2}]);assert.equal(read()?.data.message_id,'801');
});

test('an overlapping forward with the same native source cannot claim an untagged send', async () => {
  const f=fixture();await f.auth();
  let serial=990;
  f.msg.generateMsgUniqueId=()=>String(++serial);
  f.msg.getMsgsByMsgId=peer=>({result:0,msgList:[{...inboundRecord({msgId:'251',senderUin:'654321'}),...peer}]});
  f.msg.forwardMsg=()=>({result:0});
  for(const echo of ['first-forward','second-forward']) {
    await f.worker.request('onebot',{action:'message.send',echo,params:{peerId:'654321',parts:[{type:'forward_single',messageId:'251'}]}});
  }
  const row={senderUid:'u_self',chatType:1,peerUid:'u_peer',msgId:'788',sendStatus:1,
    auxiliaryElements:[{forwardMsgElement:{srcContact:{chatType:1,peerUid:'u_peer'},srcMsgIds:['251']}}]};
  f.messages().onAddSendMsg(row);
  f.messages().onMsgInfoListUpdate([{...row,sendStatus:2}]);
  assert.equal(f.frames.some(x=>x.event==='onebot'&&['first-forward','second-forward'].includes(x.data.echo)),false);
});

test('native history confirms a new untagged merged card only by the ordered originals', async()=>{
  const f=fixture();await f.auth();
  const originals=[41,42].map((seq,i)=>({...inboundRecord({msgId:String(201+i)}),msgSeq:String(seq),
    msgRandom:String(7000+i),msgTime:'1765000000',senderUin:'654321'}));
  const card=(seq)=>({chatType:1,peerUid:'u_peer',senderUid:'u_self',senderUin:'123456',
    msgId:String(800+seq),msgSeq:String(seq),sendStatus:2,elements:[{elementType:16,multiForwardMsgElement:{resId:'returned-card'}}]});
  let sent=false;
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:originals});
  f.msg.getAioFirstViewLatestMsgs=()=>({result:0,msgList:sent?[card(51),card(52),card(53)]:[card(51)]});
  f.msg.getMultiMsg=(_peer,id)=>({result:0,msgList:originals.map((r,i)=>({...r,msgId:'900'+i,
    msgRandom:id==='853'?r.msgRandom:'999999'}))});
  f.msg.multiForwardMsgWithComment=()=>{sent=true;return {result:0}};
  await f.worker.request('onebot',{action:'message.send',echo:'history-match',params:{peerId:'654321',parts:[{type:'forward',messageIds:['201','202']}]}});
  for(let i=0;i<50&&!f.frames.some(x=>x.event==='onebot'&&x.data.echo==='history-match');i++)await new Promise(resolve=>setTimeout(resolve,25));
  const result=f.frames.find(x=>x.event==='onebot'&&x.data.echo==='history-match');
  assert.equal(result?.data.data.message_id,'853');
});

test('history can bind the exact provider-issued merge resource without a callback or readable child IDs', async()=>{
  const f=fixture();await f.auth();
  const makeCard=resid=>({elementType:10,arkElement:{bytesData:JSON.stringify({app:'com.tencent.multimsg',meta:{detail:{resid}}})}});
  f.msg.getMsgsByMsgId=peer=>({result:0,msgList:[{...inboundRecord({msgId:'251',senderUin:'654321'}),...peer}]});
  f.msg.buildMultiForwardMsg=()=>({result:0,rspInfo:{elements:[makeCard('unique-native-resource')]}});
  let sent=false;
  f.msg.sendMsg=()=>{sent=true;return {result:0}};
  const record=(seq,resid)=>({senderUid:'u_self',peerUid:'u_peer',chatType:1,sendStatus:2,msgId:String(800+seq),msgSeq:String(seq),elements:[makeCard(resid)]});
  f.msg.getAioFirstViewLatestMsgs=()=>({result:0,msgList:sent?[record(41,'other-resource'),record(42,'unique-native-resource')]:[record(40,'old-resource')]});
  await f.worker.request('onebot',{action:'message.send',echo:'resource-poll',params:{peerId:'654321',parts:[{type:'forward',messageIds:['251']}]}});
  for(let i=0;i<50&&!f.frames.some(x=>x.event==='onebot'&&x.data.echo==='resource-poll');i++)await new Promise(resolve=>setTimeout(resolve,25));
  const result=f.frames.find(x=>x.event==='onebot'&&x.data.echo==='resource-poll');
  assert.equal(result?.data.data.message_id,'842');
});

test('QQ group history correlates only the complete original or reversed sequence, including signed numeric randoms', async()=>{
  const f=fixture();await f.auth();
  let groupListener;
  f.nativeSession.getGroupService=()=>({addKernelGroupListener:fn=>{groupListener=fn;},
    getGroupList:()=>queueMicrotask(()=>groupListener.onGroupListUpdate(0,[{groupCode:'77777'}]))});
  const sources=[41,42,43].map((seq,i)=>({chatType:2,peerUid:'77777',msgId:String(201+i),msgSeq:String(seq),
    msgRandom:String(-7000-i),msgTime:'1765000000',senderUid:'u_peer',senderUin:'654321',elements:[]}));
  const card=seq=>({chatType:2,peerUid:'77777',senderUid:'u_self',msgId:String(800+seq),msgSeq:String(seq),
    sendStatus:2,elements:[{elementType:16,multiForwardMsgElement:{resId:'real-resource'}}]});
  let sent=false;
  f.msg.getMsgsByMsgId=()=>({result:0,msgList:sources});
  f.msg.getAioFirstViewLatestMsgs=()=>({result:0,msgList:sent?[card(59),card(61),card(62),card(63)]:[card(59)]});
  f.msg.getMultiMsg=(_peer,id)=>{
    const order=id==='863'?[2,1,0]:id==='862'?[0,2,1]:[0,1];
    return {result:0,msgList:order.map(i=>({...sources[i],msgId:String(9990+i),
      msgRandom:Number(sources[i].msgRandom),peerUid:77777}))};
  };
  f.msg.multiForwardMsgWithComment=()=>{sent=true;return {result:0}};
  await f.worker.request('onebot',{action:'message.send',echo:'reverse-match',params:{peerId:'group:77777',parts:[{type:'forward',messageIds:['201','202','203']}]}});
  for(let i=0;i<50&&!f.frames.some(x=>x.event==='onebot'&&x.data.echo==='reverse-match');i++)await new Promise(resolve=>setTimeout(resolve,25));
  const result=f.frames.find(x=>x.event==='onebot'&&x.data.echo==='reverse-match');
  assert.equal(result?.data.data.message_id,'863');
});

test('overlapping downloads of one native element consume only their own files, in either completion order',async t=>{
  const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
  const dataRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'momo-scoped-download-')));
  t.after(()=>fs.rmSync(dataRoot,{recursive:true,force:true}));
  const f=fixture({dataRoot});await f.auth();
  const staged=[];
  f.msg.getMsgsByMsgId=async()=>({result:0,msgList:[inboundRecord({msgId:'435',
    elements:[{elementType:3,elementId:'23',fileElement:{fileName:'data.txt'}}]})]});
  f.msg.downloadRichMedia=args=>{staged.push(args);};
  const params={peerId:'654321',messageId:'435',elementId:'23'};
  const tasks=['one','two'].map(echo=>f.worker.request('onebot',{action:'media.fetch',echo,params}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(staged.length,2);
  const complete=(n)=>{const filePath=staged[n].filePath;
    fs.writeFileSync(filePath,'contents'+n,{mode:0o600});
    f.messages().onRichMediaDownloadComplete({msgId:'435',msgElementId:'23',fileErrCode:0,filePath});
  };
  complete(1);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.frames.filter(v=>v.data?.echo).map(e=>e.data.echo),['two']);
  complete(0);await Promise.all(tasks);
  for (const [index,tag] of ['one','two'].entries()) {
    const frame=f.frames.find(v=>v.data?.echo===tag);
    assert.equal(Buffer.from(frame.data.data.dataBase64,'base64').toString(),'contents'+index);
    assert.equal(fs.existsSync(staged[index].filePath),false);
  }
});

test('history verifies group authors before projecting a page, a quote or a record by ID', async t=>{
  const f = await mergedFixture(t);
  const rows = [
    {...f.envelope,msgId:'391',msgSeq:'1',senderUin:'0'},
    {...f.envelope,msgId:'392',msgSeq:'2',senderUid:'u_other',senderUin:'654321'},
    {...f.envelope,msgId:'393',msgSeq:'3',peerUin:'30004'},
    {...f.envelope,msgId:'394',msgSeq:'4',senderUid:'u_unmapped'},
    {...f.envelope,msgId:'395',msgSeq:'5',senderUid:'u_other',senderUin:'50005'},
    {...f.envelope,msgId:'396',msgSeq:'6',senderUid:'u_self',senderUin:'123456'},
    ...Array.from({length:40},(_,i)=>({...f.envelope,msgId:String(400+i),msgSeq:String(7+i)})),
  ];
  let lookups=0, remarks=0;
  f.uix.getUin = () => {
    lookups++;
    return {uinInfo:new Map([['u_peer','654321'],['u_other','50005']])};
  };
  f.buddy.getBuddyRemark = () => {remarks++; return new Map([['u_peer','Friend']]);};
  f.msg.getMsgsIncludeSelf = f.msg.getMsgsBySeqList = f.msg.getMsgsByMsgId = () => ({result:0,msgList:rows});
  const read = async (echo, args) => {
    const params = {peerId:'group:30003',scopePeerIds:['654321'],...args};
    await f.worker.request('onebot',{action:'history.list',params,echo});
    return f.frames.find(row=>row.data?.echo===echo).data.data.messages;
  };
  const page = await read('page',{limit:50});
  assert.deepEqual(page.map(r=>r.messageId),['391','396',...rows.slice(6).map(r=>r.msgId)]);
  assert.equal(page[0].remark,'Friend');
  assert.equal(lookups,1);
  assert.equal(remarks,1);
  assert.deepEqual(await read('by-sequence',{messageSequence:'2'}),[]);
  assert.deepEqual(await read('by-id',{messageId:'392'}),[]);
  assert.equal((await read('by-id-valid',{messageId:'391'}))[0].senderId,'654321');
  assert.equal(f.reads.length,0);
});
