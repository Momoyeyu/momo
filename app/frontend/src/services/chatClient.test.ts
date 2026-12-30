// SSE 消费的回归守卫。
//
// 背景：delta 事件退役后，一回合会连续来多个 sentence。这里曾经按旧协议写成
// 「遇到非 delta 事件就 return」（delta 曾经是 done 前最后一个事件），
// 于是**第一个句子之后就结束消费** —— 每回合只显示/朗读第一句，
// 打断时 seenText 也只有第一句，后端会把该回合其余句子从库里截掉。
// 单元测试全在 mock 这一层，所以只有这里能守住它。
import { afterEach, describe, expect, it, vi } from "vitest";

import { ServiceError } from "../lib/errors";
import { chat, type ChatEvent } from "./chatClient";

/** 按给定分片喂 SSE 响应，用来同时验证分片边界与事件顺序。 */
function sse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
      c.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const frame = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
const sentence = (no: number, text: string) => ({
  t: "sentence",
  no,
  text,
  cues: [],
  at: "2026-01-01T00:00:00+00:00",
});

async function collect(signal?: AbortSignal): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chat("hi", signal)) out.push(ev);
  return out;
}

async function drain(response: Response): Promise<ChatEvent[]> {
  vi.stubGlobal("fetch", vi.fn(async () => response));
  return collect();
}

/** 取迭代中抛出的错误（生成器不 reject，错误在迭代时抛出）。 */
async function failureOf(signal?: AbortSignal): Promise<unknown> {
  try {
    await collect(signal);
    return null;
  } catch (e) {
    return e;
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("chat 的 SSE 消费", () => {
  it("admits only a boolean search receipt, never memory IDs or text", async () => {
    const first = sentence(0, "想起来了。");
    const next = sentence(1, "走吧。");
    expect(await drain(sse([
      frame({...first, recalledPin:true, memoryId:"private", memory:"private"}),
      frame({...next, recalledPin:"true"}),
    ]))).toEqual([{...first, recalledPin:true}, next]);
  });
  it("cancels the unread stream when its consumer stops after one event", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame(sentence(0, "First"))));
      },
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    for await (const event of chat("hi")) {
      expect(event).toMatchObject({t: "sentence", text: "First"});
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });
  it("drops unknown avatar IDs without discarding valid settings in the same receipt", async () => {
    expect(await drain(sse([frame({
      t: "settings_changed", patch: { avatarId: "avatar-x", general: { musicMuted: false } },
    })]))).toEqual([{ t: "settings_changed", patch: { general: { musicMuted: false } } }]);
  });
  it("decodes committed settings before the following sentence and exposes only allowed fields", async () => {
    const reply = sentence(0, "Music is on.");
    expect(await drain(sse([
      frame({ t: "settings_changed", patch: {
        general: { musicMuted: false, voiceVolume: 45, chatLang: "auto", microphoneEnabled: true, sfxVolume: -1 },
        avatarId: "momo-k2",
        extensions: [{ headers: { Authorization: "sse-secret" } }],
      }, extensionsChanged: true }),
      frame(reply),
    ]))).toEqual([
      { t: "settings_changed", patch: { general: { musicMuted: false, voiceVolume: 45, chatLang: "auto" },
        avatarId: "momo-k2" }, extensionsChanged: true },
      reply,
    ]);
  });
  it('preserves a revoked automatic decision marker through SSE decoding',async()=>{
    expect(await drain(sse([frame({t:'done',suppressed:true})]))).toEqual([{t:'done',suppressed:true}]);
  });
  it("连续多个 sentence 全部送达（不在第一个句子后结束）", async () => {
    const got = await drain(
      sse([
        frame(sentence(0, "第一句。")),
        frame(sentence(1, "第二句。")),
        frame(sentence(2, "第三句。")),
        frame({ t: "done" }),
      ]),
    );
    expect(got.map((e) => e.t)).toEqual([
      "sentence",
      "sentence",
      "sentence",
      "done",
    ]);
    expect(
      got.flatMap((e) => (e.t === "sentence" ? [e.text] : [])),
    ).toEqual(["第一句。", "第二句。", "第三句。"]);
  });

  it("事件被切在分片边界上也能完整解析", async () => {
    const whole =
      frame(sentence(0, "甲。")) + frame(sentence(1, "乙。")) + frame({ t: "done" });
    const got = await drain(sse([whole.slice(0, 7), whole.slice(7, 40), whole.slice(40)]));
    expect(got.map((e) => e.t)).toEqual(["sentence", "sentence", "done"]);
    // 跨分片时文本最容易粘连/截断，所以文本也要断言
    expect(got.flatMap((e) => (e.t === "sentence" ? [e.text] : []))).toEqual([
      "甲。",
      "乙。",
    ]);
  });

  it("未知事件类型跳过，不影响后续句子", async () => {
    const got = await drain(
      sse([
        frame(sentence(0, "第一句。")),
        frame({ t: "whatever" }),
        frame(sentence(1, "第二句。")),
        frame({ t: "done" }),
      ]),
    );
    // 未知类型插在两句之间：跳过它之后，后面的句子仍要送达
    expect(got.flatMap((e) => (e.t === "sentence" ? [e.text] : []))).toEqual([
      "第一句。",
      "第二句。",
    ]);
  });
});

