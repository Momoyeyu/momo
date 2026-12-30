import { afterEach, expect, it, vi } from 'vitest';
import {TtsPlayer} from './player';
import {ambient} from './ambient';
import {EchoReference} from "./echoReference";
vi.mock('./ambient', () => ({ambient:{speech:vi.fn()}}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
it('releases the playback queue when browser autoplay remains suspended', async () => {
  vi.stubGlobal('AudioContext', class {
    state = 'suspended';
    audioWorklet = {addModule: async () => {}};
    resume() { return new Promise<void>(() => {}); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  });
  vi.stubGlobal('AudioWorkletNode', class { constructor() { throw new Error('Should not create a node for blocked autoplay'); } });
  const player = new TtsPlayer();
  const unavailable = vi.fn();
  player.onUnavailable = unavailable;
  player.push(new Uint8Array(480));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(unavailable).toHaveBeenCalledOnce();
  expect(player.playing).toBe(false);
  player.dispose();
});

class TestNode {
  onprocessorerror: (()=>void) | null = null;
  frames:{type:string;sequence?:number}[]=[];
  port={
    onmessage:null as null | ((event:{data:unknown})=>void),
    postMessage:(message:{type:string;sequence?:number})=>this.frames.push(message),
    close:vi.fn(),
  };
  connect() {}
  disconnect() {}
  lastPush() { return this.frames.filter(frame=>frame.type==='push').at(-1)!; }
}

function fixture(duplex = false, device = 48000) {
  const addModule=vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const rates:number[]=[];
  const processors: Array<AudioWorkletNodeOptions | undefined> = [];
  const gain = {value:1,cancelAndHoldAtTime:vi.fn(),setValueAtTime:vi.fn(),linearRampToValueAtTime:vi.fn()};
  const nodes:TestNode[]=[];
  vi.stubGlobal('AudioContext', class {
    sampleRate: number;
    constructor({sampleRate = device}: AudioContextOptions = {}) {
      this.sampleRate = sampleRate;
      rates.push(sampleRate);
    }
    state='running';
    currentTime = 1;
    audioWorklet={addModule};
    resume=async()=>{};
    close=async()=>{this.state='closed';};
    createGain=()=>({gain,connect(){},disconnect(){}});
  });
  vi.stubGlobal('AudioWorkletNode',class extends TestNode {
    constructor(_: AudioContext, __: string, options?: AudioWorkletNodeOptions){super();nodes.push(this);processors.push(options);}
  });
  const player = new TtsPlayer({duplex});
  const unavailable=vi.fn(), drain=vi.fn(), mouth=vi.fn();
  player.onUnavailable=unavailable;
  player.onDrain=drain;
  player.onMouthOpen=mouth;
  return {player,addModule,rates,nodes,processors,unavailable,drain,mouth,gain};
}

const flush = () => new Promise(resolve => setTimeout(resolve,0));

it('a late initialization failure cannot retire playback at the new sample rate',async()=>{
  const {player,addModule,unavailable,nodes,rates}=fixture();
  let fail!:(error:Error)=>void;
  addModule.mockReturnValueOnce(new Promise((_,reject)=>{fail=reject;}));
  player.push(new Uint8Array(4));
  player.setSampleRate(32000);
  player.push(new Uint8Array(4));
  await flush();
  fail(new Error('Old module unavailable'));
  await flush();
  expect(player.playing).toBe(true);
  expect(unavailable).not.toHaveBeenCalled();
  player.push(new Uint8Array(4));
  expect(rates).toEqual([24000,32000]);
  expect(nodes).toHaveLength(1);
  expect(addModule).toHaveBeenCalledTimes(2);
  player.dispose();
});

it('ignores queued mouth and drain callbacks from a disposed worklet',async()=>{
  const {player,nodes,drain,mouth}=fixture();
  player.push(new Uint8Array(4));
  await flush();
  const late=nodes[0].port.onmessage!;
  const {sequence}=nodes[0].lastPush();
  player.setSampleRate(44100);
  player.push(new Uint8Array(4));
  await flush();
  mouth.mockClear();
  late({data:{type:'rms',sequence,rms:.1}});
  late({data:{type:'drain',sequence}});
  expect(player.playing).toBe(true);
  expect(drain).not.toHaveBeenCalled();
  expect(mouth).not.toHaveBeenCalled();
  player.dispose();
});

it('accepts only a drain for the last pushed chunk on the current worklet',async()=>{
  const {player,nodes,drain,mouth}=fixture();
  player.push(new Uint8Array(4));
  await flush();
  const node=nodes[0];
  const interrupted=node.lastPush();
  player.stop();
  player.push(new Uint8Array(4));
  const partial=node.lastPush();
  player.push(new Uint8Array(4));
  mouth.mockClear();
  node.port.onmessage!({data:{type:'rms',rms:.5,sequence:interrupted.sequence}});
  node.port.onmessage!({data:{type:'drain',sequence:interrupted.sequence}});
  node.port.onmessage!({data:{type:'drain',sequence:partial.sequence}});
  expect(player.playing).toBe(true);
  expect(drain).not.toHaveBeenCalled();
  expect(mouth).not.toHaveBeenCalled();
  const final=node.lastPush();
  node.port.onmessage!({data:{type:'drain',sequence:final.sequence}});
  expect(player.playing).toBe(false);
  expect(drain).toHaveBeenCalledOnce();
  player.dispose();
});

it('ducks only audible output and ramps a live mute without letting stale meters reopen the mouth', async () => {
  const {player,nodes,mouth,gain} = fixture();
  player.push(new Uint8Array(1000));
  await flush();
  const node = nodes[0];
  const energy = (rms: number) => node.port.onmessage!({data:{type:'rms',sequence:node.lastPush().sequence,rms}});
  expect(ambient.speech).not.toHaveBeenCalled();
  energy(.0005);
  expect(ambient.speech).toHaveBeenLastCalledWith(player,false);
  energy(.16);
  expect(ambient.speech).toHaveBeenLastCalledWith(player,true);
  expect(mouth.mock.lastCall![0]).toBeGreaterThan(0);
  player.setVolume(0);
  expect(gain.cancelAndHoldAtTime).toHaveBeenCalledWith(1);
  expect(gain.setValueAtTime).toHaveBeenCalledWith(1,1);
  expect(player.audible).toBe(false);
  expect(player.playing).toBe(true);
  expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0,1.005);
  energy(.3);
  expect(ambient.speech).toHaveBeenLastCalledWith(player,false);
  expect(mouth).toHaveBeenLastCalledWith(0);
  player.setVolume(.8);
  energy(.3);
  expect(ambient.speech).toHaveBeenLastCalledWith(player,true);
  player.setPaused(true);
  energy(.3);
  expect(ambient.speech).toHaveBeenLastCalledWith(player,false);
  expect(mouth).toHaveBeenLastCalledWith(0);
  player.dispose();
});

it('releases a failed processor and retries on a fresh device without accepting old callbacks', async () => {
  const {player,nodes,unavailable} = fixture();
  player.push(new Uint8Array(1000));
  await flush();
  const fail = nodes[0].onprocessorerror!;
  fail();
  expect(player.playing).toBe(false);
  expect(unavailable).toHaveBeenCalledOnce();
  player.push(new Uint8Array(1000));
  await flush();
  expect(nodes).toHaveLength(2);
  fail();
  expect(player.playing).toBe(true);
  expect(unavailable).toHaveBeenCalledOnce();
  player.dispose();
});

it('does not mark a later turn unavailable when a cancelled device fails to load', async () => {
  const {player,addModule,unavailable} = fixture();
  let fail!: (error: Error) => void;
  addModule.mockReturnValueOnce(new Promise((_,reject) => { fail = reject; }));
  player.push(new Uint8Array(480));
  player.stop();
  fail(new Error('cancelled'));
  await flush();
  expect(unavailable).not.toHaveBeenCalled();
  player.push(new Uint8Array(480));
  await flush();
  expect(player.playing).toBe(true);
  player.dispose();
});

it('never leaves speech ducking active if the device is suspended or lost', async () => {
  const {player,nodes,unavailable} = fixture();
  const ctx = player.activate();
  player.push(new Uint8Array(480));
  await flush();
  const energy = () => nodes[0].port.onmessage!({data:{type:'rms',sequence:1,rms:.1}});
  energy();
  expect(player.audible).toBe(true);
  Object.defineProperty(ctx, 'state',{value:'suspended',writable:true,configurable:true});
  ctx.onstatechange?.(new Event('statechange'));
  energy();
  expect(ambient.speech).toHaveBeenLastCalledWith(player,false);
  expect(player.audible).toBe(false);
  expect(player.playing).toBe(true);
  Object.defineProperty(ctx, 'state',{value:'closed'});
  ctx.onstatechange?.(new Event('statechange'));
  expect(player.playing).toBe(false);
  expect(unavailable).toHaveBeenCalledOnce();
});


function changeDevice(ctx: AudioContext, state: AudioContextState) {
  Object.defineProperty(ctx, "state", {value: state, configurable: true});
  ctx.onstatechange?.(new Event("statechange"));
}

it("resumes a suspended device once and drains the original replay", async () => {
  const {player, nodes, drain, unavailable} = fixture(true);
  const ctx = player.activate();
  const resume = vi.spyOn(ctx, "resume");
  player.push(new Uint8Array(480));
  await flush();
  changeDevice(ctx, "suspended");
  expect(resume).toHaveBeenCalledOnce();
  player.push(new Uint8Array(480));
  expect(resume).toHaveBeenCalledOnce();
  expect(player.audible).toBe(false);
  changeDevice(ctx, "running");
  const sequence = nodes[0].lastPush().sequence;
  nodes[0].port.onmessage!({data: {type: "drain", sequence}});
  expect(drain).toHaveBeenCalledOnce();
  expect(unavailable).not.toHaveBeenCalled();
  player.dispose();
});

it("releases a stuck interruption without reporting a successful drain", async () => {
  const {player, nodes, drain, unavailable} = fixture(true);
  const ctx = player.activate();
  vi.spyOn(ctx, "resume").mockReturnValue(new Promise(() => {}));
  player.push(new Uint8Array(480));
  await flush();
  vi.useFakeTimers();
  try {
    changeDevice(ctx, "interrupted");
    vi.advanceTimersByTime(2000);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(player.playing).toBe(false);
    expect(drain).not.toHaveBeenCalled();
    expect(nodes[0].port.close).toHaveBeenCalledOnce();
    player.push(new Uint8Array(480));
    await vi.advanceTimersByTimeAsync(0);
    expect(nodes).toHaveLength(2);
    expect(player.audible).toBe(true);
  } finally {
    player.dispose();
    vi.useRealTimers();
  }
});

it("never wakes a paused scene or times out a replacement voice", async () => {
  const {player, unavailable} = fixture();
  const ctx = player.activate();
  const resume = vi.spyOn(ctx, "resume");
  player.push(new Uint8Array(480));
  await flush();
  vi.useFakeTimers();
  try {
    player.setPaused(true);
    changeDevice(ctx, "suspended");
    vi.advanceTimersByTime(3000);
    expect(resume).not.toHaveBeenCalled();
    expect(player.playing).toBe(true);
    player.setPaused(false);
    expect(resume).toHaveBeenCalledOnce();
    player.stop();
    player.setSampleRate(32000);
    player.push(new Uint8Array(480));
    await vi.advanceTimersByTimeAsync(3000);
    expect(player.audible).toBe(true);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    player.dispose();
    vi.useRealTimers();
  }
});

it("routes only audible output to a live microphone and detaches on rate change",async()=>{
  const {player,nodes}=fixture();
  const mic=new EchoReference();
  const append=vi.spyOn(mic,'append');
  const pcm=new Float32Array(256).fill(.25);
  try {
    player.push(new Uint8Array(2048));
    await flush();
    const node=nodes[0], old=node.port.onmessage!;
    const played=()=>old({data:{type:"reference",samples:pcm,firstFrame:257}});
    played();
    expect(append).not.toHaveBeenCalled();
    mic.start();
    expect(node.frames.at(-1)).toEqual({type:'reference',enabled:true});
    played();
    expect(append).toHaveBeenCalledWith(pcm,24000,node.port,257);
    player.setPaused(true);
    played();
    player.setPaused(false);
    player.setVolume(0);
    played();
    expect(append).toHaveBeenCalledOnce();
    player.setSampleRate(32000);
    played();
    expect(append).toHaveBeenCalledOnce();
    mic.stop();
    expect(node.frames.at(-1)?.type).toBe('clear');
  } finally {
    mic.stop();
    player.dispose();
  }
});

it.each([22050, 32000])("keeps the active utterance continuous when capture toggles at %i Hz", async rate => {
  const {player, nodes, rates, processors} = fixture();
  const input = new EchoReference();
  const append = vi.spyOn(input, "append");
  const samples = new Float32Array(576);
  const packet = new Uint8Array(2048);
  try {
    player.setSampleRate(rate);
    player.push(packet);
    await flush();
    input.start(48000);
    player.push(packet);
    expect(rates).toEqual([rate]);
    expect(processors[0]?.processorOptions).toBeUndefined();
    player.stop();
    player.push(packet);
    await flush();
    expect(rates).toEqual([rate, 48000]);
    expect(processors[1]?.processorOptions?.source).toBe(rate);
    nodes[1].port.onmessage!({data:{type:"reference",samples,firstFrame:384}});
    expect(append).toHaveBeenCalledWith(samples, 48000, nodes[1].port, 384);
    input.stop();
    player.push(packet);
    expect(rates).toEqual([rate, 48000]);
    nodes[1].port.onmessage!({data:{type:"drain",sequence:nodes[1].lastPush().sequence}});
    player.push(packet);
    await flush();
    expect(rates).toEqual([rate, 48000, rate]);
    expect(processors[2]?.processorOptions).toBeUndefined();
  } finally {
    input.stop();
    player.dispose();
  }
});

it.each([22050, 32000, 48000])("chat at %i Hz permits opening the mic after output starts", async rate => {
  const {player, nodes, rates, processors} = fixture(true);
  const mic = new EchoReference();
  const packet = new Uint8Array(512);
  try {
    player.setSampleRate(rate);
    player.push(packet);
    await flush();
    expect(rates).toEqual([48000]);
    expect(processors[0]?.processorOptions?.duplex).toBe(true);
    expect(processors[0]?.processorOptions?.source ?? 48000).toBe(rate);
    const beforeVolumeChange = nodes[0].frames.length;
    player.setVolume(.75);
    player.setVolume(.5);
    // A live gain change must not discard the start of a late mic reference.
    expect(nodes[0].frames).toHaveLength(beforeVolumeChange);
    mic.start(48000);
    expect(nodes[0].frames.at(-1)).toEqual({type: "reference", enabled: true});
    player.setVolume(0);
    expect(nodes[0].frames.at(-1)).toEqual({type: "audible", enabled: false});
    player.setVolume(.8);
    mic.stop();
    player.push(packet);
    expect(nodes).toHaveLength(1);
    expect(player.playing).toBe(true);
  } finally {
    mic.stop();
    player.dispose();
  }
});

it("does not change audio speed when the hardware clock is slower than the source", async () => {
  const {player, rates, processors} = fixture(true, 44100);
  player.setSampleRate(48000);
  player.push(new Uint8Array(1024));
  await flush();
  expect(rates).toEqual([44100, 48000]);
  expect(processors[0]?.processorOptions?.kernel).toBeUndefined();
  player.dispose();
});

it("credits actual non-silent worklet output only to the line that owns the frame", async()=>{
  const {player,nodes}=fixture(true);
  const frame=vi.fn();
  player.onRendered=frame;
  try {
    player.push(new Uint8Array(2048));
    await flush();
    const node=nodes[0];
    const meter=(sequence:number, rms=.3)=>node.port.onmessage!({data:{type:"rms",sequence,rms}});
    const n=node.lastPush().sequence!;
    meter(n,0);
    meter(n+1);
    meter(n,Number.NaN);
    expect(frame).not.toHaveBeenCalled();
    player.setPaused(true);
    meter(n);
    player.setPaused(false);
    player.setVolume(0);
    meter(n);
    expect(frame).not.toHaveBeenCalled();
    player.setVolume(.5);
    player.stop();
    player.push(new Uint8Array(2048));
    meter(n);
    expect(frame).not.toHaveBeenCalled();
    const next=node.lastPush().sequence!;
    meter(next);
    expect(frame).toHaveBeenCalledOnce();
    node.port.onmessage!({data:{type:"drain",sequence:next}});
    player.push(new Uint8Array(2048));
    meter(next);
    expect(frame).toHaveBeenCalledOnce();
    meter(node.lastPush().sequence!);
    expect(frame).toHaveBeenCalledTimes(2);
  } finally {player.dispose();}
});
