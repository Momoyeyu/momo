import {randomUUID} from 'node:crypto';
import {WindowReader} from './window-reader.mjs';
import {WindowSelection} from './window-selection.mjs';
import {controlEvidence, controlReceipt, desktopCommand, isPointerGesture} from './window-controls.mjs';
import {gameScope,gameIdentity,validateGamePulse,canSteer} from './game-window.mjs';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
export const CAPTURE_TIMEOUT_MS = 12_000;
const guideDrawn = '{"guideDrawn":1}\n';
const actionSpeeds = ['deliberate','balanced','fast'];
const rectKeys = ['x','y','width','height'];
const validBounds = rect => rectKeys.every(k=>Number.isFinite(rect?.[k]))&&rect.width>0&&rect.height>0;
const sameBounds = (a,b) => validBounds(a)&&rectKeys.every(k=>a[k]===b?.[k]);
const validWindowId = value => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const validBundle = value => typeof value === 'string' && /^[a-z\d][a-z\d._-]{0,199}$/i.test(value);

/** Use a separate helper action so older helpers cannot silently return all window titles. */
async function foregroundTarget(control, {foreground,blocked,purpose,windowId,ownerPid}) {
  const pinned=windowId!==undefined||ownerPid!==undefined;
  if(foreground!==true||purpose!==undefined||!Array.isArray(blocked)||blocked.length>256||
     !blocked.every(validBundle)||pinned&&(!validWindowId(windowId)||!validWindowId(ownerPid)))
    throw Error('INVALID_SCOPE');
  const excluded=blocked.map(name=>name.toLowerCase());
  const result=await control.invoke({action:'foreground',foreground:true,blocked:excluded,
                                     ...(pinned&&{windowId,ownerPid})});
  if(result?.foregroundProtocol!==1||result.observationProtocol!==1)throw Error('NATIVE_UNAVAILABLE');
  if(result.screenPermission!==true)throw Error('SCREEN_PERMISSION_REQUIRED');
  if(result.inputPermission!==true)throw Error('INPUT_PERMISSION_REQUIRED');
  if(!Array.isArray(result.targets)||result.targets.length!==1)throw Error('FOCUSED_WINDOW_UNAVAILABLE');
  const target=result.targets[0];
  if(!validWindowId(target?.windowId)||!validWindowId(target.ownerPid)||!validBounds(target.bounds)||
     !validBundle(target.bundleId)||excluded.includes(target.bundleId.toLowerCase())||
     typeof target.path!=='string'||!target.path.startsWith('/')||target.gameInstance!==undefined)
    throw Error('TARGET_DENIED');
  if(pinned&&(windowId!==target.windowId||ownerPid!==target.ownerPid))throw Error('TARGET_NOT_FOREGROUND');
  const {name,path,bundleId,bounds}=target;
  const only={windowId:target.windowId,ownerPid:target.ownerPid,name,path,bundleId,bounds};
  const features={foregroundProtocol:1,observationProtocol:1,screenPermission:true,inputPermission:true};
  for(const key of ['readSessionProtocol','locateProtocol','liveWindowProtocol','changeWaitProtocol'])
    if(result[key]===1)features[key]=1;
  return {...features,targets:[only]};
}
const views = new Set(['window','overview','status','changes','region','locate','control']);
const missedLabels = new Set(['missing','ambiguous','unavailable']);
function checkPixelCoverage(command, {signature, bounds, sourceRect}) {
  // A delta carries full-window hashes, but the model saw only the returned crop.
  const {w,h} = signature;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 1 || h < 1 || w*h > 20_000_000)
    throw Error('STALE_OBSERVATION');
  const area = sourceRect ?? {x:0,y:0,width:w,height:h};
  if (!rectKeys.every(k=>Number.isSafeInteger(area[k])) || !validBounds(area) ||
      (signature.crop !== undefined && !sameBounds(area,signature.crop)) ||
      area.x < 0 || area.y < 0 || area.x + area.width > w ||
      area.y + area.height > h) throw Error('STALE_OBSERVATION');
  const {x,y,width=0,height=0} = command;
  const left = area.x * bounds.width / w;
  const top = area.y * bounds.height / h;
  const right = (area.x + area.width) * bounds.width / w;
  const bottom = (area.y + area.height) * bounds.height / h;
  if (command.action === 'guide' && command.shape === 'path') {
    // The margin covers the start ring, rounded stroke and arrowhead.
    // A change read can contain hashes outside the actual display crop.
    const xs = command.points.map(p=>p.x), ys = command.points.map(p=>p.y);
    const l = Math.floor(Math.min(...xs))-10, r = Math.ceil(Math.max(...xs))+10;
    const t = Math.floor(Math.min(...ys))-10, b = Math.ceil(Math.max(...ys))+10;
    if (l < left || t < top || r > right || b > bottom || Math.max(r-l,b-t)>320 ||
        (r-l)*(b-t)>49152) throw Error('INVALID_COORDINATE');
    return {x:left,y:top,width:right-left,height:bottom-top};
  }
  const contains = (px,py) => Number.isFinite(px) && Number.isFinite(py) &&
    px >= left && py >= top && px < right && py < bottom;
  if (!contains(x,y) || x + width > right || y + height > bottom ||
      (command.action === 'drag' && !contains(command.toX,command.toY)))
    throw Error('INVALID_COORDINATE');
  return {x:left,y:top,width:right-left,height:bottom-top};
}
const validLabel = text => typeof text === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text) &&
  text.trim().length > 0 && Array.from(text.trim()).length <= 64;
