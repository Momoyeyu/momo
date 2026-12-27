// Original, narrow QQ native client. No NapCat bootstrap, bypasses or signer.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { syncBuiltinESMExports } = require('node:module');
const PIN = Object.freeze({ fullVersion: '6.9.95-48517', appid: '537352498', qua: 'V1_MAC_NQ_6.9.95_48517_GW_B' });
const isId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const isUid = value => typeof value === 'string' && /^u_[A-Za-z0-9_-]{1,128}$/.test(value);
const issue = code => Object.assign(new Error(code), { code });
const safeAttempt = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(value);

// Only derive public artwork addresses from identifiers on the verified native
// element. A message-supplied URL or filename is never a fetch destination.
async function stickerBytes(element, emojiDir, maxBytes, imageMime, artCache, allowPreview) {
  let urls;
  if(element.elementType===11){
    const rawId=element.marketFaceElement?.emojiId;
    const id=typeof rawId==='string' ? rawId.toLowerCase() : null;
    if(typeof id!=='string'||!/^[a-f0-9]{32}$/i.test(id))throw issue('INPUT');
    const base=`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0,2)}/${id}/`;
    urls=[base+'raw300.gif', ...(allowPreview ? [base+'300x300.png'] : [])];
  }else if(element.elementType===15){
    const id=element.giphyElement?.id;
    if(typeof id!=='string'||!/^[a-zA-Z0-9]{1,80}$/.test(id))throw issue('INPUT');
    urls=[`https://media.giphy.com/media/${id}/giphy.gif`];
  }else{
    const id=String(element.faceElement?.faceIndex??element.faceBubbleElement?.yellowFaceInfo?.index);
    if(!/^\d{1,4}$/.test(id))throw issue('INPUT');
    if(emojiDir){
      const local=path.join(emojiDir,id+'.png');
      try{const bytes=fs.readFileSync(local);if(bytes.length<=maxBytes&&imageMime(bytes))return bytes;}catch(error){if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;}
    }
    // Numeric artwork IDs from QQ's default_config.json (legacy ordering differs).
    const legacy={0:114,14:100,41:193,42:190,43:192,46:162,49:178,53:168,56:171,59:174,74:176,76:179,77:180,78:181,79:182,85:191,86:194,89:156,96:117,97:140,98:141,99:142,100:143,101:144,102:145,103:146,104:147,105:148,106:149,107:150,108:151,109:152,110:153,111:154,112:155,114:158,116:165,118:183,119:184,120:185,121:186,123:188,124:189,125:195,129:199,137:121002,144:121009,146:121011,147:121012,169:121034,171:241,172:242,173:243,174:244,175:245,176:246,177:247,178:248,179:249,181:251,182:252,183:253,185:255,187:257,201:271,212:282};
    const code=legacy[id]??(Number(id)<100?100+Number(id):10000+Number(id));
    urls=[`https://qzonestyle.gtimg.cn/qzone/em/e${code}.gif`,`https://koishi.js.org/QFace/gif/s${id}.gif`,`https://koishi.js.org/QFace/static/s${id}.png`];
  }
  const deadline=Date.now()+8000;
  for (const url of urls) {
    const cached=artCache.get(url);
    if (cached && cached.length<=maxBytes) return cached;
    const remaining=deadline-Date.now();
    if (remaining<=0) break;
    const signal=AbortSignal.timeout(Math.min(remaining,urls.length>1?4000:8000));
    try {
      const res=await fetch(url,{redirect:'error',signal});
      if (!res.ok) {await res.body?.cancel();continue;}
      const chunks=[];let total=0;
      for await (const chunk of res.body) {
        total+=chunk.length;
        if (total>maxBytes) throw issue('INPUT');
        chunks.push(chunk);
      }
      const bytes=Buffer.concat(chunks);
      if (!imageMime(bytes)) continue;
      // Small bounded cache of public artwork within this worker's account session.
      if (bytes.length<=1024*1024) {
        if (artCache.size>=16) artCache.delete(artCache.keys().next().value);
        artCache.set(url,bytes);
      }
      return bytes;
    } catch (error) {
      if (error?.code==='INPUT' && !allowPreview) throw error;
      // Continue to the official static rendition when vision can use a preview.
    }
  }
  throw issue('PROVIDER_REJECTED');
}

