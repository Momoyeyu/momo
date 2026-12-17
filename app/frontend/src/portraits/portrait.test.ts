import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { avatarRegistration, defaults, normalize } from "../lib/settingsSchema";
import { facePlate, gesturePlate, portraitMeta, portraitUrl, PORTRAITS, type Plate } from "./cast";
import { selectPlate, reactionMs } from "./direction";
import { localizedResource } from "./labels";
import { composition, PAGE_HEIGHT, PAGE_WIDTH } from "./framing";
import { marks } from "./ink";

const placeholder = {
  id: "builtin", builtin: true, name: "Hiyori", fileName: "", manifest: "Hiyori.model3.json",
  size: 0, addedAt: "", resources: { expressions: [], motions: [] },
};
const legacy = { avatars: [placeholder], avatarId: placeholder.id };

it("adopts K1 for fresh profiles and the old sole placeholder, but preserves a subsequent Hiyori choice", () => {
  for (const input of [{}, legacy]) {
    const clean = normalize(input);
    expect(clean.avatarId).toBe("momo-k1");
    expect(clean.avatars.map(a => a.id)).toEqual(["momo-k1","momo-k2","builtin"]);
    const registered = { ...input, ...avatarRegistration(input) };
    expect(registered.avatarId).toBe("momo-k1");
    expect(avatarRegistration(registered)).toEqual({});
    expect(normalize({ ...registered, avatarId: "builtin" }).avatarId).toBe("builtin");
  }
});

it("preserves old player edits, imported choices, and opaque archive metadata", () => {
  const live = {...placeholder, resources:{ expressions: [{name:"curious",desc:"custom"}], motions:[] }};
  const zip = {...live, builtin: false, id: "av_chosen", fileName:"own.zip", future: 27};
  const profile = {avatarId:zip.id, avatars:[live,zip]};
  expect(normalize(profile).avatarId).toBe(zip.id);
  expect(normalize({avatarId: "builtin",avatars:[live]}).avatarId).toBe("builtin");
  const {avatars,avatarId} = avatarRegistration(profile);
  expect(avatarId).toBeUndefined();
  expect(avatars?.slice(-2)).toEqual(profile.avatars);
  expect(profile.avatars).toEqual([live,zip]);
  expect(normalize({...profile, avatars}).avatars[2].resources?.expressions[1].desc).toBe("custom");
});

it("selection, edits and disabled expressions are independent and can never redirect an image", () => {
  const state = defaults();
  const [first,second] = state.avatars;
  first.manifest = "https://example.invalid/foreign.webp";
  const smirk = first.resources!.expressions[1];
  smirk.enabled = false;
  smirk.desc = "private expression edit";
  smirk.label = "我的动作";
  first.resources!.expressions.push({name:"arbitrary",desc:"hidden"});
  const [one,two] = normalize({...state,avatars:[second,first,first]}).avatars;
  expect(one.manifest).toBe("/portraits/k1/listen.webp");
  expect(one.resources!.expressions[1]).toEqual(smirk);
  expect(one.resources!.expressions.some(r=>r.name==="arbitrary")).toBe(false);
  expect(two.resources!.expressions[1]).not.toEqual(smirk);
  expect(normalize({...state, avatarId:"bad-id"}).avatarId).toBe("momo-k1");
});

it("localizes inherited fields without translating edits or imported avatars", () => {
  const source = portraitMeta("momo-k1").resources!;
  for (const lang of ["en", "ja"] as const) {
    for (const item of [...source.expressions, ...source.motions]) {
      const local = localizedResource("momo-k1", item, lang);
      expect(local.label).not.toBe(item.label);
      expect(local.desc).not.toBe(item.desc);
      expect(local.context).not.toBe(item.context);
      expect(localizedResource("mine", item, lang)).toBe(item);
      const custom = {...item, label:"私の呼び名", context:"", enabled:false};
      expect(localizedResource("momo-k1", custom, lang)).toEqual({...custom, desc:local.desc});
    }
  }
});

describe.each(PORTRAITS)("%s installed plates", id=>{
  it("resolves every cue to a local transparent plate of the expected dimensions", ()=>{
    const all = new Set<Plate>(["listen", ...Object.values(facePlate), ...Object.values(gesturePlate)]);
    expect(all.size).toBe(10);
    const catalog = portraitMeta(id).resources!;
    expect(catalog.expressions.map(x=>x.name)).toEqual(Object.keys(facePlate));
    expect(catalog.motions.map(x=>x.name)).toEqual(Object.keys(gesturePlate));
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

it("keeps the model's earnest reactions ahead of a prop, isolates the preview and restores the real scene", ()=>{
  const idle={face:null,gesture:null,events:new Set<"game"|"notebook">(),preview:false,tapped:false};
  expect(selectPlate(idle)).toBe("listen");
  expect(selectPlate({...idle,tapped:true})).toBe("letter");
  idle.events.add("game");
  expect(selectPlate(idle)).toBe("play");
  idle.events.add("notebook");
  expect(selectPlate(idle)).toBe("notes");
  expect(selectPlate({...idle,face:"curious"})).toBe("ear");
  expect(selectPlate({...idle,preview:true})).toBe("listen");
  expect(selectPlate({...idle,gesture:"show-letter",face:"concern"})).toBe("quiet");
  expect(selectPlate({...idle,gesture:"show-letter",face:"pout"})).toBe("pout");
  for (const preview of [false, true]) {
    const direction = {...idle, gesture:"hold-gamepad" as const, face:"shy" as const, preview};
    expect(selectPlate(direction, true)).toBe("shy");
    expect(selectPlate(direction, false)).toBe("play");
  }
  expect(reactionMs("shy", .1)).toBeLessThan(reactionMs("shy", 1));
  expect(reactionMs("concern", 1)).toBeGreaterThan(reactionMs("happy", 1));
});

it.each([[640,360],[800,450],[1280,720],[1600,900],[1920,1080],[320,620],[256,302]])(
  "keeps the registered eye line, full-body soles and props inside %d x %d",
  (width,height)=>{
    const chat={width,height,pet:width===320, preview:width===256};
    for(const closeUp of [false,true]){
      const {scale,top,left}=composition({...chat,closeUp});
      expect(scale).toBeGreaterThan(0);
      expect(top).toBeGreaterThan(0);
      expect(left+146*scale).toBeGreaterThanOrEqual(0);
      expect(left+878*scale).toBeLessThanOrEqual(width-(chat.pet?56:0));
      expect(top+340*scale).toBeLessThan(height-(chat.pet||chat.preview?0:180));
      if(!closeUp) expect(top+scale*PAGE_HEIGHT).toBeLessThan(height);
    }
  });

