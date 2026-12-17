import type {ChatMessage} from "../lib/types";
import type {PerformanceCue} from "../live2d/performanceTypes";
import type {SentenceIdentity} from "../services/chatClient";
import {charsPerSec} from "./pacing";

export const FRAME_MS = 40;

export interface Subtitle {
  recalledPin?: boolean;
  text: string;
  start: number;
  length: number;
  offsets?: number[];
  cues: PerformanceCue[];
  cueIdx: number;
  message: ChatMessage | null;
}

export interface DisplayState {
  idx: number;
  reveal: number;
  doneAt: number;
  pausedUntil: number;
  emitted: string;
}

export interface Subtitles {
  id: string;
  runId: string | null;
  text: string;
  sentences: Subtitle[];
  disp: DisplayState;
}

// Performance cues count code points. Most subtitles only contain BMP
// characters, so their offsets already match JavaScript's UTF-16 indices.
function characterOffsets(text: string) {
  if (!/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text)) return;
  const offsets = [0];
  for (const character of text) offsets.push(offsets[offsets.length - 1] + character.length);
  return offsets;
}

function visibleLength(item: Subtitle, reveal: number) {
  const index = Math.min(item.length, Math.floor(reveal));
  return item.offsets ? item.offsets[index] : index;
}

export function appendSubtitle(turn: Subtitles, text: string, cues: PerformanceCue[], identity: SentenceIdentity) {
  const offsets = characterOffsets(text);
  // Control-only units keep their place in the cue sequence but create no messages.
  const message: ChatMessage | null = text ? {
    id: identity.eventId || `${turn.id}-${turn.sentences.length}`,
    ...(identity.eventId ? {eventId: identity.eventId} : {}),
    ...(identity.seq == null ? {} : {seq: identity.seq}),
    runId: turn.runId ?? turn.id,
    source: "meeting",
    role: "assistant",
    text: "",
    at: new Date().toISOString(),
  } : null;
  turn.sentences.push({
    recalledPin: identity.recalledPin,
    text, cues, offsets, message, start: turn.text.length,
    length: offsets ? offsets.length - 1 : text.length,
    cueIdx: 0,
  });
  turn.text += text;
}

export function visiblePrefix(item: Subtitle, reveal: number) {
  return reveal >= item.length ? item.text : item.text.slice(0, visibleLength(item, reveal));
}

/** Interrupt, presentation and durable display ACKs all describe exactly the same prefix. */
export function seenText({sentences, disp, text}: Subtitles): string {
  const active = sentences[disp.idx];
  return active ? text.slice(0, active.start + visibleLength(active, disp.reveal)) : text;
}

export function revealFrame(
  state: DisplayState, item: Subtitle, speed: number, now: number, firstFrame: boolean,
) {
  if (state.reveal < item.length) {
    state.reveal = Math.min(item.length, state.reveal + charsPerSec(speed) * (FRAME_MS / 1000));
    if (firstFrame) state.reveal = Math.max(1, state.reveal);
  }
  if (state.reveal >= item.length && !state.doneAt) state.doneAt = Math.max(Number.EPSILON, now);
  const shown = visiblePrefix(item, state.reveal);
  if (shown === state.emitted) return;
  state.emitted = shown;
  return state.emitted;
}

export function advanceSubtitle(state: DisplayState, resumeAt: number) {
  state.idx++;
  state.reveal = state.doneAt = 0;
  state.pausedUntil = resumeAt;
  // Equal words can belong to distinct events.
  state.emitted = "";
}
