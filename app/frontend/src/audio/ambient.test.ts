import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {AmbientAudio} from './ambient';
const sources:{buffer:unknown;loop:boolean;start:ReturnType<typeof vi.fn>;stop:ReturnType<typeof vi.fn>;connect:ReturnType<typeof vi.fn>;disconnect:ReturnType<typeof vi.fn>;onended?:()=>void}[]=[];
const gains:{gain:{value:number;setTargetAtTime:ReturnType<typeof vi.fn>;cancelScheduledValues:ReturnType<typeof vi.fn>;linearRampToValueAtTime:ReturnType<typeof vi.fn>;setValueAtTime:ReturnType<typeof vi.fn>};connect:ReturnType<typeof vi.fn>;disconnect:ReturnType<typeof vi.fn>}[]=[];
const tick=()=>new Promise(r=>setTimeout(r,0));
const decode=vi.fn(async(_bytes:ArrayBuffer)=>({duration:48}));
beforeEach(()=>{
 sources.length=0;gains.length=0;decode.mockReset();
 vi.stubGlobal('document',{hidden:false,hasFocus:()=>true});vi.stubGlobal('navigator',{});
 vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)})));
 vi.stubGlobal('AudioContext',class {
  state='running';currentTime=0;destination={};
  resume=vi.fn(async()=>{this.state='running';});suspend=vi.fn(async()=>{this.state='suspended';});
  decodeAudioData=decode;
  createGain(){const node={gain:{value:0,setTargetAtTime:vi.fn(),cancelScheduledValues:vi.fn(),linearRampToValueAtTime:vi.fn(),setValueAtTime:vi.fn()},connect:vi.fn(),disconnect:vi.fn()};gains.push(node);return node;}
  createBufferSource(){const node={buffer:null,loop:false,start:vi.fn(),stop:vi.fn(),connect:vi.fn(),disconnect:vi.fn()};sources.push(node);return node;}
 });
});
afterEach(()=>vi.unstubAllGlobals());
describe('ambient audio',()=>{
 it('applies independent mute flags while retaining channel levels',async()=>{
  const a=new AmbientAudio();await a.unlock();await tick();
  a.configure({musicVolume:47,sfxVolume:63,musicMuted:true,sfxMuted:true});
  expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(0,0,.18/3);
  expect(gains[1].gain.setTargetAtTime).toHaveBeenLastCalledWith(0,0,.18/3);
  a.sound('confirm');expect(sources.filter(s=>!s.loop)).toHaveLength(0);
  a.configure({musicVolume:47,sfxVolume:63});await tick();
  expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(.47,0,.18/3);
  expect(gains[1].gain.setTargetAtTime).toHaveBeenLastCalledWith(.63,0,.18/3);
 });
 it('does not queue pre-gesture sound and starts only one loop',async()=>{
  const a=new AmbientAudio();a.sound('confirm');expect(sources).toHaveLength(0);await a.unlock();await tick();
  expect(sources.filter(s=>s.loop)).toHaveLength(1);a.scene('title');a.configure({musicVolume:22});await tick();expect(sources.filter(s=>s.loop)).toHaveLength(1);
 });
 it('drops repeated effects and respects recording and mute',async()=>{
  const a=new AmbientAudio();await a.unlock();await tick();a.sound('confirm');a.sound('confirm');expect(sources.filter(s=>!s.loop)).toHaveLength(1);
  const mic={};a.microphone(mic,true);a.sound('on');expect(sources.filter(s=>!s.loop)).toHaveLength(1);expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(0,0,.18/3);
  a.configure({musicVolume:0,sfxVolume:0});a.microphone(mic,false);a.sound('off');expect(sources.filter(s=>!s.loop)).toHaveLength(1);expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(0,0,.18/3);
 });
 it('ducks only when a playback source reports audible sound',async()=>{
  const a=new AmbientAudio();await a.unlock();await tick();const voice={};a.speech(voice,true);expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(.22*.25,0,.18/3);
  a.speech(voice,false);await new Promise(r=>setTimeout(r,380));expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(.22,0,.18/3);
 });
 it('keeps previous music when next audio fails',async()=>{
  const a=new AmbientAudio();await a.unlock();await tick();vi.mocked(fetch).mockRejectedValue(new Error('offline'));a.scene('daily');await tick();expect(sources.filter(s=>s.loop)).toHaveLength(1);expect(sources[0].stop).not.toHaveBeenCalled();
 });
 it('discards stale scene loading after mute',async()=>{
  const a=new AmbientAudio();await a.unlock();await tick();let finish!:(r:Response)=>void;vi.mocked(fetch).mockImplementation(()=>new Promise(r=>{finish=r;}));a.scene('daily');a.configure({musicVolume:0});finish({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)} as Response);await tick();expect(sources.filter(s=>s.loop)).toHaveLength(1);expect(sources[0].stop).toHaveBeenCalled();
 });
});
it('releases the cross-tab lock when focus is lost while resume is pending',async()=>{
 const events=new Map<string,()=>void>();let focused=true;const resumes:(()=>void)[]=[];let lockDone=false;
 const documentMock={hidden:false,hasFocus:()=>focused,addEventListener:vi.fn(),removeEventListener:vi.fn()};vi.stubGlobal('document',documentMock);
 vi.stubGlobal('window',{addEventListener:(key:string,fn:()=>void)=>events.set(key,fn),removeEventListener:vi.fn()});
 const Base=AudioContext;
 vi.stubGlobal('AudioContext',class extends Base {override resume=()=>new Promise<void>(resolve=>{resumes.push(resolve);});});
 vi.stubGlobal('navigator',{locks:{request:(_name:string,_opts:unknown,callback:(lock:object)=>Promise<void>)=>callback({}).then(()=>{lockDone=true;})}});
 const a=new AmbientAudio();const dispose=a.install();const unlocking=a.unlock();await tick();focused=false;events.get('blur')!();resumes.forEach(resolve=>resolve());await unlocking;await tick();expect(lockDone).toBe(true);expect(sources).toHaveLength(0);dispose();
});
it('repeated silent RMS releases ducking instead of postponing forever',async()=>{
 const a=new AmbientAudio();await a.unlock();await tick();const voice={};a.speech(voice,true);
 for(let i=0;i<10;i++){a.speech(voice,false);await new Promise(r=>setTimeout(r,45));}
 expect(gains[0].gain.setTargetAtTime).toHaveBeenLastCalledWith(.22,0,.18/3);
});
it('reloads an aborted target during rapid scene reversals',async()=>{
 const a=new AmbientAudio();await a.unlock();await tick();
 const pending:{url:string;signal:AbortSignal;resolve:(r:Response)=>void}[]=[];
 vi.mocked(fetch).mockImplementation((url,init)=>new Promise(resolve=>pending.push({url:String(url),signal:init!.signal as AbortSignal,resolve})));
 a.scene('daily');a.scene('night');a.scene('daily');
 expect(pending.map(p=>p.url)).toEqual(['/audio/daily.wav','/audio/night.wav','/audio/daily.wav']);
 expect(pending[0].signal.aborted).toBe(true);
 for(const p of pending)p.resolve({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)} as Response);
 await tick();expect(sources.filter(s=>s.loop)).toHaveLength(2);
});

