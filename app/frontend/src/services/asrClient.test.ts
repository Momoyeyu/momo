import { afterEach, describe, expect, it, vi } from "vitest";
import { createAsr, parseBuiltinEvent } from "./asrClient";
import type { RuntimeInfo } from "../../../contracts/runtime";

describe("parseBuiltinEvent", () => {
  it("解析 transcript / speech_started / error", () => {
    expect(parseBuiltinEvent('{"type":"transcript","text":"你好"}')).toEqual({
      type: "transcript",
      text: "你好",
      message: undefined,
    });
    expect(parseBuiltinEvent('{"type":"speech_started"}')?.type).toBe(
      "speech_started",
    );
    expect(
      parseBuiltinEvent('{"type":"error","message":"模型缺失"}')?.message,
    ).toBe("模型缺失");
  });

  it("非法 JSON / 缺 type 一律 null（协议演进时静默忽略）", () => {
    expect(parseBuiltinEvent("not json")).toBeNull();
    expect(parseBuiltinEvent("[]")).toBeNull();
    expect(parseBuiltinEvent('{"text":"x"}')).toBeNull();
  });
});


class FakeSocket {
  static OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  onmessage?: (ev: {data: string}) => void;
  onclose?: (ev: {code: number}) => void;
  onerror?: () => void;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string) { FakeSocket.current = this; }
  emit(data: object) { this.onmessage?.({data: JSON.stringify(data)}); }
}

it("never treats an interrupted desktop draft or discarded audio as a command", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", {protocol:"http:",host:"localhost"});
  const onTranscript = vi.fn(), onDraft = vi.fn(), onDiscarded = vi.fn();
  const asr = createAsr({onTranscript,onDraft,onDiscarded});
  const pending=asr.connect();
  const socket=FakeSocket.current;
  socket.emit({type:"ready"});
  await pending;
  for (const revision of [undefined, -1, 1.25, 7, 7]) {
    socket.emit({type:"speech_draft",text:"old",sequence:1,revision});
  }
  socket.emit({type:"speech_discarded",revision:7});
  socket.emit({type:"transcript",text:"old",sequence:1});
  socket.emit({type:"transcript",text:"new",sequence:2});
  expect(onDraft).toHaveBeenCalledExactlyOnceWith("old",7);
  expect(onDiscarded).toHaveBeenCalledExactlyOnceWith(7);
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("new");
  asr.close();
});
afterEach(() => {vi.unstubAllGlobals(); vi.useRealTimers();});
it("uses only the builtin socket, and stop discards late transcription", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", {protocol: "http:", host: "localhost:5173"});
  const onTranscript = vi.fn();
  const asr = createAsr({onTranscript});
  const pending = asr.connect();
  const ws = FakeSocket.current;
  expect(ws.url).toBe("ws://localhost:5173/api/asr/stream");
  ws.emit({type: "ready"});
  await pending;
  ws.emit({type: "transcript", text: "你好"});
  expect(onTranscript).toHaveBeenCalledWith("你好");
  asr.close();
  expect(ws.send).not.toHaveBeenCalled();
  ws.emit({type: "transcript", text: "已经停止"});
  expect(onTranscript).toHaveBeenCalledTimes(1);
  await vi.runAllTimersAsync();
  expect(ws.close).toHaveBeenCalledWith(1000);
});

it("rejects a browser handshake on socket error without waiting for a close event", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", {protocol: "https:", host: "example.test"});
  const pending = createAsr({}).connect();
  const ws = FakeSocket.current;
  expect(ws.url).toBe("wss://example.test/api/asr/stream");
  ws.onerror?.();
  const observed = await Promise.race([
    pending.catch(reason => reason), new Promise(resolve => setTimeout(resolve, 0)),
  ]);
  expect(observed).toMatchObject({name:"ServiceError", service:"asr", failure:"unreachable"});
});

it("reports a passive browser close only after recognition was ready", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", {protocol:"https:", host:"example.test"});
  const onClose = vi.fn();
  const opening = createAsr({onClose}).connect();
  FakeSocket.current.onclose?.({code:1011});
  await expect(opening).rejects.toMatchObject({service:"asr", status:1011});
  expect(onClose).not.toHaveBeenCalled();
  const active = createAsr({onClose}).connect();
  FakeSocket.current.emit({type:"ready"});
  await active;
  FakeSocket.current.onerror?.();
  FakeSocket.current.onclose?.({code:1006});
  expect(onClose).toHaveBeenCalledExactlyOnceWith(1006);
});

