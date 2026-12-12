import { afterEach, expect, it, vi } from 'vitest';
import { TtsPlayer } from './player';
afterEach(() => vi.unstubAllGlobals());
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

function fixture() {
  const addModule=vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const rates:number[]=[];
  const nodes:TestNode[]=[];
  vi.stubGlobal('AudioContext', class {
    constructor({sampleRate}:{sampleRate:number}) { rates.push(sampleRate); }
    state='running';
    audioWorklet={addModule};
    resume=async()=>{};
    close=async()=>{this.state='closed';};
    createGain=()=>({gain:{value:1},connect(){},disconnect(){}});
  });
  vi.stubGlobal('AudioWorkletNode',class extends TestNode {
    constructor(){super();nodes.push(this);}
  });
  const player = new TtsPlayer();
  const unavailable=vi.fn(), drain=vi.fn(), mouth=vi.fn();
  player.onUnavailable=unavailable;
  player.onDrain=drain;
  player.onMouthOpen=mouth;
  return {player,addModule,rates,nodes,unavailable,drain,mouth};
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
