// ChatEngine 回合编排单测：打断落账（seenText）、打断→发送排序、
// 麦克风挂起/恢复语义、对话演出状态。
// 外部依赖全部 mock：chatClient(SSE)、ttsClient、asrClient、capture、player、stage。

import {PresentationBusy} from "../services/meetingRecovery";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/chatClient", () => ({
  chat: vi.fn(),
  interrupt: vi.fn(() => Promise.resolve()),
  acknowledgeDisplay: vi.fn(() => Promise.resolve()),
}));
vi.mock("../services/desktopPresence", () => ({
  currentDesktopVisit: vi.fn<() => {leaseId:string; revision:number}|undefined>(() => undefined),
  desktopCompanionOnly: vi.fn(() => false),
}));
vi.mock("../services/desktopHandoff", () => ({ takeBackDesktop: vi.fn() }));
vi.mock("../services/meetingClient", () => ({
  meetingIdentity: vi.fn<() => {clientId:string;leaseId:string}|undefined>(() => undefined),
  meetingSnapshot: vi.fn(() => ({attention:{activity:null}})),
  subscribeMeeting: vi.fn(() => () => {}),
  acknowledgePresentation: vi.fn(() => Promise.resolve()),
  acquireReplay: vi.fn(),
}));
vi.mock("../services/ttsClient", () => ({
  streamSpeech: vi.fn(() => Promise.resolve()),
}));
vi.mock("../services/asrClient", () => ({
  createAsr: vi.fn(() => ({
    connect: (): Promise<void> => Promise.resolve(),
    send: (): void => {},
    close: (): void => {},
  })),
}));
vi.mock("../audio/capture", () => ({
  MicStreamer: class {
    start(): Promise<void> {
      return Promise.resolve();
    }
    cancel(): void {}
    get active(): boolean {
      return false;
    }
  },
}));
vi.mock("../audio/player", () => ({
  TtsPlayer: class {
    onMouthOpen: ((v: number) => void) | null = null;
    onDrain: (() => void) | null = null;
    setVolume(): void {}
    setPaused(_paused:boolean): void {}
    push(): void {}
    stop(): void {}
    dispose(): void {}
    get playing(): boolean {
      return false;
    }
  },
}));
const setScene = vi.fn();
vi.mock("../stage/stage", () => ({
  getStage: () => ({
    setMouthOpen() {}, setScene,
    cancelPerformance() {}, beginPerformance() {}, beginSentence() {}, pausePerformance() {}, endPerformance() {}, applyCue() {},
    getPresentation() { return { avatarId: "momo-k2", revision: "r1", expressionState: {name: null, intensity: 0} }; },
  }),
}));

import { MicStreamer } from "../audio/capture";
import { TtsPlayer } from "../audio/player";
import { createAsr } from "../services/asrClient";
import { chat, interrupt, acknowledgeDisplay } from "../services/chatClient";
import { acknowledgePresentation, acquireReplay, meetingIdentity, meetingSnapshot, subscribeMeeting } from "../services/meetingClient";
import { streamSpeech } from "../services/ttsClient";
import { ChatEngine } from "./chatEngine";
import { currentDesktopVisit, desktopCompanionOnly } from "../services/desktopPresence";
import { takeBackDesktop } from "../services/desktopHandoff";
import { getSettings, getState, update } from "../lib/store";
import { referenceReplaced } from "../lib/asr";
import { installVoices, voices } from "../lib/voices";
import type { ChatMessage, TtsConfig } from "../lib/types";

const chatMock = vi.mocked(chat);
const interruptMock = vi.mocked(interrupt);

/** 让微任务链跑完（sendQueue → doSend → runTurn 消费 SSE 全是微任务）。 */
const tick = async (n = 3): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const untilAborted = (signal?: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal?.aborted) resolve();
  else signal?.addEventListener("abort", () => resolve(), { once: true });
});

const setVoiceInput = (v: boolean): void => {
  const s = getSettings();
  update({
    settings: { ...s, general: { ...s.general, voiceInput: v } },
  });
};

interface EngineInternals {
  displayTick(turn: NonNullable<EngineInternals["turn"]>): void;
  turn: {
    sentences: { text: string; cues: import("../stage/performanceTypes").PerformanceCue[] }[];
    disp: { idx: number; reveal: number };
    clock: {stop(): void};
  } | null;
}

const internals = (e: ChatEngine): EngineInternals =>
  e as unknown as EngineInternals;

function makeEngine(): { eng: ChatEngine; done: ChatMessage[] } {
  const done: ChatMessage[] = [];
  const eng = new ChatEngine({
    onStatus: () => {},
    onUserMessage: () => {},
    onAssistantStart: () => {},
    onDisplay: () => {},
    onSentence: () => {},
    onAssistantDone: (m) => done.push(m),
    onError: () => {},
  });
  return { eng, done };
}

beforeEach(() => {
  // 出厂配置不再预填任何服务地址（新用户 clone 后自己填），而引擎在 llm.url 为空
  // 时会拒绝发回合。所以这里显式注入一份假的 —— 测试不该依赖「仓库预填了地址」。
  update({
    settings: {
      ...getSettings(),
      llm: { url: "http://llm.test", key: "", model: "test-model", thinking: false },
      tts: { url: "http://tts.test", key: "", voice: "", prompt: "" },
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
  vi.mocked(desktopCompanionOnly).mockReturnValue(false);
  vi.mocked(meetingIdentity).mockReturnValue(undefined);
});

describe("desktop speech priority", () => {
  const owner = {clientId:"player", leaseId:"visit"};
  const grant = {leaseId:owner.leaseId, revision:12};
  beforeEach(() => {
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    vi.mocked(currentDesktopVisit).mockReturnValue(grant);
    chatMock.mockImplementation(async function*(_text, signal) { await untilAborted(signal); });
  });

  it("keeps an old typed command out of the model when the player corrects it while waiting", async () => {
    const { eng } = makeEngine();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      eng.sendText("first");
      await tick();
      interruptMock.mockImplementationOnce(() => pending);
      eng.sendText("click");
      await tick();
      input.onSpeechStarted?.();
      // The draft is available immediately even while the interrupted
      // turn is still waiting for its exact visible-text receipt.
      expect(eng.heldDrafts).toBe(1);
      release();
      await tick();
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["first"]);
      input.onTranscript?.("just show me where it is");
      await tick();
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["first","just show me where it is"]);
      expect(eng.heldDrafts).toBe(1);
      expect(eng.restoreDraft("still editing")).toBe("click");
      expect(eng.restoreDraft("")).toBe("still editing");
      expect(eng.heldDrafts).toBe(0);
      expect(eng.history.some(message => message.text === "click")).toBe(false);
    } finally { release(); eng.dispose(); }
  });

  it("holds new typing until the current utterance ends and never joins it to a correction", async () => {
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      eng.sendText("send it");
      input.onDraft?.("click it", 12);
      input.onDraft?.("another visit", 11);
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      input.onTranscript?.("先不要点击，告诉我在哪里");
      await tick();
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["先不要点击，告诉我在哪里"]);
      expect(eng.restoreDraft("")).toBe("send it");
      expect(eng.restoreDraft("")).toBe("click it");
      expect(eng.heldDrafts).toBe(0);
      input.onSpeechStarted?.();
      input.onDiscarded?.(12);
      input.onTranscript?.("stale text from discarded speech");
      await tick();
      expect(chatMock).toHaveBeenCalledTimes(1);
      eng.sendText("new command");
      await tick();
      expect(chatMock.mock.calls.at(-1)?.[0]).toBe("new command");
    } finally { eng.dispose(); }
  });

  it("returns pending attachments to the editor and removes held text when a lease ends", async () => {
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      const result = vi.fn();
      input.onSpeechStarted?.();
      eng.sendText("image with text", [], result);
      input.onDraft?.("held", 12);
      await tick();
      expect(result).toHaveBeenCalledExactlyOnceWith(false);
      expect(eng.heldDrafts).toBe(1);
      vi.mocked(meetingIdentity).mockReturnValue({...owner,leaseId:"another"});
      expect(eng.heldDrafts).toBe(0);
      expect(eng.restoreDraft("new draft")).toBe("new draft");
      expect(chatMock).not.toHaveBeenCalled();
    } finally { eng.dispose(); }
  });

  it.each(["取消操作。", "按下确认，不，别点了。", "Please stop!", "やめてください。", "停止操作，然后点确定。"])(
    "does not submit a direct stop to a model with desktop authority (%s)", async text => {
      const { eng } = makeEngine();
      try {
        await eng.startListening();
        const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
        input.onSpeechStarted?.(); input.onTranscript?.(text);
        await tick();
        expect(takeBackDesktop).toHaveBeenCalledExactlyOnceWith(grant);
        expect(chatMock).not.toHaveBeenCalled();
      } finally { eng.dispose(); }
    });

  it("keeps quoted stops and independent final sentences as separate inputs", async () => {
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      for (const text of ["解释一下“取消操作”。", "听一下", "how do I stop?", "ここを見せて"]) {
        input.onSpeechStarted?.(); input.onTranscript?.(text);
        await tick(5);
      }
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["解释一下“取消操作”。","听一下","how do I stop?","ここを見せて"]);
      expect(takeBackDesktop).not.toHaveBeenCalled();
      // Three accepted speech turns were interrupted before their first
      // frame. They remain editable locally without triggering a resend.
      expect(eng.heldDrafts).toBe(3);
      expect([eng.restoreDraft(""),eng.restoreDraft(""),eng.restoreDraft("")])
        .toEqual(["解释一下“取消操作”。","听一下","how do I stop?"]);
      expect(eng.heldDrafts).toBe(0);
    } finally { eng.dispose(); }
  });

  it("an earlier confirmed stop outranks a new authorization even when its spelling was delayed", async () => {
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      input.onDraft?.("停止操作", 12);
      input.onTranscript?.("confirm");
      await tick();
      expect(takeBackDesktop).toHaveBeenCalledExactlyOnceWith(grant);
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.heldDrafts).toBe(0);
    } finally { eng.dispose(); }
  });

  it("a grant approved while speaking cannot turn the in-flight phrase into desktop authority", async () => {
    vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      vi.mocked(currentDesktopVisit).mockReturnValue(grant);
      input.onTranscript?.("select all");
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.restoreDraft("")).toBe("select all");
    } finally { eng.dispose(); }
  });

  it("does not let a queued command cross a lease change before the window state refreshes", async () => {
    const { eng } = makeEngine();
    try {
      eng.sendText("stale");
      vi.mocked(meetingIdentity).mockReturnValue({...owner, leaseId:"new lease"});
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.heldDrafts).toBe(0);
    } finally { eng.dispose(); }
  });

  it("keeps typing queued before a desktop grant as a local draft", async () => {
    const { eng } = makeEngine();
    try {
      vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
      eng.sendText("earlier intent");
      vi.mocked(currentDesktopVisit).mockReturnValue(grant);
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.restoreDraft("")).toBe("earlier intent");
    } finally { eng.dispose(); }
  });
});

describe("initial player reply frame", () => {
  let settings: ReturnType<typeof getSettings>;
  let draw: FrameRequestCallback;
  beforeEach(() => {
    settings = getSettings();
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", vi.fn((frame: FrameRequestCallback) => {
      draw = frame;
      return 10;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    chatMock.mockImplementation(async function* () {
      yield {t:"sentence", no:0, text:"🌙好呀。", cues:[], at:"t", runId:"frame", generation:11, eventId:"s1"};
      yield {t:"sentence", no:1, text:"第二句。", cues:[], at:"t", runId:"frame", generation:11, eventId:"s2"};
      yield {t:"done"};
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    update({settings});
  });

  it.each([0, 50, 100])("publishes once on the first visible frame, then paces from it at speed %i", async textSpeed => {
    update({settings:{...settings, general:{...settings.general, textSpeed}}});
    const {eng} = makeEngine();
    try {
      eng.sendText("问候");
      await vi.advanceTimersByTimeAsync(15);
      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
      expect(eng.history).toEqual([]);
      draw(performance.now());
      const first = textSpeed === 100 ? "🌙好呀。" : "🌙";
      expect(eng.display).toBe(first);
      expect(eng.history.map(entry => entry.text)).toEqual(["问候", first]);
      expect(acknowledgeDisplay).toHaveBeenCalledWith("frame", 11, first);
      await vi.advanceTimersByTimeAsync(39);
      expect(eng.display).toBe(first);
      expect(acknowledgeDisplay).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(eng.display).toBe(textSpeed === 50 ? "🌙好呀" : first);
    } finally {
      eng.dispose();
    }
  });

  it("does not reveal or acknowledge a frame after the scene pauses", async () => {
    const {eng} = makeEngine();
    try {
      eng.sendText("问候");
      await vi.advanceTimersByTimeAsync(2);
      eng.setSceneActive(false);
      draw(performance.now());
      await vi.advanceTimersByTimeAsync(120);
      expect(eng.history).toEqual([]);
      expect(acknowledgeDisplay).not.toHaveBeenCalled();
      eng.setSceneActive(true);
      await vi.advanceTimersByTimeAsync(40);
      expect(eng.history.at(-1)?.text).toContain("🌙");
    } finally {
      eng.dispose();
    }
  });

  it("cancels a queued frame before an interrupted turn can publish", async () => {
    const {eng} = makeEngine();
    try {
      eng.sendText("问候");
      await vi.advanceTimersByTimeAsync(1);
      eng.interrupt();
      expect(cancelAnimationFrame).toHaveBeenCalledWith(10);
      draw(performance.now());
      await vi.advanceTimersByTimeAsync(100);
      expect(eng.history).toEqual([]);
      expect(acknowledgeDisplay).not.toHaveBeenCalled();
      expect(interruptMock).toHaveBeenCalledWith("问候", "", 11, "frame", undefined);
    } finally {
      eng.dispose();
    }
  });
});

it("desktop handoff cancels typed work waiting for the previous receipt and allows new input", async () => {
  const { eng } = makeEngine();
  vi.mocked(meetingIdentity).mockReturnValue({clientId:"player", leaseId:"visit"});
  const imageResult = vi.fn();
  let release!: () => void;
  interruptMock.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  chatMock.mockImplementation(async function*(_text, signal) {
    await untilAborted(signal);
  });
  try {
    eng.sendText("first");
    await tick();
    eng.sendText("queued", [], imageResult);
    await tick();
    expect(interruptMock).toHaveBeenCalledTimes(1);
    eng.handBackDesktop();
    release();
    await tick();
    expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["first"]);
    expect(imageResult).toHaveBeenCalledExactlyOnceWith(false);
    eng.sendText("new request");
    await tick();
    expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["first", "new request"]);
  } finally { eng.dispose(); }
});

