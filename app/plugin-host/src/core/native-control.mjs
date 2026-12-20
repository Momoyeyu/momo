import {randomUUID} from 'node:crypto';
import {gameScope,gameIdentity,validateGamePulse,canSteer} from './game-window.mjs';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
export const CAPTURE_TIMEOUT_MS = 12_000;
const rectKeys = ['x','y','width','height'];
const validBounds = rect => rectKeys.every(k=>Number.isFinite(rect?.[k]))&&rect.width>0&&rect.height>0;
const sameBounds = (a,b) => validBounds(a)&&rectKeys.every(k=>a[k]===b?.[k]);
const views = new Set(['window','overview','status','changes','region','locate']);
const missedLabels = new Set(['missing','ambiguous','unavailable']);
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
  this.busy=false;
 }
 async invoke(input) {
  if (this.execute) return this.execute(input);
  const binary=process.env.MOMO_NATIVE_CONTROL_EXECUTABLE;
  if (!binary) throw new Error('NATIVE_RESOURCE_NOT_PREPARED');
  const pulse=input.action==='game';
  const payload=JSON.stringify(input);
  return new Promise((resolve,reject)=>{
   const child=execFile(binary,[],{timeout:pulse ? 4700 : CAPTURE_TIMEOUT_MS,maxBuffer:1024*1024},(error,stdout)=>{
    this.children.delete(child);
    this.pulses.delete(child);
    let result;
    try { result=JSON.parse(stdout); }
    catch { reject(new Error(pulse?'GAME_INPUT_INTERRUPTED':'NATIVE_HELPER_FAILED')); return; }
    if(error||result.error)reject(new Error(result.error||(pulse?'GAME_INPUT_INTERRUPTED':'NATIVE_HELPER_FAILED')));
    else resolve(result);
   });
   this.children.add(child);
   // A one-line game request keeps stdin open for the lifetime of the pulse.
   // Closing the owner pipe interrupts movement, even if the host exits.
   child.stdin.on('error',()=>{}); // An early helper exit is reported by the callback.
   if(pulse){
    this.pulses.add(child);
    child.stdin.write(payload+'\n');
   }else child.stdin.end(payload);
  });
 }
 async targets(scope={}) {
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
  const check=()=>{if(generation!==this.generation)throw new Error('REVOKED');};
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
  if(!Number.isInteger(params.windowId)||!Number.isInteger(params.ownerPid)||!params.permissions?.includes('observe')||
     params.permissions.some(p=>!['observe','interact'].includes(p)))throw new Error('INVALID_SCOPE');
  const generation=this.generation;
  const {targets,observationProtocol,locateProtocol,gameInputProtocol}=await this.targets(params);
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
  this.canLocate=!game&&this.windowProtocol&&locateProtocol===1;
  if(game)return {active:true,bindingId:this.binding.bindingId,observationProtocol:1,gameInputProtocol:1};
  return {active:true,...this.binding,observationProtocol:this.windowProtocol?1:0,locateProtocol:this.canLocate?1:0};
 }
 async observe(permit,bindingId,options={}) {
  if(this.binding?.purpose==='minecraft' && this.binding.bindingId===bindingId)this.gameReady=false;
  const view=options.view??'window';
  if(!views.has(view))throw new Error('ACTION_DENIED');
  if(options.waitForGame!==undefined) {
   if (options.waitForGame!==true || view!=='overview' || this.binding?.purpose!=='minecraft'
       || !this.binding.permissions.includes('interact')) throw new Error('ACTION_DENIED');
   return this.run({action:'observe',view,waitForGame:true},permit,bindingId);
  }
  if(view==='locate') {
   if(!this.canLocate||!validLabel(options.query))throw new Error('ACTION_DENIED');
   return this.run({action:'observe',view,query:options.query.trim()},permit,bindingId);
  }
  // Never relay arbitrary model fields (including an output path or a baseline).
  const maxEdge=view==='window'&&[512,1024].includes(options.maxEdge)?options.maxEdge:undefined;
  return this.run({action:'observe',view,base:options.base,region:options.region,maxEdge},permit,bindingId);
 }
 async action(command,permit,version,bindingId) {
  if(!this.binding?.permissions.includes('interact')) throw new Error('ACTION_DENIED');
  if(this.binding.purpose==='minecraft')validateGamePulse(command);
  else if(!['click','type','scroll','key','focus'].includes(command?.action)||command.purpose!==undefined||command.gameInstance!==undefined)
    throw new Error('ACTION_DENIED');
  if(version!==this.version||Date.now()-this.observed>15000) throw new Error('STALE_OBSERVATION');
  return this.run(command,permit,bindingId);
 }
 forgetBaseline() {
  clearTimeout(this.baselineExpiry);
  this.baseline=null;
 }
 async run(command,permit,bindingId) {
  const generation=this.generation,binding=this.binding;
  let verify=()=>this.checkPermit(permit);
  const check=()=>{
   if(generation!==this.generation||this.binding!==binding)throw new Error('REVOKED');
   verify();
  };
  check();
  if(!binding||this.busy||bindingId!==binding.bindingId)throw new Error('NATIVE_UNAVAILABLE');
  if(command.action!=='observe'&&this.locateMiss)throw new Error('STALE_OBSERVATION');
  this.busy=true;
  let root,baseTime;
  try {
   const reading=command.action==='observe';
   const game=binding.purpose==='minecraft';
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
   // The scoped helper verifies ID, PID, bundle, path and bounds itself before
   // and after a read. A second process listing every window is unnecessary.
   const direct=reading&&this.windowProtocol;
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
   if(game&&reading&&view==='overview'&&command.waitForGame===true)input.waitForGame=true;
   if(!direct||view==='region')input.expectedBounds=target.bounds;
   if(reading&&view==='locate')input.query=command.query;
   if(!reading) {
    if(!sameBounds(target.bounds,binding.bounds))throw new Error('TARGET_MOVED');
    if(['click','scroll'].includes(command.action)&&this.imageVersion!==this.version)throw new Error('STALE_OBSERVATION');
    if(Date.now()-this.observed>15000)throw new Error('STALE_OBSERVATION');
    input.expectedGeometry=this.geometry;
   } else if(view==='status') {
    input.readFocus=binding.permissions.includes('interact');
   } else {
    const previous=this.baseline;
    if(previous&&base===previous.version&&Date.now()-previous.at<=15000&&sameBounds(previous.bounds,target.bounds)) {
     if(view==='changes'||view==='region') {
      input.previous=previous.signature;
      baseTime=previous.at;
     }
    }
    if(view==='region') {
     if(!input.previous||base!==this.version||base!==this.imageVersion)throw new Error('STALE_OBSERVATION');
     input.region=region;
    }
    root=await mkdtemp(join(tmpdir(),'momo-observe-'));
    input.output=join(root,'frame.png');
    check();
   }
   // Only an already admitted pixel read may use the capture timeout.
   // Actions, status checks, and preparation keep the original permit deadline.
   if(reading && root)verify=this.beginCapture(permit);
   const at=Date.now();
   const {signature,geometry,...response}=await this.invoke(input);
   check();
   const result=reading&&view==='locate'?locateResult(response):response;
   const missed=reading&&view==='locate'&&result.match!=='unique';
   if(reading) {
    if(!validBounds(result.bounds))throw new Error('TARGET_HIDDEN');
    if((input.expectedBounds||(view==='changes'&&result.baselineReset!==true))&&!sameBounds(target.bounds,result.bounds))throw new Error('TARGET_MOVED');
    if(direct&&!geometry)throw new Error('CAPTURE_FAILED');
   }
   if(reading&&!signature&&!missed&&view!=='status'&&(direct||!['window','overview'].includes(view)))throw new Error('CAPTURE_FAILED');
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
   this.version++;
   this.observed=at;
   binding.bounds=reading?result.bounds:target.bounds;
   if(reading) {
    this.imageVersion=hasPixels?this.version:null;
    this.gameReady=game && this.imageVersion!==null && !!result.data && canSteer(view,result);
    this.locateMiss=missed;
    this.geometry=geometry;
    this.forgetBaseline();
    if(signature&&!missed) {
     // Keep only tile hashes for the latest authorized window, never a PNG.
     this.baseline={version:this.version,at,bounds:result.bounds,signature};
     this.baselineExpiry=setTimeout(()=>this.forgetBaseline(),Math.max(0,15000-(Date.now()-at)));
     this.baselineExpiry.unref();
    }
   }
   if(game&&!reading) {
    if(result.executed!==true)throw new Error('GAME_INPUT_INTERRUPTED');
    return {executed:true,version:this.version};
   }
   return {...result,version:this.version,observedAt:at,windowId:target.windowId,ownerPid:target.ownerPid};
  } finally {
   try { if(root)await rm(root,{recursive:true,force:true}); }
   finally { this.busy=false; }
  }
 }
 async stop() {
  this.generation++;
  this.forgetBaseline();
  this.geometry=null;
  this.canLocate=this.locateMiss=this.gameReady=false;
  this.imageVersion=null;
  this.binding=null;
  this.observed=0;
  await Promise.all([...this.children].map(child=>new Promise((resolve,reject)=>{
   if(child.exitCode!==null||child.signalCode!==null){resolve();return;}
   const timer=setTimeout(()=>reject(new Error('NATIVE_STOP_UNCONFIRMED')),3000);
   child.once('exit',()=>{clearTimeout(timer);resolve();});
   // Ordinary helpers are readers or tap-only operations. Movement helpers
   // release held keys on EOF and must be allowed to run their cleanup.
   if(this.pulses.has(child))child.stdin.end();
   else child.kill('SIGKILL');
  })));
  return {stopped:true};
 }
}