function createNativeWorker({ api, dataRoot, send, emojiDir, now = Date.now, onIdentity = () => {} }) {
  const startedAt=now();
  let attemptId = null, expectedSelfId = null, active = false, prepared = false, sessionReady = false, startupComplete = false;
  let nativeDisconnected = false, everMsfConnected = false;
  let misc, engine, login, startup, session, self, connected = false, connectResolve;
  let connectPromise, stopped = false, identityCheck = null;
  let restoredProfile;
  let restoreSession = true, transportReady = false, restoring = false, qrRequested = false;
  const submittedSends = new Set(), outgoing = new Map(), operationStates = new Map();
  const downloadPrefix = path.join(dataRoot,'downloads','momo-media-'+require('node:crypto').randomUUID()+'-');
  const activeDownloads = new Set();
  const artCache = new Map();
  // Keep callbacks alive for this worker, including unused native SDK slots.
  // No payload from an unused callback is logged or interpreted as success.
  const listeners = new Set();
  const retainListener = callbacks => {
    const listener = new Proxy(callbacks, { get: (target, key) => Reflect.get(target, key) ?? notify });
    listeners.add(listener);
    return listener;
  };
  const emit = (event, data) => send({ event, data: { attemptId, ...data } });
  const state = (status, code) => { if (active) emit('state', { status, ...(code ? { code } : {}) }); };
  const bound = callback => (...args) => { if (active && !stopped) return callback(...args); };
  const notify = () => {};
  // Original, finite milestones only. Never include a native callback payload,
  // account identifier, QR code, path, ticket or arbitrary error message.
  const diagnostic = (phase, code) => { try { send({event:'diagnostic',data:{attemptId,phase,elapsedMs:Math.min(86400000,Math.max(0,now()-startedAt)),...(Number.isSafeInteger(code)?{code}:{})}}); } catch {} };
  const requireAttempt = value => { if (!active || stopped || value !== attemptId) throw issue('ATTEMPT_CANCELLED'); };
  const wire = data => send({ event: 'onebot', data });
  const isFriend = uid => { try { return session.getBuddyService().isBuddy(uid) === true; } catch { return false; } };
  const reply = (echo, result, failed = false) => wire({ echo, status: failed ? 'failed' : 'ok', retcode: failed ? 1 : 0, data: result });
  const fail = code => { state('error', code); active = false; connected = false; if (connectResolve) { connectResolve({ attemptId }); connectResolve = null; } };

  // A card identifies a record *inside* a QQ conversation. Its URL, title
  // and quoted accounts are never valid arguments to a native operation.
  function xmlRecordHeader(xml) {
    if (typeof xml !== 'string' || xml.length > 65536) return;
    // Scan complete attribute values so text inside another attribute
    // cannot supply a service number or a resource reference.
    const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<msg(?=\s)/i.exec(xml);
    if (!root) return;
    const attrs = Object.create(null);
    const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
    const end = /\s*\/?>/y;
    let offset = root[0].length;
    while (offset <= 4096) {
      end.lastIndex = offset;
      if (end.test(xml)) return attrs;
      attr.lastIndex = offset;
      const match = attr.exec(xml);
      if (!match) return;
      const key = match[1].toLowerCase();
      if (Object.hasOwn(attrs, key)) return;
      attrs[key] = match[2] ?? match[3];
      offset = attr.lastIndex;
    }
  }

  function mergedCard(item, card) {
    const type = item?.elementType;
    let candidates;
    if (type === 10 && card?.app === 'com.tencent.multimsg') {
      // Both sections can coexist, and QQ may leave the first one empty.
      const {detail, detail_1:alternate} = card.meta ?? {};
      candidates = [detail?.resid, detail?.resId, alternate?.resid, alternate?.resId];
    } else if (type === 16 || type === 13) {
      const data = type === 16 ? item.multiForwardMsgElement : item.structLongMsgElement;
      const xml = data?.xmlContent;
      // Only read attributes on the root. A normal long message, a link
      // or literal XML typed by a player is not a merged chat record.
      const attrs = xmlRecordHeader(xml);
      if (type === 13 && attrs?.serviceid !== '35') return;
      candidates = [data?.resId, data?.resid, attrs?.m_resid];
    } else return;
    const keys = new Set(candidates.filter(value =>
      typeof value === 'string' && value && value.length <= 2048 && !/[\s\x00-\x1f]/.test(value)));
    if (keys.size > 1) return {id:'', handle:'', key:'', ambiguous:true};
    const [key = ''] = keys;
    if (type === 13 && !key) return;
    // Some QQNT callbacks have a resource but no element ID. Recompute
    // its handle on the exact message at read time, even if QQ added an ID.
    const handle = key ? 'merge_' + require('node:crypto').createHash('sha256').update(key).digest('hex') : '';
    const id = typeof item.elementId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(item.elementId) && item.elementId !== '0'
      ? item.elementId : handle;
    return {id, handle, key};
  }
  function forwardResource(elements) {
    for (const item of elements ?? []) {
      const ref = mergedCard(item, item?.elementType === 10 ? arkContent(item.arkElement) : null);
      if (ref?.key) return ref.key;
    }
    return '';
  }
  function forwardOrigin(record) {
    // QQ assigns a new local msgId to a message inside a merge. Its server sequence,
    // random, time, author and source conversation survive the merge.
    if (!record || !isUid(record.senderUid) || ![1,2].includes(record.chatType)) return null;
    const decimal=value=>Number.isSafeInteger(value)?String(value):typeof value==='string'?value:'';
    const seq=decimal(record.msgSeq), time=decimal(record.msgTime), random=decimal(record.msgRandom);
    const peer=record.chatType===2 ? decimal(record.peerUid) : record.peerUid;
    if(!messageNumber(seq) || !messageNumber(time) || !/^-?[1-9]\d{0,24}$/.test(random) ||
        !(record.chatType===1 ? isUid(peer) : isId(peer)))return null;
    return JSON.stringify([record.chatType,peer,record.senderUid,seq,random,time]);
  }
  async function recentForwardRecords(peer) {
    const service=session.getMsgService(),target=peerArgument(peer);
    const page=typeof service.getAioFirstViewLatestMsgs==='function'
      ? await service.getAioFirstViewLatestMsgs(target,30)
      : await service.getMsgsIncludeSelf(target,'0',30,false);
    if(page?.result!==0 || !Array.isArray(page.msgList) || page.msgList.length>1000) return null;
    return page.msgList.filter(row=>row?.peerUid===peer.peerUid && row.chatType===peer.chatType);
  }
  function verifyMergedReceipt(key, pending) {
    const proof=pending.forward,peer={peerUid:pending.peerUid,chatType:pending.chatType};
    if((!proof?.resource && !proof?.anchors) || proof.floor===null)return;
    const current=()=>active && connected && !stopped && outgoing.get(key)===pending && !pending.done && now()<proof.expires;
    const exclusive=()=>!proof.ambiguous;
    const run=async()=>{
      const rows=await recentForwardRecords(peer);
      if(!current() || !exclusive() || !rows)return;
      const matches=[];
      for(const r of rows){
        if(r.senderUid!==self?.uid || r.sendStatus!==2 || !messageNumber(r.msgId) ||
            !messageNumber(r.msgSeq) || BigInt(r.msgSeq)<=proof.floor)continue;
        const resource=forwardResource(r.elements);
        if(!resource)continue;
        if(resource===proof.resource){matches.push(r);continue;}
        if(!proof.anchors || typeof session.getMsgService().getMultiMsg!=='function')continue;
        let children;
        try {children=await session.getMsgService().getMultiMsg(peerArgument(peer),r.msgId,r.msgId);}
        catch {continue;}
        if(!current() || !exclusive())return;
        if(children?.result!==0 || !Array.isArray(children.msgList) || children.msgList.length!==proof.ids.length)continue;
        const origins=JSON.stringify(children.msgList.map(forwardOrigin));
        if(origins===proof.anchors || origins===proof.reversed)matches.push(r);
      }
      if(matches.length===1 && current() && exclusive()) {
        proof.bound=matches[0].msgId;
        diagnostic('forward_verified');
        messageStatus(matches);
      }
    };
    const delays=[100,250,500,900,1500,2500,4000,6000,8000];
    const schedule=index=>{
      if(index>=delays.length || !current())return;
      const tick=setTimeout(async()=>{
        try {if(current() && exclusive())await run();} catch { /* A read failure is not a send receipt. */ }
        schedule(index+1);
      },delays[index]);
      tick.unref?.();
    };
    schedule(0);
  }
  function untaggedForward(record, added) {
    const id=messageNumber(record.msgId);
    if (!id || record.senderUid!==self?.uid || ![1,2].includes(record.chatType)) return null;
    const candidates=[];
    for (const [key,pending] of outgoing) {
      const f=pending.forward;
      if (!f || pending.done || f.expires<=now() || pending.chatType!==record.chatType || pending.peerUid!==record.peerUid) continue;
      if (f.bound===id) { candidates.push([key,f]); continue; }
      // onAddSendMsg is a new local outbound record. Updates may also describe old history.
      // Only let an update establish a new link when the sequence is past the pre-send snapshot.
      if (f.ambiguous || f.bound || (!added && (f.floor==null || !messageNumber(record.msgSeq) || BigInt(record.msgSeq)<=f.floor))) continue;
      const fields=[...(record.auxiliaryElements??[]),...(record.elements??[])];
      const sourceMatch=fields.some(element=>{
        const src=element?.forwardMsgElement;
        return src?.srcContact?.chatType===f.source.chatType && src.srcContact.peerUid===f.source.peerUid &&
          Array.isArray(src.srcMsgIds) && src.srcMsgIds.length===f.ids.length && f.ids.every((v,i)=>src.srcMsgIds[i]===v);
      });
      if((added && sourceMatch) || (f.resource && forwardResource(record.elements)===f.resource)) candidates.push([key,f]);
    }
    if(candidates.length!==1)return null;
    const [key,f]=candidates[0];f.bound=id;return key;
  }
  function messageStatus(records, added=false) {
    diagnostic('outbound_update', Array.isArray(records) ? records.length : -1);
    if (!Array.isArray(records)) return;
    const outcomes = new Map();
    const data = (record, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (descriptor && !('value' in descriptor)) throw issue('INPUT');
      return descriptor?.value;
    };
    for (let index = 0; index < records.length; index++) {
      try {
        const record = records[index];
        if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
        const tag=data(record,'guildId');
        const key=outgoing.has(tag)?tag:untaggedForward(record,added);
        const pending=outgoing.get(key);
        if (!pending || pending.done || data(record, 'senderUid') !== self?.uid || data(record, 'peerUid') !== pending.peerUid) continue;
        const chatType = data(record, 'chatType'), status = data(record, 'sendStatus');
        if (chatType !== undefined && chatType !== (pending.chatType??1)) continue;
        if (status === 2) {
          const messageId = data(record, 'msgId');
          if (typeof messageId !== 'string' || !messageId || messageId.length > 200) continue;
          if (!outcomes.get(key)?.messageId) outcomes.set(key, { pending, messageId, sequence: messageNumber(data(record, 'msgSeq')) });
        } else if (status === 0 && !outcomes.has(key)) outcomes.set(key, { pending });
      } catch { /* Malformed native rows cannot settle an admitted operation. */ }
    }
    // Inspect the whole batch before settling: a genuine matched success wins
    // over failure rows, and its first valid receipt retains the command echo.
    for (const [key, outcome] of outcomes) {
      const { pending, messageId, sequence } = outcome;
      if (outgoing.get(key) !== pending || pending.done) continue;
      pending.done = true; outgoing.delete(key);
      if(pending.stagedFile)try{cleanupStaged(pending.stagedFile);}catch{}
      reply(pending.echo, messageId ? { message_id: messageId, ...(sequence && pending.chatType === 2 ? { message_seq: sequence } : {}) } : {}, !messageId);
    }
  }
  const inboundQueue = [];
  let inboundRunning = false;
  const missingUin = value => value === undefined || (typeof value === 'string' && (value === '' || /^0+$/.test(value)));
  const incomingCurrent = value => active && connected && !stopped && !nativeDisconnected && attemptId === value.attemptId && self === value.self;
  const messageNumber = value => typeof value === 'string' && /^[1-9][0-9]{0,24}$/.test(value) ? value : undefined;
  function messageDetails(record) {
    const elements = Array.isArray(record.elements) ? record.elements.slice(0, 256) : [];
    const quote = elements.find(item => item?.elementType === 7)?.replyElement;
    return {
      nickname: trimText(record.sendNickName, 160),
      remark: isFriend(record.senderUid) ? trimText(record.sendRemarkName, 160) || undefined : undefined,
      ...(record.chatType === 2 ? { groupCard: trimText(record.sendMemberName, 160), groupName: trimText(record.peerName, 160) } : {}),
      messageSequence: messageNumber(record.msgSeq),
      replyMessageId: messageNumber(quote?.replayMsgId) ?? messageNumber(quote?.sourceMsgIdInRecords),
      quotedSequence: messageNumber(quote?.replayMsgSeq),
      quotedUid: isUid(quote?.senderUidStr) ? quote.senderUidStr : undefined,
      quotedSenderId: !isUid(quote?.senderUidStr) && isId(quote?.senderUid) ? quote.senderUid : undefined,
      replySequence: record.chatType === 2 && quote?.senderUidStr === self.uid ? messageNumber(quote.replayMsgSeq) : undefined,
      mentionedSelf: record.chatType === 2 && elements.some(item => {
        const mention = item?.textElement;
        return item?.elementType === 1 && [2,4].includes(mention?.atType) &&
          (mention.atNtUid === self.uid || (!isUid(mention.atNtUid) && mention.atUid === self.uin));
      }),
    };
  }
  function canCheckFriend(uid) {
    return isFriend(uid) || typeof session.getBuddyService().getBuddyListV2 === 'function';
  }
  async function currentFriend(uid, uin, checkCurrent) {
    if (isFriend(uid)) return true;
    const buddy = session.getBuddyService();
    if (!isUid(uid) || !isId(uin) || typeof buddy.getBuddyListV2 !== 'function') return false;
    let result;
    try { result = sdkResult(await buddy.getBuddyListV2('0', true, 0)); } catch { return false; }
    checkCurrent?.();
    if (!Array.isArray(result.data) || result.data.length > 1000 ||
        !result.data.some(group => Array.isArray(group?.buddyUids) && group.buddyUids.includes(uid))) return false;
    let converted;
    try { converted = await session.getUixConvertService().getUin([uid]); } catch { return false; }
    checkCurrent?.();
    return converted?.uinInfo instanceof Map && converted.uinInfo.get(uid) === uin;
  }

  // A callback may contain hundreds of messages for unrelated conversations.
  // Keep only normalized snapshots, never QQNT objects or promises per message.
  // The durable inbox deduplicates redelivery beyond the hot ID window.
  const RECEIPT_WINDOW = 10000;
  const MAX_QUEUED_MESSAGES = 512;
  const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
  const MAX_LOOKUP = 128;
  const recentInbound = new Set();
  const queuedInbound = new Set();
  let inboundBytes = 0;

  function snapshotIncoming(record) {
    if (!record || ![1,2].includes(record.chatType)) return;
    const {chatType, peerUid:uid, senderUid, senderUin, msgId, elements} = record;
    const group = chatType === 2;
    const peerUin = group ? uid : record.peerUin;
    if (!isUid(senderUid) || senderUid === self.uid || senderUin === self.uin) return;
    if (!isId(senderUin) && !missingUin(senderUin)) return;
    if (group) {
      if (!isId(uid) || (!missingUin(record.peerUin) && record.peerUin !== uid)) return;
    } else {
      if (uid !== senderUid || !canCheckFriend(uid) || (!isId(peerUin) && !missingUin(peerUin))) return;
      if (isId(peerUin) && isId(senderUin) && peerUin !== senderUin) return;
    }
    if (typeof msgId !== 'string' || !msgId || msgId.length > 200 || !msgId.isWellFormed()) return;
    const key = `${chatType}:${uid}:${msgId}`;
    if (recentInbound.has(key) || queuedInbound.has(key)) return;
    if (typeof record.msgTime !== 'string' && !Number.isSafeInteger(record.msgTime)) return;
    if (typeof record.msgTime === 'string' && !/^[1-9]\d{0,12}$/.test(record.msgTime)) return;
    const timestamp = Number(record.msgTime);
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > Math.floor(now()/1000)+300) return;
    const details = messageDetails(record);
    // Use the same bounded element projection as history. An oversized body
    // must keep its reference and explicit cut, not erase the whole event.
    const content = normalizedElements(elements);
    if (!content.text.trim() && !content.attachments.length) {
      content.text = '[QQ空白消息]';
      content.segments = [{type:'text',data:{text:content.text},display:{type:'empty'}}];
    }
    const snapshot = {key, uid, chatType, peerUin, senderUid, senderUin, msgId, timestamp,
                      details, text:content.text, segments:content.segments, parts:content.parts};
    // Count variable-size text, element metadata and routing fields. The identity
    // object itself is not serialized or retained as a transport payload.
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    return {...snapshot, attemptId, self, bytes};
  }

  function lookupWithDeadline(load, ms = 10000) {
    let timer;
    try {
      const native = load();
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(issue('TIMEOUT')), ms);
        timer.unref?.();
      });
      return Promise.race([native, timeout]).catch(() => null).finally(() => clearTimeout(timer));
    } catch {
      clearTimeout(timer);
      return Promise.resolve(null);
    }
  }

  function deliverIncoming(item, sender, remark, quoted) {
    if (!incomingCurrent(item) || !isId(sender) || sender === self.uin) return;
    const {key, peerUin, chatType, details, segments, parts, msgId, timestamp, text} = item;
    const group = chatType === 2;
    if (recentInbound.size >= RECEIPT_WINDOW) recentInbound.delete(recentInbound.values().next().value);
    recentInbound.add(key);
    const message = segments.map(part => part.type === 'text' ? part :
      {...part, data:{...part.data, message_id:msgId}});
    wire({
      post_type:'message', message_type:group ? 'group' : 'private', sub_type:group ? 'normal' : 'friend',
      time:timestamp, self_id:self.uin, user_id:sender, ...(group && {group_id:peerUin, group_name:details.groupName}),
      sender:{user_id:sender, nickname:details.nickname, ...(remark && {remark}), ...(group && {card:details.groupCard})},
      mentioned_self:details.mentionedSelf, reply_message_id:details.replyMessageId,
      reply_sequence:details.replySequence, quoted_sequence:details.quotedSequence,
      quoted_sender_id:details.quotedSenderId ?? (isId(quoted) ? quoted : undefined),
      message_id:msgId, provider_sequence:details.messageSequence, raw_message:text, message, message_parts:parts,
    });
    diagnostic('inbound_accepted');
  }

  async function resolveIncoming(batch) {
    const current = () => incomingCurrent(batch[0]);
    const buddy = session.getBuddyService();
    const required = new Set(), cold = new Set(), names = new Set(), quoted = new Set();
    const knownFriends = new Set();
    let hasGroups = false;
    for (const item of batch) {
      const {senderUid, senderUin, peerUin, details} = item;
      const group = item.chatType === 2;
      const friend = isFriend(senderUid);
      hasGroups ||= group;
      if (!group && !friend) cold.add(senderUid);
      item.needsId = group || !friend || !isId(senderUin) || !isId(peerUin);
      if (item.needsId) required.add(senderUid);
      else knownFriends.add(senderUid);
      if (details.quotedUid && details.quotedUid !== self.uid) quoted.add(details.quotedUid);
      if (!details.remark && (friend || !group) && typeof buddy.getBuddyRemark === 'function') names.add(senderUid);
    }
    // Equal numeric fields can both be stale. Verify the UID even for
    // warm friends before their message can enter the owner's audience.
    // Keep the synchronous native index fast path for complete callbacks.
    let verified;
    if (knownFriends.size) {
      try {
        const mapping = session.getProfileService().getUinByUid([...knownFriends]);
        verified = mapping instanceof Map ? mapping : await lookupWithDeadline(() => mapping, 1000);
      } catch { /* A cold profile must resolve through the converter below. */ }
      if (!current()) return;
      for (const item of batch) {
        if (item.needsId) continue;
        if (!(verified instanceof Map) || missingUin(verified.get(item.senderUid))) {
          item.needsId = true;
          required.add(item.senderUid);
        }
      }
    }
    const ids = new Map(), roster = new Set();
    // A missing optional quote author or remark must never suppress a valid message.
    // Fresh lookups for each drain. Never cache membership across completed reads.
    if (required.size || quoted.size || names.size || cold.size) {
      const resolveIds = async (uids, ms) => {
        const result = await lookupWithDeadline(() => session.getUixConvertService().getUin(uids), ms);
        if (!(result?.uinInfo instanceof Map)) return;
        for (const uid of uids) {
          const uin = result.uinInfo.get(uid);
          if (isId(uin)) ids.set(uid, uin);
        }
        // Some clients answer a batch with only a subset. Confirm a small
        // tail individually, without a second wave on failure or timeout.
        if (uids.length > 1 && result.uinInfo.size && current() && ms === 10000) {
          const missing = uids.filter(uid => !result.uinInfo.has(uid));
          if (missing.length <= 4) await Promise.all(missing.map(uid => resolveIds([uid], 1000)));
        }
      };
      const lookups = [];
      if (required.size) lookups.push(resolveIds([...required], 10000));
      const extra = [...quoted].filter(uid => !required.has(uid));
      if (extra.length) lookups.push(resolveIds(extra, 1000));
      if (names.size) lookups.push(lookupWithDeadline(() => buddy.getBuddyRemark([...names]), 1000)
        .then(rows => { if (rows instanceof Map) for (const item of batch) {
          if (names.has(item.senderUid)) item.details.remark ||= trimText(rows.get(item.senderUid), 160);
        }}));
      if (cold.size) lookups.push(lookupWithDeadline(() => buddy.getBuddyListV2('0', true, 0))
        .then(result => {
          const rows = result?.data;
          if ((result?.result === 0 || result?.errCode === 0) && Array.isArray(rows) && rows.length <= 1000) {
            for (const row of rows) if (Array.isArray(row?.buddyUids)) {
              for (const uid of row.buddyUids) if (cold.has(uid)) roster.add(uid);
            }
          }
        }));
      await Promise.all(lookups);
      if (!current()) return;
    }
    let joined = new Set();
    if (hasGroups) {
      try {
        const rows = await groupsNow(() => { if (!current()) throw issue('ATTEMPT_CANCELLED'); });
        joined = new Set(rows.map(row => row.groupCode));
      } catch { /* Only rows with a freshly verified membership can be delivered. */ }
    }
    for (const item of batch) {
      if (!current()) return;
      const {senderUid, senderUin, peerUin, details} = item;
      const sender = item.needsId ? ids.get(senderUid) : verified.get(senderUid);
      if (!isId(sender) || (isId(senderUin) && sender !== senderUin)) {
        diagnostic('inbound_rejected', 11);
        continue;
      }
      const friend = isFriend(senderUid);
      if (item.chatType === 2) {
        if (!joined.has(peerUin)) continue;
      } else if ((isId(peerUin) && peerUin !== sender) || (!friend && (!roster.has(senderUid) || ids.get(senderUid) !== sender))) continue;
      const quote = details.quotedUid === self.uid ? self.uin : ids.get(details.quotedUid);
      deliverIncoming(item, sender, friend || (item.chatType === 1 && roster.has(senderUid)) ? details.remark : undefined, quote);
    }
  }

  async function drainIncoming() {
    if (inboundRunning) return;
    inboundRunning = true;
    try {
      while (inboundQueue.length) {
        // Immediately handle the first callback. Join only snapshots which
        // arrived while this consumer was busy, before asking QQ for fresh facts.
        const batch = inboundQueue.splice(0, MAX_LOOKUP);
        try {
          if (incomingCurrent(batch[0])) await resolveIncoming(batch);
        } catch { diagnostic('inbound_rejected', 11); }
        finally {
          for (const value of batch) {
            queuedInbound.delete(value.key);
            inboundBytes -= value.bytes;
          }
        }
      }
    } finally { inboundRunning = false; }
  }

  function incoming(records) {
    diagnostic('inbound_batch', Array.isArray(records) ? records.length : -1);
    if (!active || !connected || !Array.isArray(records)) { diagnostic('inbound_rejected', 0); return; }
    for (const record of records) {
      if (queuedInbound.size >= MAX_QUEUED_MESSAGES) { diagnostic('inbound_rejected', 12); break; }
      try {
        const item = snapshotIncoming(record);
        if (!item) continue;
        if (inboundBytes + item.bytes > MAX_QUEUED_BYTES) { diagnostic('inbound_rejected', 12); break; }
        queuedInbound.add(item.key);
        inboundBytes += item.bytes;
        inboundQueue.push(item);
      } catch { diagnostic('inbound_rejected', 11); }
    }
    if (inboundQueue.length && !inboundRunning) void drainIncoming();
  }
  async function verifyIdentity() {
    // Account identity comes from the native authentication callback. Native
    // session readiness and successful start completion are separate gates.
    // The friend UID cache does not contain self and is not a self-auth API.
    if (!active || !self || nativeDisconnected || !sessionReady || !startupComplete || connected || identityCheck) return;
    identityCheck = (async () => {
      diagnostic('identity_begin');
      session.getMsgService().addKernelMsgListener(retainListener({ onRecvMsg: incoming, onMsgInfoListUpdate: messageStatus, onRichMediaDownloadComplete:bound(value=>{if(typeof value?.filePath==='string'&&value.filePath.startsWith(downloadPrefix)&&/^[0-9a-f-]{36}$/.test(value.filePath.slice(downloadPrefix.length))&&!activeDownloads.has(value.filePath)){try{fs.unlinkSync(value.filePath);}catch{}}for(const waiter of [...downloadWaiters])waiter.accept(value);}), onAddSendMsg:bound(record=>messageStatus([record],true)), onMsgSendError: notify, onKickedOffLine: bound(() => { connected = false; state('disconnected'); active = false; }) }));
      await onIdentity({ selfId: self.uin, uid: self.uid });
      if (!active || nativeDisconnected || !sessionReady || !startupComplete) return;
      diagnostic('identity_end');
      connected = true; emit('connected', { selfId: self.uin });
    })().catch(() => fail('IDENTITY_UNVERIFIED')).finally(() => { identityCheck = null; });
    await identityCheck;
  }
  function authenticate(result) {
    restoring = false;
    diagnostic('qr_authenticated');
    if (!isId(result?.uin) || !isUid(result?.uid)) { fail('IDENTITY_UNVERIFIED'); return; }
    if (expectedSelfId && result.uin !== expectedSelfId) { fail('ACCOUNT_MISMATCH'); return; }
    if (self) { if (self.uin !== result.uin || self.uid !== result.uid) fail('IDENTITY_UNVERIFIED'); return; }
    const cachedName = restoredProfile?.uin === result.uin && restoredProfile.uid === result.uid
      ? restoredProfile.nickname : '';
    self = { uin: result.uin, uid: result.uid, nickname: trimText(result.nickName || result.nick, 160) || cachedName };
    emit('state', { status: 'verifying', authenticated: true });
    const authenticatedSelf = self;
    // Native success callbacks only report login. Initialize on the next event
    // loop turn, after the native login callback has fully unwound.
    setImmediate(() => {
      if (!active || stopped || self !== authenticatedSelf) return;
      try { initializeSession(); } catch { fail('NATIVE_SESSION_FAILED'); }
    });
  }
  function initializeSession() {
    const guidRaw = login.getMachineGuid();
    if (typeof guidRaw !== 'string' || !/^[a-fA-F0-9]{32}$/.test(guidRaw)) { fail('IDENTITY_UNVERIFIED'); return; }
    const guid = [guidRaw.slice(0, 8), guidRaw.slice(8, 12), guidRaw.slice(12, 16), guidRaw.slice(16, 20), guidRaw.slice(20)].join('-');
    const sessionConfig = {
      selfUin: self.uin, selfUid: self.uid, desktopPathConfig: { account_path: dataRoot },
      clientVer: PIN.fullVersion, appid: PIN.appid, a2: '', d2: '', d2Key: '', machineId: '',
      platform: 4, platVer: os.release(), defaultFileDownloadPath: path.join(dataRoot, 'downloads'),
      rdeliveryConfig: { appKey: '', systemId: 0, appId: '', logicEnvironment: '', platform: 4, language: '', sdkVersion: '', userId: '', appVersion: '', osVersion: '', bundleId: '', serverUrl: '', fixedAfterHitKeys: [''] },
      deviceInfo: { guid, buildVer: PIN.fullVersion, localId: 2052, devName: os.hostname(), devType: 'Mac', vendorName: '', osVer: os.release(), vendorOsName: 'macOS', setMute: false, vendorType: 0 },
      deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
    };
    diagnostic('session_init');
    session.init(sessionConfig,
      { onMSFStatusChange: bound((status, reason) => {
        diagnostic('msf_notification', status);
        if (status === 2) { everMsfConnected = true; void verifyIdentity(); return; }
        // The initial disconnected snapshot precedes account session startup;
        // it is not a transition away from a verified live account.
        if (status === 1 && reason === 0 && !connected && !everMsfConnected) return;
        nativeDisconnected = true; connected = false; state('disconnected'); active = false;
      }), onMSFSsoError: bound(code => {diagnostic('native_failure',code);fail('NATIVE_NETWORK_FAILED');}), getGroupCode: notify },
      // Optional UI notifications only. No synthetic signing or success reply.
      { dispatchRequest: notify, dispatchCall: notify, dispatchCallWithJson: notify },
      { onNTSessionCreate: notify, onGProSessionCreate: notify, onSessionInitComplete: bound(() => { diagnostic('session_ready'); }), onOpentelemetryInit: bound(info => { diagnostic('telemetry_ready',info?.is_init===true?1:0);if (info?.is_init !== true) { fail('NATIVE_SESSION_FAILED'); return; } sessionReady = true; void verifyIdentity(); }), onUserOnlineResult: notify, onGetSelfTinyId: notify });
    diagnostic('session_configured');
    if (!active || stopped || nativeDisconnected) return;
    Promise.resolve(startup.start()).then(() => {
      if (!active || stopped) return;
      startupComplete = true; diagnostic('startup_started'); void verifyIdentity();
    }, () => { if (active && !stopped) fail('NATIVE_SESSION_FAILED'); });
  }
  function requestQr() {
    if (!active || self || restoring || qrRequested) return;
    qrRequested = true; state('qr_pending'); diagnostic('qr_request');
    if (login.getQRCodePicture() !== true) throw issue('NATIVE_QR_FAILED');
  }
  function prepare(value, expected, restore = true) {
    if (!safeAttempt(value) || typeof restore !== 'boolean') throw issue('INPUT');
    if (expected !== undefined && expected !== null && !isId(expected)) throw issue('INPUT');
    if (attemptId && value !== attemptId) throw issue('FRESH_PROCESS_REQUIRED');
    if (prepared) { requireAttempt(value); return { attemptId }; }
    for(const name of ['outbox','downloads']){const dir=path.join(dataRoot,name);try{const stat=fs.lstatSync(dir);if(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(dir)===path.join(fs.realpathSync(dataRoot),name)){for(const file of fs.readdirSync(dir)){if(/^momo-media-[0-9a-f-]{36}(?:\.(?:jpg|png))?$/.test(file)){try{fs.rmSync(path.join(dir,file),{force:true});}catch{}}}}}catch{}}
    attemptId = value; expectedSelfId = expected ?? null; restoreSession = restore; active = true; prepared = true;
    diagnostic('prepare');
    // This native listener initializes event dispatch for a standalone host.
    // It supplies no opaque data, signatures or manufactured native response.
    misc = api.NodeIO3MiscService.get();
    misc.addO3MiscListener({ getOnAmgomDataPiece: notify });
    engine = api.NodeIQQNTWrapperEngine.get(); login = api.NodeIKernelLoginService.get();
    startup = api.NodeIQQNTStartupSessionWrapper.create(); session = api.NodeIQQNTWrapperSession.getNTWrapperSession('nt_1');
    const dataGlobal = path.join(dataRoot, 'global');
    engine.initWithDeskTopConfig({ base_path_prefix: '', platform_type: 4, app_type: 4, app_version: PIN.fullVersion, os_version: os.release(), use_xlog: false, qua: PIN.qua, global_path_config: { desktopGlobalPath: dataGlobal }, thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 } },
      { onLog: notify, onGetSrvCalTime: notify, onShowErrUITips: notify, fixPicImgType: notify, getAppSetting: notify, onInstallFinished: notify, onUpdateGeneralFlag: notify, onGetOfflineMsg: notify });
    login.initConfig({ machineId: '', appid: PIN.appid, platVer: os.release(), commonPath: dataGlobal, clientVer: PIN.fullVersion, hostName: os.hostname(), externalVersion: false });
    const listener = Object.fromEntries(['onLoginConnecting', 'onQRCodeLoginPollingStarted', 'onLogoutFailed', 'onLoginRecordUpdate', 'onLoginState'].map(name => [name, notify]));
    listener.onLoginConnected = bound(() => {
      if (transportReady) return;
      transportReady = true;
      diagnostic('transport_connected');
      restoring = restoreSession && !!expectedSelfId && typeof login.getLoginList === 'function' && typeof login.quickLoginWithUin === 'function';
      if (restoring) state('verifying');
      // This ACK proves transport only. Cached native APIs may settle after
      // authentication, or never settle; neither may hold a control request.
      connectResolve?.({ attemptId }); connectResolve = null;
      if (!restoring) return;
      void (async () => {
        diagnostic('cached_list_begin');
        const records = await login.getLoginList();
        if (!active || self) return;
        diagnostic('cached_list_end');
        const account = records?.LocalLoginInfoList?.find(item => item.uin === expectedSelfId && item.isQuickLogin === true && isUid(item.uid));
        if (!account) { restoring = false; requestQr(); return; }
        restoredProfile = { uin: account.uin, uid: account.uid, nickname: trimText(account.nickName || account.nick, 160) };
        diagnostic('cached_login_begin');
        const result = await login.quickLoginWithUin(expectedSelfId);
        if (!active) return;
        diagnostic('cached_login_end', typeof result?.result === 'string' && /^-?\d{1,10}$/.test(result.result) ? Number(result.result) : undefined);
        // Only onQRCodeLoginSucceed can establish the actual identity. Cached
        // metadata plus an accepted quick-login call is not authentication.
        if (!self && (result?.result !== '0' || result?.loginErrorInfo?.errMsg)) { restoring = false; requestQr(); }
      })().catch(() => {
        if (!active || self) return;
        diagnostic('cached_login_failure'); restoring = false;
        try { requestQr(); } catch { fail('NATIVE_QR_FAILED'); }
      });
    });
    listener.onLoginDisConnected = bound(() => { connected = false; state('disconnected'); active = false; });
    listener.onQRCodeGetPicture = bound(value => {
      if (self) return;
      diagnostic('qr_received');
      const base64 = typeof value?.pngBase64QrcodeData === 'string' ? value.pngBase64QrcodeData.replace(/^data:image\/png;base64,/, '') : '';
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length > 384 * 1024) { fail('QR_INVALID'); return; }
      const bytes = Buffer.from(base64, 'base64');
      if (bytes.length <= 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { fail('QR_INVALID'); return; }
      emit('qr', { dataUrl: 'data:image/png;base64,' + base64, expiresAt: now() + 90_000 });
    });
    listener.onQRCodeSessionUserScaned = bound(() => {if (self) return;diagnostic('qr_scanned');state('awaiting_confirmation');});
    listener.onQRCodeLoginSucceed = bound(result => { try { authenticate(result); } catch { fail('NATIVE_SESSION_FAILED'); } });
    listener.onQRCodeSessionFailed = bound((_type,code) => {diagnostic('qr_failure',code);if (!self) { state('expired'); active = false; } });
    for (const name of ['onLoginFailed', 'onLogoutSucceed', 'onUserLoggedIn', 'onQRCodeSessionQuickLoginFailed', 'onPasswordLoginFailed', 'OnConfirmUnusualDeviceFailed', 'onQQLoginNumLimited']) listener[name] = bound(code => {diagnostic('login_failure',code);fail('NATIVE_LOGIN_FAILED');});
    login.addKernelLoginListener(listener);
    return { attemptId };
  }
  // Reviewed fixed-version QQNT APIs. No generic native method/path escape.
  const groupWaiters = new Set(), buddyWaiters = new Set(), downloadWaiters = new Set();
  let groupListenerReady = false, buddyListenerReady = false;
  // The IPC frame is UTF-8. Never split a UTF-16 surrogate pair when bounding a label.
  const trimText = (value, max = 200) => typeof value === 'string' ? value.slice(0, max).toWellFormed() : '';
  const groupCode = peer => typeof peer === 'string' && /^group:[1-9]\d{0,19}$/.test(peer) ? peer.slice(6) : null;
  const pageLimit = (value, maximum) => value === undefined ? Math.min(maximum, 50) : Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : (()=>{throw issue('INPUT');})();
  const sdkResult = result => { if (!result || (result.result !== 0 && result.errCode !== 0)) throw issue('PROVIDER_REJECTED'); return result; };
  function nativeWait(waiters, invoke, predicate = () => true) {
    return new Promise((resolve,reject)=>{
      const entry = {accept:value=>{if(!predicate(value))return;clearTimeout(timer);waiters.delete(entry);resolve(value);},cancel:()=>{clearTimeout(timer);waiters.delete(entry);reject(issue('ATTEMPT_CANCELLED'));}};
      const timer=setTimeout(()=>{waiters.delete(entry);reject(issue('TIMEOUT'));},10000);timer.unref?.();waiters.add(entry);
      try{Promise.resolve(invoke()).catch(()=>{clearTimeout(timer);waiters.delete(entry);reject(issue('PROVIDER_REJECTED'));});}
      catch{clearTimeout(timer);waiters.delete(entry);reject(issue('PROVIDER_REJECTED'));}
    });
  }
  function ensureGroupListener() {
    if(groupListenerReady)return;
    session.getGroupService().addKernelGroupListener(retainListener({onGroupListUpdate:bound((type,rows)=>{if((type===0||type===1)&&Array.isArray(rows))for(const waiter of [...groupWaiters])waiter.accept(rows);})}));groupListenerReady=true;
  }
  function ensureBuddyListener() {
    if(buddyListenerReady)return;
    session.getBuddyService().addKernelBuddyListener(retainListener({onBuddyReqChange:bound(value=>{if(Array.isArray(value?.buddyReqs))for(const waiter of [...buddyWaiters])waiter.accept(value.buddyReqs);})}));buddyListenerReady=true;
  }
  async function groupsNow(requireConnection) {
    ensureGroupListener();const rows=await nativeWait(groupWaiters,()=>session.getGroupService().getGroupList(true));requireConnection();
    if(rows.length>5000)throw issue('INPUT');return rows.filter(row=>isId(row?.groupCode));
  }
  async function nativePeer(peerId, requireConnection) {
    const group=groupCode(peerId);
    if(group){const joined=(await groupsNow(requireConnection)).find(row=>row.groupCode===group);if(!joined)throw issue('PEER_UNVERIFIED');return{chatType:2,peerUid:group,guildId:'',joined};}
    if(!isId(peerId)||peerId===self.uin)throw issue('INPUT');
    const uid = await contactUid(peerId, requireConnection);
    if (!await currentFriend(uid, peerId, requireConnection)) throw issue('PEER_UNVERIFIED');
    return {chatType:1,peerUid:uid,guildId:''};
  }
  const peerArgument = peer => ({chatType:peer.chatType,peerUid:peer.peerUid,guildId:''});
  function visibleLink(value) {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\x00-\x1f]/.test(value)) return null;
    try {
      const url = new URL(value);
      return url.hostname && !url.username && !url.password ? value : null;
    } catch { return null; }
  }
  function arkContent(element) {
    const raw = element?.bytesData;
    const text = raw instanceof Uint8Array && raw.byteLength <= 65536 ? Buffer.from(raw).toString('utf8') : raw;
    if (typeof text !== 'string' || text.length > 65536) return null;
    try { return JSON.parse(text); } catch { return null; }
  }
  function xmlPreview(raw) {
    if (typeof raw !== 'string' || raw.length > 65536) return '';
    // QQ's visible title/summary nodes only, without dereferencing XML resources.
    const fields = raw.matchAll(/<(title|summary)\b[^>]*>([^<>]{1,600})<\/\1>/gi);
    return [...fields].slice(0, 8).map(match => match[2].replace(/&(amp|lt|gt|quot|apos);/g,
      (_, name) => ({amp:'&', lt:'<', gt:'>', quot:'"', apos:"'"})[name])).join(' · ').slice(0, 600);
  }
  function buttonLabels(rows) {
    if (!Array.isArray(rows)) return '';
    return rows.slice(0, 12).flatMap(row => Array.isArray(row?.buttons)
      ? row.buttons.slice(0, 12).map(button => trimText(button?.label, 80)).filter(Boolean) : []
    ).join(' · ').slice(0, 600);
  }
  function visibleElementText(item, card) {
    switch (item?.elementType) {
      case 8: return trimText(item.grayTipElement?.jsonGrayTipElement?.recentAbstract, 600) ||
        trimText(item.grayTipElement?.revokeElement?.wording, 600);
      case 10: return trimText(card?.meta?.news?.title, 600) || trimText(card?.meta?.detail_1?.title, 600) ||
        trimText(card?.prompt, 600);
      case 13: return xmlPreview(item.structLongMsgElement?.xmlContent);
      case 16: return xmlPreview(item.multiForwardMsgElement?.xmlContent);
      case 17: return buttonLabels(item.inlineKeyboardElement?.rows);
      case 19: return trimText(item.calendarElement?.summary, 600) || trimText(item.calendarElement?.msg, 600);
      case 20: {
        const players = item.yoloGameResultElement?.UserInfo;
        if (!Array.isArray(players)) return '';
        return players.slice(0, 16).filter(player => Number.isSafeInteger(player?.rank) && Number.isSafeInteger(player?.result))
          .map(player => '#' + player.rank + ' · ' + player.result).join(', ');
      }
      case 21: return trimText(item.avRecordElement?.text, 600);
      case 23: case 26: return trimText(item.tofuRecordElement?.descriptionContent, 600);
      case 24: return trimText(item.faceBubbleElement?.faceSummary, 600) || trimText(item.faceBubbleElement?.content, 600);
      case 28: return trimText(item.shareLocationElement?.text, 600);
      case 29: return trimText(item.taskTopMsgElement?.msgTitle, 600) || trimText(item.taskTopMsgElement?.msgSummary, 600);
      case 43: return buttonLabels(item.recommendedMsgElement?.rows);
      case 44: return buttonLabels(item.actionBarElement?.rows);
      default: return '';
    }
  }
  function normalizedElements(elements, startIndex = 0) {
    const attachments=[],segments=[],summary=[],parts=[];let remaining=15000,truncated=false;
    // Only generated labels have a display descriptor. The original text is
    // retained for the model, history tools and older hosts.
    const summarize = text => {
      const bounded = trimText(text, remaining);
      remaining -= bounded.length;
      if (bounded.length < text.length) truncated = true;
      summary.push(bounded);
      return bounded;
    };
    const add = (text, display) => {
      const bounded = summarize(text);
      if (bounded) segments.push({type:'text',data:{text:bounded},...(display && {display})});
    };
    const labels={2:'图片',3:'文件',4:'语音',5:'视频',7:'回复引用',8:'系统提示',9:'红包或支付消息',10:'卡片',12:'礼物',13:'长消息',14:'Markdown',15:'动图',16:'转发消息',17:'按钮消息',18:'礼物',19:'日程',20:'互动游戏',21:'通话记录',22:'动态',23:'在线文件',24:'表情气泡',27:'表情气泡',28:'位置',29:'任务',30:'在线文件夹'};
    if(!Array.isArray(elements)||!elements.length)add('[QQ消息：内容暂无法读取]',{type:'unavailable'});
    const batch = Array.isArray(elements) ? elements.slice(0, 256) : [];
    for (const [index, item] of batch.entries()) {
      const appendPart = part => {
        part.partIndex = startIndex + index;
        if (Number.isSafeInteger(item?.elementType) && item.elementType >= 0) part.nativeType = item.elementType;
        if (part.type !== 'forward' && typeof item?.elementId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(item.elementId)) part.elementId = item.elementId;
        parts.push(part);
      };
      const type=item?.elementType;
      if (type === 1) {
        const text = item.textElement?.content;
        const url = item.textElement?.linkInfo?.url;
        if (typeof text === 'string') {
          const safeUrl = visibleLink(url) || visibleLink(text.trim());
          if (item.textElement?.atType === 1) appendPart({type:'mention_all'});
          else if ([2,4].includes(item.textElement?.atType)) {
            const mention = item.textElement;
            const qqId = mention.atNtUid === self.uid ? self.uin : isId(mention.atUid) ? mention.atUid : undefined;
            appendPart({type:'mention', ...(qqId ? {qqId} : {contentStatus:'unavailable'})});
          } else if (safeUrl) appendPart({ type:'link', url:trimText(safeUrl, 2048), text:trimText(text, 800) });
          else {
            const shown = trimText(text, Math.min(remaining, 3000));
            const urls = [];
            for (const match of shown.matchAll(/https?:\/\/[^\s<>“”"、。，；！？]+/gi)) {
              const link = visibleLink(match[0].replace(/[.,;!]+$/, ''));
              if (link && !urls.includes(link)) urls.push(link);
              if (urls.length === 8) break;
            }
            appendPart({type:'text', text:shown, ...(urls.length ? {urls} : {})});
          }
          add(text, item.textElement?.atType === 1 ? {type:'mention_all'} : undefined);
        } else {
          appendPart({ type: 'text', contentStatus: 'unavailable' });
          add('[QQ文本：内容暂无法读取]',{type:'unavailable'});
        }
        continue;
      }
      if (type === 14 && typeof (item.markdownElement?.content ?? item.markdownElement?.markdown) === 'string') {
        const text = item.markdownElement.content ?? item.markdownElement.markdown;
        appendPart({ type: 'markdown', text: trimText(text, Math.min(remaining, 3000)) });
        add(text);
        continue;
      }
      if (type === 7) {
        const ref = messageNumber(item.replyElement?.replayMsgId) ?? messageNumber(item.replyElement?.sourceMsgIdInRecords);
        appendPart({ type: 'quote', ...(ref ? { messageId: ref } : { contentStatus: 'unavailable' }) });
        add('[QQ回复引用]',{type:'quote'});
        continue;
      }
      if([2,3,4,5,6,11,15,27].includes(type)){
        const isImageFile=type===3&&/\.(png|jpe?g|gif|webp)$/i.test(item.fileElement?.fileName??'');
        const kind=isImageFile?'image':({2:'image',3:'file',4:'audio',5:'video',6:'image',11:'image',15:'image',27:'image'})[type];
        const data=item.picElement??item.fileElement??item.pttElement??item.videoElement??{};
        const label=labels[type]||'表情';
        const name=trimText(item.picElement?.summary||data.fileName||item.marketFaceElement?.faceName||item.faceElement?.faceText||item.faceBubbleElement?.faceSummary||item.faceBubbleElement?.yellowFaceInfo?.text||label,160);
        const size=Number(data.fileSize??0);
        const partType = type === 11 || type === 2 && item.picElement?.picSubType === 1 ? 'sticker' : type === 15 ? 'animation' : type === 6 || type === 27 ? 'face' : kind;
        const faceId = item.faceElement?.faceIndex ?? item.faceBubbleElement?.yellowFaceInfo?.index;
        const display = { type: partType,
          ...([3,4,5].includes(type) && data.fileName && {detail:trimText(data.fileName,160)}),
          ...(Number.isInteger(faceId) && faceId >= 0 && {id:String(faceId)}) };
        const detail = { type: partType, name, ...(Number.isInteger(faceId) && faceId >= 0 ? { faceId } : {}) };
        if(typeof item.elementId==='string'&&/^[A-Za-z0-9_-]{1,160}$/.test(item.elementId)&&attachments.length<10){
          const attachment={elementId:item.elementId,kind,name,size:Number.isSafeInteger(size)&&size>=0?size:0};attachments.push(attachment);
          appendPart({ ...detail, elementId: attachment.elementId, size: attachment.size });
          segments.push({type:kind,display,data:{element_id:attachment.elementId,name,size:attachment.size}});
          summarize('[QQ'+label+': '+name+']');
        } else {
          appendPart({ ...detail, ...(type === 6 && Number.isInteger(faceId) ? {} : { contentStatus: 'unavailable' }) });
          add('[QQ'+label+': '+name+']',display);
        }
        continue;
      }
      const other = {8:'system',9:'payment',10:'card',12:'gift',13:'long_message',14:'markdown',
        16:'forward',17:'interactive',18:'gift',19:'calendar',20:'game',21:'call',22:'feed',
        23:'online_file',24:'bubble',25:'activity',26:'online_file',28:'location',29:'task',30:'folder',43:'recommended',44:'action'};
      const card = type === 10 ? arkContent(item.arkElement) : null;
      const merged = mergedCard(item, card);
      const preview = visibleElementText(item, card) || (merged && trimText(card?.meta?.detail?.title, 600));
      const label = (merged ? labels[16] : labels[type]) || '消息类型 '+(Number.isInteger(type) ? type : '未知');
      const url = visibleLink(card?.meta?.news?.jumpUrl) || visibleLink(card?.meta?.detail_1?.url) || visibleLink(card?.meta?.music?.jumpUrl);
      const partType = merged ? 'forward' : other[type] ?? 'unknown';
      if (merged?.id && !preview) {
        // A title is optional. Only opening this envelope can tell us
        // whether QQ still holds the shared chat.
        appendPart({type:'forward', elementId:merged.id});
        add('[QQ转发消息]',{type:'forward'});
        continue;
      }
      appendPart({type: partType, ...(merged?.id && {elementId:merged.id}),
                  ...(!merged && url ? {url} : {}), ...(preview ? {text:preview} : !merged && url ? {} : {contentStatus:'unavailable'})});
      add('[QQ'+label+'：'+(preview || '内容暂无法读取')+']',
          {type:partType, ...(preview && {detail:preview}),
           ...(partType === 'unknown' && Number.isSafeInteger(type) && {id:String(type)})});
    }
    if (truncated || (Array.isArray(elements) && elements.length > 256)) {
      const notice = '[QQ消息较长，部分内容未展开]';
      segments.push({type:'text',data:{text:notice},display:{type:'truncated'}});
      summary.push(notice);
      parts.push({type:'truncated',contentStatus:'unavailable'});
    }
    if(!segments.length)segments.push({type:'text',data:{text:'[QQ空白消息]'},display:{type:'empty'}});
    if (!parts.length) parts.push({ type: 'unknown', contentStatus: 'unavailable' });
    return {text:summary.join('')||'[QQ消息]',attachments,segments,parts};
  }
  async function normalizedHistory(rows, peer, requireConnection, {peerId, scope, partOffset=0, verified=false}) {
    if (!Array.isArray(rows) || rows.length > 1000) throw issue('INPUT');
    const direct = peer.chatType === 1, selected = [], senders = new Set(), quotes = new Set();
    for (const row of rows) {
      if (row?.chatType !== peer.chatType || row.peerUid !== peer.peerUid || typeof row.msgId !== 'string' ||
          !isUid(row.senderUid) || (!missingUin(row.peerUin) && row.peerUin !== (direct ? peerId : peer.peerUid))) continue;
      const own = row.senderUid === self.uid;
      if (direct && !own && row.senderUid !== peer.peerUid) continue;
      if (!own) senders.add(row.senderUid);
      const details = messageDetails(row);
      if (details.quotedUid && details.quotedUid !== self.uid) quotes.add(details.quotedUid);
      selected.push({row, details, own});
    }
    // History is a second ingress. Resolve once per page, including when
    // cached numbers impersonate an allowed contact. Names are optional.
    const ids = new Map([[self.uid, self.uin]]);
    if (!verified) {
      const uids = [...new Set([...senders, ...quotes])];
      if (direct && !uids.includes(peer.peerUid)) uids.push(peer.peerUid);
      if (uids.length) {
        const resolved = await lookupWithDeadline(() => session.getUixConvertService().getUin(uids), 3500);
        requireConnection();
        if (!(resolved?.uinInfo instanceof Map)) throw issue('PEER_UNVERIFIED');
        for (const uid of uids) {
          const id = resolved.uinInfo.get(uid);
          if (isId(id) && id !== self.uin) ids.set(uid, id);
        }
      }
      if (direct && ids.get(peer.peerUid) !== peerId) throw issue('PEER_UNVERIFIED');
    }
    const out = [], missing = new Map();
    for (const {row, details, own} of selected) {
      const sender = verified && !own ? row.senderUin : ids.get(row.senderUid);
      if (!isId(sender) || (!own && scope && !scope.has(sender))) continue;
      if (!direct && !missingUin(row.senderUin) && row.senderUin !== sender) continue;
      const elements = Array.isArray(row.elements) ? row.elements : [];
      if (partOffset && partOffset >= elements.length) continue;
      const end = partOffset + 8;
      const content = normalizedElements(elements.slice(partOffset, end), partOffset);
      if (elements.length > end) content.nextPartOffset = end;
      const {nickname, remark, groupCard, groupName, replyMessageId, quotedSequence, quotedUid} = details;
      const quotedSenderId = quotedUid ? ids.get(quotedUid) : details.quotedSenderId;
      const ownStatus = own && [0,1,2,3].includes(row.sendStatus) ? {nativeSendStatus:row.sendStatus} : {};
      const message = {...ownStatus, messageId:row.msgId, messageSequence:messageNumber(row.msgSeq), senderId:sender,
        time:trimText(row.msgTime,20), nickname,remark,groupCard,groupName,replyMessageId,quotedSequence,quotedSenderId,...content};
      if (!verified && !own && !remark && isFriend(row.senderUid)) {
        if (!missing.has(row.senderUid)) missing.set(row.senderUid, []);
        missing.get(row.senderUid).push(message);
      }
      out.push(message);
    }
    if (missing.size && typeof session.getBuddyService().getBuddyRemark === 'function') {
      const names = await lookupWithDeadline(() => session.getBuddyService().getBuddyRemark([...missing.keys()]), 1000);
      requireConnection();
      if (names instanceof Map) for (const [uid, items] of missing) {
        const remark = trimText(names.get(uid), 160);
        if (remark) for (const item of items) item.remark = remark;
      }
    }
    return out;
  }
  async function assertGroupSenderAllowed(record, peer, scope, requireConnection, verify=false) {
    if (peer.chatType !== 2 || !scope && !verify) return;
    if (record.senderUid === self.uid && (!isId(record.senderUin) || record.senderUin === self.uin)) return;
    if (!isUid(record.senderUid)) throw issue('FORBIDDEN');
    const resolved = await session.getUixConvertService().getUin([record.senderUid]);
    requireConnection();
    const sender = resolved?.uinInfo?.get(record.senderUid);
    if (!isId(sender) || sender === self.uin || (!missingUin(record.senderUin) && record.senderUin !== sender) ||
        scope && !scope.has(sender)) throw issue('FORBIDDEN');
    return sender;
  }
  async function forwardRecords(peer, ids, scope, requireConnection, verify=false) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length ||
        ids.some(id => !messageNumber(id))) throw issue('INPUT');
    const service = session.getMsgService();
    const result = checkedRecordList(await service.getMsgsByMsgId(peerArgument(peer), ids));
    requireConnection();
    const records = [];
    for (const id of ids) {
      const matches = result.msgList.filter(row => row?.msgId === id && row.peerUid === peer.peerUid && row.chatType === peer.chatType);
      if (matches.length !== 1) throw issue('PEER_UNVERIFIED');
      const row = matches[0];
      if (peer.chatType === 1 && row.senderUid !== self.uid && row.senderUid !== peer.peerUid) throw issue('PEER_UNVERIFIED');
      const sender = await assertGroupSenderAllowed(row, peer, scope, requireConnection, verify);
      records.push(sender ? {...row, senderUin:sender} : row);
    }
    return records;
  }
  async function prepareMerged(peer, rows, requireConnection) {
    const service=session.getMsgService();
    // Some QQNT builds can prepare the native card without posting it to any peer.
    // The subsequent normal send carries our transaction ID and its actual receipt.
    if (typeof service.buildMultiForwardMsg === 'function') {
      const request={srcMsgIds:rows.map(row=>row.msgId),srcContact:peerArgument(peer)};
      let result;
      try { result=await service.buildMultiForwardMsg(request); }
      catch { /* Other builds only support the direct native forwarding call. */ }
      requireConnection();
      if (result?.result===0 && Array.isArray(result.rspInfo?.elements) && result.rspInfo.elements.length===1) {
        const element=result.rspInfo.elements[0];
        if (element?.elementType===10 && typeof element.arkElement?.bytesData==='string' && element.arkElement.bytesData.length<=65536) {
          let card;
          try { card=JSON.parse(element.arkElement.bytesData); } catch {}
          if (card?.app==='com.tencent.multimsg' && typeof card.meta?.detail?.resid==='string' && card.meta.detail.resid) {
            return {elements:[{elementType:10,elementId:'',arkElement:{bytesData:element.arkElement.bytesData}}]};
          }
        }
        if (element?.elementType===16 && typeof element.multiForwardMsgElement?.resId==='string' && element.multiForwardMsgElement.resId) {
          return {elements:[{elementType:16,elementId:'',multiForwardMsgElement:element.multiForwardMsgElement}]};
        }
      }
    }
    if (typeof service.multiForwardMsgWithComment!=='function') throw issue('PROVIDER_REJECTED');
    return {forwardRows:rows.map(row=>({msgId:row.msgId,
      senderShowName:trimText(row.sendMemberName || row.sendNickName || row.sendRemarkName || row.senderUin,160)}))};
  }
  // A path contains zero-based positions in *this* record, never native
  // message IDs. Resolve it afresh from a checked outer envelope on every
  // page or media request. A quoted sender is not a member of this chat.
  function onlyBundle(record) {
    if (!Array.isArray(record?.elements) || record.elements.length > 256) return;
    let bundle;
    for (const element of record.elements) {
      const ref = mergedCard(element, element?.elementType === 10 ? arkContent(element.arkElement) : null);
      if (!ref) continue;
      if (bundle || ref.ambiguous) return; // getMultiMsg cannot distinguish two cards in one parent.
      bundle = ref;
    }
    return bundle;
  }

  function checkedRecordList(page) {
    if (!page || (page.result ?? page.errCode) !== 0 ||
        (page.errCode !== undefined && page.errCode !== 0) ||
        (page.result !== undefined && page.result !== 0) || !Array.isArray(page.msgList)) throw issue('PROVIDER_REJECTED');
    return page;
  }

  const maxRows = 10000, maxDepth = 3;
  const validPosition = n => Number.isInteger(n) && n >= 0 && n < maxRows;

  async function mergedRows(peer, p, scope, requireConnection, media = false) {
    let expired = false, timer;
    const current = () => {
      if (expired) throw issue('PROVIDER_REJECTED');
      requireConnection();
    };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(issue('PROVIDER_REJECTED')); }, 3500);
      timer.unref?.();
    });
    try {
      return await Promise.race([walkMerge(peer, p, scope, current, media), deadline]);
    } catch (error) {
      if (['PEER_UNVERIFIED', 'INPUT', 'FORBIDDEN', 'ATTEMPT_CANCELLED'].includes(error?.code)) throw error;
      throw issue('PROVIDER_REJECTED');
    } finally {
      clearTimeout(timer);
    }
  }

  async function walkMerge(peer, p, scope, requireConnection, media) {
    const path = p.forwardPath === undefined ? [] : p.forwardPath;
    if (!messageNumber(p.messageId) || typeof p.forwardElementId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(p.forwardElementId) ||
        !Array.isArray(path) || path.length > maxDepth + Number(media) ||
        !path.every(validPosition) || (media || p.forwardPath !== undefined) && !path.length) throw issue('INPUT');

    if (peer.chatType === 1) {
      // A cached forward lookup and isBuddy() cannot prove the owner of a
      // UID-only message. Recheck the reverse mapping within this deadline.
      const resolved = await session.getUixConvertService().getUin([peer.peerUid]);
      requireConnection();
      if (resolved?.uinInfo?.get(peer.peerUid) !== p.peerId) throw issue('PEER_UNVERIFIED');
    }
    const [envelope] = await forwardRecords(peer, [p.messageId], scope, requireConnection, true);
    const own = envelope.senderUid === self.uid;
    const other = peer.chatType === 1 ? p.peerId : peer.peerUid;
    if (!isUid(envelope.senderUid) ||
        (!missingUin(envelope.peerUin) && envelope.peerUin !== other) ||
        (!missingUin(envelope.senderUin) && (!isId(envelope.senderUin) ||
          (own !== (envelope.senderUin === self.uin)) ||
          (peer.chatType === 1 && !own && envelope.senderUin !== other)))) throw issue('PEER_UNVERIFIED');
    const root = onlyBundle(envelope);
    if (!root || (root.id !== p.forwardElementId && root.handle !== p.forwardElementId)) throw issue('PEER_UNVERIFIED');
    const service = session.getMsgService();
    if (typeof service.getMultiMsg !== 'function') throw issue('PROVIDER_REJECTED');
    const seen = new Set();
    let parent = envelope;
    for (let depth = 0; ; depth++) {
      const ref = onlyBundle(parent);
      if (!ref || !messageNumber(parent.msgId) || seen.has(parent.msgId) ||
          (ref.key && seen.has('res:' + ref.key))) throw issue('PEER_UNVERIFIED');
      seen.add(parent.msgId);
      if (ref.key) seen.add('res:' + ref.key);
      requireConnection();
      const page = await service.getMultiMsg(peerArgument(peer), envelope.msgId, parent.msgId);
      requireConnection();
      const rows = checkedRecordList(page).msgList;
      if (!rows.length) throw issue('PROVIDER_REJECTED');
      // A cached parent/ancestor echoed instead of its children is not
      // another page. Do not turn it into recursive evidence.
      const positions = new Map();
      for (let i = 0; i < Math.min(maxRows, rows.length); i++) {
        const id = rows[i]?.msgId;
        if (seen.has(id)) throw issue('PEER_UNVERIFIED');
        if (messageNumber(id)) positions.set(id, positions.has(id) ? -1 : i);
      }
      if (rows.length > maxRows) positions.clear();
      if (depth === path.length) return {envelope, rows, positions, seen};
      const next = rows[path[depth]];
      if (positions.get(next?.msgId) !== path[depth]) throw issue('PEER_UNVERIFIED');
      if (media && depth === path.length - 1) return {envelope, mediaRecord:next};
      parent = next;
    }
  }

  function quotedRow(row, path, addressable, seen) {
    const name = trimText(row?.sendMemberName || row?.sendNickName, 160);
    const {text, parts} = normalizedElements(row?.elements);
    const item = {name, text};
    const nested = addressable && path.length <= maxDepth && onlyBundle(row);
    // The outer message supplies all routing. Strip quoted QQ numbers,
    // native message IDs, local remarks, paths, and raw provider payloads.
    for (const part of parts) {
      if (part.type === 'text' && !part.urls && !part.contentStatus) continue;
      if ((item.parts?.length ?? 0) >= 16) { item.truncated = true; break; }
      const detail = {type:part.type, partIndex:part.partIndex};
      if (part.name) detail.name = part.name;
      if (part.faceId !== undefined) detail.faceId = part.faceId;
      if (part.url) detail.url = part.url;
      if (part.urls) detail.urls = part.urls;
      if (part.type === 'forward') {
        if (nested && !seen.has('res:' + nested.key)) detail.forwardPath = path;
        else detail.contentStatus = 'unavailable';
      } else if (part.size !== undefined && addressable && row.elements.filter(e => e?.elementId === part.elementId).length === 1) {
        detail.elementId = part.elementId;
        detail.size = part.size;
        detail.forwardPath = path;
      } else if (part.contentStatus || part.size !== undefined) detail.contentStatus = 'unavailable';
      if (part.type === 'truncated') item.truncated = true;
      (item.parts ??= []).push(detail);
    }
    return item;
  }

  async function readForwarded(peer, p, scope, requireConnection) {
    const start = p.forwardOffset === undefined ? 0 : p.forwardOffset, limit = pageLimit(p.limit, 50);
    if (!validPosition(start)) throw issue('INPUT');
    const {envelope, rows, positions, seen} = await mergedRows(peer, p, scope, requireConnection);
    if (start >= rows.length) throw issue('INPUT');
    const items = [];
    let bytes = 0;
    for (let i = start; i < Math.min(start + limit, rows.length, maxRows); i++) {
      const item = quotedRow(rows[i], [...(p.forwardPath ?? []), i], positions.get(rows[i]?.msgId) === i, seen);
      const size = Buffer.byteLength(JSON.stringify(item));
      if (items.length && bytes + size > 24000) break;
      if (size > 96000) {
        // A pathological row cannot make the next one unreachable.
        item.text = trimText(item.text, 15000);
        delete item.parts;
        item.truncated = true;
      }
      items.push(item);
      bytes += size;
    }
    // The sender was verified before getMultiMsg. Optional remark and
    // quoted-user lookups must not delay or change that verified result.
    // Only include the selected card in a forward read. Repeating an
    // unrelated long caption here can push the quoted text out of context.
    const source = {...envelope,
      senderUin:peer.chatType === 1 && envelope.senderUid !== self.uid ? p.peerId : envelope.senderUin,
      elements:envelope.elements.filter(item => mergedCard(item, item?.elementType === 10 ? arkContent(item.arkElement) : null))};
    const messages = await normalizedHistory([source], peer, requireConnection, {peerId:p.peerId,scope,verified:true});
    if (messages.length !== 1) throw issue('PEER_UNVERIFIED');
    const next = start + items.length;
    messages[0].forwarded = {elementId:p.forwardElementId, items,
      ...(p.forwardPath?.length && {forwardPath:p.forwardPath}),
      ...(next < rows.length && (next < maxRows ? {nextOffset:next} : {truncated:true}))};
    return messages;
  }
  async function friendRequests(requireConnection){
    ensureBuddyListener();const rows=await nativeWait(buddyWaiters,()=>session.getBuddyService().getBuddyReq());requireConnection();
    if(rows.length>2000)throw issue('INPUT');return rows.filter(row=>isUid(row?.friendUid)&&typeof row.reqTime==='string'&&/^\d{1,20}$/.test(row.reqTime));
  }
  async function membersNow(code,requireConnection){
    const result=sdkResult(await session.getGroupService().getAllMemberList(code,true));requireConnection();
    if(!(result.result?.infos instanceof Map)||result.result.infos.size>10000)throw issue('INPUT');return result.result.infos;
  }
  function privateMediaDir(name){
    const dir=path.join(dataRoot,name);fs.mkdirSync(dir,{recursive:true,mode:0o700});const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(dir)!==path.join(fs.realpathSync(dataRoot),name)||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw issue('RESOURCE_INVALID');return dir;
  }
  function pageResult(key,items,p,maximum){
    const offset=p.cursor===undefined?0:typeof p.cursor==='string'&&/^(0|[1-9][0-9]{0,4})$/.test(p.cursor)&&Number(p.cursor)<=10000?Number(p.cursor):(()=>{throw issue('INPUT');})();
    const limit=pageLimit(p.limit,maximum),end=offset+limit;return{[key]:items.slice(offset,end),...(end<items.length?{cursor:String(end)}:{})};
  }
  function imageInfo(bytes){
    if (bytes.length >= 14 && bytes[bytes.length-1] === 0x3b && ['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6))) {
      const width=bytes.readUInt16LE(6),height=bytes.readUInt16LE(8);
      if (width && height && width<=16384 && height<=16384) return {width,height,mime:'image/gif',picType:2000};
    }
    if(bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))){const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);if(width&&height&&width<=16384&&height<=16384)return{width,height,mime:'image/png'};}
    // Google WebP RIFF container: bounded chunk lengths and 1-based canvas dimensions.
    if(bytes.length>=20&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'&&bytes.readUInt32LE(4)+8===bytes.length){
      for(let offset=12;offset+8<=bytes.length;){const kind=bytes.toString('ascii',offset,offset+4),size=bytes.readUInt32LE(offset+4),start=offset+8,end=start+size;if(end>bytes.length)break;let width=0,height=0;
        if(kind==='VP8X'&&size>=10){width=bytes.readUIntLE(start+4,3)+1;height=bytes.readUIntLE(start+7,3)+1;}
        else if(kind==='VP8L'&&size>=5&&bytes[start]===47){const bits=bytes.readUInt32LE(start+1);if((bits>>>29)===0){width=(bits&16383)+1;height=((bits>>>14)&16383)+1;}}
        else if(kind==='VP8 '&&size>=10&&(bytes[start]&1)===0&&bytes[start+3]===157&&bytes[start+4]===1&&bytes[start+5]===42){width=bytes.readUInt16LE(start+6)&16383;height=bytes.readUInt16LE(start+8)&16383;}
        if(width&&height&&width<=16384&&height<=16384)return{width,height,mime:'image/webp',picType:1002};offset=end+(size&1);
      }
    }
    if(bytes.length>4&&bytes[0]===255&&bytes[1]===216){for(let i=2;i+9<bytes.length;){if(bytes[i++]!==255)break;const type=bytes[i++];if(type===216||type===217)continue;const length=bytes.readUInt16BE(i);if(length<2||i+length>bytes.length)break;if([192,193,194].includes(type)){const height=bytes.readUInt16BE(i+3),width=bytes.readUInt16BE(i+5);if(width&&height&&width<=16384&&height<=16384)return{width,height,mime:'image/jpeg'};break;}i+=length;}}
    return null;
  }
  async function commitOperation(operation,requireConnection){
    requireConnection();
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{operation.commitResolve=null;operation.commitReject=null;reject(issue('TIMEOUT'));},10000);timer.unref?.();
      operation.commitResolve=()=>{clearTimeout(timer);operation.commitResolve=null;operation.commitReject=null;resolve();};
      operation.commitReject=()=>{clearTimeout(timer);operation.commitResolve=null;operation.commitReject=null;reject(issue('ATTEMPT_CANCELLED'));};
      emit('channelReady',{echo:operation.echo});
    });
    requireConnection();operation.submitted=true;
  }
  const textElement = content => ({ elementType: 1, elementId: '',
    textElement: { content, atType: 0, atUid: '', atTinyId: '', atNtUid: '' } });
  function copyIntoNativeCache(file, source, bytes) {
    if (typeof file !== 'string' || path.normalize(file) !== file || !file.startsWith(dataRoot + path.sep) ||
        !/\/nt_data\//.test(file) || fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw issue('RESOURCE_INVALID');
    try {
      fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      const digest = require('node:crypto').createHash('md5').update(bytes).digest('hex');
      if (error.code !== 'EEXIST' || !readNativeFile(file, bytes.length, digest).equals(bytes)) throw issue('RESOURCE_INVALID');
    }
    return file;
  }
  function nativeMediaPath(bytes, elementType, subtype, extension, fallback) {
    const service = session.getMsgService();
    if (typeof service.getRichMediaFilePathForGuild !== 'function') return fallback;
    const digest = require('node:crypto').createHash('md5').update(bytes).digest('hex');
    const file = service.getRichMediaFilePathForGuild({
      md5HexStr:digest, fileName:digest + '.' + extension, elementType, elementSubType:subtype,
      thumbSize:0, needCreate:true, downloadType:1, file_uuid:'',
    });
    return copyIntoNativeCache(file, fallback, bytes);
  }
  function prepareMedia(p, picSubType=0) {
    if (typeof p.name !== 'string' || !p.name || p.name.length > 160 || /[\\/\x00-\x1f]/.test(p.name) ||
        typeof p.mime !== 'string' || p.mime.length > 100 || typeof p.dataBase64 !== 'string' ||
        p.dataBase64.length > 12*1024*1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(p.dataBase64)) throw issue('INPUT');
    const bytes = Buffer.from(p.dataBase64, 'base64');
    if (!bytes.length || bytes.length > 8*1024*1024 || bytes.toString('base64') !== p.dataBase64) throw issue('INPUT');
    const image = imageInfo(bytes);
    if (p.mime.startsWith('image/') && !image) throw issue('INPUT');
    const stagedFile = path.join(privateMediaDir('outbox'), 'momo-media-' + require('node:crypto').randomUUID());
    fs.writeFileSync(stagedFile, bytes, {flag:'wx', mode:0o600});
    try {
      if (!image) return {stagedFile, elements:[{elementType:3, elementId:'', fileElement:{fileName:p.name,folderId:'',filePath:stagedFile,fileSize:String(bytes.length)}}]};
      const sourcePath = nativeMediaPath(bytes, 2, picSubType, image.mime.split('/')[1], stagedFile);
      const picture = {md5HexStr:require('node:crypto').createHash('md5').update(bytes).digest('hex'),
        fileSize:String(bytes.length), picWidth:image.width, picHeight:image.height, fileName:p.name, sourcePath,
        original:true, picType:image.picType ?? 1000, picSubType, fileUuid:'', fileSubId:'', thumbFileSize:0, summary:''};
      return {stagedFile, elements:[{elementType:2, elementId:'', picElement:picture}]};
    } catch (error) { cleanupStaged(stagedFile); throw error; }
  }
  function cleanupStaged(file) {
    if (Array.isArray(file)) {
      for (const item of file) cleanupStaged(item);
      return;
    }
    if (!file) return;
    try { fs.rmSync(file,{force:true}); }
    finally { for (const ext of ['.jpg','.png']) fs.rmSync(file+ext,{force:true}); }
  }
  function prepareVideo(part) {
    if (part.mime !== 'video/mp4' || !Number.isFinite(part.duration) || part.duration <= 0 || part.duration > 86400 ||
        !Number.isSafeInteger(part.width) || !Number.isSafeInteger(part.height) ||
        Math.min(part.width,part.height) < 1 || Math.max(part.width,part.height) > 8192 ||
        typeof part.thumbBase64 !== 'string' || part.thumbBase64.length > 768*1024) throw issue('INPUT');
    const thumb = Buffer.from(part.thumbBase64,'base64'), size = imageInfo(thumb);
    if (thumb.toString('base64') !== part.thumbBase64 || !['image/jpeg','image/png'].includes(size?.mime) || Math.max(size.width,size.height) > 640 ||
        typeof part.dataBase64 !== 'string' || Buffer.from(part.dataBase64.slice(0,24),'base64').toString('ascii',4,8) !== 'ftyp') throw issue('INPUT');
    const {stagedFile, elements} = prepareMedia(part);
    const fileSize = elements[0].fileElement?.fileSize;
    const nativeCoverFormat = size.mime === 'image/png';
    const extension = nativeCoverFormat ? '.png' : '.jpg';
    const coverPath = stagedFile + extension;
    try {
      if (!fileSize) throw issue('INPUT');
      fs.writeFileSync(coverPath,thumb,{flag:'wx',mode:0o600});
      const digest = bytes => require('node:crypto').createHash('md5').update(bytes).digest('hex');
      const bytes = Buffer.from(part.dataBase64, 'base64');
      const original = nativeMediaPath(bytes, 5, 0, 'mp4', stagedFile);
      let nativeCover = coverPath;
      if (original !== stagedFile && path.basename(path.dirname(original)) === 'Ori') {
        const cache = path.join(path.dirname(path.dirname(original)), 'Thumb');
        fs.mkdirSync(cache, {recursive:true, mode:0o700});
        nativeCover = copyIntoNativeCache(path.join(cache,digest(bytes)+'_0'+extension), coverPath, thumb);
      }
      const videoElement = {fileName:part.name,filePath:original,fileSize,fileTime:part.duration,
        ...(nativeCoverFormat ? {} : {fileFormat:2,fileWidth:part.width,fileHeight:part.height}),videoMd5:digest(bytes),
        thumbPath:new Map([[0,nativeCover]]),thumbMd5:digest(thumb),thumbSize:thumb.length,
        thumbWidth:nativeCoverFormat ? part.width : size.width, thumbHeight:nativeCoverFormat ? part.height : size.height};
      return {stagedFile,elements:[{elementType:5,elementId:'',videoElement}]};
    } catch (cause) { cleanupStaged(stagedFile); throw cause; }
  }
  function prepareVoice(part) {
    const bytes = typeof part.dataBase64 === 'string' && part.dataBase64.length <= 4 * 1024 * 1024
      ? Buffer.from(part.dataBase64, 'base64') : null;
    if (!bytes || bytes.toString('base64') !== part.dataBase64 ||
        !bytes.subarray(0, 10).includes(Buffer.from('#!SILK_V3')) ||
        !Number.isInteger(part.duration) || part.duration < 1 || part.duration > 120) throw issue('INPUT');
    const md5HexStr = require('node:crypto').createHash('md5').update(bytes).digest('hex');
    const fileName = md5HexStr + '.silk';
    const stagedFile = path.join(privateMediaDir('outbox'), 'momo-media-'+require('node:crypto').randomUUID());
    fs.writeFileSync(stagedFile, bytes, {flag:'wx', mode:0o600});
    try {
      const filePath = nativeMediaPath(bytes, 4, 0, 'silk', stagedFile);
      return {stagedFile, elements:[{elementType:4, elementId:'', pttElement:{
        fileName, filePath, md5HexStr, fileSize:String(bytes.length), fileSubId:'', duration:part.duration, formatType:1,
        voiceType:1, voiceChangeType:0, playState:1, canConvert2Text:true, waveAmplitudes:[],
        autoConvertText:0, storeID:0, otherBusinessInfo:{aiVoiceType:0},
      }}]};
    } catch (error) { cleanupStaged(stagedFile); throw error; }
  }
  // Shelf membership comes from the current QQNT account on every read/send.
  // The model gets an opaque reference, never an image URL or local cache path.
  const maxStickerBytes = 8 * 1024 * 1024;
  const hexMd5 = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value.toLowerCase() : '';
  function stickerRef(row) {
    const identity = hexMd5(row.md5) || hexMd5(row.eId) || row.resId;
    if (typeof identity !== 'string' || !identity || identity.length > 512) return '';
    return require('node:crypto').createHash('sha256').update(JSON.stringify([self.uin,identity])).digest('hex');
  }
  async function favoriteShelf(requireConnection) {
    const result = sdkResult(await session.getMsgService().fetchFavEmojiList('', 10000, true, true));
    requireConnection();
    if (!Array.isArray(result.emojiInfoList) || result.emojiInfoList.length > 10000) throw issue('PROVIDER_REJECTED');
    const shelf = new Map();
    for (const row of result.emojiInfoList) {
      const id = row && stickerRef(row);
      if (id && !shelf.has(id)) shelf.set(id,row);
    }
    return shelf;
  }
  async function favoriteBytes(row, requireConnection) {
    const expected = hexMd5(row.md5);
    const valid = bytes => bytes?.length && bytes.length <= maxStickerBytes && imageInfo(bytes)
      && (!expected || require('node:crypto').createHash('md5').update(bytes).digest('hex') === expected);
    for (const entry of [row.emoOriginalPath, row.emoPath]) {
      try {
        const bytes=readNativeFile(entry,maxStickerBytes,expected);
        if (imageInfo(bytes)) return bytes;
      } catch { /* Cloud favorites need not have an original cached on this machine yet. */ }
    }
    let url;
    try { url = new URL(row.url); } catch { throw issue('PROVIDER_REJECTED'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
        !(url.hostname.endsWith('.qpic.cn') || url.hostname === 'gxh.vip.qq.com' || url.hostname === 'multimedia.nt.qq.com.cn')) throw issue('PROVIDER_REJECTED');
    url.protocol = 'https:';
    let res;
    try {
      res = await fetch(url, {redirect:'error',signal:AbortSignal.timeout(7000)});
      if (!res.ok || Number(res.headers.get('content-length')) > maxStickerBytes) throw issue('PROVIDER_REJECTED');
      const chunks = []; let length = 0;
      for await (const chunk of res.body) {
        requireConnection();
        length += chunk.length;
        if (length > maxStickerBytes) throw issue('INPUT');
        chunks.push(chunk);
      }
      const bytes=Buffer.concat(chunks);
      if (valid(bytes)) return bytes;
    } catch (error) {
      requireConnection();
      throw issue('PROVIDER_REJECTED');
    } finally { await res?.body?.cancel().catch(()=>{}); }
    throw issue('PROVIDER_REJECTED');
  }
  async function findFavorite(stickerId,requireConnection) {
    if (typeof stickerId !== 'string' || !/^[0-9a-f]{64}$/.test(stickerId)) throw issue('INPUT');
    const shelf = await favoriteShelf(requireConnection);
    const row = shelf.get(stickerId);
    if (!row) throw issue('PEER_UNVERIFIED');
    return row;
  }
  async function prepareFavorite(stickerId,requireConnection) {
    const row=await findFavorite(stickerId,requireConnection);
    // QQ market faces carry package identity. Custom favorites are QQ pictures
    // with KCUSTOM subtype; never silently send a generic picture or file.
    if (row.isMarkFace) {
      const id=hexMd5(row.eId), pack=Number(row.epId);
      if (!id || !Number.isSafeInteger(pack) || pack<=0) throw issue('PROVIDER_REJECTED');
      let key=row.key;
      if (typeof key !== 'string' || !key) {
        const service=session.getMsgService();
        if (typeof service.getFavMarketEmoticonInfo === 'function') {
          const result=await service.getFavMarketEmoticonInfo(pack,id);
          requireConnection();
          const info=result?.marketFaceElement ?? result;
          if (hexMd5(info?.emojiId ?? info?.eId) === id && Number(info?.emojiPackageId ?? info?.epId) === pack) key=info.key;
        }
      }
      if (typeof key !== 'string' || !key || key.length>512) throw issue('PROVIDER_REJECTED');
      return {elements:[{elementType:11,elementId:'',marketFaceElement:{emojiId:id,emojiPackageId:pack,key,faceName:trimText(row.desc,80)}}]};
    }
    const bytes=await favoriteBytes(row,requireConnection);
    requireConnection();
    const info=imageInfo(bytes);
    const extension=info.mime.split('/')[1];
    const prepared=prepareMedia({name:'sticker.'+extension,mime:info.mime,dataBase64:bytes.toString('base64')},1);
    prepared.elements[0].picElement.summary=trimText(row.desc||row.modifyWord||row.ocrWord,80);
    return prepared;
  }
  async function collectFavorite(p, peer, scope, admission, requireConnection) {
    const {element,bytes}=await readIncomingMedia(p,peer,requireConnection,maxStickerBytes,['image'],false,scope);
    requireConnection();
    const info=imageInfo(bytes);
    if (!info) throw issue('INPUT');
    const digest=require('node:crypto').createHash('md5').update(bytes).digest('hex');
    const market=element.elementType===11 && hexMd5(element.marketFaceElement?.emojiId) && element.marketFaceElement;
    const match=async()=>{
      const rows=await favoriteShelf(requireConnection);
      for (const [id,row] of rows) {
        if (hexMd5(row.md5)===digest || (market && row.isMarkFace && hexMd5(row.eId)===hexMd5(market.emojiId) && Number(row.epId)===Number(market.emojiPackageId))) return id;
      }
    };
    const existing=await match();
    if (existing) return existing;
    const extension=info.mime.split('/')[1];
    const fileName='sticker.'+extension;
    const stagedFile=path.join(privateMediaDir('outbox'),'momo-media-'+require('node:crypto').randomUUID());
    fs.writeFileSync(stagedFile,bytes,{flag:'wx',mode:0o600});
    try {
      await commitOperation(admission,requireConnection);
      const result=await session.getMsgService().addFavEmoji({emojiId:market?market.emojiId:'',
        packageId:market?Number(market.emojiPackageId):0,emojiPath:stagedFile,fileSize:String(bytes.length),
        fileName,md5:digest,isMarkFace:Boolean(market),isOrigin:true});
      requireConnection();
      const code=typeof result?.errCode==='number' ? result.errCode : result?.result;
      if (typeof code==='number' && code!==0) {
        // Another client can save the same sticker between check and add.
        return await match() || null;
      }
      for (let attempt=0;attempt<6;attempt++) {
        if (attempt) { await new Promise(resolve=>setTimeout(resolve,150*attempt));requireConnection(); }
        const confirmed=await match();
        if (confirmed) return confirmed;
      }
      throw issue('OUTCOME_UNKNOWN');
    } finally { fs.rmSync(stagedFile,{force:true}); }
  }
  async function prepareMessage(p, peer, scope, requireConnection) {
    if (!Array.isArray(p.parts) || !p.parts.length || p.parts.length > 16) throw issue('INPUT');
    if (p.parts.some(part => part?.type === 'sticker')) {
      if (p.parts.length !== 1) throw issue('INPUT');
      return prepareFavorite(p.parts[0].stickerId, requireConnection);
    }
    if (p.parts[0]?.type === 'video' && p.parts.length === 1) return prepareVideo(p.parts[0]);
    if (p.parts.length === 1 && p.parts[0]?.type === 'voice') return prepareVoice(p.parts[0]);
    if (p.parts.length === 1 && p.parts[0]?.type === 'attachment') return prepareMedia(p.parts[0]);
    let textLength = 0;
    let members, imageBytes = 0;
    const images = [], elements = [];
    for (const part of p.parts) {
      if (part?.type === 'attachment') {
        if (typeof part.mime !== 'string' || !part.mime.startsWith('image/') ||
            typeof part.dataBase64 !== 'string') throw issue('INPUT');
        imageBytes += Buffer.byteLength(part.dataBase64, 'base64');
        if (imageBytes > 8*1024*1024) throw issue('INPUT');
        images.push([elements.length, part]);
        elements.push(null);
      } else if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        textLength += part.text.length;
        if (textLength > 16000) throw issue('INPUT');
        elements.push(textElement(part.text));
      } else if (part?.type === 'face' && Number.isInteger(part.faceId) && part.faceId >= 0 && part.faceId <= 2047) {
        elements.push({ elementType: 6, elementId: '', faceElement: { faceIndex: part.faceId, faceType: 1 } });
      } else if (part?.type === 'mention' && peer.chatType === 2 && isId(part.qqId)) {
        if (scope && !scope.has(part.qqId)) throw issue('FORBIDDEN');
        members ??= await membersNow(peer.peerUid, requireConnection);
        const member = [...members.values()].find(row => row.uin === part.qqId && isUid(row.uid));
        if (!member) throw issue('PEER_UNVERIFIED');
        const element = textElement('@'+trimText(member.cardName || member.nick || member.uin, 80));
        Object.assign(element.textElement, { atType: 2, atUid: member.uin, atNtUid: member.uid });
        elements.push(element);
      } else if (part?.type === 'quote' && elements.length === 0 && typeof part.messageId === 'string') {
        const result = sdkResult(await session.getMsgService().getMsgsByMsgId(peerArgument(peer), [part.messageId]));
        requireConnection();
        const message = result.msgList?.find(row => row?.chatType === peer.chatType && row.peerUid === peer.peerUid && row.msgId === part.messageId);
        if (!message) throw issue('PEER_UNVERIFIED');
        await assertGroupSenderAllowed(message, peer, scope, requireConnection);
        elements.push({ elementType: 7, elementId: '', replyElement: {
          replayMsgId: message.msgId, replayMsgSeq: String(message.msgSeq ?? message.msgId),
          replyMsgTime: String(message.msgTime ?? '0'),
          ...(isId(message.senderUin) && {senderUid:message.senderUin}),
          ...(isUid(message.senderUid) && {senderUidStr:message.senderUid}),
        } });
      } else throw issue('INPUT');
    }
    if (elements.length === 1 && elements[0].elementType === 7) throw issue('INPUT');
    if (!images.length) return { elements };
    // Resolve the quote and mentions first. Only then stage all images as one
    // QQ message. One receipt owns every temporary file, including on error.
    requireConnection();
    const files = [];
    try {
      for (const [index, part] of images) {
        const {stagedFile, elements:[picture]} = prepareMedia(part);
        files.push(stagedFile);
        elements[index] = picture;
      }
      return {elements, stagedFile:files};
    } catch (error) {
      cleanupStaged(files);
      throw error;
    }
  }
  async function contactUids(peerIds, requireConnection) {
    const resolved = new Map();
    const take = index => {
      if (!(index instanceof Map)) return;
      for (const peerId of peerIds) {
        const uid = index.get(peerId);
        if (!resolved.has(peerId) && isUid(uid) && uid !== self.uid) resolved.set(peerId, uid);
      }
    };
    const converter = session.getUixConvertService();
    const profile = session.getProfileService();
    const missing = () => peerIds.filter(id => !resolved.has(id));
    const readIndexes = async () => {
      if (typeof converter.getUid === 'function') {
        let result;
        try { result = await converter.getUid(missing()); } catch { /* Try the profile index. */ }
        requireConnection();
        take(result?.uidInfo);
      }
      if (resolved.size < peerIds.length) {
        try { take(await profile.getUidByUin('momo-contact-profile', missing())); }
        catch { /* A cold forward index can still be resolved through the active roster. */ }
        requireConnection();
      }
    };
    if (!peerIds.length) return resolved;
    await readIndexes();
    if (resolved.size < peerIds.length && typeof session.getBuddyService().getBuddyListV2 === 'function') {
      const buddies = await session.getBuddyService().getBuddyListV2('0', true, 0);
      requireConnection();
      await readIndexes();
      // A fresh QQ session can enumerate buddies before its forward lookup is warm.
      if (resolved.size < peerIds.length && Array.isArray(buddies?.data) && buddies.data.length <= 1000) {
        const candidates = [...new Set(buddies.data.flatMap(row =>
          Array.isArray(row?.buddyUids) ? row.buddyUids.filter(isUid) : []
        ))];
        if (candidates.length > 10000) throw issue('INBOX_CAPACITY');
        const wanted = new Set(missing());
        for (let index = 0; index < candidates.length && wanted.size; index += 200) {
          const batch = candidates.slice(index, index + 200);
          const result = await converter.getUin(batch);
          requireConnection();
          if (!(result?.uinInfo instanceof Map)) throw issue('PROVIDER_REJECTED');
          for (const uid of batch) {
            const peerId = String(result.uinInfo.get(uid) ?? '');
            if (uid !== self.uid && wanted.delete(peerId)) resolved.set(peerId, uid);
          }
        }
      }
    }
    return resolved;
  }
  async function contactUid(peerId, requireConnection) {
    if (!isId(peerId) || peerId === self.uin) throw issue('INPUT');
    const uid = (await contactUids([peerId], requireConnection)).get(peerId);
    if (!uid) {
      diagnostic('contact_lookup', 1);
      throw issue('PEER_UNVERIFIED');
    }
    return uid;
  }

  async function conversationNames(peerIds, requireConnection) {
    if (!Array.isArray(peerIds) || peerIds.length > 100 ||
        peerIds.some(id => !isId(id) && !groupCode(id))) throw issue('INPUT');
    const requested = [...new Set(peerIds)];
    // A missing contact index or an unavailable group does not erase usable names
    // from the other source. Session withdrawal still aborts the entire result.
    const read = async fn => {
      let result;
      try { result = await fn(); } catch { /* Keep available profile fields. */ }
      requireConnection();
      return result;
    };
    const contacts = requested.filter(id => isId(id) && id !== self.uin);
    const groupIds = new Set(requested.map(groupCode).filter(Boolean));
    const [mapping, groups] = await Promise.all([
      read(() => contactUids(contacts, requireConnection)), groupIds.size ? read(() => groupsNow(requireConnection)) : [],
    ]);
    const uids = mapping ? [...new Set(mapping.values())] : [];
    const profile = session.getProfileService();
    const buddy = session.getBuddyService();
    const [infos, remarks, nicknames] = await Promise.all([
      read(() => profile.getCoreAndBaseInfo('nodeStore', [self.uid, ...uids])),
      uids.length && typeof buddy.getBuddyRemark === 'function' ? read(() => buddy.getBuddyRemark(uids)) : null,
      uids.length && typeof buddy.getBuddyNick === 'function' ? read(() => buddy.getBuddyNick(uids)) : null,
    ]);
    const coreInfo = (uid, uin) => {
      const info = infos instanceof Map ? infos.get(uid) : null;
      const core = info?.coreInfo ?? info;
      if (core?.uid && core.uid !== uid || core?.uin && String(core.uin) !== '0' && String(core.uin) !== uin) return null;
      return core ?? {};
    };
    const result = { selfId: self.uin, conversations: [] };
    const selfNickname = trimText(coreInfo(self.uid, self.uin)?.nick, 160) || self.nickname;
    if (selfNickname) result.selfNickname = selfNickname;
    for (const [peerId, uid] of mapping ?? []) {
      const core = coreInfo(uid, peerId);
      if (!core) continue;
      const nativeRemark = remarks instanceof Map ? remarks.get(uid) : undefined;
      const remark = trimText(nativeRemark ?? core.remark, 160);
      if (!isFriend(uid) && !remark) continue;
      const nickname = trimText(core.nick || (nicknames instanceof Map && nicknames.get(uid)), 160);
      if (nickname || remark) result.conversations.push({ peerId, ...(nickname && { nickname }), ...(remark && { remark }) });
    }
    for (const group of groups ?? []) {
      const groupName = trimText(group.groupName, 160);
      if (groupName && groupIds.has(group.groupCode)) result.conversations.push({peerId:'group:'+group.groupCode, groupName});
    }
    requireConnection();
    return result;
  }
  async function readFriendRemark(uid, requireConnection) {
    const service = session.getBuddyService();
    if (typeof service.getBuddyRemark !== 'function') return undefined;
    const remarks = await service.getBuddyRemark([uid]);
    requireConnection();
    if (!(remarks instanceof Map)) throw issue('PROVIDER_REJECTED');
    return typeof remarks.get(uid) === 'string' ? remarks.get(uid) : undefined;
  }
  function readNativeFile(file, maxBytes, digest) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file ||
        !file.startsWith(dataRoot+path.sep) || fs.realpathSync(file) !== file) throw issue('PROVIDER_REJECTED');
    const handle=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const stat=fs.fstatSync(handle);
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes ||
          stat.nlink !== 1 && !digest || typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw issue('INPUT');
      const bytes=Buffer.alloc(stat.size);
      if (fs.readSync(handle,bytes,0,bytes.length,0)!==bytes.length || fs.fstatSync(handle).size!==stat.size) throw issue('PROVIDER_REJECTED');
      if (digest && require('node:crypto').createHash('md5').update(bytes).digest('hex')!==digest) throw issue('PROVIDER_REJECTED');
      return bytes;
    } finally { fs.closeSync(handle); }
  }

  async function readIncomingMedia(p, peer, requireConnection, maxBytes, allowedKinds, allowPreview=false, scope=null) {
    const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
    if (!safeId(p.messageId) || !safeId(p.elementId)) throw issue('INPUT');
    const service=session.getMsgService();
    let record;
    if (p.forwardElementId !== undefined || p.forwardPath !== undefined) {
      ({mediaRecord:record} = await mergedRows(peer, p, scope, requireConnection, true));
    } else {
      const lookup=sdkResult(await service.getMsgsByMsgId(peerArgument(peer),[p.messageId]));
      requireConnection();
      record=lookup.msgList?.find(row=>row.chatType===peer.chatType&&row.peerUid===peer.peerUid&&row.msgId===p.messageId);
      if (record) await assertGroupSenderAllowed(record, peer, scope, requireConnection);
    }
    const matches=record?.elements?.filter(item=>item?.elementId===p.elementId);
    const element=matches?.length===1 ? matches[0] : null;
    const metadata=element && normalizedElements([element]).attachments[0];
    if (!metadata) throw issue('PEER_UNVERIFIED');
    if (metadata.size>maxBytes || allowedKinds && !allowedKinds.includes(metadata.kind)) throw issue('INPUT');

    const wrap = bytes => {
      const mime = element.elementType === 4 ? 'audio/silk' :
        element.elementType === 5 && bytes.length >= 12 && bytes.toString('ascii',4,8) === 'ftyp' ? 'video/mp4' : imageInfo(bytes)?.mime;
      if (metadata.kind === 'image' && !mime) throw issue('PROVIDER_REJECTED');
      return {record,element,metadata,bytes,mime:mime || 'application/octet-stream'};
    };
    if ([6,11,15,27].includes(element.elementType)) {
      const bytes=await stickerBytes(element,emojiDir,maxBytes,imageInfo,artCache,allowPreview);
      requireConnection();
      return wrap(bytes);
    }

    const pic=element.picElement;
    const cached=pic?.sourcePath || element.fileElement?.filePath || element.pttElement?.filePath || element.videoElement?.filePath;
    const digest=typeof pic?.md5HexStr==='string' && /^[0-9a-f]{32}$/i.test(pic.md5HexStr) ? pic.md5HexStr.toLowerCase() : null;
    // QQNT may already have a complete original and never emit a download completion.
    // Only use that fast path for the authenticated element's content-addressed picture.
    if (digest && typeof cached==='string' && /\/nt_data\/(?:Pic|Emoji)\//.test(cached)) {
      try {return wrap(readNativeFile(cached,maxBytes,digest));}
      catch { /* Missing, partial or stale cache: let the QQ service resolve the original. */ }
    }
    privateMediaDir('downloads');
    const output=downloadPrefix+require('node:crypto').randomUUID();
    activeDownloads.add(output);
    try {
      const complete=await nativeWait(downloadWaiters,()=>service.downloadRichMedia({
        fileModelId:'0',downSourceType:0,downloadSourceType:0,triggerType:1,msgId:record.msgId,
        chatType:peer.chatType,peerUid:peer.peerUid,elementId:p.elementId,thumbSize:0,downloadType:1,filePath:output
      }),value=>{
        if (value?.msgId !== record.msgId || value?.msgElementId !== p.elementId) return false;
        if (value.peerUid && value.peerUid !== peer.peerUid) return false;
        if (value.chatType !== undefined && value.chatType !== peer.chatType) return false;
        // Other concurrent or already timed-out downloads may use the same
        // message/element IDs. Only consume our own generated destination.
        const file = value.filePath;
        if (typeof file === 'string' && file !== output && file !== cached &&
            (file.startsWith(downloadPrefix) || activeDownloads.has(file))) return false;
        return true;
      });
      requireConnection();
      if (String(complete.fileErrCode)!=='0' || (complete.filePath!==output && complete.filePath!==cached)) throw issue('PROVIDER_REJECTED');
      return wrap(readNativeFile(complete.filePath,maxBytes,complete.filePath===cached?digest:null));
    } finally {
      activeDownloads.delete(output);
      try { fs.unlinkSync(output); } catch { /* A late callback cleans up the destination. */ }
    }
  }

  async function fullAction(action,p,echo,requireConnection,admission){
    if (p.forwardElementId !== undefined || p.forwardPath !== undefined || p.forwardOffset !== undefined) {
      if (!['history.list','media.fetch'].includes(action) || !p.forwardElementId ||
          p.messageSequence !== undefined || p.beforeMessageId !== undefined || p.partOffset !== undefined ||
          action === 'media.fetch' && p.forwardOffset !== undefined) throw issue('INPUT');
    }
    await verifyLiveIdentity();requireConnection();
    const scope=p.scopePeerIds===undefined?null:Array.isArray(p.scopePeerIds)&&p.scopePeerIds.length<=200&&p.scopePeerIds.every(id=>action==='groups.list'?!!groupCode(id):isId(id))?new Set(p.scopePeerIds):(()=>{throw issue('INPUT');})();
    if (action === 'stickers.preview') {
      const row=await findFavorite(p.stickerId,requireConnection);
      const bytes=await favoriteBytes(row,requireConnection);
      requireConnection();
      const mime=imageInfo(bytes).mime;
      reply(echo,{name:'sticker.'+mime.split('/')[1],mime,dataBase64:bytes.toString('base64')});
      return;
    }
    if (action === 'stickers.list') {
      const shelf=await favoriteShelf(requireConnection);
      reply(echo,pageResult('stickers',[...shelf].map(([stickerId,row])=>({stickerId,name:trimText(row.desc||row.modifyWord||row.ocrWord,160)})),p,50));
      return;
    }
    if (action === 'contacts.get' || action === 'contacts.remark') {
      const {peerUid:uid} = await nativePeer(p.peerId, requireConnection);
      if (action === 'contacts.remark') {
        if (typeof p.remark !== 'string' || p.remark.length > 80 || p.remark.includes('\0')) throw issue('INPUT');
        const service = session.getBuddyService();
        if (typeof service.setBuddyRemark !== 'function' || typeof service.getBuddyRemark !== 'function') throw issue('PROVIDER_REJECTED');
        await commitOperation(admission, requireConnection);
        sdkResult(await service.setBuddyRemark({ uid, remark: p.remark }));
        for (let attempt = 0; attempt < 5; attempt++) {
          requireConnection();
          if (await currentFriend(uid, p.peerId, requireConnection) && await readFriendRemark(uid, requireConnection) === p.remark) {
            reply(echo, { peerId: p.peerId, remark: p.remark });
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        throw issue('OUTCOME_UNKNOWN');
      }
      const remark = await readFriendRemark(uid, requireConnection);
      const records = await session.getProfileService().getCoreAndBaseInfo('nodeStore', [uid]);
      requireConnection();
      const profile = records instanceof Map ? records.get(uid) : null;
      const core = profile?.coreInfo ?? profile;
      if ((core?.uin && core.uin !== '0' && String(core.uin) !== p.peerId) ||
          (core?.uid && core.uid !== uid)) {
        diagnostic('contact_lookup', 2);
        throw issue('PEER_UNVERIFIED');
      }
      const label = trimText(remark ?? core?.remark, 160);
      diagnostic('contact_lookup', label ? 4 : 5);
      reply(echo, { peerId: p.peerId, nickname: trimText(core?.nick, 160), remark: label });
      return;
    }
    if(action==='contacts.list'){
      const limit=pageLimit(p.limit,200);if(scope?.size===0){reply(echo,{contacts:[]});return;}
      const rows=sdkResult(await session.getBuddyService().getBuddyListV2('0',true,0));requireConnection();
      if(!Array.isArray(rows.data)||rows.data.length>1000)throw issue('INPUT');let uids=[...new Set(rows.data.flatMap(row=>Array.isArray(row.buddyUids)?row.buddyUids.filter(uid=>isUid(uid)&&uid!==self.uid):[]))];
      if(uids.length>10000)throw issue('INBOX_CAPACITY');
      const verifiedNumbers = new Map();
      if (scope) {
        const mapping = await contactUids([...scope], requireConnection);
        for (const [id, uid] of mapping) verifiedNumbers.set(uid,id);
        uids = uids.filter(uid => verifiedNumbers.has(uid));
      }
      const buddy = session.getBuddyService();
      const contacts = [];
      for (let offset=0; offset<uids.length; offset+=200) {
        const batch = uids.slice(offset,offset+200);
        const [infos, remarks, names] = await Promise.all([
          session.getProfileService().getCoreAndBaseInfo('nodeStore',batch),
          buddy.getBuddyRemark?.(batch), buddy.getBuddyNick?.(batch)
        ]);
        requireConnection();
        if (!(infos instanceof Map)) throw issue('PROVIDER_REJECTED');
        const coreOf = uid => infos.get(uid)?.coreInfo ?? infos.get(uid);
        const missing = batch.filter(uid => !isId(coreOf(uid)?.uin) && !verifiedNumbers.has(uid));
        if (missing.length) {
          const resolved = await session.getUixConvertService().getUin(missing);
          requireConnection();
          for (const uid of missing) verifiedNumbers.set(uid,resolved?.uinInfo?.get(uid));
        }
        for (const uid of batch) {
          const core = coreOf(uid);
          const id = isId(core?.uin) ? core.uin : verifiedNumbers.get(uid);
          if (!isId(id) || id===self.uin || core?.uid && core.uid!==uid || scope && verifiedNumbers.get(uid)!==id) continue;
          contacts.push({peerId:id,name:trimText(names?.get(uid) ?? core?.nick),remark:trimText(remarks?.get(uid) ?? core?.remark)});
        }
      }
      reply(echo,pageResult('contacts',contacts,p,200));return;
    }
    if(action==='groups.list'){
      const groups=(scope?.size===0?[]:await groupsNow(requireConnection)).filter(row=>!scope||scope.has(`group:${row.groupCode}`)).map(row=>({peerId:`group:${row.groupCode}`,name:trimText(row.groupName),memberCount:Number.isSafeInteger(row.memberCount)?row.memberCount:0,role:row.memberRole}));reply(echo,pageResult('groups',groups,p,200));return;
    }
    if(action==='friends.listRequests'||action==='friends.respond'){
      const rows=await friendRequests(requireConnection);
      if(action==='friends.listRequests'){
        const limit=pageLimit(p.limit,100),requests=[];
        if(scope?.size===0){reply(echo,pageResult('requests',requests,p,100));return;}
        const pending=rows.filter(row=>row.isDecide===false&&!row.isInitiator);
        for(let index=0;index<pending.length;index+=200){
          const batch=pending.slice(index,index+200),resolved=await session.getUixConvertService().getUin([...new Set(batch.map(row=>row.friendUid))]);requireConnection();
          if(!(resolved?.uinInfo instanceof Map))throw issue('INPUT');
          for(const row of batch){const peerId=resolved.uinInfo.get(row.friendUid);if(isId(peerId)&&(!scope||scope.has(peerId))){requests.push({peerId,requestId:`${row.friendUid}:${row.reqTime}`,name:trimText(row.friendNick),message:trimText(row.extWords,1000)});}}
        }
        reply(echo,pageResult('requests',requests,p,100));return;
      }
      if(!isId(p.peerId)||typeof p.requestId!=='string'||typeof p.approve!=='boolean')throw issue('INPUT');
      const row=rows.find(row=>`${row.friendUid}:${row.reqTime}`===p.requestId&&row.isDecide===false&&!row.isInitiator);if(!row)throw issue('PEER_UNVERIFIED');
      const resolved=await session.getUixConvertService().getUin([row.friendUid]);requireConnection();if(resolved?.uinInfo?.get(row.friendUid)!==p.peerId)throw issue('PEER_UNVERIFIED');
      await commitOperation(admission,requireConnection);await session.getBuddyService().approvalFriendRequest({friendUid:row.friendUid,reqTime:row.reqTime,accept:p.approve});requireConnection();
      const refreshed=await friendRequests(requireConnection),after=refreshed.find(item=>`${item.friendUid}:${item.reqTime}`===p.requestId);
      const decidedAsRequested=p.approve?isFriend(row.friendUid):after?.isDecide===true&&after.reqType===7&&after.isAgreed!==true&&!isFriend(row.friendUid);
      if(!decidedAsRequested)throw issue('OUTCOME_UNKNOWN');reply(echo,{operationStatus:'confirmed',approved:p.approve});return;
    }
    const peer=await nativePeer(p.peerId,requireConnection);
    if (action === 'stickers.collect') {
      const stickerId=await collectFavorite(p,peer,scope,admission,requireConnection);
      if (stickerId) reply(echo,{stickerId,status:'saved'});
      else reply(echo,{errorCode:'PROVIDER_REJECTED'},true);
      return;
    }
    if (action === 'history.list' && p.forwardElementId !== undefined) {
      reply(echo, {messages:await readForwarded(peer,p,scope,requireConnection)});
      return;
    }
    if(action==='history.list'){
      const options = {peerId:p.peerId, scope, partOffset:p.partOffset};
      const limit=pageLimit(p.limit,50);if(p.beforeMessageId!==undefined&&(typeof p.beforeMessageId!=='string'||p.beforeMessageId.length>200))throw issue('INPUT');
      const service = session.getMsgService();
      if (p.partOffset !== undefined && (!Number.isSafeInteger(p.partOffset) || p.partOffset < 0 ||
          p.partOffset > 2147483647 || (p.messageId === undefined && p.messageSequence === undefined))) throw issue('INPUT');
      if (p.messageSequence !== undefined) {
        if (!messageNumber(p.messageSequence) || p.messageId !== undefined || p.beforeMessageId !== undefined) throw issue('INPUT');
        const result = sdkResult(await service.getMsgsBySeqList(peerArgument(peer), [p.messageSequence]));
        requireConnection();
        const rows = (result.msgList ?? []).filter(row => row?.msgSeq === p.messageSequence);
        reply(echo, {messages: await normalizedHistory(rows, peer, requireConnection, options)});
        return;
      }
      if (p.messageId !== undefined) {
        if (typeof p.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(p.messageId) || p.beforeMessageId !== undefined) throw issue('INPUT');
        const result = sdkResult(await service.getMsgsByMsgId(peerArgument(peer), [p.messageId]));
        requireConnection();
        const rows = (result.msgList ?? []).filter(row => row?.msgId === p.messageId);
        reply(echo, { messages: await normalizedHistory(rows, peer, requireConnection, options) });
        return;
      }
      const target = peerArgument(peer);
      const anchor = p.beforeMessageId;
      const inPeer = row => row?.chatType === peer.chatType && row.peerUid === peer.peerUid && typeof row.msgId === 'string';
      // Client order differs across QQ versions; native sequence is monotonic within a conversation.
      const order = (left, right) => {
        if (messageNumber(left.msgSeq) && messageNumber(right.msgSeq)) return Number(BigInt(left.msgSeq) - BigInt(right.msgSeq));
        return Number(left.msgTime || 0) - Number(right.msgTime || 0);
      };
      let boundary = null;
      if (anchor) {
        const exact = sdkResult(await service.getMsgsByMsgId(target, [anchor]));
        requireConnection();
        boundary = exact.msgList?.find(row => inPeer(row) && row.msgId === anchor);
        if (!boundary) throw issue('PEER_UNVERIFIED');
      }
      const result = sdkResult(anchor || typeof service.getAioFirstViewLatestMsgs !== 'function'
        ? await service.getMsgsIncludeSelf(target, anchor ?? '0', anchor ? limit + 1 : limit, true)
        : await service.getAioFirstViewLatestMsgs(target, limit));
      requireConnection();
      if (!Array.isArray(result.msgList) || result.msgList.length > 1000) throw issue('PROVIDER_REJECTED');
      const page = result.msgList.filter(row => inPeer(row) &&
        (!boundary || row.msgId !== anchor && order(row, boundary) < 0)).sort(order).slice(-limit);
      const messages = await normalizedHistory(page, peer, requireConnection, options);
      const more = result.needContinueGetMsg === true || (result.needContinueGetMsg !== false && page.length === limit);
      reply(echo, { messages, ...(more && page.length ? {cursor:page[0].msgId} : {}) });
      return;
    }
    if(action==='groups.members'||action==='groups.manage'){
      if(peer.chatType!==2)throw issue('INPUT');const members=await membersNow(peer.peerUid,requireConnection);
      if (action === 'groups.members') {
        if (p.memberId !== undefined && (!isId(p.memberId) || p.cursor !== undefined)) throw issue('INPUT');
        const matches = [...members.values()].filter(row => isId(row?.uin) && (!p.memberId || row.uin === p.memberId) && (!scope || scope.has(row.uin)));
        const page = pageResult('members', matches, p, 200);
        const friends = page.members.map(row => row.uid).filter(uid => isUid(uid) && isFriend(uid));
        const buddy = session.getBuddyService();
        const remarks = friends.length && typeof buddy.getBuddyRemark === 'function' ? await buddy.getBuddyRemark(friends) : null;
        requireConnection();
        page.members = page.members.map(row => ({
          peerId:row.uin, name:trimText(row.nick), card:trimText(row.cardName), role:row.role,
          ...(remarks instanceof Map && remarks.has(row.uid) ? {remark:trimText(remarks.get(row.uid),160)} : {}),
        }));
        reply(echo, page);
        return;
      }
      const selfRole=members.get(self.uid)?.role;if(![3,4].includes(selfRole))throw issue('FORBIDDEN');const svc=session.getGroupService();let result;
      if(p.operation==='setName'&&typeof p.name==='string'&&p.name.trim()&&p.name.length<=60){await commitOperation(admission,requireConnection);result=await svc.modifyGroupName(peer.peerUid,p.name,false);}
      else if(p.operation==='muteAll'&&typeof p.enabled==='boolean'){await commitOperation(admission,requireConnection);result=await svc.setGroupShutUp(peer.peerUid,p.enabled);}
      else if(['muteMember','kickMember'].includes(p.operation)&&isId(p.memberId)){
        const member=[...members.values()].find(row=>row.uin===p.memberId);if(!member||!isUid(member.uid)||member.uid===self.uid||!Number.isInteger(member.role)||member.role>=selfRole)throw issue('FORBIDDEN');
        requireConnection();
        if(p.operation==='muteMember'&&Number.isInteger(p.durationSeconds)&&p.durationSeconds>=0&&p.durationSeconds<=2592000){await commitOperation(admission,requireConnection);result=await svc.setMemberShutUp(peer.peerUid,[{uid:member.uid,timeStamp:p.durationSeconds}]);}
        else if(p.operation==='kickMember'){await commitOperation(admission,requireConnection);await svc.kickMember(peer.peerUid,[member.uid],false,'');requireConnection();const after=await membersNow(peer.peerUid,requireConnection);if(after.has(member.uid))throw issue('OUTCOME_UNKNOWN');reply(echo,{operationStatus:'confirmed'});return;}
        else throw issue('INPUT');
      }else throw issue('INPUT');
      requireConnection();sdkResult(result);reply(echo,{operationStatus:'provider_accepted'});return;
    }
    if(action==='media.fetch'||action==='media.incoming'){
      const media=await readIncomingMedia(p,peer,requireConnection,(action==='media.incoming'?10:8)*1024*1024,undefined,action==='media.incoming',scope);
      reply(echo,{name:media.metadata.name,kind:media.metadata.kind,mime:media.mime,dataBase64:media.bytes.toString('base64')});
      return;
    }
    if(!['private.send','group.send','media.send','message.send'].includes(action))throw issue('INPUT');
    if (submittedSends.has(echo)) return;
    if (submittedSends.size >= 10000) throw issue('INBOX_CAPACITY');
    if(action==='private.send'&&peer.chatType!==1||action==='group.send'&&peer.chatType!==2)throw issue('INPUT');
    let prepared;
    if (action === 'message.send' && p.parts?.[0]?.type === 'forward_single') {
      if (p.parts.length !== 1 || typeof session.getMsgService().forwardMsg !== 'function') throw issue('PROVIDER_REJECTED');
      const part=p.parts[0], source = part.sourcePeerId && part.sourcePeerId !== p.peerId
        ? await nativePeer(part.sourcePeerId,requireConnection) : peer;
      const [record]=await forwardRecords(source,[part.messageId],scope,requireConnection);
      prepared={forwardSingle:{messageId:record.msgId,source}};
    }
    else if (action === 'message.send' && p.parts?.[0]?.type === 'forward') {
      if (p.parts.length !== 1) throw issue('INPUT');
      const rows=await forwardRecords(peer,p.parts[0].messageIds,scope,requireConnection);
      diagnostic('forward_prepare');
      prepared=await prepareMerged(peer,rows,requireConnection);
      diagnostic('forward_prepared',prepared.forwardRows?0:1);
      const origins=rows.map(forwardOrigin);
      if(origins.every(Boolean) && new Set(origins).size===rows.length) {
        prepared.origins=JSON.stringify(origins);
        // QQNT may return an entire merged list newest-first. Arbitrary permutations are not proof.
        prepared.reversedOrigins=JSON.stringify([...origins].reverse());
      }
    }
    else if (action === 'media.send') prepared = prepareMedia(p);
    else if (action === 'message.send') prepared = await prepareMessage(p, peer, scope, requireConnection);
    else {
      if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 32000) throw issue('INPUT');
      prepared = { elements: [textElement(p.text)] };
    }
    let forward;
    if (action==='message.send' && ['forward','forward_single'].includes(p.parts[0]?.type)) {
      const source=prepared.forwardSingle?.source ?? peer;
      const ids=prepared.forwardSingle ? [prepared.forwardSingle.messageId] : p.parts[0].messageIds;
      forward={source:peerArgument(source), ids, resource:forwardResource(prepared.elements), anchors:prepared.origins, reversed:prepared.reversedOrigins,
        bound:null, floor:null, expires:now()+30000};
      try {
        const latest=await recentForwardRecords(peer);
        if(latest) {
          const seqs=latest.map(r=>messageNumber(r.msgSeq)).filter(Boolean).map(v=>BigInt(v));
          if(seqs.length || latest.length===0)forward.floor=seqs.reduce((max,v)=>v>max?v:max,0n);
        }
      } catch { /* Correlated QQ callbacks remain available without a history watermark. */ }
      requireConnection();
    }
    const { elements, stagedFile } = prepared;
    const messages=session.getMsgService();let unique;try{unique=String(await messages.generateMsgUniqueId(peer.chatType,session.getMSFService().getServerTime()));requireConnection();}catch(cause){cleanupStaged(stagedFile);throw cause;}
    if(!unique||outgoing.has(unique)||outgoing.size>=512){cleanupStaged(stagedFile);throw issue('NATIVE_CORRELATION_FAILED');}
    try {
      if (peer.chatType === 1 && !await currentFriend(peer.peerUid, p.peerId, requireConnection)) throw issue('PEER_UNVERIFIED');
      await commitOperation(admission,requireConnection);
    } catch(cause) { cleanupStaged(stagedFile);throw cause; }
    if(outgoing.has(unique)){cleanupStaged(stagedFile);throw issue('NATIVE_CORRELATION_FAILED');}
    if(forward && (forward.anchors || forward.resource))for(const previous of outgoing.values()){
      const other=previous.forward;
      if(previous.peerUid===peer.peerUid && previous.chatType===peer.chatType && other &&
          ((forward.anchors && (other.anchors===forward.anchors || other.anchors===forward.reversed)) || (forward.resource && other.resource===forward.resource))){
        // Even after one overlapping command finishes, its card remains in the other's history window.
        forward.ambiguous=true;previous.forward.ambiguous=true;
      }
    }
    submittedSends.add(echo);outgoing.set(unique,{echo,peerUid:peer.peerUid,chatType:peer.chatType,stagedFile,forward,done:false});
    try{const destination={...peerArgument(peer),guildId:unique};
      if(forward){
        diagnostic('forward_dispatch');
        // The first poll runs on a later event-loop turn, after the native write below.
        verifyMergedReceipt(unique,outgoing.get(unique));
      }
      let result;
      if (prepared.forwardSingle) {
        const {messageId,source}=prepared.forwardSingle;
        result=await messages.forwardMsg([messageId],peerArgument(source),[destination],new Map());
      } else if (prepared.forwardRows) {
        result=await messages.multiForwardMsgWithComment(prepared.forwardRows,peerArgument(peer),destination,[],new Map());
      } else {
        result=await messages.sendMsg('0',destination,elements,new Map());
      }
      const perMessageError=prepared.forwardSingle && result?.detailErr instanceof Map
        && [...result.detailErr.values()].some(code => Number.isInteger(code) && code !== 0);
      if(perMessageError || Number.isInteger(result?.result)&&result.result!==0){const pending=outgoing.get(unique);if(pending&&!pending.done){pending.done=true;outgoing.delete(unique);cleanupStaged(stagedFile);reply(echo,{},true);}}}catch{/* Submission ambiguity keeps original correlation and file until stop/receipt. */}
  }

  async function onebot(params) {
    if (!connected || !active || !self) throw issue('PLUGIN_UNAVAILABLE');
    const ownedAttempt = attemptId;let operation=null;
    const requireConnection = () => { requireAttempt(ownedAttempt); if (!connected) throw issue('PLUGIN_UNAVAILABLE');if(operation?.cancelled)throw issue('ATTEMPT_CANCELLED'); };
    const { action, echo } = params;
    if (typeof echo !== 'string' || !echo || echo.length > 200) throw issue('INPUT');
    if(operationStates.has(echo))throw issue('INPUT');operation={echo,submitted:false,cancelled:false};operationStates.set(echo,operation);
    try{
    if (action === 'names.lookup') {
      await verifyLiveIdentity();
      try { reply(echo, await conversationNames(params.params?.peerIds, requireConnection)); }
      catch (cause) { reply(echo, { errorCode: cause?.code === 'INPUT' ? 'INPUT' : 'PROVIDER_REJECTED' }, true); }
      return { attemptId };
    }
    if (action === 'get_login_info') { await verifyLiveIdentity(); requireConnection(); reply(echo, { user_id: self.uin }); return { attemptId }; }
    if (['stickers.list','stickers.preview','stickers.collect','contacts.list','contacts.get','contacts.remark','history.list','private.send','group.send','media.send','message.send','media.fetch','media.incoming','friends.listRequests','friends.respond','groups.list','groups.members','groups.manage'].includes(action)) { const admission=operation;try{await fullAction(action,params.params??{},echo,requireConnection,admission);}catch(cause){if(!admission.submitted&&['INPUT','FORBIDDEN','PEER_UNVERIFIED','PROVIDER_REJECTED','ATTEMPT_CANCELLED'].includes(cause?.code)){reply(echo,{errorCode:cause.code},true);}else throw cause;}return {attemptId}; }
    if (action !== 'send_private_msg' || !isId(params.params?.user_id) || params.params.user_id === self.uin || typeof params.params.message !== 'string' || !params.params.message.trim() || params.params.message.length > 32000) throw issue('INPUT');
    if (submittedSends.has(echo)) return { attemptId };
    if (submittedSends.size >= 10000 || outgoing.size >= 512) throw issue('INBOX_CAPACITY');
    await verifyLiveIdentity();
    const {peerUid} = await nativePeer(params.params.user_id, requireConnection);
    const messages = session.getMsgService();
    const unique = String(await messages.generateMsgUniqueId(1, session.getMSFService().getServerTime()));
    // Nothing asynchronous may intervene between this final ownership check
    // and the native side effect. Cancel can happen during either lookup.
    requireConnection();
    if (!await currentFriend(peerUid, params.params.user_id, requireConnection)) throw issue('PEER_UNVERIFIED');
    if (!unique || outgoing.has(unique)) throw issue('NATIVE_CORRELATION_FAILED');
    await commitOperation(operation,requireConnection);
    submittedSends.add(echo); outgoing.set(unique, { echo, peerUid, done: false });
    try {
      const result = await messages.sendMsg('0', { chatType: 1, peerUid, guildId: unique }, [{ elementType: 1, elementId: '', textElement: { content: params.params.message, atType: 0, atUid: '', atTinyId: '', atNtUid: '' } }], new Map());
      if (Number.isInteger(result?.result) && result.result !== 0) { const pending=outgoing.get(unique); if (pending && !pending.done) { pending.done=true; outgoing.delete(unique); reply(echo, {}, true); } }
    } catch { /* An ambiguous native submission never becomes a false failure. */ }
    return { attemptId };
    }catch(cause){if(active&&connected&&operation.cancelled&&!operation.submitted&&cause?.code==='ATTEMPT_CANCELLED'){reply(echo,{errorCode:'ATTEMPT_CANCELLED'},true);return{attemptId};}throw cause;}finally{operation.commitReject?.();operationStates.delete(echo);}
  }
  async function verifyLiveIdentity() {
    if (!self || !connected || !active || nativeDisconnected || !sessionReady || !startupComplete || (expectedSelfId && self.uin !== expectedSelfId)) throw issue('IDENTITY_UNVERIFIED');
  }

  return {
    async request(method, params = {}) {
      if (method === 'prepare') return prepare(params.attemptId, params.expectedSelfId, params.restoreSession);
      if(method==='cancelChannel'||method==='commitChannel'){
        requireAttempt(params.attemptId);if(typeof params.echo!=='string'||!params.echo||params.echo.length>200)throw issue('INPUT');const op=operationStates.get(params.echo);
        if(method==='cancelChannel'){if(op&&!op.submitted){op.cancelled=true;op.commitReject?.();}const submitted=op?.submitted===true||[...outgoing.values()].some(item=>item.echo===params.echo);return{attemptId,cancelled:!submitted,submitted};}
        if(!op||op.cancelled||op.submitted||!op.commitResolve)throw issue('ATTEMPT_CANCELLED');op.commitResolve();return{attemptId,committed:true};
      }
      if (method === 'onebot') return onebot(params);
      if (method === 'status') return { attemptId, connected, selfId: connected ? self.uin : null };
      if (method === 'cancel' || method === 'stop') {
        if (params.attemptId !== undefined && params.attemptId !== attemptId) throw issue('ATTEMPT_CANCELLED');
        active = false; connected = false;
        for(const op of operationStates.values()){if(!op.submitted){op.cancelled=true;op.commitReject?.();}}
        for(const collection of [groupWaiters,buddyWaiters,downloadWaiters])for(const waiter of [...collection])waiter.cancel?.();
        try { login?.abortPolling(); login?.cancel(); } catch {}
        connectResolve?.({ attemptId }); connectResolve = null;
        if (method === 'stop') { stopped = true; try { startup?.stop?.(); } catch {} }
        return { attemptId, stopped: method === 'stop' };
      }
      requireAttempt(params.attemptId);
      if (method === 'connect') {
        if (connectPromise) return connectPromise;
        connectPromise = new Promise(resolve => { connectResolve = resolve; });
        diagnostic('transport_connect');
        if (login.connect() !== true) throw issue('NATIVE_CONNECT_FAILED');
        return connectPromise;
      }
      if (method === 'requestQr') { requestQr(); return { attemptId }; }
      throw issue('METHOD');
    },
  };
}

