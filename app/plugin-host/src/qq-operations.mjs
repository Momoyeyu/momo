// Closed QQ action contract. It carries bytes and IDs, never model paths/URLs.
export const QQ_MUTATIONS = new Set(['stickers.collect','send_private_msg','private.send','group.send','media.send','message.send','contacts.remark','friends.respond','groups.manage']);
export const QQ_OPERATIONS = Object.freeze({
 'stickers.preview':'media','stickers.list':'media','stickers.collect':'media','contacts.list':'contacts','contacts.get':'contacts','contacts.remark':'contacts','history.list':'history','private.send':'proactive','group.send':'groups','media.send':'media','message.send':'media','media.fetch':'media','media.incoming':'media','friends.listRequests':'friendRequests','friends.respond':'friendRequests','groups.list':'groups','groups.members':'groups','groups.manage':'groupManagement',
});
const id=value=>typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value);
export const qqGroup = value => typeof value==='string'&&/^group:[1-9]\d{0,19}$/.test(value)?value.slice(6):null;
const peer=value=>id(value)||!!qqGroup(value);
const str=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max&&!value.includes('\0');
const bad=()=>{throw Object.assign(new Error('Invalid QQ action'),{code:'INPUT',submitted:false});};
export function qqOperationParams(operation,input,{packed=false}={}){
 if(!input||typeof input!=='object'||Array.isArray(input))return bad();
 const accepted={
  get_login_info:[],'names.lookup':['peerIds'],send_private_msg:['user_id','message'],
  'stickers.preview':['stickerId','peerId'],'stickers.list':['limit','cursor','peerId'],'stickers.collect':['peerId','messageId','elementId','scopePeerIds'],
  'contacts.list':['limit','cursor','scopePeerIds'],'contacts.get':['peerId'],'contacts.remark':['peerId','remark'],'history.list':['peerId','forwardElementId','forwardOffset','forwardPath','scopePeerIds','limit','beforeMessageId','messageId','messageSequence','partOffset'],
  'private.send':['peerId','text'],'group.send':['peerId','text'],
  'media.send':['peerId','name','mime','dataBase64'],'message.send':['peerId','parts','scopePeerIds'],'media.fetch':['peerId','messageId','elementId','scopePeerIds','forwardElementId','forwardPath'],'media.incoming':['peerId','messageId','elementId','scopePeerIds'],
  'friends.listRequests':['limit','cursor','scopePeerIds'],'friends.respond':['peerId','requestId','approve','reason'],
  'groups.list':['limit','cursor','scopePeerIds'],'groups.members':['peerId','limit','cursor','memberId','scopePeerIds'],
  'groups.manage':['peerId','operation','name','memberId','durationSeconds','enabled'],
 }[operation];
 if(!accepted||Object.keys(input).some(key=>!accepted.includes(key)))return bad();
 const p={...input};
 if(operation==='names.lookup'&&(!Array.isArray(p.peerIds)||p.peerIds.length>100||p.peerIds.some(value=>!peer(value))))return bad();
 if(p.cursor!==undefined&&(typeof p.cursor!=='string'||!/^(0|[1-9][0-9]{0,4})$/.test(p.cursor)||Number(p.cursor)>10000))return bad();
 if(p.scopePeerIds!==undefined&&(!Array.isArray(p.scopePeerIds)||p.scopePeerIds.length>200||p.scopePeerIds.some(value=>operation==='groups.list'?!qqGroup(value):!id(value))))return bad();
 if(p.limit!==undefined&&(!Number.isSafeInteger(p.limit)||p.limit<1||p.limit>(['history.list','stickers.list'].includes(operation)?50:operation==='friends.listRequests'?100:200)))return bad();
 if(operation==='stickers.preview'&&(typeof p.stickerId!=='string'||!/^[0-9a-f]{64}$/.test(p.stickerId)))return bad();
 if(['stickers.preview','stickers.list'].includes(operation)&&p.peerId!==undefined&&!peer(p.peerId))return bad();
 if(['stickers.collect','history.list','media.send','message.send','media.fetch','media.incoming'].includes(operation)&&!peer(p.peerId))return bad();
 if(['group.send','groups.members','groups.manage'].includes(operation)&&!qqGroup(p.peerId))return bad();
 if(['contacts.get','contacts.remark','private.send'].includes(operation)&&!id(p.peerId))return bad();
 if(operation==='contacts.remark'&&(typeof p.remark!=='string'||p.remark.length>80||p.remark.includes('\0')))return bad();
 if(operation==='send_private_msg'&&(!id(p.user_id)||!str(p.message,32000)||!p.message.trim()))return bad();
 if(['private.send','group.send'].includes(operation)&&(!str(p.text,32000)||!p.text.trim()))return bad();
 if(p.partOffset!==undefined&&(!Number.isSafeInteger(p.partOffset)||p.partOffset<0||p.partOffset>2147483647||(p.messageId===undefined&&p.messageSequence===undefined)))return bad();
 if(operation==='history.list'&&p.messageSequence!==undefined&&(typeof p.messageSequence!=='string'||!/^[1-9][0-9]{0,24}$/.test(p.messageSequence)||p.messageId!==undefined||p.beforeMessageId!==undefined))return bad();
 if(operation==='history.list'&&p.messageId!==undefined&&(!str(p.messageId,160)||p.beforeMessageId!==undefined))return bad();
 if(p.forwardElementId!==undefined||p.forwardPath!==undefined||p.forwardOffset!==undefined){
  if(!str(p.messageId,25)||!/^[1-9]\d*$/.test(p.messageId)||!str(p.forwardElementId,160)||!/^[A-Za-z0-9_-]+$/.test(p.forwardElementId)||
     p.messageSequence!==undefined||p.beforeMessageId!==undefined||p.partOffset!==undefined)return bad();
  if(p.forwardOffset!==undefined&&(!Number.isInteger(p.forwardOffset)||p.forwardOffset<0||p.forwardOffset>=10000))return bad();
  if(p.forwardPath!==undefined||operation==='media.fetch'){
   if(!Array.isArray(p.forwardPath)||!p.forwardPath.length||p.forwardPath.length>(operation==='media.fetch'?4:3)||
      p.forwardPath.some(i=>!Number.isInteger(i)||i<0||i>=10000))return bad();
  }
 }
 if(operation==='groups.members'&&p.memberId!==undefined&&(!id(p.memberId)||p.cursor!==undefined))return bad();
 if(p.beforeMessageId!==undefined&&!str(p.beforeMessageId,200))return bad();
 if(operation==='message.send'){
  if(!Array.isArray(p.parts)||p.parts.length<1||p.parts.length>16)return bad();
  let imageBytes = 0;
  for(const part of p.parts){
   if(!part||typeof part!=='object'||Array.isArray(part))return bad();
   if(part.type==='text'&&Object.keys(part).length===2&&str(part.text,16000)&&part.text.trim())continue;
   if(part.type==='face'&&Object.keys(part).length===2&&Number.isInteger(part.faceId)&&part.faceId>=0&&part.faceId<=2047)continue;
   if(part.type==='forward_single'&&p.parts.length===1&&
      Object.keys(part).every(key=>['type','messageId','sourcePeerId'].includes(key))&&
      typeof part.messageId==='string'&&/^[1-9]\d{0,19}$/.test(part.messageId)&&
      (part.sourcePeerId===undefined||peer(part.sourcePeerId)))continue;
   if(part.type==='forward'&&p.parts.length===1&&Object.keys(part).length===2&&Array.isArray(part.messageIds)&&
      part.messageIds.length>=1&&part.messageIds.length<=20&&part.messageIds.every(value=>typeof value==='string'&&/^\d{1,20}$/.test(value))&&new Set(part.messageIds).size===part.messageIds.length)continue;
   if(part.type==='sticker'&&p.parts.length===1&&Object.keys(part).length===2&&typeof part.stickerId==='string'&&/^[0-9a-f]{64}$/.test(part.stickerId))continue;
   if(part.type==='mention'&&Object.keys(part).length===2&&qqGroup(p.peerId)&&id(part.qqId))continue;
   if(part.type==='quote'&&Object.keys(part).length===2&&/^[A-Za-z0-9_-]{1,160}$/.test(part.messageId??'')&&p.parts[0]===part&&p.parts.length>1)continue;
   if(part.type==='voice'&&p.parts.length===1&&str(part.dataBase64,12*1024*1024)&&
      /^[A-Za-z0-9+/]+={0,2}$/.test(part.dataBase64)&&
      (packed?Object.keys(part).length===3&&Number.isInteger(part.duration)&&part.duration>=1&&part.duration<=120:
        Object.keys(part).length===2))continue;
   if(part.type==='video'&&p.parts.length===1&&Object.keys(part).length===8&&part.mime==='video/mp4'&&
       Number.isSafeInteger(part.width)&&Number.isSafeInteger(part.height)&&Math.min(part.width,part.height)>0&&Math.max(part.width,part.height)<=8192&&
       Number.isFinite(part.duration)&&part.duration>0&&part.duration<=86400&&str(part.thumbBase64,768*1024)){
    qqOperationParams('media.send',{peerId:p.peerId,name:part.name,mime:part.mime,dataBase64:part.dataBase64});
    continue;
   }
   if(part.type==='attachment'&&Object.keys(part).length===4){
    qqOperationParams('media.send',{peerId:p.peerId,name:part.name,mime:part.mime,dataBase64:part.dataBase64});
    if(p.parts.length>1){
      imageBytes += Buffer.byteLength(part.dataBase64, 'base64');
      if (!part.mime.startsWith('image/') || imageBytes > 8*1024*1024) return bad();
    }
    continue;
   }
   return bad();
  }
 }
 if(operation==='media.send'&&(!str(p.name,160)||/[\\/\x00-\x1f]/.test(p.name)||!str(p.mime,100)||!str(p.dataBase64,12*1024*1024)||!/^[A-Za-z0-9+/]+={0,2}$/.test(p.dataBase64)))return bad();
 if(['stickers.collect','media.fetch','media.incoming'].includes(operation)&&(!str(p.messageId,200)||!str(p.elementId,200)))return bad();
 if(operation==='friends.respond'&&(!id(p.peerId)||!str(p.requestId,200)||typeof p.approve!=='boolean'||p.reason!==undefined&&!str(p.reason,256)))return bad();
 if(operation==='groups.manage'){
  if(p.operation==='setName'){if(!str(p.name,60)||!p.name.trim())return bad();}
  else if(p.operation==='muteAll'){if(typeof p.enabled!=='boolean')return bad();}
  else if(p.operation==='muteMember'){if(!id(p.memberId)||!Number.isInteger(p.durationSeconds)||p.durationSeconds<0||p.durationSeconds>2592000)return bad();}
  else if(p.operation==='kickMember'){if(!id(p.memberId))return bad();}
  else return bad();
 }
 return p;
}