function locateResult(result) {
  // A search is evidence, never an instruction to click. The helper writes an
  // image only for one unambiguous result. Never read its temporary full input.
  if (result.view !== 'locate') throw new Error('CAPTURE_FAILED');
  const {match, bounds} = result;
  if (missedLabels.has(match)) return {match,bounds,view:'locate'};
  if (match !== 'unique' || !validBounds(result.labelRect)) throw new Error('CAPTURE_FAILED');
  const {sourceWidth, sourceHeight, labelRect, sourceRect} = result;
  const full = {x:0,y:0,width:sourceWidth,height:sourceHeight};
  const contained = (rect, parent) => validBounds(rect) &&
    Object.keys(rect).length === 4 && rectKeys.every(key => Number.isSafeInteger(rect[key])) &&
    rect.x >= parent.x && rect.y >= parent.y &&
    rect.x + rect.width <= parent.x + parent.width && rect.y + rect.height <= parent.y + parent.height;
  if (sourceRect === null || !contained(full, full) || sourceWidth*sourceHeight > 20_000_000 ||
      !contained(sourceRect ?? full, full) || !contained(labelRect, sourceRect ?? full))
    throw new Error('CAPTURE_FAILED');
  return {match, bounds, view:'locate', sourceWidth, sourceHeight, labelRect, ...(sourceRect && {sourceRect})};
}
export class NativeControl {
 constructor(checkPermit,execute=null,beginCapture=null){
  this.checkPermit=checkPermit;
  this.beginCapture=beginCapture??(permit=>{
   checkPermit(permit);
   return ()=>checkPermit(permit);
  });
  this.execute=execute;
  this.children=new Set();
  this.pulses=new Set();
  this.gameReady=false;
  this.generation=0;
  this.version=0;
  this.observed=0;
  this.binding=null;
  this.busyBinding=null;
 }
 async invoke(input) {
  if (this.execute) return this.execute(input);
  const binary=process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  if (!binary) throw new Error('NATIVE_RESOURCE_NOT_PREPARED');
  if(input.action==='confirm_live') {
   if(!this.reader||this.reader.closed)throw Error('REVOKED');
   return this.reader.confirmLive();
  }
  if(input.action==='observe' && this.reuseReads && !input.purpose) {
   if(!this.reader || this.reader.closed) {
    const binding=this.binding;
    const reader=new WindowReader(binary,{
     timeoutMs:CAPTURE_TIMEOUT_MS, idleMs:this.liveWindow ? 15_000 : 10_000,
     onLoss:()=>this.loseLive(binding,reader),
    });
    this.reader=reader;
   }
   return this.reader.read(input);
  }
  const pulse=input.action==='game';
  const leased=pulse||input.inputLease===true;
  const early=leased && input.guideAckProtocol===1 && ['point','guide'].includes(input.action);
  const payload=JSON.stringify(input);
  return new Promise((resolve,reject)=>{
   let acknowledged=false, guideDeadline;
   const child=execFile(binary,[],{timeout:pulse ? 4700 : CAPTURE_TIMEOUT_MS,maxBuffer:1024*1024},(error,stdout)=>{
    this.children.delete(child);
    this.pulses.delete(child);
    if(this.guide===child)this.guide=null;
    clearTimeout(guideDeadline);
    if(acknowledged)return;
    let result;
    try { result=JSON.parse(stdout); }
    catch { reject(new Error(pulse?'GAME_INPUT_INTERRUPTED':'NATIVE_HELPER_FAILED')); return; }
    if(error||result.error)reject(new Error(result.error||(pulse?'GAME_INPUT_INTERRUPTED':'NATIVE_HELPER_FAILED')));
    else if(early)reject(new Error('NATIVE_HELPER_FAILED'));
    else resolve(result);
   });
   this.children.add(child);
   if(early) {
    // Only the two non-input actions can acknowledge on paint. Keep the
    // child and its EOF lease owned until it actually closes. Ordinary
    // commands always require the final reply and successful process exit.
    let line='';
    child.stdout.on('data',chunk=>{
     if(acknowledged||line===null||child.stdin.writableEnded)return;
     line+=chunk;
     if(!guideDrawn.startsWith(line)){line=null;return;}
     if(line!==guideDrawn)return;
     acknowledged=true;
     this.guide=child;
     guideDeadline=setTimeout(()=>child.kill('SIGKILL'),Math.max(0,Math.min(1600,input.expiresAt-Date.now())));
     resolve({indicated:true,executed:false});
    });
   }
   // A one-line request keeps stdin open while the helper can deliver
   // input. Closing the pipe interrupts it even if the host exits.
   child.stdin.on('error',()=>{}); // An early helper exit is reported by the callback.
   if(leased){
    this.pulses.add(child);
    child.stdin.write(payload+'\n');
   }else child.stdin.end(payload);
  });
 }
 async targets(scope={}) {
  if('foreground' in scope)return foregroundTarget(this,scope);
  const {windowId,ownerPid}=scope;
  const options=gameScope(scope.purpose);
  if(windowId===undefined&&ownerPid===undefined)return this.invoke({action:'targets',...options});
  if(!Number.isInteger(windowId)||windowId<1||!Number.isInteger(ownerPid)||ownerPid<1)throw new Error('TARGET_GONE');
  return this.invoke({action:'targets',windowId,ownerPid,...options});
 }
 async permissionStatus(kind){if(kind!==undefined&&!['screen','input'].includes(kind))throw new Error('INVALID_SCOPE');return this.invoke({action:'permissions',kind});}
 /** Read the composited display without creating an application binding or input version. */
 async screen(permit,blocked=[]){
  this.checkPermit(permit);
  const generation=this.generation;
  const check=()=>{
   if(generation!==this.generation)throw new Error('REVOKED');
   if(this.liveHandoff)throw Error('USER_TAKEOVER');
  };
  check();
  if(this.liveReadId) {
   if(this.busyBinding)throw Error('NATIVE_UNAVAILABLE');
   await this.confirmLive(this.binding);
   check();
  }
  if(this.guide) { await this.stopChild(this.guide); check(); }
  const root=await mkdtemp(join(tmpdir(),'momo-screen-'));
  let checkCapture,frame;
  try{
   check();
   const output=join(root,'frame.png');
   checkCapture=this.beginCapture(permit);
   const result=await this.invoke({action:'screen',output,blocked});
   check();
   checkCapture();
   frame={...result,data:(await readFile(output)).toString('base64')};
  }finally{await rm(root,{recursive:true,force:true});}
  check();
  checkCapture();
  return frame;
 }