it.each([false,true])("desktop handoff retires the microphone, local playback and the right receipt (caption=%s)", async caption => {
  const { eng } = makeEngine();
  const owner = {clientId:"player", leaseId:"visit"};
  vi.mocked(meetingIdentity).mockReturnValue(owner);
  const stop = vi.spyOn(TtsPlayer.prototype, "stop");
  const cancel = vi.spyOn(MicStreamer.prototype, "cancel");
  chatMock.mockImplementation(async function*(_text, signal) {
    if (caption) yield {t:"sentence",no:0,text:"已经看到了。",cues:[],at:"t",runId:"active",generation:4};
    await untilAborted(signal);
  });
  try {
    await eng.startListening();
    const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
    eng.sendText("what is here?");
    await tick();
    eng.handBackDesktop();
    expect(stop).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(eng.microphoneActive).toBe(false);
    eng.resumeMic();
    expect(eng.microphoneActive).toBe(false);
    input.onSpeechStarted?.();
    input.onTranscript?.("late transcript");
    await tick();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(interruptMock).toHaveBeenCalledTimes(1);
    expect(interruptMock.mock.calls[0]?.[4]).toEqual(owner);
    if (caption) expect(interruptMock.mock.calls[0]?.[3]).toBe("active");
    else expect(interruptMock.mock.calls[0]?.[5]).toBeTruthy();
    await eng.startListening();
    expect(eng.microphoneActive).toBe(true);
  } finally { eng.dispose(); stop.mockRestore(); cancel.mockRestore(); }
});

describe("打断落账一致性（seenText）", () => {
  it("打断时本地落账与回传都是用户实际看到的文本", async () => {
    chatMock.mockImplementation(async function* () {
      for (const [no, text] of ["第一句。", "第二句。", "第三句。"].entries()) {
        yield { t: "sentence" as const, no, text, cues: [], at: "" };
      }
      yield { t: "done" as const };
    });
    const { eng } = makeEngine();
    eng.sendText("你好");
    await tick();

    const turn = internals(eng).turn;
    expect(turn).toBeTruthy();
    turn!.clock.stop(); // 冻结逐字推进，手动摆出演播现场
    turn!.disp.idx = 1; // 第一句已播完，第二句在播
    turn!.disp.reveal = 2; // 第二句露出「第二」两字

    eng.interrupt();
    await tick();
    eng.dispose();

    expect(eng.history[0]).toMatchObject({role:"user",text:"你好"});
    expect(eng.history.filter(message=>message.role==="assistant").map(message=>message.text).join("")).toBe("第一句。第二");
    expect(interruptMock).toHaveBeenCalledWith("你好", "第一句。第二");
  });

  it("一个字都没看到就不落账（assistant 可空）", async () => {
    // Synchronize with the consumed sentence, before its first paint. A few
    // real zero-delay timers can outlast the reveal on a busy machine.
    let consumed!: () => void;
    const ready = new Promise<void>(resolve => { consumed = resolve; });
    chatMock.mockImplementation(async function* (_text, signal) {
      yield { t: "sentence" as const, no: 0, text: "还没来得及看。", cues: [], at: "" };
      consumed();
      await untilAborted(signal);
    });
    const { eng, done } = makeEngine();
    eng.sendText("你好");
    await ready;
    expect(internals(eng).turn?.sentences).toHaveLength(1);
    expect(internals(eng).turn?.disp.reveal).toBe(0);

    eng.interrupt();
    await tick();
    eng.dispose();

    expect(eng.history.map((m) => m.role)).toEqual([]);
    expect(done).toEqual([]);
    expect(interruptMock).toHaveBeenCalledWith("你好", "");
  });
});

describe("interrupt → send 顺序", () => {
  it("打断回传落地后才发新回合请求", async () => {
    const order: string[] = [];
    chatMock.mockImplementation(async function* (text, signal) {
      order.push(`chat:${text}`);
      yield { t: "sentence" as const, no: 0, text: "在写。", cues: [], at: "" };
      await untilAborted(signal);
    });
    const { eng } = makeEngine();
    eng.sendText("第一轮");
    await tick();
    expect(order).toEqual(["chat:第一轮"]);
    expect(internals(eng).turn).toBeTruthy();

    let release: () => void = () => {};
    interruptMock.mockImplementationOnce(() => {
      order.push("interrupt");
      return new Promise<void>((r) => {
        release = r;
      });
    });
    eng.sendText("第二轮");
    await tick();
    // 打断回传未完成：新回合请求不得先发出
    expect(order).toEqual(["chat:第一轮", "interrupt"]);

    release();
    await tick();
    expect(order).toEqual(["chat:第一轮", "interrupt", "chat:第二轮"]);
    eng.dispose();
  });
});

describe("麦克风开关语义", () => {
  it("stops the pending desktop request at speech onset before a transcript or first sentence", async () => {
    const owner = {clientId: "owner", leaseId: "lease"};
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    chatMock.mockImplementation(async function* (_text, signal) {
      await untilAborted(signal);
    });
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      eng.sendText("勾选显示网格");
      await tick();
      const request = chatMock.mock.calls.at(-1)!;
      expect(request[4]).toBeTruthy();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      input.onSpeechStarted?.();
      expect(request[1]?.aborted).toBe(true);
      await tick();
      expect(interruptMock).toHaveBeenCalledTimes(1);
      expect(interruptMock.mock.calls[0]?.slice(3)).toEqual([undefined, owner, request[4]]);
      expect(internals(eng).turn).toBeNull();
      expect(eng.status).toBe("listening");
    } finally {
      eng.dispose();
    }
  });

  it("uses one terminal interrupt even while an earlier display ACK is in flight", async () => {
    const owner = {clientId: "owner", leaseId: "lease"};
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    let release!: () => void;
    vi.mocked(acknowledgeDisplay).mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    chatMock.mockImplementation(async function* (_text, signal) {
      yield {t:"sentence", no:0, text:"已经勾选。下一步", cues:[], at:"", runId:"running", generation:4, presentationToken:"token"};
      await untilAborted(signal);
    });
    const {eng} = makeEngine();
    try {
      eng.sendText("帮我勾选");
      await tick();
      const turn = internals(eng).turn!;
      turn.clock.stop();
      turn.disp.reveal = 2;
      internals(eng).displayTick(turn);
      turn.clock.stop();
      expect(acknowledgeDisplay).toHaveBeenCalledOnce();
      eng.interrupt();
      await tick();
      expect(interruptMock).toHaveBeenCalledWith("帮我勾选", eng.history.at(-1)?.text, 4, "running", owner);
      expect(acknowledgePresentation).not.toHaveBeenCalled();
    } finally {
      release();
      await tick();
      eng.dispose();
    }
  });

  it("clears interrupted playback once, before sending the corrected words", async () => {
    const stop = vi.spyOn(TtsPlayer.prototype, "stop");
    chatMock.mockImplementation(async function* (_text, signal) {
      await untilAborted(signal);
    });
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      eng.sendText("点击");
      await tick();
      stop.mockClear();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      input.onSpeechStarted?.();
      expect(stop).toHaveBeenCalledTimes(1);
      input.onTranscript?.("先不要点击");
      await tick(8);
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["点击", "先不要点击"]);
      expect(interruptMock).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      eng.dispose();
      stop.mockRestore();
    }
  });

  it("cancels each live turn once, even when two voice interruptions share a timestamp", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    chatMock.mockImplementation(async function* (_text, signal) {
      await untilAborted(signal);
    });
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      for (const text of ["显示网格", "等等，先别点"]) {
        eng.sendText(text);
        await tick();
        const [prompt, signal] = chatMock.mock.calls.at(-1)!;
        expect(prompt).toBe(text);
        expect(signal?.aborted).toBe(false);
        input.onSpeechStarted?.();
        input.onSpeechStarted?.();
        expect(signal?.aborted).toBe(true);
        await tick();
      }
      expect(interruptMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      eng.dispose();
    }
  });

  it("drops a phrase transcript superseded by speechStarted before interrupt settles", async () => {
    let release!: () => void;
    const pendingInterrupt = new Promise<void>(resolve => { release = resolve; });
    chatMock.mockImplementation(async function* (_text, signal) {
      await untilAborted(signal);
    });
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      eng.sendText("上一轮");
      await tick();
      interruptMock.mockImplementationOnce(() => pendingInterrupt);
      input.onSpeechStarted?.();
      await tick();
      input.onTranscript?.("中间短语");
      input.onSpeechStarted?.();
      await tick();
      release();
      await tick(8);
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["上一轮"]);
      input.onTranscript?.("最终问题");
      await tick(8);
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["上一轮", "最终问题"]);
    } finally {
      eng.dispose();
    }
  });

  it.each(["manual stop", "typed override", "new lease", "history restore"])(
    "drops the pending recognition result after %s without losing the next utterance", async reason => {
      const owner = {clientId: "owner", leaseId: "old"};
      vi.mocked(meetingIdentity).mockReturnValue(owner);
      chatMock.mockImplementation(async function* () { yield {t:"done"}; });
      const {eng} = makeEngine();
      try {
        await eng.startListening();
        const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
        input.onSpeechStarted?.();
        if (reason === "manual stop") eng.interrupt();
        if (reason === "typed override") eng.sendText("不要点击");
        if (reason === "new lease") vi.mocked(meetingIdentity).mockReturnValue({...owner, leaseId:"new"});
        if (reason === "history restore") eng.loadHistory([]);
        await tick(6);
        input.onTranscript?.("旧请求");
        await tick(6);
        const expected = reason === "typed override" ? ["不要点击"] : [];
        expect(chatMock.mock.calls.map(([text]) => text)).toEqual(expected);
        input.onSpeechStarted?.();
        input.onTranscript?.("只指给我看");
        await tick(8);
        expect(chatMock.mock.calls.map(([text]) => text)).toEqual([...expected,"只指给我看"]);
      } finally { eng.dispose(); }
    },
  );

  it("uses voice onset for the listening gesture, and releases it even without a transcript", async () => {
    vi.useFakeTimers();
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      expect(setScene).not.toHaveBeenCalled();
      input.onSpeechStarted?.();
      expect(setScene).toHaveBeenCalledWith("listening", true);
      await vi.advanceTimersByTimeAsync(2300);
      expect(setScene).toHaveBeenLastCalledWith("listening", false);
      expect(eng.listening).toBe(true);
      input.onSpeechStarted?.();
      eng.suspendMic();
      expect(setScene).toHaveBeenLastCalledWith("listening", false);
      input.onSpeechStarted?.();
      expect(setScene).toHaveBeenCalledTimes(4);
    } finally {
      eng.dispose();
      vi.useRealTimers();
    }
  });

  it("ignores late recognizer callbacks when the microphone is reopened", async () => {
    const { eng } = makeEngine();
    try {
      await eng.startListening();
      const [old] = vi.mocked(createAsr).mock.calls.at(-1)!;
      eng.stopListening();
      await eng.startListening();
      old.onTranscript?.("A stale transcript");
      old.onClose?.(1006);
      await tick();
      expect(eng.listening).toBe(true);
      expect(chatMock).not.toHaveBeenCalled();
    } finally {
      eng.dispose();
    }
  });

  it("挂起时记住意向，回来恢复", async () => {
    const { eng } = makeEngine();
    await eng.startListening();
    expect(eng.listening).toBe(true);

    eng.suspendMic();
    expect(eng.listening).toBe(false);

    eng.resumeMic();
    await tick();
    expect(eng.listening).toBe(true);
    eng.dispose();
  });

  it("挂起中手动关麦（stopListening）清意向，回来不恢复", async () => {
    const { eng } = makeEngine();
    await eng.startListening();
    eng.suspendMic();
    eng.stopListening();

    eng.resumeMic();
    await tick();
    expect(eng.listening).toBe(false);
    eng.dispose();
  });

  it("stop during pending builtin connection never reopens the microphone", async () => {
    let ready!: () => void;
    const connect = new Promise<void>(resolve => { ready = resolve; });
    const close = vi.fn();
    vi.mocked(createAsr).mockReturnValueOnce({connect: () => connect, send: () => {}, close});
    const {eng} = makeEngine();
    const opening = eng.startListening();
    expect(eng.microphoneActive).toBe(true);
    eng.stopListening();
    expect(eng.microphoneActive).toBe(false);
    ready();
    await opening;
    expect(eng.listening).toBe(false);
    expect(close).toHaveBeenCalled();
    eng.dispose();
  });

  it("ASR disconnect during permission wait invalidates activation and releases a late microphone", async () => {
    let allow!: () => void;
    let disconnected: ((code: number) => void) | undefined;
    const permission = new Promise<void>(resolve => { allow = resolve; });
    const start = vi.spyOn(MicStreamer.prototype, "start").mockImplementationOnce(() => permission);
    const cancel = vi.spyOn(MicStreamer.prototype, "cancel");
    vi.mocked(createAsr).mockImplementationOnce(events => {
      disconnected = events.onClose;
      return {connect: async () => {}, send: () => {}, close: () => {}};
    });
    const {eng} = makeEngine();
    const opening = eng.startListening();
    await tick();
    disconnected?.(1006);
    const cancellations = cancel.mock.calls.length;
    allow();
    await opening;
    expect(eng.listening).toBe(false);
    expect(eng.microphoneActive).toBe(false);
    expect(cancel.mock.calls.length).toBeGreaterThan(cancellations);
    eng.dispose();
    start.mockRestore();cancel.mockRestore();
  });

  it("legacy voiceInput=false does not block a manual microphone request", async () => {
    const { eng } = makeEngine();
    setVoiceInput(false);
    try {
      await eng.startListening();
      expect(eng.listening).toBe(true);
    } finally {
      setVoiceInput(true);
      eng.dispose();
    }
  });
});