// Only fixed diagnostics cross the host boundary; helper output may contain private data.
const SAFE_NATIVE_CODES = new Set(['SCREEN_PERMISSION_REQUIRED', 'INPUT_PERMISSION_REQUIRED', 'CAPTURE_FAILED', 'TARGET_GONE', 'TARGET_MOVED', 'TARGET_DENIED', 'TARGET_NOT_FOREGROUND', 'FOCUSED_WINDOW_UNAVAILABLE', 'TARGET_WINDOW_NOT_FOCUSED', 'AMBIGUOUS_FOCUSED_WINDOW', 'APP_IDENTITY_CHANGED', 'TARGET_HIDDEN', 'INVALID_COORDINATE', 'INVALID_TEXT', 'INVALID_SCROLL', 'EVENT_FAILED', 'NATIVE_RESOURCE_NOT_PREPARED', 'NATIVE_HELPER_FAILED', 'NATIVE_UNAVAILABLE', 'STALE_OBSERVATION', 'ACTION_DENIED', 'REVOKED', 'NATIVE_STOP_UNCONFIRMED', 'GAME_INPUT_INTERRUPTED', 'GAME_CURSOR_UNLOCKED']);
export function nativeErrorCode(error) { return SAFE_NATIVE_CODES.has(error?.message) ? error.message : 'NATIVE_UNAVAILABLE'; }
