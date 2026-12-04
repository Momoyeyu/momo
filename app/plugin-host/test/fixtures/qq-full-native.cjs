// Test-only deterministic SDK boundary. The worker and IPC below are production code.
'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const {createNativeWorker}=require('../../src/qq-native-worker.cjs');
const dataRoot=process.argv[2];fs.mkdirSync(dataRoot,{recursive:true,mode:0o700});
const write=value=>process.stdout.write('MOMO_QQ_IPC '+JSON.stringify(value)+'\n');
const trace=(method,args={})=>fs.appendFileSync(path.join(dataRoot,'sdk-calls.ndjson'),JSON.stringify({method,...args})+'\n');
const ids=new Map([['u_self','10001'],['u_peer','20002'],['u_request','40004']]);
const friends=new Set(['u_peer']);let loginListener,msgListener,groupListener,buddyListener,unique=50000;
let requests=[{friendUid:'u_request',reqTime:'1700000000',isDecide:false,isInitiator:false,friendNick:'Fixture request',extWords:'Synthetic request'}];
const groups=[{groupCode:'30003',groupName:'Fixture group',memberCount:2,memberRole:4}];
let members=new Map([['u_self',{uid:'u_self',uin:'10001',nick:'momo',role:4}],['u_peer',{uid:'u_peer',uin:'20002',nick:'Fixture peer',role:2}]]);
const history=peer=>[{...peer,msgId:'90001',senderUid:'u_peer',senderUin:'20002',msgTime:'1700000000',elements:[{elementType:1,textElement:{content:'Synthetic history'}},{elementType:3,elementId:'70001',fileElement:{fileName:'fixture.txt',fileSize:'13'}},{elementType:2,elementId:'70002',picElement:{fileName:'fixture.png',fileSize:'70'}}]}];
const profile={getUidByUin:(_source,uins)=>new Map([...ids].filter(([,uin])=>uins.includes(uin)).map(([uid,uin])=>[uin,uid])),getUinByUid:uids=>new Map([...ids].filter(([uid])=>uids.includes(uid))),getCoreAndBaseInfo:(_source,uids)=>new Map(uids.map(uid=>[uid,{coreInfo:{uid,uin:ids.get(uid),nick:'Fixture '+uid,remark:''}}]))};
const remarks=new Map();
const buddy={getBuddyRemark:uids=>new Map(uids.filter(uid=>remarks.has(uid)).map(uid=>[uid,remarks.get(uid)])),setBuddyRemark:({uid,remark})=>{trace('setBuddyRemark');remarks.set(uid,remark);return {result:0};},isBuddy:uid=>friends.has(uid),addKernelBuddyListener:listener=>{buddyListener=listener;},getBuddyListV2:()=>{trace('getBuddyListV2');return {result:0,data:[{buddyUids:[...friends]}]};},getBuddyReq:()=>{trace('getBuddyReq');queueMicrotask(()=>buddyListener.onBuddyReqChange({buddyReqs:structuredClone(requests)}));},approvalFriendRequest:args=>{trace('approvalFriendRequest',{approve:args.accept});requests=requests.map(row=>({...row,isDecide:true,isAgreed:args.accept,reqType:args.accept?6:7}));if(args.accept)friends.add(args.friendUid);return Promise.resolve();}};
const group={addKernelGroupListener:listener=>{groupListener=listener;},getGroupList:()=>{trace('getGroupList');queueMicrotask(()=>groupListener.onGroupListUpdate(0,structuredClone(groups)));},getAllMemberList:()=>{trace('getAllMemberList');return{errCode:0,result:{infos:new Map(members)}};},modifyGroupName:(groupId,name)=>{trace('modifyGroupName',{groupId,name});groups[0].groupName=name;return{errCode:0};},setGroupShutUp:(groupId,enabled)=>{trace('setGroupShutUp',{groupId,enabled});return{errCode:0};},setMemberShutUp:(groupId,list)=>{trace('setMemberShutUp',{groupId,list});return{errCode:0};},kickMember:(groupId,uids)=>{trace('kickMember',{groupId,uids});for(const uid of uids)members.delete(uid);return Promise.resolve();}};
const msg={addKernelMsgListener:listener=>{msgListener=listener;},generateMsgUniqueId:()=>String(++unique),sendMsg:(_unused,peer,elements)=>{trace('sendMsg',{chatType:peer.chatType,peerUid:peer.peerUid,elementTypes:elements.map(item=>item.elementType)});queueMicrotask(()=>msgListener.onMsgInfoListUpdate([{...peer,senderUid:'u_self',sendStatus:2,msgId:'message-'+peer.guildId}]));return Promise.resolve({result:0});},getMsgsIncludeSelf:peer=>{trace('getMsgsIncludeSelf',{peerUid:peer.peerUid});return{result:0,msgList:history(peer)};},getMsgsByMsgId:peer=>{trace('getMsgsByMsgId',{peerUid:peer.peerUid});return{result:0,msgList:history(peer)};},downloadRichMedia:args=>{trace('downloadRichMedia',{elementId:args.elementId});fs.writeFileSync(args.filePath,args.elementId==='70002'?Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAE0lEQVR4nGP8z0AYMBGhZpgrAgAwUAEPZ+AT8AAAAABJRU5ErkJggg==','base64'):'fixture bytes',{mode:0o600});queueMicrotask(()=>msgListener.onRichMediaDownloadComplete({msgId:args.msgId,msgElementId:args.elementId,fileErrCode:0,filePath:args.filePath}));return Promise.resolve();}};
const session={init:(_config,depends,_dispatcher,listener)=>{queueMicrotask(()=>{listener.onOpentelemetryInit({is_init:true});depends.onMSFStatusChange(2,1);});},getUixConvertService:()=>({getUin:uids=>({uinInfo:new Map([...ids].filter(([uid])=>uids.includes(uid)))})}),getProfileService:()=>profile,getBuddyService:()=>buddy,getGroupService:()=>group,getMsgService:()=>msg,getMSFService:()=>({getServerTime:()=>String(Date.now())})};
const loginMode = process.env.QQ_FIXTURE_LOGIN || 'interactive';
const authenticate = () => loginListener.onQRCodeLoginSucceed({uin:'10001', uid:'u_self'});
const login = {
  initConfig: () => {},
  addKernelLoginListener: listener => { loginListener = listener; },
  connect: () => {
    queueMicrotask(() => loginListener.onLoginConnected());
    if (loginMode === 'interactive') setTimeout(authenticate,5);
    return true;
  },
  getLoginList: async () => ({
    LocalLoginInfoList: loginMode === 'cached' ? [{uin:'10001', uid:'u_self', isQuickLogin:true}] : [],
  }),
  quickLoginWithUin: async uin => {
    if (loginMode !== 'cached' || uin !== '10001') return {result:'1'};
    trace('quickLoginWithUin');
    queueMicrotask(authenticate);
    return {result:'0'};
  },
  getQRCodePicture: () => {
    if (loginMode === 'qr_required') queueMicrotask(() => loginListener.onQRCodeGetPicture({
      pngBase64QrcodeData: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    }));
    return true;
  },
  abortPolling: () => {},
  cancel: () => {},
  getMachineGuid: () => '0123456789abcdef0123456789abcdef',
};
const api={NodeIO3MiscService:{get:()=>({addO3MiscListener:()=>{}})},NodeIQQNTWrapperEngine:{get:()=>({initWithDeskTopConfig:()=>{}})},NodeIKernelLoginService:{get:()=>login},NodeIQQNTStartupSessionWrapper:{create:()=>({start:()=>{}})},NodeIQQNTWrapperSession:{getNTWrapperSession:()=>session}};
const worker=createNativeWorker({api,dataRoot,send:write});
// Deliver a synthetic SDK callback in cross-process ingress tests. The file is
// atomically published inside the fixture's temporary directory after login.
if (process.env.QQ_FIXTURE_INCOMING === '1') {
  friends.add('u_request');
  const incoming = path.join(dataRoot, 'incoming-message.json');
  fs.watchFile(incoming, {persistent:false, interval:20}, stat => {
    if (!stat.isFile() || !msgListener) return;
    const record = JSON.parse(fs.readFileSync(incoming, 'utf8'));
    fs.unlinkSync(incoming);
    msgListener.onRecvMsg([record]);
  });
}
const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line',line=>{let request;try{request=JSON.parse(line);}catch{return;}void worker.request(request.method,request.params).then(result=>{write({id:request.id,result});if(request.method==='stop'){input.close();process.stdin.destroy();}},error=>write({id:request.id,error:{code:error.code||'RUNTIME_FAILED'}}));});