 async start(params) {
  await this.stop();
  if('foreground' in params&&(params.foreground!==true||params.permissions?.length!==1||
      params.permissions[0]!=='observe'||params.purpose!==undefined))throw Error('INVALID_SCOPE');
  if(!Number.isInteger(params.windowId)||!Number.isInteger(params.ownerPid)||!params.permissions?.includes('observe')||
     (params.actionSpeed!==undefined&&!actionSpeeds.includes(params.actionSpeed))||
     params.permissions.some(p=>!['observe','interact'].includes(p)))throw new Error('INVALID_SCOPE');
  const generation=this.generation;
  const {targets,observationProtocol,locateProtocol,controlProtocol,inputProtocol,pointProtocol,guideProtocol,
         guidePathProtocol,guideAckProtocol,pointerProtocol,textSelectionProtocol,fieldTraversalProtocol,
         actionSpeedProtocol,horizontalScrollProtocol,
         gameInputProtocol,readSessionProtocol,liveWindowProtocol,changeWaitProtocol}=await this.targets(params);
  this.checkPermit(params.permit);
  if(generation!==this.generation)throw new Error('REVOKED');
  const target=targets.find(t=>t.windowId===params.windowId&&t.ownerPid===params.ownerPid);
  if(!target?.bundleId||!target.path)throw new Error('TARGET_GONE');
  if(params.bundleId!==undefined&&(target.bundleId!==params.bundleId||target.path!==params.path))throw new Error('APP_IDENTITY_CHANGED');
  const game=params.purpose==='minecraft';
  if (game) {
    if (observationProtocol!==1 || gameInputProtocol!==1) throw new Error('INVALID_SCOPE');
    if (gameIdentity(target).gameInstance!==params.gameInstance) throw new Error('APP_IDENTITY_CHANGED');
  } else if (target.gameInstance!==undefined) throw new Error('INVALID_SCOPE');
  this.binding={...target,...gameScope(params.purpose),permissions:[...params.permissions],bindingId:randomUUID()};
  this.windowProtocol=observationProtocol===1;
  this.foregroundOnly=params.foreground===true;
  this.reuseReads=!game&&this.windowProtocol&&readSessionProtocol===1;
  this.liveWindow=this.reuseReads&&params.liveWindow===true&&liveWindowProtocol===1;
  this.changeWait=this.liveWindow&&changeWaitProtocol===1;
  this.canLocate=!game&&this.windowProtocol&&locateProtocol===1;
  this.canControl=!game&&this.windowProtocol&&controlProtocol===1&&params.permissions.includes('interact');
  this.guardInput=!game&&this.windowProtocol&&inputProtocol===1&&params.permissions.includes('interact');
  this.canPoint=this.canControl&&this.guardInput&&pointProtocol===1;
  this.canGuide=this.guardInput&&guideProtocol===1;
  this.canGuidePath=this.canGuide&&guidePathProtocol===1;
  this.canPointer=this.guardInput&&pointerProtocol===1;
  this.canHorizontalScroll=this.guardInput&&horizontalScrollProtocol===1;
  this.selection=this.guardInput&&params.textSelection===true&&textSelectionProtocol===1
    ? new WindowSelection(fieldTraversalProtocol===2) : undefined;
  this.actionSpeed=this.guardInput&&actionSpeedProtocol===1 ? params.actionSpeed??'balanced' : undefined;
  this.earlyGuide=(this.canPoint||this.canGuide)&&guideAckProtocol===1;
  if(game)return {active:true,bindingId:this.binding.bindingId,observationProtocol:1,gameInputProtocol:1};
  return {active:true,...this.binding,observationProtocol:this.windowProtocol?1:0,locateProtocol:this.canLocate?1:0,
          ...(this.foregroundOnly&&{foregroundProtocol:1}),
          ...(this.liveWindow&&{liveWindowProtocol:1}),
          ...(this.changeWait&&{changeWaitProtocol:1}),
          ...(this.canPointer&&{pointerProtocol:1}),
          ...(this.canHorizontalScroll&&{horizontalScrollProtocol:1}),
          ...(this.canGuidePath&&{guidePathProtocol:1}),
          ...(this.selection&&{textSelectionProtocol:1}),
          ...(this.selection?.traversal&&{fieldTraversalProtocol:2}),
          ...(this.canControl&&{controlProtocol:1}),...(this.canPoint&&{pointProtocol:1}),...(this.canGuide&&{guideProtocol:1})};
 }
 async observe(permit,bindingId,options={},liveReadId) {
  if(this.binding?.purpose==='minecraft' && this.binding.bindingId===bindingId)this.gameReady=false;
  const view=options.view??'window';
  const wait=options.waitMs;
  if(wait!==undefined&&(!this.changeWait||view!=='changes'||!Number.isInteger(wait)||wait<50||wait>1000))
   throw Error('ACTION_DENIED');
  if(!views.has(view))throw new Error('ACTION_DENIED');
  if(options.waitForGame!==undefined) {
   if (options.waitForGame!==true || view!=='overview' || this.binding?.purpose!=='minecraft'
       || !this.binding.permissions.includes('interact')) throw new Error('ACTION_DENIED');
   return this.run({action:'observe',view,waitForGame:true},permit,bindingId);
  }
  if(view==='locate'||view==='control') {
   if(!(view==='control'?this.canControl:this.canLocate)||!validLabel(options.query))throw new Error('ACTION_DENIED');
   return this.run({action:'observe',view,query:options.query.trim()},permit,bindingId);
  }
  // Never relay arbitrary model fields (including an output path or a baseline).
  const maxEdge=view==='window'&&[512,1024].includes(options.maxEdge)?options.maxEdge:undefined;
  // These fields are never taken from the model command. Only the coordinator
  // can name the ephemeral read session on a pre-authorized window.
  const live=this.liveWindow&&typeof liveReadId==='string'&&/^[0-9a-f]{32}$/.test(liveReadId)
   &&['window','overview','changes','region'].includes(view);
  if(wait!==undefined&&!live)throw Error('ACTION_DENIED');
  return this.run({action:'observe',view,base:options.base,region:options.region,maxEdge,waitMs:wait},permit,bindingId,
                  live?liveReadId:undefined);
 }
 async finishReads(bindingId,liveReadId) {
  if(!liveReadId||this.binding?.bindingId!==bindingId||this.liveReadId!==liveReadId)
   return {stopped:false};
  this.liveReadId=undefined;
  this.observed=0;
  this.inputProof=null;
  this.imageVersion=null;
  const reader=this.reader;
  this.reader=null;
  await reader?.close();
  return {stopped:true};
 }
 loseLive(binding,reader) {
  if(this.binding!==binding||this.reader!==reader||!this.liveReadId)return;
  this.liveHandoff=true;
  this.inputSpent=true;
  this.inputProof=null;
  this.imageVersion=null;
  this.forgetBaseline();
  // Let a held button complete its matching up, but post no further inputs.
  for(const child of this.pulses)if(!child.stdin.writableEnded)child.stdin.end();
 }
 async confirmLive(binding) {
  if(this.confirming)throw Error('NATIVE_UNAVAILABLE');
  const reader=this.reader, id=this.liveReadId;
  const pending={};
  this.confirming=pending;
  try {
   const result=await this.invoke({action:'confirm_live'}).catch(()=>null);
   if(this.binding!==binding||this.reader!==reader||this.liveReadId!==id)throw Error('REVOKED');
   if(result?.current!==true||Object.keys(result).length!==1||this.liveHandoff) {
    this.loseLive(binding,reader);
    await reader?.close();
    throw Error('USER_TAKEOVER');
   }
  } finally {
   if(this.confirming===pending)this.confirming=null;
  }
 }
 async action(command,permit,version,bindingId) {
  if(this.liveHandoff&&this.binding?.bindingId===bindingId)throw Error('USER_TAKEOVER');
  if(!this.binding?.permissions.includes('interact')) throw new Error('ACTION_DENIED');
  if(this.binding.purpose==='minecraft')validateGamePulse(command);
  else command=desktopCommand(command,this.controlRef,this.canPoint,this.canGuide,this.canPointer,!!this.selection,
                              this.canGuidePath,this.canHorizontalScroll,this.selection?.traversal);
  if(version!==this.version||!this.observed||Date.now()<this.observed||Date.now()-this.observed>15000)
    throw new Error('STALE_OBSERVATION');
  return this.run(command,permit,bindingId);
 }
 forgetControl() {
  clearTimeout(this.controlExpiry);
  this.controlRef=null;
 }
 forgetBaseline() {
  clearTimeout(this.baselineExpiry);
  this.baseline=null;
 }
 async run(command,permit,bindingId,liveReadId) {
  const generation=this.generation,binding=this.binding;
  let following=false;
  let verify=()=>this.checkPermit(permit);
  const check=()=>{
   if(generation!==this.generation||this.binding!==binding||
      (following&&this.liveReadId!==liveReadId))throw new Error('REVOKED');
   if(this.liveHandoff)throw Error('USER_TAKEOVER');
   verify();
  };
  check();
  if(!binding||this.confirming||this.busyBinding===binding||bindingId!==binding.bindingId)throw new Error('NATIVE_UNAVAILABLE');
  if(command.action!=='observe'&&this.locateMiss)throw new Error('STALE_OBSERVATION');
  this.busyBinding=binding;
  let root,baseTime;
  try {
   if(this.guide) { await this.stopChild(this.guide); check(); }
   const reading=command.action==='observe';
   const game=binding.purpose==='minecraft';
   if(this.liveReadId&&this.liveReadId!==liveReadId) {
    await this.confirmLive(binding);
    check();
   }
   if(reading&&this.liveReadId&&this.liveReadId!==liveReadId) {
    await this.finishReads(bindingId,this.liveReadId);
    check();
   }
   if(liveReadId) {
    if(!reading||game||!this.liveWindow)throw Error('ACTION_DENIED');
    if(!Number.isSafeInteger(permit?.expiresAt)||Date.now()>=permit.expiresAt)throw Error('STALE_PERMIT');
    this.liveReadId=liveReadId;
    following=true;
   }
   if(game){
    if(!reading){
     validateGamePulse(command);
     if(this.imageVersion!==this.version || !this.gameReady || !this.geometry)
       throw new Error('STALE_OBSERVATION');
    }
    // One use. Even a timed out dispatch or invalid replacement read cannot
    // make an old observation actionable again.
    this.gameReady=false;
    if(!reading)this.imageVersion=null;
   }
   const {view,base,region}=command;
   const namedRead=reading&&view==='control';
   const namedWrite=!reading&&['press','set_checked','point'].includes(command.action);
   const guide=command.action==='guide';
   const indicating=guide||command.action==='point';
   const gesture=isPointerGesture(command.action);
   const pixelAction=guide||gesture||command.action==='click'||command.action==='scroll';
   // A failed replacement read also retires the previous input reference.
   if (reading) {
    this.observed=0;
    this.forgetControl();
   }
   // The scoped helper verifies ID, PID, bundle, path and bounds itself before
   // and after a read. A second process listing every window is unnecessary.
   const direct=(reading||namedWrite||this.guardInput)&&this.windowProtocol;
   let target=binding;
   if(!direct) {
    const {targets}=await this.targets(binding);
    check();
    target=targets.find(t=>t.windowId===binding.windowId&&t.ownerPid===binding.ownerPid&&t.bundleId===binding.bundleId&&t.path===binding.path);
    if(!target)throw new Error('TARGET_GONE');
    if(game && gameIdentity(target).gameInstance!==binding.gameInstance)throw new Error('APP_IDENTITY_CHANGED');
   }
   const input={...(reading?{action:'observe',view,maxEdge:command.maxEdge}:command),windowId:target.windowId,ownerPid:target.ownerPid,
    bundleId:target.bundleId,path:target.path,...(game?gameIdentity(binding):{})};
   // A helper replaced by an older build must reject this action, never
   // silently convert a horizontal request into an ordinary vertical scroll.
   if(command.action==='scroll'&&input.axis==='horizontal') {
    input.action='scroll_horizontal';
    delete input.axis;
   }
   if(this.foregroundOnly){
    if(!reading||game||namedRead)throw Error('ACTION_DENIED');
    input.foreground=true;
   }
   if(game&&reading&&view==='overview'&&command.waitForGame===true)input.waitForGame=true;
   if(!direct||!reading||view==='region')input.expectedBounds=target.bounds;
   if(reading&&view==='locate')input.query=command.query;
   if(this.guardInput) {
    if(reading)input.guardInput=true;
    else {
     if(!this.inputProof)throw Error('STALE_OBSERVATION');
     if(this.inputProof.ready!==true)throw Error('USER_TAKEOVER');
     input.inputProof=this.inputProof;
     // Speed belongs to the owner's binding. desktopCommand rejects any
     // model-supplied timing fields before this trusted setting is applied.
     if(this.actionSpeed&&(gesture||command.action==='click'||command.action==='type'))
      input.actionSpeed=this.actionSpeed;
     if (pixelAction) {
      if(!this.baseline || this.baseline.version!==this.version)throw Error('STALE_OBSERVATION');
      const area=checkPixelCoverage(command,this.baseline);
      if(guide&&command.shape==='path') {
       input.guideClip=area;
       input.guidePathProtocol=1;
      }
      if(this.actionSpeed&&command.action==='hover')input.motionBounds=area;
      input.pointerProof=this.baseline.signature;
     }
     input.inputLease=true;
     if(indicating&&this.earlyGuide)input.guideAckProtocol=1;
     input.expiresAt=Math.min(permit.expiresAt,this.observed+15000);
    }
   }
   if(!reading) {
    if(!sameBounds(target.bounds,binding.bounds))throw new Error('TARGET_MOVED');
    if(pixelAction&&this.imageVersion!==this.version)throw new Error('STALE_OBSERVATION');
    if(this.inputSpent||Date.now()<this.observed||Date.now()-this.observed>15000)throw new Error('STALE_OBSERVATION');
    input.expectedGeometry=this.geometry;
    this.selection?.begin(input);
    // Consume before calling the helper. A timeout may already have delivered input.
    this.inputSpent=true;
    this.expectChange=!indicating;
    this.inputProof=null;
    this.forgetControl();
   } else if(namedRead) {
    input.query=command.query;
   } else if(view==='status') {
    input.readFocus=binding.permissions.includes('interact');
    if(this.selection)input.readSelection=true;
   } else {
    const previous=this.baseline;
    if(previous&&base===previous.version&&Date.now()-previous.at<=15000&&sameBounds(previous.bounds,target.bounds)) {
     if(view==='changes'||view==='region') {
      input.previous=previous.signature;
      baseTime=previous.at;
      if(!game&&view==='changes'&&this.inputSpent&&this.expectChange&&this.guardInput)input.waitForChange=true;
     }
    }
    if(command.waitMs!==undefined) {
     if(!following||!input.previous)throw Error('STALE_OBSERVATION');
     input.waitMs=command.waitMs;
    }
    if(view==='region') {
     if(!input.previous||base!==this.version||base!==this.imageVersion)throw new Error('STALE_OBSERVATION');
     input.region=region;
    }
    root=await mkdtemp(join(tmpdir(),'momo-observe-'));
    input.output=join(root,'frame.png');
    check();
   }
   // A guide posts no input. Its original deadline still bounds on-screen
   // time in Swift. Accept the acknowledgement while the same grant is live,
   // even if the panel took a moment to close. No input inherits this grace.
   if((reading && root)||indicating)verify=this.beginCapture(permit);
   const at=Date.now();
   if(following) {
    if(at>=permit.expiresAt)throw Error('STALE_PERMIT');
    input.liveWindow=true;
    input.liveUntil=Math.min(permit.expiresAt,at+2000);
   }
   const {signature,geometry,inputProof,fieldDestination,...response}=await this.invoke(input).catch(error=>{
    if(this.binding===binding&&this.liveHandoff)throw Error(following?'REVOKED':'USER_TAKEOVER');
    throw error;
   });
   try { check(); }
   catch(error) {
    if(indicating&&this.binding===binding&&this.guide)await this.stopChild(this.guide);
    throw error;
   }
   const named=namedRead?controlEvidence(response, command.query):null;
   const result=named?named.evidence:reading&&view==='locate'?locateResult(response):response;
   const missed=named?!named.reference:reading&&view==='locate'&&result.match!=='unique';
   if(reading) {
    if(!validBounds(result.bounds))throw new Error('TARGET_HIDDEN');
    if((input.expectedBounds||(view==='changes'&&result.baselineReset!==true))&&!sameBounds(target.bounds,result.bounds))throw new Error('TARGET_MOVED');
    if(direct&&!geometry)throw new Error('CAPTURE_FAILED');
   }
   if(reading&&!namedRead&&!signature&&!missed&&view!=='status'&&(direct||!['window','overview'].includes(view)))throw new Error('CAPTURE_FAILED');
   if(reading&&view==='region'&&!result.sourceRect)throw new Error('CAPTURE_FAILED');
   const unchanged=reading&&view==='changes'&&input.previous&&result.changed===false;
   if(root&&!unchanged&&!missed) {
    const payload=await readFile(input.output);
    if (view==='locate') {
     // Never forward the original window if producing its preview failed.
     const {width,height}=result.sourceRect??{width:result.sourceWidth,height:result.sourceHeight};
     const scale=Math.min(1,512/Math.max(width,height));
     if (payload.length<24 || payload.toString('hex',0,8)!=='89504e470d0a1a0a' ||
         payload.readUInt32BE(16)!==Math.max(1,Math.round(width*scale)) ||
         payload.readUInt32BE(20)!==Math.max(1,Math.round(height*scale))) throw new Error('CAPTURE_FAILED');
    }
    result.data=payload.toString('base64');
   }
   // File cleanup is asynchronous. Check revocation after the final await
   // so a stop during cleanup cannot publish pixels or a new input version.
   const hasPixels=!!root&&!unchanged&&!missed;
   if(root){
    await rm(root,{recursive:true,force:true});
    root=null;
   }
   check();
   if(reading&&(Date.now()-at>15000||(input.previous&&Date.now()-baseTime>15000)))throw new Error('STALE_OBSERVATION');
   if(reading) {
    delete result.selectable;
    delete result.fieldStep;
    if(this.selection?.observe(view,result,inputProof,geometry)) {
     result.selectable=true;
     result.focusStatus='observed';
    }
   }
   const selectionReceipt=!reading&&this.selection?.finish(input,result,at,fieldDestination);
   this.version++;
   this.observed=at;
   binding.bounds=reading?result.bounds:target.bounds;
   if(reading) {
    this.inputSpent=false;
    this.inputProof=this.guardInput?inputProof:null;
    if(named?.reference){
     this.controlRef=named.reference;
     this.controlExpiry=setTimeout(()=>this.forgetControl(),Math.max(0,15000-(Date.now()-at)));
     this.controlExpiry.unref();
    }
    this.imageVersion=hasPixels?this.version:null;
    this.gameReady=game && this.imageVersion!==null && !!result.data && canSteer(view,result);
    this.locateMiss=missed;
    this.geometry=geometry;
    this.forgetBaseline();
    if(signature&&(hasPixels||unchanged)) {
     // Keep only tile hashes for the latest authorized window, never a PNG.
     this.baseline={version:this.version,at,bounds:result.bounds,signature,sourceRect:result.sourceRect};
     this.baselineExpiry=setTimeout(()=>this.forgetBaseline(),Math.max(0,15000-(Date.now()-at)));
     this.baselineExpiry.unref();
    }
   }
   if(selectionReceipt)return selectionReceipt;
   if(namedWrite||guide||gesture)return controlReceipt(command,result);
   if(game&&!reading) {
    if(result.executed!==true)throw new Error('GAME_INPUT_INTERRUPTED');
    return {executed:true,version:this.version};
   }
   return {...result,version:this.version,observedAt:at,windowId:target.windowId,ownerPid:target.ownerPid};
  } finally {
   try { if(root)await rm(root,{recursive:true,force:true}); }
   finally { if(this.busyBinding===binding)this.busyBinding=null; }
  }
 }
 stopChild(child) {
  if(!this.children.has(child))return Promise.resolve();
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('NATIVE_STOP_UNCONFIRMED')),3000);
   // A painted guide has no outstanding physical input pair. Bound even a
   // hung panel's lifetime during revoke, handoff and replacement reads.
   const force=child===this.guide?setTimeout(()=>child.kill('SIGKILL'),150):null;
   child.once('close',()=>{clearTimeout(timer);clearTimeout(force);resolve();});
   if(this.pulses.has(child)) {
    if(!child.stdin.writableEnded)child.stdin.end();
   } else child.kill('SIGKILL');
  });
 }
 async stop() {
  this.generation++;
  this.forgetBaseline();
  this.geometry=null;
  this.forgetControl();
  this.canLocate=this.canControl=this.canPoint=this.canGuide=this.guardInput=this.locateMiss=this.gameReady=this.inputSpent=this.expectChange=false;
  this.inputProof=null;
  this.busyBinding=null;
  this.imageVersion=null;
  this.binding=null;
  this.observed=0;
  this.reuseReads=false;
  this.liveWindow=false;
  this.changeWait=false;
  this.liveHandoff=false;
  this.confirming=null;
  this.foregroundOnly=false;
  this.liveReadId=undefined;
  this.earlyGuide=false;
  this.canPointer=false;
  this.canGuidePath=false;
  this.canHorizontalScroll=false;
  this.selection=undefined;
  this.actionSpeed=undefined;
  const closing=this.reader?.close();
  this.reader=null;
  const stopping=[...this.children].map(child=>this.stopChild(child));
  await Promise.all([closing,...stopping]);
  return {stopped:true};
 }
}

