import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {getSettings, update} from "../lib/store";
import {defaults} from "../lib/settingsSchema";
import {installVoices} from "../lib/voices";
import {fetchVoiceSample} from "./voiceCatalog";
import {streamSpeech} from "./ttsClient";
import {auditionPreset, auditionVoice, invalidateWarmup, warmVoice} from "./ttsWarmup";

const fake = vi.hoisted(() => ({pcm: vi.fn(), stopped: vi.fn(), closed: vi.fn()}));
vi.mock("../audio/player", () => ({
  TtsPlayer: class {
    activate = vi.fn();
    setSampleRate = vi.fn();
    setVolume = vi.fn();
    push = fake.pcm;
    dispose = fake.closed;
    stop = fake.stopped;
    playing = false;
  },
}));
vi.mock("./voiceCatalog", () => ({fetchVoiceSample: vi.fn()}));
vi.mock("./ttsClient", () => ({streamSpeech: vi.fn()}));
vi.mock("./stateClient", () => ({fetchState: vi.fn(), patchState: vi.fn(), putState: vi.fn()}));
const local = vi.mocked(fetchVoiceSample);
const raw = {pcm: Uint8Array.of(1, 0, 2, 0), rate: 32000};
const signal = () => new AbortController().signal;

beforeEach(() => {
  const state = defaults();
  state.settings.tts = {...state.settings.tts, voiceChoice:"follow", url:"https://voice.invalid", voice:"private.wav", prompt:"private"};
  installVoices({
    portraits:{"momo-k1":"one","momo-k2":"two"},
    voices:["one","two"].map(id=>({id,names:{zh:id,en:id,ja:id},language:"zh"})),
  });
  update(state);
  local.mockResolvedValue(raw);
});
afterEach(() => {
  invalidateWarmup();
  vi.resetAllMocks();
  installVoices({portraits:{},voices:[]});
  update(defaults());
});

it("never warms a preset by sending its sample or the retained custom import", async () => {
  await warmVoice();
  update({avatarId:"momo-k2"});
  await warmVoice();
  expect(streamSpeech).not.toHaveBeenCalled();
  expect(fetchVoiceSample).not.toHaveBeenCalled();
  const settings = getSettings();
  update({settings:{...settings,tts:{...settings.tts,url:""}}});
  await expect(auditionPreset("two", signal())).resolves.toEqual({ok:true,detail:""});
  expect(local).toHaveBeenCalledExactlyOnceWith("two",expect.any(AbortSignal));
  expect(streamSpeech).not.toHaveBeenCalled();
  expect(fake.pcm).toHaveBeenCalledExactlyOnceWith(raw.pcm);
  expect(fake.closed).toHaveBeenCalledOnce();
});

it("selecting another portrait ends a follow audition even if the sample reader ignores abort", async () => {
  let finish!: (value: typeof raw) => void;
  local.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const old=auditionPreset("one",signal());
  const cancelled=expect(old).rejects.toMatchObject({name:"AbortError"});
  update({avatarId:"momo-k2"});
  await cancelled;
  expect(local.mock.calls[0][1].aborted).toBe(true);
  expect(fake.stopped).toHaveBeenCalledOnce();
  await auditionPreset("two",signal());
  finish({pcm:Uint8Array.of(99,1),rate:24000});
  await Promise.resolve();
  expect(fake.pcm).toHaveBeenCalledExactlyOnceWith(raw.pcm);
  expect(fake.closed).toHaveBeenCalledTimes(2);
});

it("a manually selected source keeps playing when only the portrait changes", async () => {
  const settings=getSettings();
  update({settings:{...settings,tts:{...settings.tts, voiceChoice:"one"}}});
  const pending=auditionPreset("one",signal());
  update({avatarId:"momo-k2"});
  await expect(pending).resolves.toMatchObject({ok:true});
  expect(fake.stopped).not.toHaveBeenCalled();
});

it("a new local sample retires an outstanding service audition and drops its late frames", async () => {
  let late!: Parameters<typeof streamSpeech>[1];
  vi.mocked(streamSpeech).mockImplementationOnce(async (_,opts)=>{
    late=opts;
    await new Promise<void>(resolve=>opts.signal!.addEventListener("abort",()=>resolve(),{once:true}));
  });
  const old=auditionVoice(signal());
  const cancelled=expect(old).rejects.toMatchObject({name:"AbortError"});
  await vi.waitFor(()=>expect(streamSpeech).toHaveBeenCalledOnce());
  await auditionPreset("one",signal());
  await cancelled;
  expect(late.signal!.aborted).toBe(true);
  late.onChunk(Uint8Array.of(99,0));
  expect(fake.pcm).toHaveBeenCalledExactlyOnceWith(raw.pcm);
  expect(fake.closed).toHaveBeenCalledTimes(2);
});

it("cleans up an unavailable output and allows an immediate retry",async()=>{
  fake.pcm.mockImplementationOnce(()=>{throw Error("output unavailable");});
  await expect(auditionPreset("one",signal())).rejects.toThrow("output unavailable");
  expect(fake.closed).toHaveBeenCalledOnce();
  await expect(auditionPreset("one",signal())).resolves.toMatchObject({ok:true});
  expect(fake.closed).toHaveBeenCalledTimes(2);
});

it.each([{voiceMuted:true},{voiceVolume:0}])("never uploads a private clip or retains a preview when inaudible %o", async silent=>{
  const settings=getSettings();
  const tts={...settings.tts,voiceChoice:"custom"};
  update({settings:{...settings,general:{...settings.general,...silent},tts}});
  await warmVoice();
  await expect(auditionVoice(signal())).resolves.toEqual({ok:false,detail:"muted"});
  expect(streamSpeech).not.toHaveBeenCalled();
  expect(fake.pcm).not.toHaveBeenCalled();
});

it.each([{voiceMuted:true},{voiceVolume:0}])("cancels a pending silent prime after %o", async silent=>{
  const settings=getSettings();
  update({settings:{...settings,tts:{...settings.tts,voiceChoice:"custom"}}});
  let active!: AbortSignal;
  vi.mocked(streamSpeech).mockImplementationOnce(async (_, opts)=>{
    active=opts.signal!;
    await new Promise<void>(done=>active.addEventListener("abort",()=>done(),{once:true}));
  });
  const warm=warmVoice();
  await vi.waitFor(()=>expect(active).toBeDefined());
  update({settings:{...getSettings(),general:{...settings.general,...silent}}});
  await warm;
  expect(active.aborted).toBe(true);
});