describe("对话演出状态", () => {
  it("sends only the current portrait identity, revision and expression", async () => {
    chatMock.mockImplementation(async function* () {
      yield { t: "sentence" as const, no: 0, text: "好。", cues: [], at: "" };
      yield { t: "done" as const };
    });
    const { eng } = makeEngine(); eng.sendText("hi"); await tick();
    expect(chatMock.mock.calls.at(-1)?.[2]).toEqual({ avatarId: "momo-k2", revision: "r1", expressionState: {name: null, intensity: 0} });
    eng.dispose();
  });

  it("已展示的句子即时进入 backlog，未展示的队列不进入记录", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    chatMock.mockImplementation(async function* () {
      yield { t: "sentence" as const, no: 0, text: "第一句。", cues: [], at: "" };
      await gate; // 回合悬停：后面的句子还没到
      yield { t: "sentence" as const, no: 1, text: "第二句。", cues: [], at: "" };
      yield { t: "done" as const };
    });
    const { eng } = makeEngine();
    eng.sendText("hi");
    await tick();

    const turn = internals(eng).turn!;turn.clock.stop();
    expect(eng.history).toEqual([]);
    turn.disp.reveal=4;internals(eng).displayTick(turn);
    expect(eng.history.map((m) => m.text)).toEqual(["hi", "第一句。"]);

    release();
    await tick();
    expect(eng.history.map((m) => m.text)).toEqual(["hi", "第一句。"]);
    turn.disp.idx=1;turn.disp.reveal=4;internals(eng).displayTick(turn);
    expect(eng.history.map((m) => m.text)).toEqual(["hi", "第一句。", "第二句。"]);
    eng.dispose();
  });
});
describe('unanswered request failures', () => {
  it.each(['network', 'error event', 'empty stream'])('removes only the pending user message after %s', async (kind) => {
    chatMock.mockImplementation(async function* () {
      if (kind === 'network') throw new Error('network down');
      if (kind === 'error event') yield { t: 'error' as const, message: 'upstream refused' };
    });
    const { eng } = makeEngine();
    eng.loadHistory([{ role: 'user', text: 'previous question', at: 't' }, { role: 'assistant', text: 'previous answer', at: 't' }]);
    eng.sendText('failed message');
    await tick();
    expect(eng.history.map(m => m.text)).toEqual(['previous question', 'previous answer']);
    expect(eng.status).toBe('idle');
    eng.dispose();
  });

  it('retains the exchange if a real sentence arrived before failure', async () => {
    chatMock.mockImplementation(async function* () {
      yield { t: 'sentence' as const, no: 0, text: 'A real reply.', cues: [], at: '' };
      throw new Error('stream disconnected');
    });
    const { eng } = makeEngine();
    eng.sendText('question');
    await tick();
    const turn=internals(eng).turn!;turn.clock.stop();turn.disp.reveal=13;internals(eng).displayTick(turn);
    expect(eng.history.map(m => m.text)).toEqual(['question', 'A real reply.']);
    eng.dispose();
  });
});

describe('restored local avatar caption', () => {
  it.each([
    {
      name: 'keeps the last local sentence when newer QQ, retired WeChat and unknown plugin replies exist',
      messages: [
        {role:'assistant' as const,text:'local last sentence',at:'t',source:'meeting'},
        {role:'assistant' as const,text:'QQ private reply',at:'t',source:'qq'},
        {role:'assistant' as const,text:'WeChat private reply',at:'t',source:'wechat'},
        {role:'assistant' as const,text:'another plugin reply',at:'t',source:'future-channel'},
      ],
      caption: 'local last sentence',
    },
    {
      name: 'leaves the avatar caption empty when only remote conversations were restored',
      messages: [
        {role:'assistant' as const,text:'QQ private reply',at:'t',source:'qq'},
        {role:'assistant' as const,text:'WeChat private reply',at:'t',source:'wechat'},
        {role:'assistant' as const,text:'unknown remote reply',at:'t',source:'future-channel'},
      ],
      caption: '',
    },
    {
      name: 'preserves the caption of legacy local history without source metadata',
      messages: [
        {role:'assistant' as const,text:'legacy local sentence',at:'t'},
        {role:'user' as const,text:'new local question',at:'t',source:'meeting'},
        {role:'assistant' as const,text:'QQ private reply',at:'t',source:'qq'},
      ],
      caption: 'legacy local sentence',
    },
  ])('$name', ({messages,caption}) => {
    const {eng} = makeEngine();
    try {
      eng.loadHistory(messages);
      expect(eng.display).toBe(caption);
      expect(eng.status).toBe('idle');
      expect(eng.history.map(({role,text,source})=>({role,text,source})))
        .toEqual(messages.map(({role,text,...metadata})=>({role,text,source:'source' in metadata?metadata.source:undefined})));
    } finally {
      eng.dispose();
    }
  });
});

describe('scripted first meeting', () => {
  it('plays an assistant-only opening through the existing sentence queue once', async () => {
    chatMock.mockImplementation(async function* () {
      yield { t: 'sentence' as const, no: 0, text: '我叫 momo。', cues: [], at: '' };
      yield { t: 'done' as const };
    });
    const { eng } = makeEngine();
    eng.beginFirstMeeting();
    eng.beginFirstMeeting();
    await tick();
    expect(chatMock).toHaveBeenCalledTimes(1);
    const turn=internals(eng).turn!;turn.clock.stop();turn.disp.reveal=8;internals(eng).displayTick(turn);
    expect(eng.history.map(m => [m.role, m.text])).toEqual([['assistant', '我叫 momo。']]);
    expect(chatMock.mock.calls[0][3]).toBe(true);
    eng.dispose();
  });
});


describe("durable displayed transcript", () => {
  it("does not publish unseen generated sentences and acknowledges only the shown prefix", async () => {
    chatMock.mockImplementation(async function* (_text, signal) {
      yield {t:"sentence" as const,no:0,text:"第一句还很长。",cues:[],at:"t",runId:"server-run",eventId:"server-event",seq:2,generation:7,userEventId:"server-user",userSeq:1};
      yield {t:"sentence" as const,no:1,text:"未展示的第二句。",cues:[],at:"t",runId:"server-run",eventId:"server-event-2",seq:3,generation:7};
      await untilAborted(signal);
    });
    const {eng} = makeEngine();eng.sendText("你好");await tick();
    const turn = internals(eng).turn!;turn.clock.stop();
    expect(eng.history).toEqual([]);
    turn.disp.reveal=2;
    eng.interrupt();await tick();
    expect(eng.history.map(message => ({role:message.role,text:message.text,runId:message.runId}))).toEqual([{role:"user",text:"你好",runId:"server-run"},{role:"assistant",text:"第一",runId:"server-run"}]);
    expect(acknowledgeDisplay).toHaveBeenCalledWith("server-run",7,"第一");
    eng.dispose();
  });
});

it('pauses displayed text and ACK behind subpages, then resumes the same reply',async()=>{
  update({settings:{...getSettings(),general:{...getSettings().general,textSpeed:100}}});
  chatMock.mockImplementation(async function*(_text, signal){
    yield {t:'sentence' as const,no:0,text:'这一句等你回来。',cues:[],at:'t',runId:'held-run',eventId:'held-event',generation:8};
    await untilAborted(signal);
  });
  const {eng}=makeEngine();eng.sendText('hello');eng.setSceneActive(false);await tick();
  const turn=internals(eng).turn!;turn.clock.stop();
  for(let index=0;index<4;index++)internals(eng).displayTick(turn);
  expect(eng.history).toEqual([]);expect(acknowledgeDisplay).not.toHaveBeenCalled();
  eng.setSceneActive(true);internals(eng).displayTick(turn);await tick();
  expect(eng.history.at(-1)).toMatchObject({eventId:'held-event',text:'这一句等你回来。'});
  expect(acknowledgeDisplay).toHaveBeenCalledWith('held-run',8,'这一句等你回来。');
  eng.dispose();
});

it('stops each capability delivered while hidden and resumes the newest one',async()=>{
  vi.mocked(meetingIdentity).mockReturnValue({clientId:'test-client',leaseId:'test-lease'});
  let releaseSecond:()=>void=()=>{};
  const second=new Promise<void>(resolve=>{releaseSecond=resolve;});
  chatMock.mockImplementation(async function*(_text, signal){
    yield {t:'sentence' as const,no:0,text:'第一句。',cues:[],at:'t',runId:'held-run',eventId:'first',generation:8,presentationToken:'token-a'};
    await second;
    yield {t:'sentence' as const,no:1,text:'第二句。',cues:[],at:'t',runId:'held-run',eventId:'second',generation:8,presentationToken:'token-b'};
    await untilAborted(signal);
  });
  const {eng}=makeEngine();
  eng.sendText('hello');eng.setSceneActive(false);await tick();
  releaseSecond();await tick(5);
  const stopped=vi.mocked(acknowledgePresentation).mock.calls.filter(call=>call[3]==='stopped');
  expect(stopped.map(call=>call[1])).toEqual(['token-a','token-b']);
  eng.setSceneActive(true);
  await new Promise(resolve=>setTimeout(resolve,400));
  expect(vi.mocked(acknowledgePresentation).mock.calls.filter(call=>call[3]==='resume').map(call=>call[1])).toEqual(['token-b']);
  eng.dispose();
});

it("confirmation text is ready before voice and a late first sentence is skipped", async () => {
  const { streamSpeech } = await import("../services/ttsClient");
  const settings = getSettings();
  update({ settings: { ...settings, general: { ...settings.general, textSpeed: 100 },
    tts: { ...settings.tts, voice: "ref.wav" } } });
  let cancelled = false;
  vi.mocked(streamSpeech).mockImplementationOnce((_text, {signal}) => new Promise(resolve => {
    signal!.addEventListener("abort", () => { cancelled = true; resolve(); });
  }));
  chatMock.mockImplementation(async function* () {
    yield { t: "sentence", no: 0, text: "记住了。", cues: [], at: "" };
    yield { t: "done" };
  });
  const { eng } = makeEngine();
  try {
    eng.sendText("叫我夜羽");
    await tick();
    const turn = internals(eng).turn!;
    const now = performance.now();
    internals(eng).displayTick(turn);
    expect(eng.replyTextShown).toBe(true);
    expect(cancelled).toBe(false);
    vi.spyOn(performance,"now").mockReturnValue(now + 1600);
    internals(eng).displayTick(turn);
    expect(cancelled).toBe(true);
  } finally {
    vi.restoreAllMocks();
    eng.dispose();
    update({settings});
  }
});