// Only fixed diagnostics cross the host boundary; helper output may contain private data.
const SAFE_NATIVE_CODES = new Set(['SCREEN_PERMISSION_REQUIRED', 'INPUT_PERMISSION_REQUIRED', 'CAPTURE_FAILED', 'TARGET_GONE', 'TARGET_MOVED', 'TARGET_DENIED', 'TARGET_NOT_FOREGROUND', 'FOCUSED_WINDOW_UNAVAILABLE', 'TARGET_WINDOW_NOT_FOCUSED', 'AMBIGUOUS_FOCUSED_WINDOW', 'APP_IDENTITY_CHANGED', 'TARGET_HIDDEN', 'INVALID_COORDINATE', 'INVALID_TEXT', 'INVALID_SCROLL', 'EVENT_FAILED', 'NATIVE_RESOURCE_NOT_PREPARED', 'NATIVE_HELPER_FAILED', 'NATIVE_UNAVAILABLE', 'STALE_OBSERVATION', 'ACTION_DENIED', 'REVOKED', 'NATIVE_STOP_UNCONFIRMED', 'REVIEW_SEND', 'REVIEW_DELETE', 'REVIEW_PAYMENT', 'SELECTION_UNCONFIRMED', 'POINTER_INTERRUPTED', 'GAME_INPUT_INTERRUPTED', 'GAME_CURSOR_UNLOCKED', 'USER_TAKEOVER', 'FOCUS_CHANGED']);
export function nativeErrorCode(error) { return SAFE_NATIVE_CODES.has(error?.message) ? error.message : 'NATIVE_UNAVAILABLE'; }
