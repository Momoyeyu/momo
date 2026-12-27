import type {components} from "../api/schema";
import {t, tFor} from "../i18n";
import {referenceReplaced, subscribeReferenceChanged, voiceKey, voiceSource} from "../lib/asr";
import {flushSettingsRevision, getAvatarId, getSettings, refreshSettings, subscribe} from "../lib/store";
import {voiceChoice} from "../lib/voices";
import {SPEAKER_NAME} from "../lib/settingsSchema";
import { command } from "../../../contracts/commands";
import { runtimeFetch } from "./runtime";
// The service handles both voice engines. The client uses the returned PCM sample rate.
import { ServiceError } from "../lib/errors";

export class SpeechError extends ServiceError {
  constructor(public readonly key: string, status: number) {
    super("tts", "http", status, t(key));
  }
}

export type SpeechIntent = components["schemas"]["SpeechIntent"];
type SpeechRequest = components["schemas"]["SpeechIn"];

// Only the local bridge sees the revision and the public selection. Never send
// credentials, a private file name or a reference transcript as preconditions.
function expectedVoice(): components["schemas"]["ExpectedVoice"] {
  const {tts} = getSettings();
  const engine = tts.engine ?? "gpt-sovits";
  const choice = voiceChoice(tts);
  if (choice === "custom") return {engine, choice, referenceVersion: tts.referenceVersion};
  const preset = voiceSource(tts);
  if (!preset) throw new SpeechError("speech.reference_missing", 409);
  return {engine, choice, preset, portrait: choice === "follow" ? getAvatarId() : undefined};
}

async function committedRevision(): Promise<number | null> {
  try {
    return await flushSettingsRevision();
  } catch {
    throw new SpeechError("speech.cancelled", 409);
  }
}

// A change followed by undo still cancels a request already in preparation.
function watchSelection() {
  const selected = voiceKey(getSettings().tts);
  const controller = new AbortController();
  const check = () => {
    if (selected !== voiceKey(getSettings().tts)) controller.abort();
  };
  const unsubscribe = subscribe(check);
  const release = subscribeReferenceChanged(check);
  return {signal: controller.signal, close() { unsubscribe(); release(); }};
}

function revisionHeaders(revision: number | null): Record<string, string> {
  return revision === null ? {} : {"if-match": '"' + revision + '"'};
}

/** The script, subtitle and ledger remain byte-for-byte unchanged. */
function speechRequest(input: string, lang: string, intent?: SpeechIntent): SpeechRequest {
  const body: SpeechRequest = {input, lang, intent};
  const reading = lang === "zh" || lang === "ja" || lang === "en" ? tFor(lang, "speech.speakerReading") : "";
  if (reading && reading !== SPEAKER_NAME && input.toLowerCase().includes(SPEAKER_NAME.toLowerCase())) {
    body.pronunciations = {[SPEAKER_NAME]: reading};
  }
  return body;
}

interface SpeakOptions {
  /** 合成语言 = 对话语言（调用方用 resolveChatLang(cfg.general) 解析）。 */
  lang: string;
  intent?: SpeechIntent;
  signal?: AbortSignal;
  /** 收到采样率（每个响应一次，早于任何 onChunk）。 */
  onSampleRate?: (sampleRate: number) => void;
  /** 每个到达的 PCM 块。 */
  onChunk: (pcm: Uint8Array) => void;
}

/** 缺省采样率：后端没给头时兜底（老版本后端 / 直连 OpenAI 兼容端点）。 */
const DEFAULT_SR = 24000;

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: string }).name === "AbortError"
  );
}

/**
 * 合成一段文本并把流式 PCM 块回调出去。
 * 正文、语言和演出元数据分开，服务端独立处理发音。
 * HTTP 错误 → throw ServiceError（带 status 与 detail）。
 * signal abort → 静默结束（不 throw）。
 */
