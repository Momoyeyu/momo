import type {components} from "../api/schema";
import { command } from "../../../contracts/commands";
import {readActivity, type Activity} from "./stageActivity";
import { deliverReceipt, meetingIdentity } from "./meetingClient";
import { runtimeFetch } from "./runtime";
// Pi drives the turn. The renderer consumes the same public sentence stream
// over a desktop port or the HTTP adapter and acknowledges what was displayed.
// SSE 协议（每行 `data: <json>`）：
//   {"t":"sentence","no","text","cues","at"}  一句话已落账（正文已剥离指令，
//                                         cues 是该句要触发的表情/动作及句内偏移）
//   {"t":"done"}                       回合结束
//   {"t":"error","message":"…"}        回合失败（yield 给调用方映射成 Error）

import {
  firstMeetingPending,
  acknowledgeMeetingGeneration,
} from "./onboardingClient";
import { ServiceError } from "../lib/errors";

// Fetch's keepalive limit applies to the sum of in-flight body bytes.
// A display update may still be pending when the player presses Stop.
// https://fetch.spec.whatwg.org/#http-network-or-cache-fetch
const RECEIPT_BUDGET = 30 * 1024;
function smallReceipt(body: string): boolean {
  return body.length * 3 <= RECEIPT_BUDGET ||
    (body.length <= RECEIPT_BUDGET && new TextEncoder().encode(body).byteLength <= RECEIPT_BUDGET);
}

/** Playback describes worklet output. The existing assistant field remains the exact visible prefix. */
export async function interrupt(
  user: string,
  assistant: string,
  generation?: number,
  runId?: string,
  owner = meetingIdentity(),
  messageId?: string,
  playback?: components["schemas"]["PlaybackLine"][],
): Promise<void> {
  const stop = {
    ...owner, user, assistant,
    ...(generation == null ? {} : { generation }),
    ...(runId ? { runId } : {}),
    ...(messageId ? { messageId } : {}),
  };
  const withAudio = runId && owner && generation != null && playback?.length
    ? JSON.stringify({...stop, playback}) : undefined;
  const body = withAudio && smallReceipt(withAudio) ? withAudio : JSON.stringify(stop);
  const deliver = async () => {
    const response = await runtimeFetch(command("conversation.interrupt"), {
      headers: { "content-type": "application/json" },
      body,
      keepalive: smallReceipt(body),
      signal: AbortSignal.timeout(8000),
    });
    await response.arrayBuffer();
    if (!response.ok) throw new ServiceError("llm", "http", response.status);
    if (response.headers.has("x-momo-generation"))
      acknowledgeMeetingGeneration(Number(response.headers.get("x-momo-generation")));
  };
  try {
    if (owner && (messageId || (runId && generation != null)))
      await deliverReceipt(owner, deliver);
    else await deliver();
  } catch {
    // The device is already stopped. An expired or disconnected lease must
    // not modify a replacement meeting, even while the window is closing.
  }
}

import type {
  PerformanceCue,
  PresentationSnapshot,
} from "../stage/performanceTypes";
import { isPortrait } from "../../../contracts/portraits";
import type { SettingsReceipt } from "../lib/types";

export interface SentenceIdentity {
  recalledPin?: boolean;
  runId?: string;
  eventId?: string;
  seq?: number;
  userEventId?: string;
  userSeq?: number;
  presentationToken?: string;
}
export function acknowledgeDisplay(
  runId: string,
  generation: number,
  text: string,
  owner = meetingIdentity(),
): Promise<void> {
  const body = JSON.stringify({ ...owner, runId, generation, text });
  return runtimeFetch(command("conversation.ack"), {
    headers: { "content-type": "application/json" },
    body,
    keepalive: smallReceipt(body),
    signal: AbortSignal.timeout(5000),
  }).then((response) => {
    if (!response.ok) throw new ServiceError("llm", "http", response.status);
  });
}

export type ChatEvent =
  | Activity
  | ({
      t: "sentence";
      no: number;
      generation?: number;
      text: string;
      cues: PerformanceCue[];
      at: string;
    } & SentenceIdentity)
  | {
      t: "done";
      runId?: string;
      generation?: number;
      presentationToken?: string;
      suppressed?: boolean;
    }
  | { t: "error"; message: string }
  | SettingsReceipt;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseSettingsReceipt(
  patch: unknown,
  extensionsChanged: unknown,
): SettingsReceipt {
  const { general: rawGeneral, avatarId } = asObject(patch);
  const { lang, chatLang, ...audio } = asObject(rawGeneral);
  const general: NonNullable<SettingsReceipt["patch"]["general"]> = {};
  if (lang === "zh" || lang === "en" || lang === "ja") general.lang = lang;
  if (
    chatLang === "zh" ||
    chatLang === "en" ||
    chatLang === "ja" ||
    chatLang === "auto"
  )
    general.chatLang = chatLang;
  for (const key of ["voiceMuted", "musicMuted", "sfxMuted"] as const) {
    const value = audio[key];
    if (typeof value === "boolean") general[key] = value;
  }
  for (const key of ["voiceVolume", "musicVolume", "sfxVolume"] as const) {
    const value = audio[key];
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100
    )
      general[key] = value;
  }
  return {
    t: "settings_changed",
    patch: {
      ...(Object.keys(general).length ? { general } : {}),
      ...(isPortrait(avatarId) ? { avatarId } : {}),
    },
    ...(extensionsChanged === true ? { extensionsChanged: true } : {}),
  };
}

