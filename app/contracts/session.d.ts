/** Internal attention protocol. No message content, credentials or renderer-provided priority. */
export type TurnOrigin = "meeting" | "qq" | "virtual";
export type SessionRequest =
  | { type: "session.open"; session: string }
  | {
      type: "session.enqueue";
      session: string;
      run: string;
      source: TurnOrigin;
    }
  | { type: "session.release"; session: string; run: string; ticket: number }
  | {
      type: "session.activate";
      session: string;
      lease: string;
      restore: boolean;
      clock: string;
    }
  | { type: "session.clock"; session: string; lease: string; consume: boolean };

export interface QueueSnapshot {
  head: number | null;
  size: number;
}
