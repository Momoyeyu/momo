// Test-only deterministic SDK boundary. The worker and IPC below are production code.
'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const signedRoot = process.env.QQ_FIXTURE_SIGNED_ROOT;
const {createNativeWorker} = require(signedRoot ? path.resolve(signedRoot, 'src/qq-native-worker.cjs') : '@momoyeyu/qq-fixture/worker');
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
const animatedSticker = Buffer.from('R0lGODlhAgACAIEAAJlVAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQADAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBDAABACwAAAAAAgACAIEiAIgAAAAAAAAAAAAIBgABCAQQEAA7', 'base64');
const stickerRecord = peer => ({...peer, msgId:'90011', senderUid:'u_peer', senderUin:'20002', elements:[
  {elementType:2, elementId:'71001', picElement:{fileName:'fixture-sticker.gif',fileSize:String(animatedSticker.length),picSubType:1}}
]});
const {createHash} = require('node:crypto');
const loopback = new Map();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAE0lEQVR4nGP8z0AYMBGhZpgrAgAwUAEPZ+AT8AAAAABJRU5ErkJggg==','base64');
const forwarded = require('./qq-forward-records.cjs');
const received = new Map();
const msg = {
  addKernelMsgListener(listener) {msgListener=listener;},
  generateMsgUniqueId() {return String(++unique);},
  sendMsg(_unused, peer, elements) {
    const payloadHashes=[], stickerHashes=[];
    for (const element of elements) {
      const file=element.picElement?.sourcePath ?? element.fileElement?.filePath ?? element.pttElement?.filePath ?? element.videoElement?.filePath;
      if (!file) continue;
      const bytes=fs.readFileSync(file);
      payloadHashes.push(createHash('sha256').update(bytes).digest('hex'));
      if (element.picElement?.picSubType === 1) stickerHashes.push(createHash('md5').update(bytes).digest('hex'));
      if (process.env.QQ_FIXTURE_MEDIA_LOOPBACK === '1') {
        // Re-inject only bytes actually submitted by the signed worker. Source files
        // may disappear after send confirmation; QQ normally owns its own copy.
        const inbound=structuredClone(element); inbound.elementId='72001';
        if (inbound.picElement) delete inbound.picElement.sourcePath;
        if (inbound.fileElement) delete inbound.fileElement.filePath;
        if (inbound.videoElement) { delete inbound.videoElement.filePath; delete inbound.videoElement.thumbPath; }
        if (inbound.pttElement) delete inbound.pttElement.filePath;
        loopback.set(peer.peerUid, {bytes,element:inbound});
      }
    }
    trace('sendMsg',{chatType:peer.chatType,peerUid:peer.peerUid,elementTypes:elements.map(item=>item.elementType),stickerHashes,payloadHashes});
    queueMicrotask(()=>msgListener.onMsgInfoListUpdate([{...peer,senderUid:'u_self',sendStatus:2,msgId:'message-'+peer.guildId}]));
    return Promise.resolve({result:0});
  },
  getMsgsBySeqList(peer, seqs) {
    trace('getMsgsBySeqList',{peerUid:peer.peerUid});
    const original={...peer,msgId:'90042',msgSeq:'42',senderUid:'u_peer',senderUin:'20002',
      elements:[{elementType:1,textElement:{content:'Original by the quoted contact'}}]};
    return {result:0,msgList:seqs.includes('42')?[{...original,msgSeq:'40'},original]:[]};
  },
  getMsgsIncludeSelf(peer) {trace('getMsgsIncludeSelf',{peerUid:peer.peerUid});return {result:0,msgList:history(peer)};},
  forwardMsg(ids,src,dests) {
    const [dst]=dests;
    const original=this.getMsgsByMsgId(src,ids).msgList.find(row=>ids.includes(row.msgId));
    trace('forwardMsg',{ids,source:src.peerUid,target:dst.peerUid,types:original?.elements.map(element=>element.elementType)});
    if (!original) return {result:1};
    queueMicrotask(()=>msgListener.onMsgInfoListUpdate([{...dst,senderUid:'u_self',sendStatus:2,msgId:'90299'}]));
    return {result:0,detailErr:new Map()};
  },
  multiForwardMsgWithComment(rows,src,dst) {
    trace('multiForwardMsgWithComment',{ids:rows.map(row=>row.msgId),samePeer:src.peerUid===dst.peerUid});
    queueMicrotask(()=>msgListener.onMsgInfoListUpdate([{...dst,senderUid:'u_self',sendStatus:2,msgId:'90199'}]));
    return {result:0};
  },
  getMultiMsg(peer,root,parent) {
    trace('getMultiMsg',{same:root===parent});
    if(root===forwarded.root) return forwarded.records(peer,root,parent,loopback.get(peer.peerUid)?.element);
    if(root!=='90097'||parent!==root)return {result:1};
    return {result:0,msgList:[{sendMemberName:'Excerpt',elements:[{elementType:1,textElement:{content:'Quoted fixture'}}]}]};
  },
  getMsgsByMsgId(peer, ids) {
    trace('getMsgsByMsgId',{peerUid:peer.peerUid});
    if(ids.includes(forwarded.root)) {
      const envelope=received.get(peer.chatType+':'+peer.peerUid);
      return {result:0,msgList:envelope?[structuredClone(envelope)]:[]};
    }
    let records=history(peer);
    if (ids.includes('90098')) records=[{...peer,msgId:'90098',senderUid:'u_outside',senderUin:'40004',elements:[{elementType:10,arkElement:{}}]}];
    if (ids.includes('90097')) records=[...records,{...peer,msgId:'90097',senderUid:'u_peer',senderUin:'20002',
      elements:[{elementType:16,elementId:'72097',multiForwardMsgElement:{resId:'fixture-forward'}}]}].filter(row=>ids.includes(row.msgId));
    if (ids.includes('90011')) records=[stickerRecord(peer)];
    if (ids.includes('90031')) records=[{...peer, msgId:'90031', senderUid:'u_peer', senderUin:'20002',
      elements:Array.from({length:260}, (_, i)=>({elementType:777,elementId:String(81000+i)}))}];
    if (ids.includes('90021')) {
      const echo=loopback.get(peer.peerUid);
      records=echo ? [{...peer,msgId:'90021',senderUid:'u_peer',senderUin:'20002',elements:[echo.element]}] : [];
    }
    if (ids.includes('90022')) {
      // Model the native download of an MP4 encoded as a video element.
      const media=loopback.get(peer.peerUid);
      if (media?.bytes.toString('ascii',4,8) !== 'ftyp') throw Error('Missing fixture video bytes');
      const videoElement={fileName:'clip.mp4',fileSize:String(media.bytes.length)};
      records=[{...peer,msgId:'90022',senderUid:'u_peer',senderUin:'20002',elements:[{elementType:5,elementId:'72001',videoElement}]}];
    }
    return {result:0,msgList:records};
  },
  downloadRichMedia(args) {
    trace('downloadRichMedia',{elementId:args.elementId, messageId:args.msgId});
    let data=Buffer.from('fixture bytes');
    if (args.elementId==='70002') data=png;
    if (args.elementId==='71001') data=animatedSticker;
    if (args.elementId==='72001') data=loopback.get(args.peerUid).bytes;
    fs.writeFileSync(args.filePath,data,{mode:0o600});
    queueMicrotask(()=>msgListener.onRichMediaDownloadComplete({msgId:args.msgId,msgElementId:args.elementId,fileErrCode:0,filePath:args.filePath}));
    return Promise.resolve();
  },
};
// Deterministic stand-in for QQ's favorite index. Its files live only in this
// isolated SDK profile; the production worker still performs all lookups and sends.
const favorites = new Map();
msg.fetchFavEmojiList = (_start, count) => {
  trace('fetchFavEmojiList');
  return {result:0, emojiInfoList:[...favorites.values()].slice(0, count)};
};
msg.addFavEmoji = params => {
  const bytes = fs.readFileSync(params.emojiPath);
  const md5 = require('node:crypto').createHash('md5').update(bytes).digest('hex');
  if (params.md5.toLowerCase() !== md5 || Number(params.fileSize) !== bytes.length) return {result:1};
  const directory = path.join(dataRoot, 'fixture-favorites');
  fs.mkdirSync(directory, {recursive:true, mode:0o700});
  const emoOriginalPath = path.join(directory, md5+path.extname(params.fileName));
  fs.writeFileSync(emoOriginalPath, bytes, {mode:0o600});
  favorites.set(md5, {md5, emoOriginalPath, desc:'Synthetic sticker', resId:md5});
  trace('addFavEmoji', {md5});
  return {result:0};
};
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
  if(process.env.QQ_FIXTURE_UNMAPPED_FRIEND === '1')friends.add('u_unmapped');
  const incoming = path.join(dataRoot, 'incoming-message.json');
  fs.watchFile(incoming, {persistent:false, interval:20}, stat => {
    if (!stat.isFile() || !msgListener) return;
    const record = JSON.parse(fs.readFileSync(incoming, 'utf8'));
    fs.unlinkSync(incoming);
    const batch=Array.isArray(record) ? record : [record];
    for(const row of batch)if(row.msgId===forwarded.root)received.set(row.chatType+':'+row.peerUid, row);
    msgListener.onRecvMsg(batch);
  });
}
const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line',line=>{let request;try{request=JSON.parse(line);}catch{return;}void worker.request(request.method,request.params).then(result=>{write({id:request.id,result});if(request.method==='stop'){input.close();process.stdin.destroy();}},error=>write({id:request.id,error:{code:error.code||'RUNTIME_FAILED'}}));});
