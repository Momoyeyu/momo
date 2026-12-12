import {ServiceError} from "../lib/errors";
import {beginChatSettings, getAvatarId} from "../lib/store";
import type {ImageRef} from "../lib/types";
import type {PresentationSnapshot} from "../live2d/performanceTypes";
import {chat, type ChatEvent} from "../services/chatClient";

export interface TurnRequest {
  id: string;
  abort: AbortController;
  userText: string;
  opening: boolean;
  images: ImageRef[];
  screenGeneration?: number | {game: number};
  presentation: PresentationSnapshot | null;
  interruptionDone?: Promise<void>;
}

type Output = Extract<ChatEvent, {t: "sentence" | "done"}>;

interface StreamEvents {
  output(event: Output): void;
  avatarChanged(): void;
}

/** Committed settings still apply when a local interrupt overtakes the final stream frame. */
export async function consumeTurn(turn: TurnRequest, events: StreamEvents) {
  const {abort: {signal}, userText, opening, images, id, presentation, screenGeneration} = turn;
  const settings = !opening && screenGeneration === undefined ? await beginChatSettings() : undefined;
  let requested = false;
  let done = false;
  async function updateSettings(change: () => Promise<unknown>) {
    const before = getAvatarId();
    await change();
    if (before !== getAvatarId()) events.avatarChanged();
  }
  try {
    if (signal.aborted) return;
    requested = true;
    const input = chat(userText, signal, presentation, opening, id, images.map(image => image.id), screenGeneration);
    for await (const event of input) {
      if (event.t === "settings_changed") {
        if (settings) await updateSettings(() => settings.apply(event));
        continue;
      }
      if (signal.aborted) return;
      if (event.t === "error") throw new ServiceError("llm", "http", 0, event.message);
      if (event.t === "done") done = true;
      events.output(event);
    }
  } finally {
    if (settings) {
      try {
        if (requested && (!done || signal.aborted)) {
          await turn.interruptionDone?.catch(() => {});
          await updateSettings(() => settings.reconcile());
        }
      } finally {
        settings.close();
      }
    }
  }
}
