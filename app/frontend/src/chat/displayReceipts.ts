import {acknowledgeDisplay} from "../services/chatClient";
import {acknowledgePresentation, type meetingIdentity} from "../services/meetingClient";
import {seenText, type Subtitles} from "./subtitles";

type Owner = ReturnType<typeof meetingIdentity>;
type Outcome = Parameters<typeof acknowledgePresentation>[3];

interface ReceiptSource extends Subtitles {
  generation: number | null;
  owner: Owner;
  presentationToken: string | null;
}

interface Prefix {
  runId: string;
  generation: number;
  owner: Owner;
  text: string;
}

/** Serialize acknowledgements, retaining only the newest cumulative prefix while one is in flight. */
export class DisplayReceipts {
  private latest?: Prefix;
  private sent?: Prefix;
  private sending = false;
  private retired = false;
  private lastUpdate = -Infinity;
  private flushed = Promise.resolve();
  private stops = Promise.resolve();
  private stoppedToken?: string;

  constructor(private readonly error: (reason: unknown) => void) {}

  /** An interrupt supersedes pending prefixes. A late 409 is expected. */
  retire() {
    this.retired = true;
    this.latest = undefined;
  }

  record(turn: ReceiptSource, force = false) {
    if (this.retired || !turn.runId || turn.generation == null) return this.flushed;
    const now = Date.now();
    if (!force && now - this.lastUpdate < 100) return this.flushed;
    this.lastUpdate = now;
    const text = seenText(turn);
    if (this.latest?.runId !== turn.runId || this.latest.generation !== turn.generation || this.latest.text !== text) {
      this.latest = {runId: turn.runId, generation: turn.generation, owner: turn.owner, text};
    }
    if (!this.sending && this.sent !== this.latest && (text || this.sent)) {
      this.flushed = this.flush();
    }
    return this.flushed;
  }

  private async flush() {
    this.sending = true;
    let retries = 0;
    try {
      while (this.latest && this.sent !== this.latest) {
        const receipt = this.latest;
        const {runId, generation, text, owner} = receipt;
        try {
          if (owner) await acknowledgeDisplay(runId, generation, text, owner);
          else await acknowledgeDisplay(runId, generation, text);
          this.sent = receipt;
          retries = 0;
        } catch (reason) {
          if (this.retired) return;
          if (retries++ === 0) {
            await new Promise(resolve => setTimeout(resolve, 100));
            continue;
          }
          this.error(reason);
          break;
        }
      }
    } finally {
      this.sending = false;
    }
  }

  get suspended() { return this.stoppedToken !== undefined; }

  /** An incoming sentence may replace the token while the previous stop is queued. */
  suspend(turn: ReceiptSource, failed: (reason:unknown) => void) {
    const {runId, presentationToken: token, generation, owner} = turn;
    if (this.retired || !runId || !token || generation == null || this.stoppedToken === token) return;
    this.stoppedToken = token;
    const text = seenText(turn);
    this.stops = this.stops
      .then(() => this.record(turn, true))
      .then(() => this.retired ? undefined : acknowledgePresentation(runId, token, generation, "stopped", text, owner))
      .catch(reason => {
        if (!this.retired && this.stoppedToken === token) {
          this.stoppedToken = undefined;
          failed(reason);
        }
      });
  }

  async present(turn: ReceiptSource, outcome: Outcome) {
    await this.stops;
    const {runId, presentationToken: token, generation, owner} = turn;
    if (this.retired || !runId || !token || generation == null) return;
    if (outcome === "stopped" && this.suspended) return;
    if (outcome === "resume" && !this.suspended) return;
    await acknowledgePresentation(runId, token, generation, outcome, seenText(turn), owner);
    if (outcome === "resume" && token === this.stoppedToken) this.stoppedToken = undefined;
  }
}