function boot() {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const root = fs.realpathSync(config.privateRoot);
  const within = value => typeof value === 'string' && fs.realpathSync(value).startsWith(root + path.sep);
  // The barrier deliberately denies even metadata for the synthetic canary.
  // Its parent is canonical; the trusted parent process pins the file itself.
  const canary = config.canaryPath;
  if (config.schemaVersion !== 1 || !within(config.dataRoot) || !within(config.wrapperPath) || typeof canary !== 'string' || !path.isAbsolute(canary) || path.normalize(canary) !== canary || !canary.startsWith(root + path.sep) || (fs.realpathSync(path.dirname(canary)) !== root && !within(path.dirname(canary)))) throw issue('RESOURCE_INVALID');
  try { fs.readFileSync(config.canaryPath); throw issue('RESOURCE_INVALID'); }
  catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw issue('RESOURCE_INVALID'); }
  for (const [key, value] of Object.entries(config.expectedNativeABI)) if (process.versions[key === 'node' ? 'node' : key] !== value) throw issue('RESOURCE_INVALID');
  for (const name of ['global', 'downloads', 'home']) fs.mkdirSync(path.join(config.dataRoot, name), { recursive: true, mode: 0o700 });
  os.homedir = () => path.join(config.dataRoot, 'home'); syncBuiltinESMExports();
  const native = { exports: {} }; process.dlopen(native, config.wrapperPath);
  const write = value => process.stdout.write('MOMO_QQ_IPC ' + JSON.stringify(value) + '\n');
  const worker = createNativeWorker({ api: native.exports, dataRoot: config.dataRoot, emojiDir:path.join(path.dirname(process.execPath),"../Resources/app/resource/default-emojis"), send: write });
  let buffer = '', inflight = 0;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) process.exit(81);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let input; try { input = JSON.parse(raw); } catch { continue; }
      if (!input || typeof input.id !== 'string' || input.id.length > 200 || ++inflight > 32) process.exit(81);
      Promise.resolve().then(() => worker.request(input.method, input.params)).then(result => {
        write({ id: input.id, result });
        if (input.method === 'stop') setTimeout(() => process.exit(0), 10);
      }, () => write({ id: input.id, error: { code: 'RUNTIME_FAILED' } })).finally(() => { inflight--; });
    }
  });
  process.stdin.on('end', () => { void worker.request('stop').finally(() => process.exit(0)); });
  process.on('uncaughtException', () => { write({ event: 'state', data: { status: 'error', code: 'RUNTIME_FAILED' } }); process.exit(82); });
}
module.exports = { createNativeWorker };
if (require.main === module) { try { boot(); } catch { process.stderr.write('MOMO_QQ_WORKER_START_FAILED\n'); process.exit(80); } }