it("does not open a native microphone after stop while the runtime is still connecting", async () => {
  let open!: (value: RuntimeInfo) => void;
  const postRuntime = vi.fn();
  const getRuntime = vi.fn(() => new Promise<RuntimeInfo>(resolve => { open = resolve; }));
  vi.stubGlobal("location", {protocol:"momo:", host:"app"});
  vi.stubGlobal("window", {momoDesktop:{
    getRuntime, postRuntime, onRuntimeReply: () => () => {},
  }});
  const asr = createAsr({});
  const opening = asr.connect();
  asr.close();
  const observed = await Promise.race([
    opening.catch(reason => reason), new Promise(resolve => setTimeout(resolve, 0)),
  ]);
  open({transport:"tauri-channel", instanceId:"test"});
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(postRuntime).not.toHaveBeenCalled();
  expect(observed).toMatchObject({name:"AbortError"});
  // The cached transport also introduces a microtask gap before opening the channel.
  const next = asr.connect();
  asr.close();
  await expect(next).rejects.toMatchObject({name:"AbortError"});
  expect(postRuntime).not.toHaveBeenCalled();
  expect(getRuntime).toHaveBeenCalledOnce();
});

it("delivers each final once, while allowing the same words in distinct utterances",async()=>{
  vi.stubGlobal("WebSocket",FakeSocket);
  vi.stubGlobal("location",{protocol:"https:",host:"example.test"});
  const onTranscript=vi.fn();
  const asr=createAsr({onTranscript});
  const pending=asr.connect();
  const socket=FakeSocket.current;
  socket.emit({type:"ready"});
  await pending;
  for (const sequence of [1,1,2,1]) socket.emit({type:"transcript",text:"再来一次",sequence});
  expect(onTranscript.mock.calls).toEqual([["再来一次"],["再来一次"]]);
  asr.close();
});

it("binds drafts, final text and non-desktop retractions to a live onset", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", {protocol:"https:",host:"example.test"});
  const onTranscript = vi.fn(), onDraft = vi.fn(), onDiscarded = vi.fn(), onSpeechStarted = vi.fn();
  const asr = createAsr({onTranscript,onDraft,onDiscarded,onSpeechStarted});
  const opening = asr.connect();
  const ws = FakeSocket.current;
  ws.emit({type:"speech_started"});
  ws.emit({type:"ready"});
  await opening;
  ws.emit({type:"speech_started"});
  ws.emit({type:"speech_started"});
  for (const utterance of [1, 3, null, "2", 0, -1, 1.4]) {
    ws.emit({type:"speech_discarded",utterance});
    ws.emit({type:"speech_draft",utterance,sequence:1,text:"retired"});
    ws.emit({type:"transcript",utterance,sequence:2,text:"retired"});
  }
  expect(onSpeechStarted).toHaveBeenCalledTimes(2);
  expect(onDiscarded).not.toHaveBeenCalled();
  expect(onDraft).not.toHaveBeenCalled();
  expect(onTranscript).not.toHaveBeenCalled();
  ws.emit({type:"speech_draft",utterance:2,sequence:1,text:"held"});
  ws.emit({type:"speech_discarded",utterance:2});
  ws.emit({type:"speech_discarded",utterance:2});
  ws.emit({type:"transcript",utterance:2,sequence:2,text:"retracted"});
  ws.emit({type:"speech_started"});
  ws.emit({type:"speech_discarded",utterance:2});
  ws.emit({type:"transcript",utterance:3,sequence:2,text:"next"});
  ws.emit({type:"transcript",utterance:3,sequence:3,text:"duplicate"});
  expect(onDraft).toHaveBeenCalledExactlyOnceWith("held",undefined);
  expect(onDiscarded).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("next");
  asr.close();
});

it("forwards only monotone, valid, live sample progress, independent of transcript sequence",async () => {
  vi.stubGlobal("WebSocket",FakeSocket);
  vi.stubGlobal("location",{protocol:"https:",host:"test.invalid"});
  const onProgress=vi.fn(), onTranscript=vi.fn(), onSpeechStarted=vi.fn();
  const asr=createAsr({onProgress,onTranscript,onSpeechStarted});
  const connected=asr.connect();
  const channel=FakeSocket.current;
  channel.emit({type:"speech_progress",samples:1});
  channel.emit({type:"ready"});
  await connected;
  for(const samples of [undefined,-1,0,1.25,"32",4096,4096,128,8192]) channel.emit({type:"speech_progress",samples});
  expect(onProgress.mock.calls).toEqual([[4096],[8192]]);
  expect(onTranscript).not.toHaveBeenCalled();
  expect(onSpeechStarted).not.toHaveBeenCalled();
  channel.emit({type:"speech_started"});
  channel.emit({type:"transcript",text:"done",utterance:1,sequence:1});
  asr.close();
  channel.emit({type:"speech_progress",samples:9999});
  expect(onProgress).toHaveBeenCalledTimes(2);
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("done");
});