describe('screen reactions',()=>{
 it('suppressed reactions do not clear the current line or invent a player message',async()=>{
  vi.mocked(meetingIdentity).mockReturnValue({clientId:'owner',leaseId:'lease'});
  chatMock.mockImplementation(async function*(){yield {t:'done'};});
  const display=vi.fn(),start=vi.fn(),user=vi.fn();
  const eng=new ChatEngine({onStatus:()=>{},onUserMessage:user,onAssistantStart:start,onDisplay:display,onSentence:()=>{},onAssistantDone:()=>{},onError:()=>{}});
  eng.sendScreenReaction(42);await tick(5);
  expect(chatMock).toHaveBeenCalledWith('',expect.anything(),expect.anything(),false,expect.any(String),[],42);
  expect(start).not.toHaveBeenCalled();expect(display).not.toHaveBeenCalled();expect(user).not.toHaveBeenCalled();expect(eng.history).toHaveLength(0);
  eng.dispose();
 });
 it('screen reactions wait behind player activity instead of interrupting it',async()=>{
  vi.mocked(meetingIdentity).mockReturnValue({clientId:'owner',leaseId:'lease'});
  chatMock.mockImplementation(async function*(_text, signal){
   yield {t:'sentence',no:0,text:'hello',cues:[],at:''};
   await untilAborted(signal);
  });
  const {eng}=makeEngine();eng.sendText('hello');await tick();
  eng.sendScreenReaction(42);await tick();
  expect(chatMock).toHaveBeenCalledTimes(1);expect(interruptMock).not.toHaveBeenCalled();eng.dispose();
 });
});

it('restores mute and microphone intent in a new engine without recording before resume',async()=>{
 const settings=getSettings();
 update({settings:{...settings,general:{...settings.general,voiceInput:true,voiceMuted:true,microphoneEnabled:true}}});
 const start=vi.spyOn(MicStreamer.prototype,'start');
 const {eng}=makeEngine();
 expect(eng.muted).toBe(true);expect(start).not.toHaveBeenCalled();
 eng.resumeMic();await tick();expect(start).toHaveBeenCalledTimes(1);
 eng.suspendMic();expect(getSettings().general.microphoneEnabled).toBe(true);
 eng.setMuted(false);expect(getSettings().general.voiceMuted).toBe(false);
 eng.dispose();update({settings});
});

it("plays the same turn's reply in the new language after unmuting voice", async () => {
  const settings = getSettings();
  update({ settings: { ...settings, general: { ...settings.general, voiceMuted: true },
    tts: { ...settings.tts, voice: "test-reference" } } });
  const { streamSpeech } = await import("../services/ttsClient");
  chatMock.mockImplementation(async function* () {
    yield { t: "settings_changed", patch: { general: { voiceMuted: false, musicMuted: false, chatLang: "ja" } } };
    yield { t: "sentence", no: 0, text: "はい。", cues: [], at: "" };
    yield { t: "done" };
  });
  const { eng } = makeEngine();
  try {
    expect(eng.muted).toBe(true);
    eng.sendText("Unmute voice and music, and switch the conversation to Japanese.");
    await tick();
    expect(eng.muted).toBe(false);
    expect(getSettings().general).toMatchObject({ voiceMuted: false, musicMuted: false, chatLang: "ja" });
    expect(streamSpeech).toHaveBeenCalledWith("はい。", expect.objectContaining({ lang: "ja" }));
  } finally {
    eng.dispose();
    update({ settings });
  }
});

it.each([
  {speed: 0, pause: 2000, hidden: 800},
  {speed: 100, pause: 120, hidden: 0}, // 100ms rounded to the next 40ms display frame.
])("holds prefetched speech through a $pause ms subtitle pause", async ({speed, pause, hidden}) => {
  const {streamSpeech} = await import("../services/ttsClient");
  const settings = getSettings();
  vi.useFakeTimers();
  update({settings: {...settings, tts: {...settings.tts, voice: "reference"},
    general: {...settings.general, textSpeed: 100, sentenceSpeed: speed, voiceMuted: false}}});
  const push = vi.spyOn(TtsPlayer.prototype, "push");
  chatMock.mockImplementationOnce(async function* () {
    yield {t:"sentence", no:0, text:"First", cues:[], at:"t"};
    yield {t:"sentence", no:1, text:"Second", cues:[], at:"t"};
    yield {t:"done"};
  });
  const speech = vi.mocked(streamSpeech);
  speech.mockImplementationOnce(async (_, callbacks) => callbacks.onChunk(Uint8Array.of(1,0)));
  speech.mockImplementationOnce(async (_, callbacks) => callbacks.onChunk(Uint8Array.of(2,0)));
  const {eng} = makeEngine();
  try {
    eng.sendText("Go");
    await vi.advanceTimersByTimeAsync(40);
    expect(eng.display).toBe("First");
    expect(speech).toHaveBeenCalledTimes(2);
    expect(push.mock.calls).toEqual([[Uint8Array.of(1,0)]]);
    if (hidden) {
      eng.setSceneActive(false);
      await vi.advanceTimersByTimeAsync(hidden);
      eng.setSceneActive(true);
    }
    await vi.advanceTimersByTimeAsync(pause - 1);
    expect(eng.display).toBe("First");
    expect(push).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(eng.display).toBe("Second");
    expect(push.mock.calls).toEqual([[Uint8Array.of(1,0)], [Uint8Array.of(2,0)]]);
  } finally {
    eng.dispose();
    vi.useRealTimers();
    push.mockRestore();
    update({settings});
  }
});

it.each([
  {speed: 60, tail: 300, displayTime: 600, expected: 560},
  {speed: 60, tail: 300, displayTime: 80, expected: 800},
  {speed: 60, tail: 0, displayTime: 600, expected: 880},
  {speed: 100, tail: 320, displayTime: 600, expected: 40},
  {speed: 0, tail: 320, displayTime: 600, expected: 1680},
])("counts a $tail ms PCM tail once with $displayTime ms fully visible at pace $speed", async ({speed, tail, displayTime, expected}) => {
  const {streamSpeech} = await import("../services/ttsClient");
  const settings = getSettings();
  vi.useFakeTimers();
  update({settings: {...settings, tts: {...settings.tts, voice: "reference"},
    general: {...settings.general, textSpeed: 100, sentenceSpeed: speed, voiceMuted: false}}});
  const push = vi.spyOn(TtsPlayer.prototype, "push");
  // 16 kHz, two bytes per sample. Keep the entire clip, including the tail.
  const line = new Uint8Array(2 + tail * 32);
  line[0] = 64;
  const next = Uint8Array.of(60, 0);
  chatMock.mockImplementationOnce(async function* () {
    yield {t: "sentence", no: 0, text: "First", cues: [], at: "t"};
    yield {t: "sentence", no: 1, text: "Second", cues: [], at: "t"};
    yield {t: "done"};
  });
  const speech = vi.mocked(streamSpeech);
  speech.mockImplementationOnce(async (_, callbacks) => {
    callbacks.onSampleRate?.(16000);
    callbacks.onChunk(line);
    await new Promise(resolve => setTimeout(resolve, displayTime));
  });
  speech.mockImplementationOnce(async (_, callbacks) => callbacks.onChunk(next));
  const {eng} = makeEngine();
  try {
    eng.sendText("Go");
    // The end of the stream wakes the next display frame.
    await vi.advanceTimersByTimeAsync(displayTime + 40);
    expect(eng.display).toBe("First");
    expect(push).toHaveBeenCalledExactlyOnceWith(line);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(eng.display).toBe("First");
    expect(push).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(eng.display).toBe("Second");
    expect(push.mock.calls).toEqual([[line], [next]]);
  } finally {
    eng.dispose();
    push.mockRestore();
    update({settings});
    vi.useRealTimers();
  }
});

it('game decisions share the normal engine without a fabricated player message',async()=>{
 vi.mocked(meetingIdentity).mockReturnValue({clientId:'owner',leaseId:'lease'});
 chatMock.mockImplementation(async function*(){yield {t:'done'};});
 const user=vi.fn(),start=vi.fn();
 const eng=new ChatEngine({onStatus:()=>{},onUserMessage:user,onAssistantStart:start,onDisplay:()=>{},onSentence:()=>{},onAssistantDone:()=>{},onError:()=>{}});
 eng.sendGameDecision(7);await tick(5);
 expect(chatMock).toHaveBeenCalledWith('',expect.anything(),expect.anything(),false,expect.any(String),[],{game:7});
 expect(user).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();eng.dispose();
});

it('continues gameplay off the Chat page and retires unpresented speech before the next event',async()=>{
 const owner={clientId:'owner',leaseId:'lease'};
 vi.mocked(meetingIdentity).mockReturnValue(owner);
 chatMock.mockImplementation(async function*(){
  yield {t:'sentence',no:0,text:'Nobody saw this.',cues:[],at:'',runId:'game-hidden',generation:7,presentationToken:'hidden-token'};
  yield {t:'done',runId:'game-hidden',generation:7,presentationToken:'hidden-token'};
 });
 const {eng}=makeEngine();eng.setSceneActive(false);
 try{
  eng.sendGameDecision(9);await tick(10);
  expect(chatMock).toHaveBeenCalledTimes(1);
  expect(acknowledgePresentation).toHaveBeenCalledWith('game-hidden','hidden-token',7,'discarded','',owner);
  expect(eng.history).toHaveLength(0);
  expect(eng.status).toBe('idle');
  eng.sendGameDecision(9);await tick(10);
  expect(chatMock).toHaveBeenCalledTimes(2);
  expect(interruptMock).not.toHaveBeenCalled();
 }finally{eng.dispose();}
});

it('discards only the shown prefix when a game turn leaves Chat and returns mid-stream',async()=>{
 const owner={clientId:'owner',leaseId:'lease'};vi.mocked(meetingIdentity).mockReturnValue(owner);
 let finish:()=>void=()=>{};const gate=new Promise<void>(resolve=>{finish=resolve;});
 chatMock.mockImplementation(async function*(){
  yield {t:'sentence',no:0,text:'Seen. Not seen.',cues:[],at:'',runId:'game-partial',generation:7,presentationToken:'partial-token'};
  await gate;yield {t:'done'};
 });
 const {eng}=makeEngine();
 try{
  eng.sendGameDecision(9);await tick();
  const turn=internals(eng).turn!;turn.clock.stop();turn.disp.reveal=5;
  eng.setSceneActive(false);eng.setSceneActive(true);
  internals(eng).displayTick(turn);finish();await tick(10);
  expect(acknowledgePresentation).toHaveBeenCalledWith('game-partial','partial-token',7,'discarded','Seen.',owner);
  expect(vi.mocked(acknowledgePresentation).mock.calls.some(call=>call[3]==='resume')).toBe(false);
  expect(eng.status).toBe('idle');expect(interruptMock).not.toHaveBeenCalled();
 }finally{eng.dispose();}
});

it('retries a lost hidden game presentation receipt without re-executing the decision',async()=>{
 vi.mocked(meetingIdentity).mockReturnValue({clientId:'owner',leaseId:'lease'});
 vi.mocked(acknowledgePresentation).mockRejectedValueOnce(new Error('receipt lost'));
 chatMock.mockImplementation(async function*(){
  yield {t:'sentence',no:0,text:'Hidden.',cues:[],at:'',runId:'game-retry',generation:7,presentationToken:'retry-token'};
  yield {t:'done'};
 });
 const {eng}=makeEngine();eng.setSceneActive(false);
 try{
  eng.sendGameDecision(9);await tick(10);
  expect(vi.mocked(acknowledgePresentation).mock.calls.filter(call=>call[3]==='discarded')).toHaveLength(1);
  await new Promise(resolve=>setTimeout(resolve,400));
  expect(vi.mocked(acknowledgePresentation).mock.calls.filter(call=>call[3]==='discarded')).toHaveLength(2);
  expect(chatMock).toHaveBeenCalledTimes(1);expect(eng.status).toBe('idle');
 }finally{eng.dispose();}
});

it('retires queued game commentary when the server suppresses a revoked decision',async()=>{
 const owner={clientId:'owner',leaseId:'lease'};vi.mocked(meetingIdentity).mockReturnValue(owner);
 let cancel:()=>void=()=>{};const gate=new Promise<void>(resolve=>{cancel=resolve;});
 chatMock.mockImplementation(async function*(){
  yield {t:'sentence',no:0,text:'Seen. Must not finish.',cues:[],at:'',runId:'revoked-game',generation:7,presentationToken:'revoked-token'};
  await gate;yield {t:'done',suppressed:true};
 });
 const {eng}=makeEngine();
 try{
  eng.sendGameDecision(9);await tick();
  const turn=internals(eng).turn!;turn.clock.stop();turn.disp.reveal=5;
  cancel();await tick(10);
  expect(acknowledgePresentation).toHaveBeenCalledWith('revoked-game','revoked-token',7,'discarded','Seen.',owner);
  expect(eng.status).toBe('idle');expect(interruptMock).not.toHaveBeenCalled();
 }finally{eng.dispose();}
});