export async function streamSpeech(
  text: string,
  opts: SpeakOptions,
): Promise<void> {
  if (opts.signal?.aborted) return;
  const owner = watchSelection();
  const signal = opts.signal ? AbortSignal.any([owner.signal, opts.signal]) : owner.signal;
  try {
    const revision = await committedRevision();
    if (signal.aborted) return;
    const body = speechRequest(text, opts.lang, opts.intent);
    if (revision !== null) body.expectedVoice = expectedVoice();
    await readSpeech(body, revision, {...opts, signal});
  } finally {
    owner.close();
  }
}

async function readSpeech(body: SpeechRequest, revision: number | null, opts: SpeakOptions & {signal: AbortSignal}) {
  const budget = AbortSignal.timeout(120_000);
  const signal = AbortSignal.any([opts.signal, budget]);
  let res: Response;
  try {
    res = await runtimeFetch(command("speech.synthesize"), {
      headers: { "Content-Type": "application/json", ...revisionHeaders(revision) },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (isAbort(err, opts.signal)) return;
    budget.throwIfAborted();
    throw new ServiceError("tts", "unreachable");
  }

  if (opts.signal.aborted) {
    void res.body?.cancel().catch(() => {});
    return;
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string } | null;
      if (body?.detail) detail = body.detail;
    } catch {
      // 非 JSON 错误体：用 statusText
    }
    if (/^speech\.[a-z_]+$/.test(detail) && t(detail) !== detail) throw new SpeechError(detail, res.status);
    throw new ServiceError(
      "tts",
      "http",
      res.status,
      detail || res.statusText || undefined,
    );
  }

  // A punctuation-only caption has no audio device or replay clip to prepare.
  if (res.status === 204) return;
  const sr = Number(res.headers.get("x-sample-rate"));
  const reader = res.body?.getReader();
  // chunk 边界任意：s16le 需偶数字节对齐，留 1 字节残余与下一块拼接。
  let leftover: Uint8Array | null = null;
  try {
    opts.onSampleRate?.(Number.isFinite(sr) && sr > 0 ? sr : DEFAULT_SR);
    if (!reader) return;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || opts.signal.aborted) break;
      if (!value || value.byteLength === 0) continue;
      let buf = value;
      if (leftover) {
        const merged = new Uint8Array(leftover.length + buf.length);
        merged.set(leftover);
        merged.set(buf, leftover.length);
        buf = merged;
        leftover = null;
      }
      const even = buf.byteLength - (buf.byteLength % 2);
      if (even < buf.byteLength) leftover = buf.subarray(even);
      if (even > 0) opts.onChunk(buf.subarray(0, even));
    }
  } catch (err) {
    if (isAbort(err, opts.signal)) return;
    budget.throwIfAborted();
    throw err;
  } finally {
    // A playback callback can fail before the PCM producer sends its final frame.
    void reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
  // 流尾单字节残余按协议丢弃。
}

/** 上传参考音频（重复上传覆盖旧文件）。返回落盘后的文件名与大小。 */
export async function uploadRefAudio(
  file: File,
): Promise<{ name: string; size: number; referenceVersion?: string }> {
  const owner = watchSelection();
  let revision: number | null;
  try {
    revision = await committedRevision();
    if (owner.signal.aborted) throw new SpeechError("speech.cancelled", 409);
  } finally {
    owner.close();
  }
  const form = new FormData();
  form.append("file", file, file.name);
  let res: Response;
  try {
    res = await runtimeFetch(command("speech.reference"), { body: form, headers: revisionHeaders(revision) });
  } catch {
    throw new ServiceError("tts", "unreachable");
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string } | null;
      if (body?.detail) detail = body.detail;
    } catch {
      // 非 JSON 错误体
    }
    throw new ServiceError("tts", "http", res.status, detail || undefined);
  }
  const saved = (await res.json()) as { name: string; size: number; referenceVersion?: string };
  // The backend committed the file and its metadata together. A late HTTP
  // response must not overwrite a more recent selection, upload or restore.
  referenceReplaced();
  if (!await refreshSettings()) throw new SpeechError("speech.cancelled", 409);
  return saved;
}
