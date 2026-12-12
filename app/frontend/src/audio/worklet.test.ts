import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {expect,it} from 'vitest';
function worklet() {
  let Processor!:new()=>{port:{onmessage: (event:{data:unknown})=>void};process: (_input:unknown,output:Float32Array[][])=>boolean};
  const messages:unknown[]=[];
  runInNewContext(readFileSync(new URL('../../public/worklets/pcm-player.js',import.meta.url),'utf8'),{
    AudioWorkletProcessor:class {port={onmessage:()=>{},postMessage:(message:unknown)=>messages.push(message)};},
    registerProcessor:(_name:string,value:typeof Processor)=>{Processor=value;},
    Float32Array,Math,
  });
  const processor=new Processor();
  return {processor,messages};
}
it('pauses PCM consumption and resumes the same sample without draining',()=>{
  const {processor,messages}=worklet();
  processor.port.onmessage({data:{type:'push',sequence:1,samples:new Float32Array([.1,.2,.3,.4])}});
  const first=new Float32Array(1);processor.process([],[[first]]);
  expect(first[0]).toBeCloseTo(.1);
  processor.port.onmessage({data:{type:'pause',paused:true}});
  const held=new Float32Array(2);processor.process([],[[held]]);
  expect([...held]).toEqual([0,0]);
  expect(messages).not.toContainEqual(expect.objectContaining({type:'drain'}));
  processor.port.onmessage({data:{type:'pause',paused:false}});
  const next=new Float32Array(2);processor.process([],[[next]]);
  expect(next[0]).toBeCloseTo(.2);expect(next[1]).toBeCloseTo(.3);
  processor.process([],[[next]]);
  expect(next[0]).toBeCloseTo(.4);
  expect(messages).toEqual([{type:'drain',sequence:1}]);
});

it.each([1, 128])('drains a %i-sample utterance exactly once in its first output block',length=>{
  const {processor,messages}=worklet();
  processor.port.onmessage({data:{type:'push',sequence:7,samples:new Float32Array(length).fill(.5)}});
  const block=new Float32Array(128);
  processor.process([],[[block]]);
  expect(block[length-1]).toBe(.5);
  processor.process([],[[block]]);
  expect(messages).toEqual([{type:'drain',sequence:7}]);
});

it('reports the last consumed push and never drains discarded samples',()=>{
  const {processor,messages}=worklet();
  const push=(sequence:number)=>processor.port.onmessage({data:{type:'push',sequence,samples:new Float32Array(2).fill(sequence)}});
  const block=new Float32Array(4);
  push(1);
  processor.process([],[[block.subarray(0,1)]]);
  processor.port.onmessage({data:{type:'clear'}});
  processor.process([],[[block]]);
  expect(messages).toEqual([]);
  push(2);
  push(3);
  processor.process([],[[block]]);
  expect([...block]).toEqual([2,2,3,3]);
  expect(messages).toEqual([{type:'drain',sequence:3}]);
});