it("retiring a voice cancels pending speech without replaying its text through the next engine", async () => {
  const {streamSpeech} = await import("../services/ttsClient");
  const speech = vi.mocked(streamSpeech);
  const saved = getSettings();
  const push = vi.spyOn(TtsPlayer.prototype, "push");
  update({settings:{
    ...saved, general:{...saved.general,voiceMuted:false,textSpeed:100},
    tts:{...saved.tts,engine:"gpt-sovits",voice:"reference.wav",indexUrl:"https://index.test"},
  }});
  chatMock.mockImplementationOnce(async function* () {
    yield {t:"sentence",no:0,text:"",cues:[{id:"act",offset:0,mood:"quiet"}],at:"t"};
    for(let i=1;i<=12;i++) yield {t:"sentence",no:i,text:"Part "+i,cues:[],at:"t"};
    yield {t:"done"};
  });
  speech.mockImplementationOnce(async (_, callbacks) => {
    callbacks.onChunk(Uint8Array.of(2,0));
    await untilAborted(callbacks.signal);
  });
  speech.mockImplementationOnce((_, callbacks)=>untilAborted(callbacks.signal));
  speech.mockImplementationOnce((_, callbacks)=>untilAborted(callbacks.signal));
  const {eng} = makeEngine();
  try {
    eng.sendText("One");
    await vi.waitFor(()=>expect(speech).toHaveBeenCalledTimes(3));
    const queued = speech.mock.calls.slice();
    expect(queued.map(([text,opts])=>[text,opts.intent?.mood])).toEqual([
      ["Part 1","quiet"],["Part 2","quiet"],["Part 3","quiet"],
    ]);
    const change = (patch:Partial<typeof saved.tts>)=>{
      const current=getSettings();
      update({settings:{...current,tts:{...current.tts,...patch}}});
    };
    change({indexKey:"fixture"});
    expect(queued.some(([,opts])=>opts.signal?.aborted)).toBe(false);
    change({engine:"index-tts"});
    expect(queued.every(([,opts])=>opts.signal?.aborted)).toBe(true);
    push.mockClear();
    for(const [,opts] of queued) opts.onChunk(Uint8Array.of(99,0));
    await tick();
    expect(push).not.toHaveBeenCalled();
    expect(speech).toHaveBeenCalledTimes(3);
  } finally {
    eng.dispose();
    update({settings:saved});
    push.mockRestore();
  }
});

describe("voice changes during a reply", () => {
  const speech = vi.mocked(streamSpeech);
  const owner = {clientId:"client", leaseId:"lease"};
  const line = (no: number, text: string) => ({
    t:"sentence" as const, no, text, cues:[], at:"t", runId:"run", eventId:"line-" + no, generation:7,
  });
  const select = (patch: Partial<TtsConfig>) => {
    const settings = getSettings();
    update({settings: {...settings, tts: {...settings.tts, ...patch}}});
  };
  let saved: ReturnType<typeof getState>;
  let catalog: ReturnType<typeof voices>;
  let eng: ChatEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    saved = getState();
    catalog = voices();
    installVoices({
      voices: ["first", "second"].map(id => ({id, language:"zh", names:{zh:id, ja:id, en:id}})),
      portraits: {"momo-k1":"first", "momo-k2":"second"},
    });
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    const settings = saved.settings;
    update({avatarId:"momo-k1", settings:{
      ...settings, general:{...settings.general, voiceMuted:false, textSpeed:100, sentenceSpeed:100},
      tts:{...settings.tts, voiceChoice:"custom", voice:"sample.wav", indexUrl:"https://index.invalid"},
    }});
    eng = makeEngine().eng;
  });

  afterEach(() => {
    eng.dispose();
    speech.mockReset().mockResolvedValue(undefined);
    vi.mocked(acquireReplay).mockReset();
    installVoices(catalog);
    update(saved);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const volume = (voiceVolume: number) => {
    const settings = getSettings();
    update({settings:{...settings, general:{...settings.general, voiceVolume}}});
  };

  it("cancels synthesis at zero volume without changing mute or losing subtitles", async () => {
    let next!: () => void;
    const waiting = new Promise<void>(resolve => { next = resolve; });
    chatMock.mockImplementationOnce(async function* (_text, signal) {
      yield line(0, "Before.");
      await Promise.race([waiting, untilAborted(signal)]);
      yield line(1, "After.");
      yield {t:"done"};
    });
    speech.mockImplementationOnce((_, callbacks) => untilAborted(callbacks.signal));
    eng.sendText("Test");
    await vi.advanceTimersByTimeAsync(40);
    const first = speech.mock.calls[0][1];
    volume(1);
    expect(first.signal?.aborted).toBe(false);
    volume(0);
    expect(first.signal?.aborted).toBe(true);
    expect(eng.muted).toBe(false);
    volume(50);
    next();
    await vi.advanceTimersByTimeAsync(1800);
    expect(eng.history.map(m=>m.text)).toEqual(["Test", "Before.", "After."]);
    expect(speech.mock.calls.map(([text])=>text)).toEqual(["Before.", "After."]);
  });

  it("releases a pending replay when volume reaches zero and refuses a silent second request", async () => {
    const row: ChatMessage = {id:"row",role:"assistant",text:"Replay.",at:"t",runId:"run",eventId:"line"};
    let resolve!: (grant: Awaited<ReturnType<typeof acquireReplay>>) => void;
    vi.mocked(acquireReplay).mockReturnValueOnce(new Promise(done=>{resolve=done;}));
    const replay = eng.replayMessage(row);
    volume(0);
    resolve({runId:"run",token:"permit",generation:7,text:row.text});
    await replay;
    await eng.replayMessage(row);
    expect(acquireReplay).toHaveBeenCalledOnce();
    expect(speech).not.toHaveBeenCalled();
    expect(acknowledgePresentation).toHaveBeenCalledWith("run", "permit", 7, "stopped", "", owner);
  });

  it.each([
    {field:"preset", change:() => select({voiceChoice:"second"})},
    {field:"engine", change:() => select({engine:"index-tts"})},
    {field:"endpoint", change:() => select({url:"https://other.invalid"})},
    {field:"credential", change:() => select({key:"different"})},
    {field:"transcript", change:() => select({prompt:"Changed."})},
    {field:"saved version", change:() => select({referenceVersion:"new"})},
    {field:"recording in place", change:referenceReplaced},
  ])(
    "keeps delayed sentences text-only after changing the $field, even after undo and unmute",
    async ({change}) => {
      let resume!: () => void;
      const delayed = new Promise<void>(resolve => { resume = resolve; });
      chatMock.mockImplementationOnce(async function* (_text, signal) {
        yield line(0, "First.");
        await Promise.race([delayed, untilAborted(signal)]);
        yield line(1, "Later.");
        yield line(2, "Last.");
        yield {t:"done"};
      });
      speech.mockImplementationOnce((_, callbacks) => untilAborted(callbacks.signal));
      const push = vi.spyOn(TtsPlayer.prototype, "push");
      eng.sendText("One");
      await vi.advanceTimersByTimeAsync(40);
      const first = speech.mock.calls[0][1];
      const original = getSettings().tts;
      change();
      expect(first.signal?.aborted).toBe(true);
      update({settings:{...getSettings(), tts:original}});
      eng.setMuted(true);
      eng.setMuted(false);
      resume();
      first.onSampleRate?.(24_000);
      first.onChunk(Uint8Array.of(7,0));
      await vi.advanceTimersByTimeAsync(2000);
      expect(speech.mock.calls.map(([text]) => text)).toEqual(["First."]);
      expect(push).not.toHaveBeenCalled();
      expect(eng.history.map(m => m.text)).toEqual(["One", "First.", "Later.", "Last."]);
      expect(acknowledgeDisplay).toHaveBeenLastCalledWith("run", 7, "First.Later.Last.", owner);
      expect(eng.status).toBe("idle");
      chatMock.mockImplementationOnce(async function* () {
        yield {...line(0,"New."), runId:"new", eventId:"new-line"};
        yield {t:"done"};
      });
      eng.sendText("Two");
      await vi.advanceTimersByTimeAsync(500);
      expect(speech.mock.calls.map(([text]) => text)).toEqual(["First.", "New."]);
    },
  );

  it.each([
    {choice:"follow", second:"second"},
    {choice:"follow", second:"first"},
    {choice:"first", second:"second"},
  ])("respects $choice when a portrait receipt recommends $second before the first sentence", async ({choice, second}) => {
    installVoices({...voices(), portraits:{"momo-k1":"first", "momo-k2":second}});
    select({voiceChoice:choice});
    chatMock.mockImplementationOnce(async function* () {
      yield {t:"settings_changed", patch:{avatarId:"momo-k2"}};
      yield line(0, "First.");
      referenceReplaced(); // An import that is not the selected source must leave a fixed preset alone.
      yield {t:"settings_changed", patch:{avatarId:"momo-k1"}};
      yield line(1, "Last.");
      yield {t:"done"};
    });
    eng.sendText("Ask");
    await vi.advanceTimersByTimeAsync(1500);
    expect(eng.history.map(m => m.text)).toEqual(["Ask", "First.", "Last."]);
    expect(speech.mock.calls.map(([text]) => text)).toEqual(choice === "follow" ? [] : ["First.", "Last."]);
  });

  it("drops buffered preset PCM and never submits hidden captions through a newly selected import", async () => {
    select({voiceChoice:"first"});
    chatMock.mockImplementationOnce(async function* () {
      yield line(0, "First.");
      await new Promise(resolve => setTimeout(resolve, 160));
      yield line(1, "Hidden.");
      yield {t:"done"};
    });
    speech.mockImplementationOnce(async (_, callbacks) => {
      callbacks.onSampleRate?.(32_000);
      callbacks.onChunk(Uint8Array.of(4,0));
      await untilAborted(callbacks.signal);
    });
    const push = vi.spyOn(TtsPlayer.prototype, "push");
    eng.sendText("Ask");
    await vi.advanceTimersByTimeAsync(40);
    eng.setSceneActive(false);
    select({voiceChoice:"custom"});
    expect(speech.mock.calls[0][1].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(eng.display).toBe("First.");
    eng.setSceneActive(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(eng.history.map(m => m.text)).toEqual(["Ask", "First.", "Hidden."]);
    expect(speech).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
  });

  it("retires a pending replay grant and drops completed clips even if the original voice returns", async () => {
    chatMock.mockImplementationOnce(async function* () {
      yield line(0, "Recorded.");
      yield {t:"done"};
    });
    speech.mockImplementation(async (_, callbacks) => {
      callbacks.onSampleRate?.(24_000);
      callbacks.onChunk(Uint8Array.of(1,0));
    });
    eng.sendText("Ask");
    await vi.advanceTimersByTimeAsync(500);
    const message = eng.history.at(-1)!;
    const permit = {runId:"run", token:"allowed", generation:7, text:message.text};
    const grant = vi.mocked(acquireReplay).mockResolvedValue(permit);
    await eng.replayMessage(message);
    expect(speech).toHaveBeenCalledOnce(); // The completed line was cached.
    let allow!: (value: typeof permit) => void;
    grant.mockReturnValueOnce(new Promise(resolve => { allow = resolve; }));
    const pending = eng.replayMessage(message);
    select({voiceChoice:"second"});
    select({voiceChoice:"custom"});
    allow({...permit, token:"late"});
    await pending;
    await eng.stopReplay();
    expect(acknowledgePresentation).toHaveBeenLastCalledWith("run", "late", 7, "stopped", "", owner);
    expect(speech).toHaveBeenCalledOnce();
    await eng.replayMessage(message);
    expect(speech).toHaveBeenCalledTimes(2);
    expect(speech.mock.calls.at(-1)?.[1].intent?.scene).toBe("replay");
  });

  it("cannot cache old replay audio when the reference changes during the completion receipt", async () => {
    const message: ChatMessage = {id:"row", role:"assistant", text:"Replay.", at:"t", runId:"run", eventId:"line"};
    vi.mocked(acquireReplay).mockResolvedValue({runId:"run", token:"permit", generation:7, text:message.text});
    let acknowledge!: () => void;
    vi.mocked(acknowledgePresentation).mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
    speech.mockImplementation(async (_, callbacks) => {
      callbacks.onSampleRate?.(24_000);
      callbacks.onChunk(Uint8Array.of(3,0));
    });
    const pending = eng.replayMessage(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(acknowledgePresentation).toHaveBeenCalledWith("run", "permit", 7, "completed", message.text, owner);
    referenceReplaced();
    acknowledge();
    await pending;
    expect(acknowledgePresentation).toHaveBeenCalledOnce();
    await eng.replayMessage(message);
    await eng.replayMessage(message);
    expect(speech).toHaveBeenCalledTimes(2);
    expect(acquireReplay).toHaveBeenCalledTimes(3);
  });
});

describe('phone follow-ups', () => {
  let source = 'qq';
  let busy = true;
  let notify: (()=>void) | undefined;
  beforeEach(() => {
    busy = true;
    source = 'qq';
    notify = undefined;
    vi.mocked(meetingIdentity).mockReturnValue({clientId:'client',leaseId:'boot'});
    vi.mocked(meetingSnapshot).mockImplementation(() => ({
      state:'active', lease:null,
      attention:{busy,activation:'active',presentation:null,focus:false,phonePaused:false,
        activity:busy?{source,phase:'sending',runId:'remote'}:null},
    }));
    vi.mocked(subscribeMeeting).mockImplementation(fn => {
      notify=fn;
      return () => { notify=undefined; };
    });
  });
  afterEach(() => {
    vi.mocked(meetingSnapshot).mockReset();
    vi.mocked(subscribeMeeting).mockReset();
  });
  const first = {leaseId:"boot", revision:1}, replacement = {leaseId:"boot", revision:2};
  function scope(value: "chat" | "companion" | "first" | "replacement") {
    vi.mocked(desktopCompanionOnly).mockReturnValue(value === "companion");
    vi.mocked(currentDesktopVisit).mockReturnValue(
      value === "first" ? first : value === "replacement" ? replacement : undefined);
  }

  it.each([
    ["companion","first"], ["first","replacement"], ["first","companion"],
    ["companion","chat"], ["chat","first"], ["first","chat"],
  ] as const)("an unsent follow-up cannot inherit another desktop scope (%s → %s)",async(before, after)=>{
    const {eng} = makeEngine();
    const photo = vi.fn();
    chatMock.mockImplementation(async function*(){ yield {t:"done"}; });
    try {
      scope(before);
      eng.sendText("earlier instruction");
      eng.sendText("earlier attachment", [], photo);
      scope(after);
      eng.sendText("new instruction");
      busy=false;notify?.();
      await vi.waitFor(() => expect(notify).toBeUndefined());
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["new instruction"]);
      expect(eng.restoreDraft("")).toBe("earlier instruction");
      expect(photo).toHaveBeenCalledExactlyOnceWith(false);
      expect(interruptMock).not.toHaveBeenCalled();
    } finally {eng.dispose();}
  });

  it.each(["typed", "spoken"])("a %s local stop cannot interrupt the phone or discard follow-ups", async kind=>{
    const {eng}=makeEngine();
    chatMock.mockImplementation(async function*(){yield {t:"done"};});
    try {
      scope("companion");
      eng.sendText("already waiting");
      scope("first");
      eng.sendText("previous grant");
      vi.mocked(takeBackDesktop).mockImplementationOnce(() => {
        scope("companion");
        eng.handBackDesktop();
      });
      if (kind === "typed") eng.sendText("停止操作");
      else {
        await eng.startListening();
        const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
        input.onSpeechStarted?.();
        input.onTranscript?.("停止操作");
      }
      expect(takeBackDesktop).toHaveBeenCalledExactlyOnceWith(first);
      expect(chatMock).not.toHaveBeenCalled();
      busy=false;notify?.();
      await vi.waitFor(() => expect(notify).toBeUndefined());
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["already waiting"]);
      expect(eng.restoreDraft("")).toBe("previous grant");
      expect(interruptMock).not.toHaveBeenCalled();
    } finally {vi.mocked(takeBackDesktop).mockReset();eng.dispose();}
  });

  it("a voice follow-up cannot acquire permission between onset and confirmation",async()=>{
    const {eng}=makeEngine();
    chatMock.mockImplementation(async function*(){ yield {t:"done"}; });
    try {
      scope("companion");
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      scope("first");
      input.onTranscript?.("pending phrase");
      busy=false;notify?.();
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.restoreDraft("")).toBe("pending phrase");
    } finally {eng.dispose();}
  });

  it("the meeting client is checked even if a lease string is reused",async()=>{
    const {eng}=makeEngine();
    chatMock.mockImplementation(async function*(){ yield {t:"done"}; });
    try {
      scope("first");
      eng.sendText("private");
      vi.mocked(meetingIdentity).mockReturnValue({clientId:"another", leaseId:"boot"});
      busy=false;notify?.();
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.heldDrafts).toBe(0);
    } finally {eng.dispose();}
  });
  it.each(['qq','feishu','paperchat'])('keeps the current %s task, serializes text and drains without extra activity events',async provider=>{
    source = provider;
    let finish!:()=>void;
    const ready = new Promise<void>(resolve=>{finish=resolve;});
    chatMock.mockImplementation(async function*(text){
      if(text==='first')await ready;
      yield {t:'done' as const};
    });
    const {eng}=makeEngine();
    try {
      eng.sendText('first');
      eng.sendText('second');
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.status).toBe('idle');
      busy=false;
      notify?.();notify?.();
      await tick();
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(['first']);
      finish();
      await tick(9);
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(['first','second']);
      expect(interruptMock).not.toHaveBeenCalled();
      expect(notify).toBeUndefined();
    } finally { eng.dispose(); }
  });
  it("continues the next queued input exactly once after a revoked presentation",async()=>{
    const present=vi.mocked(acknowledgePresentation);
    present.mockRejectedValueOnce(Object.assign(new Error("stale"),{status:409}));
    chatMock.mockImplementation(async function*(text){
      if(text==="first") yield {t:"sentence",no:0,text:"",cues:[],at:"t",runId:"old",generation:7,presentationToken:"stale-token"};
      yield {t:"done"};
    });
    const {eng}=makeEngine();
    try {
      eng.sendText("first");
      eng.sendText("second");
      busy=false;
      notify?.();
      await vi.waitFor(()=>expect(chatMock).toHaveBeenCalledTimes(2));
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["first","second"]);
      expect(present.mock.calls.map(call=>call[3])).toEqual(["completed"]);
      expect(interruptMock).not.toHaveBeenCalled();
      expect(eng.status).toBe("idle");
    } finally {eng.dispose();}
  });
  it.each(['leave','stop','different lease','dispose'])('drops the old draft on %s',async reason=>{
    const {eng}=makeEngine();
    const imageResult=vi.fn();
    eng.sendText('pending',[],imageResult);
    if(reason==='leave')await eng.finishMeeting();
    if(reason==='stop')eng.interrupt();
    if(reason==='different lease')vi.mocked(meetingIdentity).mockReturnValue({clientId:'client',leaseId:'other'});
    if(reason==='dispose')eng.dispose();
    busy=false;
    notify?.();
    await tick();
    expect(chatMock).not.toHaveBeenCalled();
    expect(imageResult).toHaveBeenCalledExactlyOnceWith(false);
    expect(notify).toBeUndefined();
    eng.dispose();
  });
  it.each([true, false])("keeps queued drafts on local barge-in after QQ (transcribed %s)", async transcribed => {
    let acknowledge!: () => void;
    const pending = new Promise<void>(resolve => { acknowledge = resolve; });
    const typed = vi.fn();
    chatMock.mockImplementation(async function* (text, signal) {
      if (text === "first") await untilAborted(signal);
      yield {t: "done"};
    });
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      eng.sendText("first");
      eng.sendText("second", [], typed);
      busy = false;
      notify?.();
      await tick(6);
      interruptMock.mockImplementationOnce(() => pending);
      input.onSpeechStarted?.();
      if (transcribed) input.onTranscript?.("correction");
      await tick(6);
      expect(chatMock.mock.calls.map(([text]) => text)).toEqual(["first"]);
      expect(typed).not.toHaveBeenCalledWith(false);
      acknowledge();
      await vi.waitFor(() => expect(chatMock.mock.calls.map(([text]) => text))
        .toEqual(transcribed ? ["first", "second", "correction"] : ["first", "second"]));
      expect(interruptMock).toHaveBeenCalledTimes(1);
      expect(notify).toBeUndefined();
    } finally {
      acknowledge();
      eng.dispose();
    }
  });
  it.each([false, true])("keeps two voice transcripts in followUp FIFO without interrupting QQ (desktop=%s)",async armed=>{
    if (armed) vi.mocked(currentDesktopVisit).mockReturnValue({leaseId:"boot", revision:12});
    let finishFirst!:()=>void;
    const firstGate = new Promise<void>(resolve=>{finishFirst=resolve;});
    chatMock.mockImplementation(async function*(text){
      if(text==='语音一')await firstGate;
      yield {t:'done' as const};
    });
    const {eng}=makeEngine();
    try {
      await eng.startListening();
      const [input] = vi.mocked(createAsr).mock.calls.at(-1)!;
      input.onSpeechStarted?.();input.onTranscript?.('语音一');
      input.onSpeechStarted?.();input.onTranscript?.('语音二');
      await tick();
      expect(chatMock).not.toHaveBeenCalled();
      busy=false;notify?.();await tick();
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(['语音一']);
      finishFirst();await tick(9);
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(['语音一','语音二']);
      expect(interruptMock).not.toHaveBeenCalled();
    } finally { eng.dispose(); }
  });
});