describe("chat 的错误路径", () => {
  it("HTTP 非 2xx → ServiceError(llm, http, 状态码)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));
    const err = (await failureOf()) as ServiceError;
    expect(err).toBeInstanceOf(ServiceError);
    expect([err.service, err.failure, err.status]).toEqual(["llm", "http", 503]);
  });

  it("fetch 抛错 → ServiceError(llm, unreachable)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network down");
      }),
    );
    const err = (await failureOf()) as ServiceError;
    expect(err).toBeInstanceOf(ServiceError);
    expect([err.service, err.failure]).toEqual(["llm", "unreachable"]);
  });

  it("error 事件原样送达（由调用方映射成错误）", async () => {
    const got = await drain(
      sse([frame({ t: "error", message: "模型炸了" }), frame({ t: "done" })]),
    );
    expect(got[0]).toEqual({ t: "error", message: "模型炸了" });
  });

  it("中止（AbortError）→ 静默结束，不抛", async () => {
    const ac = new AbortController();
    ac.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        throw e;
      }),
    );
    expect(await collect(ac.signal)).toEqual([]);
  });
});

describe('durable life protocol', () => {
  it('preserves event and run identity across fragmented sentence frames', async () => {
    const expected = {...sentence(0,'你好。'),runId:'run-1',eventId:'event-1',seq:8,generation:3,userEventId:'user-1',userSeq:7};
    expect((await drain(sse([frame(expected)])))[0]).toEqual(expected);
  });
});

it('authenticates observed-text ACK with the owner captured by that turn',async()=>{
  const fetch=vi.fn(async(_url:unknown,_init?:RequestInit)=>Response.json({ok:true}));vi.stubGlobal('fetch',fetch);
  const {acknowledgeDisplay}=await import('./chatClient');
  await acknowledgeDisplay('run-1',3,'seen',{clientId:'client-1',leaseId:'lease-1'});
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({runId:'run-1',generation:3,text:'seen',clientId:'client-1',leaseId:'lease-1'});
});

it("accepts only bounded activity, independent of transcript content", async () => {
  const event={t:"tool_activity",kind:"sight",phase:"started"};
  const reply=sentence(0,'{"t":"tool_activity","kind":"tools","phase":"changed"}');
  expect(await drain(sse([
    frame({...event, args:"private", details:"never displayed"}),
    frame({...event, kind:"unknown"}),frame({...event, phase:"private"}),frame(reply),frame({t:"done"}),
  ]))).toEqual([event,reply,{t:"done"}]);
});

it("sends audio evidence on the stop receipt without rewriting or extending the displayed prefix", async()=>{
  const fetch=vi.fn(async(_url:unknown,_init?:RequestInit)=>new Response(null,{status:204}));
  vi.stubGlobal("fetch",fetch);
  const {interrupt}=await import("./chatClient");
  const owner={clientId:"test",leaseId:"owner"};
  const playback=[{eventId:"first",state:"rendered" as const}];
  await interrupt("hi", "He", 1, "r1", owner, undefined, playback);
  const body=(index:number)=>JSON.parse(String(fetch.mock.calls[index][1]?.body));
  expect(body(0)).toEqual({...owner,user:"hi",assistant:"He",generation:1,runId:"r1",playback});
  await interrupt("hi", "", 1, undefined, owner, "pending", playback);
  expect(body(1)).not.toHaveProperty("playback");
});

it.each([
  ["normal", 200, true, true],
  ["near the shared receipt limit", 10_000, true, false],
  ["large concurrent stop", 21_520, false, false],
  ["large caption", 24_000, false, false],
] as const)("never lets optional audio evidence block a %s stop", async (_name, length, keepalive, evidence) => {
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(null, {status:204}));
  vi.stubGlobal("fetch", fetch);
  const {interrupt} = await import("./chatClient");
  const caption = "话".repeat(length);
  const playback = Array.from({length:32}, (_,i) => ({eventId:"voice-" + i, state:"rendered" as const}));
  await interrupt("hi", caption, 2, "latest", {clientId:"test", leaseId:"active"}, undefined, playback);
  expect(fetch).toHaveBeenCalledOnce();
  const init = fetch.mock.calls[0][1]!;
  const payload = JSON.parse(String(init.body));
  expect(payload.assistant).toBe(caption);
  expect(payload.playback).toEqual(evidence ? playback : undefined);
  expect(init.keepalive).toBe(keepalive);
  if (keepalive) expect(new TextEncoder().encode(String(init.body)).byteLength).toBeLessThanOrEqual(30 * 1024);
});