it('uses the built-in daily track after custom audio fails to decode and accepts a replacement',async()=>{
 const a=new AmbientAudio();await a.unlock();await tick();
 const bad=new ArrayBuffer(1);
 vi.mocked(fetch).mockImplementation(async url=>({ok:true,
  arrayBuffer:async()=>url==='/api/mods/demo/assets/bad.wav?v=old'?bad:new ArrayBuffer(8)} as Response));
 decode.mockImplementation(async bytes=>{
  if(bytes===bad)throw Error('invalid media');
  return {duration:6};
 });
 a.dailyTrack('/api/mods/demo/assets/bad.wav?v=old');a.scene('daily');await tick();
 expect(fetch).toHaveBeenCalledWith('/audio/daily.wav',expect.anything());
 const fallback=sources.filter(s=>s.loop).at(-1)!;expect(fallback.buffer).toMatchObject({duration:6});
 a.dailyTrack('/api/mods/demo/assets/good.wav?v=new');await tick();
 expect(fallback.stop).toHaveBeenCalled();
 expect(fetch).toHaveBeenCalledWith('/api/mods/demo/assets/good.wav?v=new',expect.anything());
 expect(sources.filter(s=>s.loop).at(-1)).not.toBe(fallback);
});

it('revokes an old daily loop while the next scene is still loading',async()=>{
 const a=new AmbientAudio();await a.unlock();await tick();
 a.dailyTrack('/api/mods/music');a.scene('daily');await tick();
 const custom=sources.filter(s=>s.loop).at(-1)!;
 let finish!:(r:Response)=>void;
 vi.mocked(fetch).mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
 a.scene('night');expect(custom.stop).not.toHaveBeenCalled();
 a.dailyTrack(null);expect(custom.stop).toHaveBeenCalledTimes(1);
 finish({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)} as Response);await tick();
 expect(sources.filter(s=>s.loop).at(-1)).not.toBe(custom);
});

it('schedules two complete effect cues and holds the preview through the last cue', async () => {
 const a = new AmbientAudio();
 await a.unlock(); await tick();
 const controller = new AbortController();
 const done = vi.fn();
 const playing = a.preview('sfx',controller.signal).then(done);
 await tick();
 const cues = sources.filter(s=>!s.loop);
 expect(cues).toHaveLength(2);
 expect(cues[0].start).toHaveBeenCalledWith(0);
 expect(cues[1].start).toHaveBeenCalledWith(48.16);
 cues[0].onended?.();
 expect(done).not.toHaveBeenCalled();
 cues[1].onended?.();
 await playing;
 expect(done).toHaveBeenCalledTimes(1);
});

it('silences the background before starting music preview and restores it on stop', async () => {
 const a = new AmbientAudio();
 await a.unlock(); await tick();
 const controller = new AbortController();
 const playing = a.preview('music',controller.signal);
 await tick();
 const sample = sources.find(s=>!s.loop)!;
 const background = gains[2].gain;
 expect(background.linearRampToValueAtTime).toHaveBeenLastCalledWith(0,.06);
 expect(sample.start).toHaveBeenCalledWith(.06,0,4);
 expect(sources.find(s=>s.loop)?.stop).not.toHaveBeenCalled();
 controller.abort();
 await playing;
 expect(sample.stop).toHaveBeenCalled();
 expect(background.setTargetAtTime).toHaveBeenLastCalledWith(1,0,.18/3);
});