it.each(["stale", "busy"] as const)("only retries a paused reply while another operation still owns attention (%s)",async(reason)=>{
  vi.useFakeTimers();
  const {eng}=makeEngine();
  vi.mocked(meetingIdentity).mockReturnValue({clientId:"test-client",leaseId:"test-lease"});
  const present=vi.mocked(acknowledgePresentation);
  present.mockResolvedValueOnce(undefined).mockRejectedValueOnce(
    reason==="busy" ? new PresentationBusy() : Object.assign(new Error("stale"),{status:409}),
  );
  chatMock.mockImplementation(async function*(_text,signal){
    yield {t:"sentence",no:0,text:"这一句等你回来。",cues:[],at:"t",runId:"held",eventId:"first",generation:8,presentationToken:"token"};
    await untilAborted(signal);
  });
  try{
    eng.sendText("hello");
    eng.setSceneActive(false);
    await vi.advanceTimersByTimeAsync(1);
    eng.setSceneActive(true);
    await vi.advanceTimersByTimeAsync(1800);
    const outcomes=present.mock.calls.map(call=>call[3]);
    expect(outcomes).toEqual(reason==="busy"?["stopped","resume","resume"]:["stopped","resume"]);
    expect(interruptMock).not.toHaveBeenCalled();
    if(reason==="stale"){
      expect(eng.status).toBe("idle");
      expect(eng.history).toHaveLength(0);
    }else expect(eng.history.at(-1)?.text).toBe("这一句等你回来。");
  } finally {eng.dispose();vi.useRealTimers();}
});

describe("confirmed speech ownership", () => {
  const owner = {clientId:"local",leaseId:"lease"};
  beforeEach(() => {
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    chatMock.mockImplementation(async function* (_text, signal) { await untilAborted(signal); });
  });

  it.each(["momo先别点", "稍等不要点了", "Stop typing now.", "もう やめて。"])(
    "hands back once after a superseded command without submitting either clause (%s)", async stop => {
      const visit = {leaseId:owner.leaseId,revision:9};
      vi.mocked(currentDesktopVisit).mockReturnValue(visit);
      const {eng} = makeEngine();
      try {
        await eng.startListening();
        const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
        eng.sendText("current action");
        await tick();
        input.onSpeechStarted?.();
        expect(chatMock.mock.calls[0][1]?.aborted).toBe(true);
        expect(takeBackDesktop).not.toHaveBeenCalled();
        input.onSpeechStarted?.();
        input.onDraft?.("点击删除",visit.revision);
        input.onTranscript?.(stop);
        input.onTranscript?.("late");
        await tick();
        expect(takeBackDesktop).toHaveBeenCalledExactlyOnceWith(visit);
        expect(eng.restoreDraft("")).toBe("点击删除");
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["current action"]);
      } finally { eng.dispose(); }
    });

  it("keeps uncertain ordinary speech only as a local, meeting-scoped draft",async()=>{
    const {eng}=makeEngine();
    try {
      await eng.startListening();
      const input=vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      input.onDraft?.("a first clause");
      input.onDiscarded?.();
      input.onTranscript?.("stale");
      input.onDraft?.("not pending");
      await tick();
      expect(eng.heldDrafts).toBe(1);
      expect(eng.restoreDraft("typing")).toBe("a first clause");
      expect(eng.history).toHaveLength(0);
      expect(chatMock).not.toHaveBeenCalled();
      vi.mocked(meetingIdentity).mockReturnValue({...owner,clientId:"replacement"});
      expect(eng.heldDrafts).toBe(0);
    } finally {eng.dispose();}
  });

  it("keeps an interrupted spoken request recoverable if no reply was painted",async()=>{
    const {eng}=makeEngine();
    try {
      await eng.startListening();
      const input=vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      input.onTranscript?.("帮我打开那个");
      await tick();
      input.onSpeechStarted?.();
      input.onSpeechStarted?.();
      input.onTranscript?.("换一个问题");
      await tick(8);
      expect(eng.heldDrafts).toBe(1);
      expect(eng.restoreDraft("")).toBe("帮我打开那个");
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["帮我打开那个","换一个问题"]);
    } finally {eng.dispose();}
  });

  it("keeps an unsent voice correction waiting for a stop receipt as a draft", async()=>{
    let release!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const {eng}=makeEngine();
    try {
      await eng.startListening();
      const input=vi.mocked(createAsr).mock.calls.at(-1)![0];
      eng.sendText("old");
      await tick();
      interruptMock.mockImplementationOnce(()=>barrier);
      input.onSpeechStarted?.();
      input.onTranscript?.("wait, I mean");
      input.onSpeechStarted?.();
      input.onTranscript?.("do not click");
      release();
      await tick(8);
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["old","do not click"]);
      expect(eng.restoreDraft("")).toBe("wait, I mean");
    } finally {release();eng.dispose();}
  });
});

