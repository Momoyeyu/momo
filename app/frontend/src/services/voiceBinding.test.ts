import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {referenceReplaced} from "../lib/asr";
import {defaults} from "../lib/settingsSchema";
import {bootPersist, getSettings, beginChatSettings, flushPendingState, update, refreshSettings} from "../lib/store";
import {installVoices} from "../lib/voices";
import {fetchState, patchState} from "./stateClient";
import {runtimeFetch} from "./runtime";
import {streamSpeech, uploadRefAudio} from "./ttsClient";

vi.mock("./stateClient", () => ({fetchState:vi.fn(), patchState:vi.fn(), putState:vi.fn()}));
vi.mock("./runtime", () => ({runtimeFetch:vi.fn()}));

function pendingValue<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

const sent = vi.mocked(runtimeFetch);
const fixture = () => {
  const state = defaults();
  Object.assign(state.settings.tts, {url:"https://tts.invalid", key:"local-secret", voice:"player.wav",
    prompt:"  private text  ", voiceChoice:"custom", referenceVersion:"a".repeat(64)});
  return state;
};
function choose(voiceChoice: string) {
  const settings = getSettings();
  update({settings:{...settings, tts:{...settings.tts, voiceChoice}}});
}
const pcm = () => new Response(Uint8Array.of(0, 1), {headers:{"x-sample-rate":"24000"}});
const speak = (onChunk=vi.fn()) => streamSpeech("你好。",{lang:"zh", onChunk});
const file = () => new File([Uint8Array.of(1, 2, 3)],"player.wav",{type:"audio/wav"});

beforeEach(async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage",{getItem:()=>null,setItem:()=>{}});
  installVoices({voices:["alpha","beta"].map(id=>({id,language:"zh",names:{zh:id,en:id,ja:id}})),
    portraits:{"momo-k1":"alpha","momo-k2":"beta"}});
  vi.mocked(fetchState).mockResolvedValue({state:fixture(),revision:5});
  vi.mocked(patchState).mockResolvedValue(6);
  sent.mockImplementation(async ()=>pcm());
  await bootPersist();
});
afterEach(async () => {
  await flushPendingState().catch(()=>{});
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each([
  ["custom",{choice:"custom",referenceVersion:"a".repeat(64)},5],
  ["follow",{choice:"follow",portrait:"momo-k1",preset:"alpha"},6],
  ["beta",{choice:"beta",preset:"beta"},6],
] as const)("binds %s to the committed source without copying personal details", async (choice, expected, rev) => {
  if (choice !== "custom") choose(choice);
  await speak();
  expect(sent).toHaveBeenCalledOnce();
  const options = sent.mock.calls[0][1]!;
  expect(new Headers(options.headers).get("if-match")).toBe('"'+rev+'"');
  const body = JSON.parse(String(options.body));
  expect(body.expectedVoice).toEqual({engine:"gpt-sovits",...expected});
  expect(JSON.stringify(body)).not.toMatch(/player.wav|private text|local-secret|https:/);
});

it("does not speak or start an import while chat holds an unsaved voice choice", async () => {
  const turn = await beginChatSettings();
  try {
    choose("alpha");
    await expect(speak()).rejects.toMatchObject({status:409});
    await expect(uploadRefAudio(file())).rejects.toMatchObject({status:409});
    expect(sent).not.toHaveBeenCalled();
    expect(patchState).not.toHaveBeenCalled();
  } finally {turn.close();}
  await speak();
  expect(sent).toHaveBeenCalledOnce();
});

it("cancels even after switching back while a request is waiting for a save", async () => {
  const pending = pendingValue<number>();
  vi.mocked(patchState).mockReturnValueOnce(pending.promise);
  choose("alpha");
  const work = speak();
  await vi.waitFor(()=>expect(patchState).toHaveBeenCalledOnce());
  choose("custom");
  choose("alpha");
  pending.resolve(6);
  await work;
  expect(sent).not.toHaveBeenCalled();
});

it.each(["recording","portrait","engine"])("drops late frames after replacing the %s",async change => {
  if(change==="portrait") choose("follow");
  const deferred=pendingValue<Response>();
  sent.mockReturnValueOnce(deferred.promise);
  const sink=vi.fn();
  const work=speak(sink);
  await vi.waitFor(()=>expect(sent).toHaveBeenCalledOnce());
  if(change==="recording") referenceReplaced();
  else if(change==="portrait") update({avatarId:"momo-k2"});
  else {
    const settings=getSettings();
    update({settings:{...settings,tts:{...settings.tts,engine:"index-tts"}}});
  }
  expect(sent.mock.calls[0][1]?.signal?.aborted).toBe(true);
  deferred.resolve(pcm());
  await work;
  expect(sink).not.toHaveBeenCalled();
});

it("applies only the latest import and keeps the user's newer voice choice on a late response",async () => {
  const deferred=pendingValue<Response>();
  sent.mockReturnValueOnce(deferred.promise);
  const work=uploadRefAudio(file());
  await vi.waitFor(()=>expect(sent).toHaveBeenCalledOnce());
  expect(new Headers(sent.mock.calls[0][1]?.headers).get("if-match")).toBe('"5"');
  const imported = fixture();
  Object.assign(imported.settings.tts, {voice:"new.wav", referenceVersion:"c".repeat(64),prompt:"new script"});
  vi.mocked(fetchState).mockResolvedValue({state:imported, revision:7});
  choose("beta");
  deferred.resolve(Response.json({name:"late.wav", size:3, referenceVersion:"b".repeat(64)}));
  await work;
  expect(getSettings().tts).toMatchObject({voiceChoice:"beta",voice:"new.wav",prompt:"new script",referenceVersion:"c".repeat(64)});
});

it("a rejected upload leaves the newer recording and script available",async ()=>{
  const restored=fixture();
  Object.assign(restored.settings.tts,{voice:"restored.wav",prompt:"restored",referenceVersion:"b".repeat(64)});
  vi.mocked(fetchState).mockResolvedValue({state:restored,revision:9});
  await refreshSettings();
  sent.mockResolvedValueOnce(Response.json({detail:"speech.cancelled"},{status:409}));
  await expect(uploadRefAudio(file())).rejects.toMatchObject({status:409});
  expect(getSettings().tts).toMatchObject(restored.settings.tts);
});

it("withdraws a pending import even if the player switches back before the save returns", async () => {
  const pending=pendingValue<number>();
  vi.mocked(patchState).mockReturnValueOnce(pending.promise);
  const settings=getSettings();
  update({settings:{...settings,general:{...settings.general,musicVolume:32}}});
  const work=uploadRefAudio(file());
  const rejected=expect(work).rejects.toMatchObject({status:409});
  await vi.waitFor(()=>expect(patchState).toHaveBeenCalledOnce());
  choose("alpha");
  choose("custom");
  pending.resolve(6);
  await rejected;
  expect(sent).not.toHaveBeenCalled();
  expect(getSettings().tts).toMatchObject({voice:"player.wav",prompt:"  private text  "});
});
