import type {ChatMessage, StoredMessage} from "../lib/types";
import {lastLocalAssistant, storedMessage} from "./transcript";
import {visiblePrefix, type Subtitles} from "./subtitles";

interface HistoryEvents {
  onUserMessage(message: ChatMessage): void;
  onSentence(message: ChatMessage): void;
}

export interface DisplayedTurn extends Subtitles {
  userMessage: ChatMessage | null;
  publishedThrough: number;
}

/** Mutable visible prefixes are kept separate from complete model output. */
export class DisplayHistory {
  readonly messages: ChatMessage[] = [];
  private readonly ids = new Set<string>();

  constructor(private readonly events: HistoryEvents) {}

  restore(messages: readonly StoredMessage[]) {
    this.messages.length = 0;
    this.ids.clear();
    for (const message of messages) {
      if (message.role === "user" || message.role === "assistant") this.append(storedMessage(message));
    }
    return lastLocalAssistant(this.messages)?.text ?? "";
  }

  private append(message: ChatMessage) {
    if (this.ids.has(message.id)) return false;
    this.ids.add(message.id);
    this.messages.push(message);
    return true;
  }

  publish(turn: DisplayedTurn) {
    const {disp, sentences} = turn;
    // In steady state only one row changes. During an interrupt the cursor
    // may already have moved beyond the last published sentence.
    for (let index = Math.max(0, turn.publishedThrough); index <= disp.idx && index < sentences.length; index++) {
      const item = sentences[index];
      const message = item.message;
      if (!message) continue;
      const text = index < disp.idx ? item.text : visiblePrefix(item, disp.reveal);
      if (!text || message.text === text) continue;
      if (turn.publishedThrough < 0 && turn.userMessage) {
        turn.userMessage.runId = turn.runId ?? turn.id;
        turn.userMessage.source = "meeting";
        if (this.append(turn.userMessage)) this.events.onUserMessage(turn.userMessage);
      }
      if (!message.text) this.append(message);
      message.text = text;
      turn.publishedThrough = index;
      this.events.onSentence(message);
    }
  }

  discardUnanswered(message: ChatMessage | null) {
    if (!message || !this.ids.has(message.id)) return;
    const index = this.messages.indexOf(message);
    if (index < 0) return;
    this.messages.splice(index, 1);
    this.ids.delete(message.id);
  }
}