it.each([0,50,100])("reports render evidence independently of text speed %i",async speed=>{
  const saved=getSettings(), owner={clientId:"local",leaseId:"session"};
  vi.useFakeTimers();
  vi.mocked(meetingIdentity).mockReturnValue(owner);
  update({settings:{...saved,tts:{...saved.tts,voice:"test"},
    general:{...saved.general,textSpeed:speed,voiceMuted:false,voiceVolume:50}}});
  const push=vi.spyOn(TtsPlayer.prototype,"push");
  chatMock.mockImplementationOnce(async function*(_text,signal){
    yield {t:"sentence",no:0,text:"🌙 The first visible sentence.",runId:"local",eventId:"first",generation:8,at:"now",cues:[]};
    yield {t:"sentence",no:1,text:"Next.",runId:"local",eventId:"second",generation:8,at:"now",cues:[]};
    await untilAborted(signal);
  });
  vi.mocked(streamSpeech).mockImplementation(async (_text,callbacks)=>{
    callbacks.onSampleRate?.(32000);
    callbacks.onChunk(new Uint8Array(64000));
  });
  const {eng}=makeEngine();
  try {
    eng.sendText("hello");
    await vi.advanceTimersByTimeAsync(80);
    const visible=eng.history.at(-1)!.text;
    expect(visible).toContain("🌙");
    expect(push).toHaveBeenCalledOnce();
    const player=push.mock.instances[0] as unknown as TtsPlayer;
    player.onRendered?.();
    eng.interrupt();
    player.onDrain?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(interruptMock).toHaveBeenCalledExactlyOnceWith("hello",visible,8,"local",owner,undefined,
      [{eventId:"first",state:"rendered"}]);
    expect(eng.history.map(m=>m.text)).toEqual(["hello",visible]);
  } finally {
    eng.dispose();
    push.mockRestore();
    vi.mocked(streamSpeech).mockReset().mockResolvedValue(undefined);
    update({settings:saved});
    vi.useRealTimers();
  }
});

describe("speech over a rendered answer", () => {
  const owner = {clientId:"player", leaseId:"active"};
  let previous: ReturnType<typeof getSettings>;
  let eng: ChatEngine;
  let playing = false;
  let pauses: boolean[];
  let device: TtsPlayer;

  beforeEach(() => {
    vi.useFakeTimers();
    previous = getSettings();
    update({settings:{...previous, tts:{...previous.tts, voice:"test"},
      general:{...previous.general, voiceVolume:50, voiceMuted:false}}});
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    vi.mocked(streamSpeech).mockImplementation(async (_text, callbacks) => {
      callbacks.onSampleRate?.(24000);
      callbacks.onChunk(new Uint8Array(48000));
    });
    pauses = [];
    playing = false;
    vi.spyOn(TtsPlayer.prototype, "playing", "get").mockImplementation(() => playing);
    vi.spyOn(TtsPlayer.prototype, "setPaused").mockImplementation(paused => { pauses.push(paused); });
    vi.spyOn(TtsPlayer.prototype, "stop").mockImplementation(() => {playing = false;});
    vi.spyOn(TtsPlayer.prototype, "push").mockImplementation(function (this:TtsPlayer) {
      device = this; playing = true;
    });
    chatMock.mockImplementation(async function* (_text, signal) { await untilAborted(signal); });
    eng = makeEngine().eng;
  });

  afterEach(() => {
    eng.dispose();
    vi.restoreAllMocks();
    vi.mocked(streamSpeech).mockReset().mockResolvedValue(undefined);
    update({settings:previous});
    vi.useRealTimers();
  });

  async function start(text = "Let me tell you about our trip.", active = false, rendered = true) {
    chatMock.mockImplementationOnce(async function* (_text, signal) {
      yield {t:"sentence", no:0, text, runId:"story", eventId:"line", generation:4, at:"now", cues:[]};
      if (active) await untilAborted(signal);
      yield {t:"done"};
    });
    await eng.startListening();
    eng.sendText("tell me a story");
    await vi.advanceTimersByTimeAsync(140);
    expect(playing).toBe(true);
    if (rendered) device.onRendered?.();
    return vi.mocked(createAsr).mock.calls.at(-1)![0];
  }

  it.each(["嗯。", "哦", "Yeah.", "uh-huh", "うん。", "はい。"])(
    "keeps the same local reply on a listening cue %s, with a recoverable draft", async word => {
      const input = await start();
      const line = eng.display;
      input.onSpeechStarted?.();
      expect(pauses).toEqual([true]);
      await vi.advanceTimersByTimeAsync(480);
      expect(eng.display).toBe(line);
      input.onTranscript?.(word);
      await vi.advanceTimersByTimeAsync(100);
      expect(pauses).toEqual([true, false]);
      expect(playing).toBe(true);
      expect(interruptMock).not.toHaveBeenCalled();
      expect(chatMock).toHaveBeenCalledOnce();
      expect(eng.restoreDraft("")).toBe(word);
      expect(eng.display.length).toBeGreaterThanOrEqual(line.length);
    },
  );

  it.each([["你喜欢这首吗？", "嗯"], ["Stay a little longer?", "yeah"], ["続けますか。", "うん"],
    ["Then she said hello.", "yeah, but wait a second"], ["然后就这样。", "嗯，不对。"]])(
    "still sends an answer or revision to %s", async (prompt, words) => {
      const input = await start(prompt);
      input.onSpeechStarted?.();
      input.onTranscript?.(words);
      await vi.advanceTimersByTimeAsync(0);
      expect(interruptMock).toHaveBeenCalledOnce();
      expect(chatMock.mock.calls.map(([t])=>t)).toEqual(["tell me a story", words]);
      expect(eng.heldDrafts).toBe(0);
      expect(playing).toBe(false);
    });

  it.each(["Mm.", "Mm hmm.", "Aha.", "嗯，嗯。", "うん うん。"])(
    "keeps short spoken acknowledgements local during a rendered statement (%s)", async text => {
      const input = await start();
      input.onSpeechStarted?.();
      input.onTranscript?.(text);
      await vi.advanceTimersByTimeAsync(50);
      expect(chatMock).toHaveBeenCalledOnce();
      expect(eng.restoreDraft("")).toBe(text);
      expect(playing).toBe(true);
      expect(interruptMock).not.toHaveBeenCalled();
    });

  it.each([
    ["要不要继续？", "嗯，嗯。"], ["Would you like to continue?", "Mm hmm."],
    ["もう少し話しますか。", "うん うん。"], ["Do you want to continue?", "Aha."],
  ])("does not suppress a reply to a direct question (%s)", async (question, answer) => {
    const input = await start(question);
    input.onSpeechStarted?.();
    input.onTranscript?.(answer);
    await vi.advanceTimersByTimeAsync(50);
    expect(chatMock.mock.calls.map(([t]) => t)).toEqual(["tell me a story", answer]);
    expect(eng.heldDrafts).toBe(0);
  });

  it.each(["Hey, Alex, send this.", "妈妈：帮我点一下。", "お 母さん、窓を閉めて。", "play b g m"])(
    "a non-addressed or music-tagged draft never reaches local chat (%s)", async text => {
      const input = await start();
      input.onSpeechStarted?.();
      input.onDraft?.(text);
      input.onDiscarded?.();
      input.onTranscript?.("stale");
      await vi.advanceTimersByTimeAsync(50);
      expect(chatMock).toHaveBeenCalledOnce();
      expect(eng.restoreDraft("")).toBe(text);
      expect(playing).toBe(true);
      expect(interruptMock).not.toHaveBeenCalled();
    });

  it.each(["Open the window.", "帮我把灯关上。", "窓を閉めて。"])(
    "without an addressee the same speech is indistinguishable from a direct request (%s)", async text => {
      const input = await start();
      input.onSpeechStarted?.();
      input.onTranscript?.(text);
      await vi.advanceTimersByTimeAsync(50);
      expect(chatMock.mock.calls.map(([t]) => t)).toEqual(["tell me a story", text]);
      expect(eng.heldDrafts).toBe(0);
    });

  it("keeps the pause across cuts, then resumes only on a matching discard", async () => {
    const input = await start();
    input.onSpeechStarted?.();
    input.onSpeechStarted?.();
    input.onDiscarded?.(3);
    expect(pauses).toEqual([true]);
    input.onDiscarded?.();
    expect(pauses).toEqual([true,false]);
    expect(playing).toBe(true);
    expect(interruptMock).not.toHaveBeenCalled();
    input.onTranscript?.("late");
    expect(chatMock).toHaveBeenCalledOnce();
  });

  it("drops the audio on lease change even when the only result is a discard", async () => {
    const input = await start();
    input.onSpeechStarted?.();
    vi.mocked(meetingIdentity).mockReturnValue({...owner, leaseId:"later"});
    input.onDiscarded?.();
    expect(playing).toBe(false);
    expect(chatMock).toHaveBeenCalledOnce();
  });

  it("does not leave a presentation frozen when recognition stops responding", async () => {
    const input = await start();
    input.onSpeechStarted?.();
    await vi.advanceTimersByTimeAsync(55_000);
    expect(playing).toBe(false);
    expect(chatMock).toHaveBeenCalledOnce();
    expect(internals(eng).turn).toBeNull();
    expect(eng.status).toBe("listening");
    input.onTranscript?.("a very late instruction");
    await vi.advanceTimersByTimeAsync(0);
    expect(chatMock).toHaveBeenCalledOnce();
  });

  it.each(["grant", "active model", "no render", "desktop companion"])(
    "never parks a pending action or resumes across %s", async reason => {
      const input = await start(undefined, reason === "active model", reason !== "no render");
      if (reason === "grant") vi.mocked(currentDesktopVisit).mockReturnValue({leaseId:"active",revision:3} as never);
      if (reason === "desktop companion") vi.mocked(desktopCompanionOnly).mockReturnValue(true);
      input.onSpeechStarted?.();
      expect(pauses).toEqual([]);
      expect(playing).toBe(false);
      expect(interruptMock).toHaveBeenCalledOnce();
      input.onTranscript?.("嗯");
      await vi.advanceTimersByTimeAsync(10);
      expect(playing).toBe(false);
      if (reason !== "no render") {
        expect(eng.restoreDraft("")).toBe("嗯");
        expect(chatMock).toHaveBeenCalledOnce();
      }
    });

  it.each(["manual stop", "voice stop", "mic stopped", "typed", "grant", "owner", "mute", "hidden"])(
    "cannot play retained audio after %s", async reason => {
      const input = await start();
      input.onSpeechStarted?.();
      expect(pauses).toEqual([true]);
      if (reason === "manual stop") eng.interrupt();
      if (reason === "voice stop") input.onTranscript?.("停一下！");
      if (reason === "mic stopped") eng.stopListening();
      if (reason === "typed") eng.sendText("actually");
      if (reason === "grant") vi.mocked(currentDesktopVisit).mockReturnValue({leaseId:"active",revision:4} as never);
      if (reason === "owner") vi.mocked(meetingIdentity).mockReturnValue({...owner,leaseId:"later"});
      if (reason === "mute") eng.setMuted(true);
      if (reason === "hidden") eng.setSceneActive(false);
      input.onTranscript?.("嗯");
      input.onDiscarded?.();
      await vi.advanceTimersByTimeAsync(40);
      expect(playing).toBe(false);
      expect(chatMock.mock.calls.map(([t])=>t)).toEqual(reason === "typed"
        ? ["tell me a story","actually"] : ["tell me a story"]);
      if (reason === "owner") expect(eng.heldDrafts).toBe(0);
    });
});

it.each([
  ["まだ押さないで",true],["絶対に押さないで",true],["絶対に幼さな いで。",false],["『まだ押さないで』",false],
])("a local recheck can withdraw but cannot grant or submit work (%s)", async (words, confirmed) => {
  const grant = {leaseId:"local",revision:12};
  vi.mocked(meetingIdentity).mockReturnValue({clientId:"owner",leaseId:grant.leaseId});
  vi.mocked(currentDesktopVisit).mockReturnValue(grant);
  const {eng} = makeEngine();
  try {
    await eng.startListening();
    const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
    input.onSpeechStarted?.();
    input.onSpeechStarted?.();
    input.onDraft?.("削除ボタンを押して。",12);
    input.onDraft?.(words,12);
    input.onDiscarded?.(12);
    input.onTranscript?.("just do it");
    await tick(4);
    expect(chatMock).not.toHaveBeenCalled();
    expect(takeBackDesktop).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    expect(eng.restoreDraft("")).toBe("削除ボタンを押して。");
    expect(eng.restoreDraft("")).toBe(confirmed ? "" : words);
  } finally {
    eng.dispose();
  }
});