function isAbortError(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "AbortError"
  );
}

/** 解析一行 SSE data 负载为 ChatEvent；不可识别返回 null。 */
function parseEvent(data: string): ChatEvent | null {
  try {
    const j = JSON.parse(data) as {
      t?: unknown;
      text?: unknown;
      message?: unknown;
      no?: unknown;
      generation?: unknown;
      runId?: unknown;
      eventId?: unknown;
      recalledPin?: unknown;
      seq?: unknown;
      userEventId?: unknown;
      userSeq?: unknown;
      cues?: unknown;
      at?: unknown;
      presentationToken?: unknown;
      suppressed?: unknown;
      patch?: unknown;
      extensionsChanged?: unknown;
    };
    if (j.t === "tool_activity") return readActivity(j);
    if (j.t === "settings_changed")
      return parseSettingsReceipt(j.patch, j.extensionsChanged);
    if (j.t === "sentence" && typeof j.text === "string") {
      return {
        t: "sentence",
        ...(typeof j.runId === "string" ? { runId: j.runId } : {}),
        ...(typeof j.eventId === "string" ? { eventId: j.eventId } : {}),
        ...(j.recalledPin === true ? { recalledPin: true } : {}),
        ...(typeof j.seq === "number" ? { seq: j.seq } : {}),
        ...(typeof j.userEventId === "string"
          ? { userEventId: j.userEventId }
          : {}),
        ...(typeof j.userSeq === "number" ? { userSeq: j.userSeq } : {}),
        ...(typeof j.generation === "number"
          ? { generation: j.generation }
          : {}),
        ...(typeof j.presentationToken === "string"
          ? { presentationToken: j.presentationToken }
          : {}),
        no: typeof j.no === "number" ? j.no : 0,
        text: j.text,
        cues: Array.isArray(j.cues) ? (j.cues as PerformanceCue[]) : [],
        at: typeof j.at === "string" ? j.at : "",
      };
    }
    if (j.t === "done")
      return {
        t: "done",
        ...(j.suppressed === true ? { suppressed: true } : {}),
        ...(typeof j.runId === "string" ? { runId: j.runId } : {}),
        ...(typeof j.generation === "number"
          ? { generation: j.generation }
          : {}),
        ...(typeof j.presentationToken === "string"
          ? { presentationToken: j.presentationToken }
          : {}),
      };
    if (j.t === "error") {
      return {
        t: "error",
        message: typeof j.message === "string" ? j.message : "backend error",
      };
    }
  } catch {
    // 半截/非 JSON 行：忽略
  }
  return null;
}

/**
 * 跑一个对话回合：逐条 yield SSE 事件，done/error 后结束。
 * fetch 失败/HTTP 非 2xx → throw ServiceError("llm", …)；
 * signal abort → 静默结束（不 throw）。
 */
export async function* chat(
  text: string,
  signal?: AbortSignal,
  presentation: PresentationSnapshot | null = null,
  opening = false,
  messageId: string = crypto.randomUUID(),
  images: string[] = [],
  screenGeneration?: number | { game: number },
): AsyncGenerator<ChatEvent> {
  let res: Response;
  try {
    const base = { messageId, presentation, ...meetingIdentity(),
      ...(presentation && !opening ? {stageActivity: true} : {}),
    };
    let target;
    let input;
    if (screenGeneration !== undefined) {
      const game = typeof screenGeneration === "object";
      target = command(
        game ? "conversation.gameDecision" : "conversation.screenReaction",
      );
      input = {
        ...base,
        generation: game ? screenGeneration.game : screenGeneration,
      };
    } else {
      target = command(opening ? "onboarding.opening" : "conversation.send");
      input = { ...base, text, images, firstMeeting: firstMeetingPending() };
    }
    res = await runtimeFetch(target, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: signal ?? null,
    });
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) return;
    throw new ServiceError("llm", "unreachable");
  }
  if (!res.ok) {
    let detail: string | undefined;
    try {
      const body = await res.json();
      if (typeof body.detail === "string" && body.detail.startsWith("vision."))
        detail = body.detail;
    } catch {
      /* No provider body is shown. */
    }
    throw new ServiceError("llm", "http", res.status, detail);
  }
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const lines: string[] = [];
  const handleLine = (line: string): ChatEvent | null => {
    const t = line.trim();
    if (!t.startsWith("data:")) return null;
    return parseEvent(t.slice(5).trim());
  };

  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      buf += decoder.decode(r.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      while (lines.length) {
        const ev = handleLine(lines.shift()!);
        if (!ev) continue;
        yield ev;
      }
    }
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) return;
    throw e;
  } finally {
    // A consumer may return or throw between yields without aborting its turn.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  // 流尾残余半行补一刀
  if (buf.trim()) {
    const ev = handleLine(buf);
    if (ev) yield ev;
  }
}
