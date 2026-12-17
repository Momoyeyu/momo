import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { facePlate, gesturePlate, portraitUrl, PORTRAITS, type Plate } from "./cast";
import { selectPlate, reactionMs } from "./direction";
import { composition, PAGE_HEIGHT, PAGE_WIDTH } from "./framing";
import { marks } from "./ink";

describe.each(PORTRAITS)("%s installed plates", id=>{
  it("resolves every cue to a local transparent plate of the expected dimensions", ()=>{
    const all = new Set<Plate>(["listen", ...Object.values(facePlate), ...Object.values(gesturePlate)]);
    expect(all.size).toBe(10);
    for(const name of [...all, "thumb" as const]){
      const path = portraitUrl(id,name);
      const buffer = readFileSync(new URL("../../public"+path,import.meta.url));
      expect(buffer.subarray(8,16).toString()).toBe("WEBPVP8X");
      expect(buffer[20] & 16).toBe(16);
      expect(buffer.readUIntLE(24,3)+1).toBe(name==="thumb"?156:PAGE_WIDTH);
      expect(buffer.readUIntLE(27,3)+1).toBe(name==="thumb"?156:PAGE_HEIGHT);
      expect(buffer.includes(Buffer.from("Momoyeyu"))).toBe(false);
      if(name==="thumb") continue;
      const {mouth:[x,y],pin:[px,py]}=marks[id][name];
      expect(x).toBeGreaterThan(470);
      expect(y).toBeLessThan(340);
      expect(px).toBeGreaterThan(x);
      expect(py).toBeLessThan(y);
    }
  });
});

it("keeps the model's earnest reactions ahead of a prop and restores the real scene", ()=>{
  const idle={face:null,gesture:null,events:new Set<"game"|"notebook">(),tapped:false};
  expect(selectPlate(idle)).toBe("listen");
  expect(selectPlate({...idle,tapped:true})).toBe("letter");
  idle.events.add("game");
  expect(selectPlate(idle)).toBe("play");
  idle.events.add("notebook");
  expect(selectPlate(idle)).toBe("notes");
  expect(selectPlate({...idle,face:"curious"})).toBe("ear");
  expect(selectPlate({...idle,gesture:"show-letter",face:"concern"})).toBe("quiet");
  expect(selectPlate({...idle,gesture:"show-letter",face:"pout"})).toBe("pout");
  const direction = {...idle, gesture:"hold-gamepad" as const, face:"shy" as const};
  expect(selectPlate(direction, true)).toBe("shy");
  expect(selectPlate(direction, false)).toBe("play");
  expect(reactionMs("shy", .1)).toBeLessThan(reactionMs("shy", 1));
  expect(reactionMs("concern", 1)).toBeGreaterThan(reactionMs("happy", 1));
});

it.each([[640,360],[800,450],[1280,720],[1600,900],[1920,1080],[320,620],[256,302]])(
  "keeps the registered eye line, full-body soles and props inside %d x %d",
  (width,height)=>{
    const chat={width,height,pet:width<=320};
    for(const closeUp of [false,true]){
      const {scale,top,left}=composition({...chat,closeUp});
      expect(scale).toBeGreaterThan(0);
      expect(top).toBeGreaterThan(0);
      expect(left+146*scale).toBeGreaterThanOrEqual(0);
      expect(left+878*scale).toBeLessThanOrEqual(width-(chat.pet?56:0));
      expect(top+340*scale).toBeLessThan(height-(chat.pet?0:180));
      if(!closeUp) expect(top+scale*PAGE_HEIGHT).toBeLessThan(height);
    }
  });