describe("retired speech and resumed acoustic segments", () => {
  const owner = {clientId:"reader",leaseId:"session"};
  beforeEach(() => {
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    chatMock.mockImplementation(async function* () { yield {t:"done"}; });
  });

  it.each(["manual", "typed", "history", "replacement", "grant", "revocation"])(
    "cannot reauthorize an uncommitted prefix with another onset after %s", async reason => {
      const grant = {leaseId:owner.leaseId, revision:90};
      if (reason === "revocation") vi.mocked(currentDesktopVisit).mockReturnValue(grant);
      const {eng} = makeEngine();
      try {
        await eng.startListening();
        const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
        input.onSpeechStarted?.();
        if (reason === "manual") eng.interrupt();
        if (reason === "typed") eng.sendText("different request");
        if (reason === "history") eng.loadHistory([]);
        if (reason === "replacement") vi.mocked(meetingIdentity).mockReturnValue({...owner,leaseId:"new"});
        if (reason === "grant") vi.mocked(currentDesktopVisit).mockReturnValue(grant);
        if (reason === "revocation") vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
        await tick(5);
        // The recognizer may be retaining an incomplete clause and attach
        // it to one or several following VAD regions.
        input.onSpeechStarted?.();
        input.onSpeechStarted?.();
        input.onTranscript?.("old command and its object");
        await tick(5);
        const submitted = reason === "typed" ? ["different request"] : [];
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(submitted);
        if (reason === "replacement" || reason === "history") expect(eng.heldDrafts).toBe(0);
        input.onSpeechStarted?.();
        input.onTranscript?.("fresh request");
        await tick(5);
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual([...submitted,"fresh request"]);
      } finally { eng.dispose(); }
    });

  it.each(["discard","final"])("allows a fresh phrase after an invalidated input ends with %s", async event => {
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      eng.interrupt();
      if (event === "discard") input.onDiscarded?.();
      else input.onTranscript?.("obsolete");
      input.onSpeechStarted?.();
      input.onTranscript?.("fresh");
      await tick(5);
      expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["fresh"]);
    } finally {eng.dispose();}
  });

  it("still accepts a withdrawal in the same desktop visit after a manual cancellation", async () => {
    const grant = {leaseId:owner.leaseId, revision:90};
    vi.mocked(currentDesktopVisit).mockReturnValue(grant);
    const {eng} = makeEngine();
    try {
      await eng.startListening();
      const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
      input.onSpeechStarted?.();
      eng.interrupt();
      input.onSpeechStarted?.();
      input.onTranscript?.("不要，点击。");
      await tick(5);
      expect(chatMock).not.toHaveBeenCalled();
      expect(takeBackDesktop).toHaveBeenCalledExactlyOnceWith(grant);
    } finally {eng.dispose();}
  });
});

it("a change in desktop authority cannot leave typing stuck after a stale continuation", async () => {
  const owner = {clientId:"owner",leaseId:"lease"};
  vi.mocked(meetingIdentity).mockReturnValue(owner);
  chatMock.mockImplementation(async function* () { yield {t:"done"}; });
  const {eng} = makeEngine();
  try {
    await eng.startListening();
    const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
    input.onSpeechStarted?.();
    const current = {...owner, revision:20};
    vi.mocked(currentDesktopVisit).mockReturnValue(current);
    input.onSpeechStarted?.();
    input.onDiscarded?.(20);
    input.onSpeechStarted?.();
    input.onTranscript?.("read the current form");
    await tick(5);
    expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["read the current form"]);
  } finally {eng.dispose();}
});

it("keeps only an incomplete draft after a properly scoped desktop discard", async () => {
  const owner = {clientId:"owner",leaseId:"lease"};
  vi.mocked(meetingIdentity).mockReturnValue(owner);
  const grant = {...owner, revision:20};
  vi.mocked(currentDesktopVisit).mockReturnValue(grant);
  chatMock.mockImplementation(async function* () { yield {t:"done"}; });
  const {eng} = makeEngine();
  try {
    await eng.startListening();
    const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
    input.onSpeechStarted?.();
    input.onDraft?.("选择表单里的",20);
    input.onDiscarded?.(20);
    input.onSpeechStarted?.();
    input.onTranscript?.("go back");
    await tick(5);
    expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["go back"]);
    expect(eng.restoreDraft("")).toBe("选择表单里的");
  } finally {eng.dispose();}
});

describe("microphone spelling isolated to the meeting", () => {
  const owner = {clientId:"owner",leaseId:"live"};
  let saved: ReturnType<typeof getSettings>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    saved = getSettings();
    update({settings:{...saved,general:{...saved.general,asrCorrection:true,voiceMuted:true,textSpeed:100,sentenceSpeed:100}}});
    chatMock.mockImplementation(async function* () {
      yield {t:"sentence", no:0,text:"StarDesk",at:"t",cues:[]};
      yield {t:"done"};
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    update({settings:saved});
  });
  it.each(["explicit", "disabled", "different meeting", "restore", "aborted", "speech", "off when typed", "off then on", "desktop", "opt in mid-mic", "expired"])(
    "uses only recent confirmed typing (%s)", async mode => {
      const enabled = (value: boolean) => update({settings:{...getSettings(),general:{...getSettings().general,asrCorrection:value}}});
      if (mode === "off when typed" || mode === "disabled" || mode === "opt in mid-mic") enabled(false);
      const {eng} = makeEngine();
      try {
        await eng.startListening();
        const input=vi.mocked(createAsr).mock.calls.at(-1)![0];
        if (mode === "opt in mid-mic") enabled(true);
        if (mode === "speech") {
          input.onSpeechStarted?.();
          input.onTranscript?.("Please try OpenDeck");
        } else eng.sendText("Please try OpenDeck");
        if (mode === "aborted") {
          await vi.advanceTimersByTimeAsync(1);
          eng.interrupt();
        }
        await vi.advanceTimersByTimeAsync(6000);
        if (mode === "different meeting") vi.mocked(meetingIdentity).mockReturnValue({...owner,leaseId:"later"});
        if (mode === "desktop") vi.mocked(currentDesktopVisit).mockReturnValue({...owner,revision:3});
        if (mode === "expired") {
          vi.mocked(meetingIdentity).mockReturnValue(undefined);
          input.onSpeechStarted?.();
          input.onDiscarded?.();
          vi.mocked(meetingIdentity).mockReturnValue(owner);
        }
        if (mode === "restore") eng.loadHistory([{role:"user",text:"Please try OpenDeck",source:"meeting",at:"t"}]);
        if (mode === "off then on") enabled(false);
        if (mode === "off then on" || mode === "off when typed") enabled(true);
        input.onSpeechStarted?.();
        input.onTranscript?.("opendeck 和 stardesk");
        await vi.advanceTimersByTimeAsync(10);
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["Please try OpenDeck",
          mode === "explicit" ? "OpenDeck 和 stardesk" : "opendeck 和 stardesk"]);
      } finally {eng.dispose();}
    });
});

describe("desktop keyboard input while the microphone is still opening", () => {
  const owner = {clientId:"p",leaseId:"room"};
  const grant = {leaseId:"room",revision:11};
  beforeEach(() => {
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    vi.mocked(currentDesktopVisit).mockReturnValue(grant);
    chatMock.mockImplementation(async function* () { yield {t:"done"}; });
  });
  it.each(["pending permission", "cold buffered voice", "flushed voice", "handshake silence", "stop", "normal chat"])(
    "respects stop and preserves text before the first confirmed onset (%s)", async mode => {
      const {eng}=makeEngine();
      let unblock!:()=>void, write!:(frame:Uint8Array)=>void;
      const ready = new Promise<void>(resolve=>{unblock=resolve;});
      const capture = vi.spyOn(MicStreamer.prototype,"start").mockImplementation(async send => {write=send;});
      vi.mocked(createAsr).mockImplementationOnce(()=>({send: vi.fn(),close:vi.fn(),connect:()=>ready}));
      if (mode === "normal chat") vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
      try {
        const open=eng.startListening();
        if (mode!=="pending permission") {
          for(let i=0;i<3;i++) write(new Uint8Array(1024).fill(mode==="handshake silence"?0:27));
        }
        if (mode==="flushed voice"||mode==="handshake silence") {unblock();await open;}
        const words = mode==="stop"?"先别点":"send the form";
        eng.sendText(words);
        await tick(5);
        const send = mode==="normal chat" || mode==="handshake silence" || mode==="pending permission";
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(send?[words]:[]);
        expect(eng.heldDrafts).toBe(send||mode==="stop"?0:1);
        expect(takeBackDesktop).toHaveBeenCalledTimes(mode==="stop"?1:0);
        unblock();await open;
        if (!send && mode!=="stop") {
          const input = vi.mocked(createAsr).mock.calls.at(-1)![0];
          input.onSpeechStarted?.();
          input.onTranscript?.("read only");
          await tick(5);
          expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["read only"]);
          expect(eng.restoreDraft("")).toBe(words);
        }
      } finally {
        unblock(); capture.mockRestore(); eng.dispose();
      }
    });
});

it.each(["ready", "timeout", "cancel", "replace", "disabled", "phone", "attachment"])(
  "a startup guard parks one keypress, cannot send it later and never takes over the phone (%s)", async mode => {
    const owner = {clientId:"p",leaseId:"room"};
    const grant = {leaseId:"room",revision:50};
    vi.mocked(meetingIdentity).mockReturnValue(owner);
    vi.mocked(currentDesktopVisit).mockReturnValue(grant);
    let activePhone = false;
    let notify:(()=>void)|undefined;
    vi.mocked(meetingSnapshot).mockImplementation(()=>({attention:{
      activity:activePhone?{source:"feishu",phase:"thinking",runId:"external"}:null,
    }}) as ReturnType<typeof meetingSnapshot>);
    vi.mocked(subscribeMeeting).mockImplementation(fn=>{notify=fn;return ()=>{notify=undefined;};});
    chatMock.mockImplementation(async function* () { yield {t:"done"}; });
    let write!:(chunk:Uint8Array)=>void;
    const capture=vi.spyOn(MicStreamer.prototype,"start").mockImplementation(async cb=>{write=cb;});
    const {eng}=makeEngine();
    const image=vi.fn();
    vi.useFakeTimers();
    try {
      await eng.startListening();
      const asr=vi.mocked(createAsr).mock.calls.at(-1)![0];
      write(new Uint8Array(1024).fill(45));
      if (mode === "phone") activePhone = true;
      eng.sendText("pending command", [], mode==="attachment" ? image : undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(chatMock).not.toHaveBeenCalled();
      expect(eng.heldDrafts).toBe(mode==="phone"||mode==="attachment" ? 0 : 1);
      if (mode==="attachment") expect(image).toHaveBeenCalledExactlyOnceWith(false);
      if (mode==="replace") vi.mocked(meetingIdentity).mockReturnValue({...owner, leaseId:"new"});
      if (mode==="disabled") vi.mocked(currentDesktopVisit).mockReturnValue(undefined);
      if (mode==="cancel") eng.stopListening();
      if (mode!=="timeout") {
        for(let i=0;i<8;i++)write(new Uint8Array(1024));
        asr.onProgress?.(4096);
      }
      await vi.advanceTimersByTimeAsync(1800);
      expect(chatMock).not.toHaveBeenCalled();
      expect(takeBackDesktop).not.toHaveBeenCalled();
      if (mode === "phone") {
        activePhone=false; notify?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["pending command"]);
        return;
      }
      if(mode==="replace")expect(eng.heldDrafts).toBe(0);
      else {
        eng.sendText("fresh");
        await vi.advanceTimersByTimeAsync(10);
        expect(chatMock.mock.calls.map(([text])=>text)).toEqual(["fresh"]);
      }
    } finally {
      eng.dispose();
      vi.mocked(meetingSnapshot).mockReset();
      vi.mocked(subscribeMeeting).mockReset();
      capture.mockRestore();
      vi.useRealTimers();
    }
  });

describe("displayed prefix and output evidence at interruption", () => {
  const owner = { clientId: "reader", leaseId: "room" };
  const line = "已经看见的字幕不会因为音频播放进度而改变。";
  it.each(["before paint", "only painted", "short prefix drained", "opaque playback"] as const)(
    "keeps exact display text for %s", async state => {
      vi.useFakeTimers();
      const saved = getSettings();
      vi.mocked(meetingIdentity).mockReturnValue(owner);
      update({ settings: {
        ...saved,
        tts: { ...saved.tts, voice: "test" },
        general: { ...saved.general, voiceVolume: 50, voiceMuted: false, textSpeed: 10 },
      } });
      const push = vi.spyOn(TtsPlayer.prototype, "push");
      vi.mocked(streamSpeech).mockImplementation(async (_text, handlers) => {
        handlers.onSampleRate?.(24000);
        handlers.onChunk(new Uint8Array(48000));
      });
      chatMock.mockImplementationOnce(async function* (_text, signal) {
        yield {
          t: "sentence", no: 0, text: line, runId: "local", generation: 7, at: "now", cues: [],
          eventId: state === "opaque playback" ? undefined : "first",
        };
        await untilAborted(signal);
      });
      const { eng } = makeEngine();
      try {
        eng.sendText("hello");
        await vi.advanceTimersByTimeAsync(state === "before paint" ? 1 : 100);
        expect(push).toHaveBeenCalledOnce();
        const player = push.mock.instances[0] as unknown as TtsPlayer;
        const prefix = eng.display;
        if (state === "before paint") expect(prefix).toBe("");
        else {
          expect(prefix.length).toBeGreaterThan(0);
          expect(prefix.length).toBeLessThan(line.length);
          expect(line.startsWith(prefix)).toBe(true);
        }
        if (state !== "only painted") {
          player.onRendered?.();
          player.onDrain?.();
        }
        eng.interrupt();
        await vi.advanceTimersByTimeAsync(0);
        expect(interruptMock).toHaveBeenCalledOnce();
        const [user, shown, generation, run, device, , proof] = interruptMock.mock.calls[0];
        expect([user, shown, generation, run, device]).toEqual(["hello", prefix, 7, "local", owner]);
        expect(proof).toEqual(state === "short prefix drained" ? [{ eventId: "first", state: "drained" }] : undefined);
        expect(eng.history.map(m => m.text)).toEqual(prefix ? ["hello", prefix] : []);
      } finally {
        eng.dispose();
        push.mockRestore();
        vi.mocked(streamSpeech).mockReset().mockResolvedValue(undefined);
        update({ settings: saved });
        vi.useRealTimers();
      }
    });
});
