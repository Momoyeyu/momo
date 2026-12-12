import type {
  QueueSnapshot,
  SessionRequest,
  TurnOrigin,
} from "../../contracts/session";

interface Ticket {
  run: string;
  source: TurnOrigin;
}

function id(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 256)
    throw Error("Invalid session identifier");
  return value;
}

/** The head remains reserved through generation. Presentation is a separate
 * capability: the next turn waits for its receipt before starting inference.
 * Late cancellation must never release a newer reservation with the same run id. */
export class SessionManager {
  private session?: string;
  private sequence = 0;
  private readonly agenda = new Map<number, Ticket>();
  private lease?: string;
  private opening?: string;

  private snapshot(): QueueSnapshot {
    return {
      head: this.agenda.keys().next().value ?? null,
      size: this.agenda.size,
    };
  }

  handle(method: string, payload: unknown) {
    if (!payload || typeof payload !== "object")
      throw Error("Missing session parameters");
    const command = { ...payload, type: method } as SessionRequest;
    const session = id(command.session);
    if (command.type === "session.open") {
      if (this.session !== session) {
        this.session = session;
        this.agenda.clear();
        this.lease = this.opening = undefined;
      }
      return this.snapshot();
    }
    if (session !== this.session) throw Error("Expired application session");
    switch (command.type) {
      case "session.enqueue": {
        const run = id(command.run);
        if (!["meeting", "qq", "virtual"].includes(command.source))
          throw Error("Unsupported message source");
        if (this.agenda.size >= 32) return { rejected: "full" } as const;
        for (const ticket of this.agenda.values())
          if (ticket.run === run) return { rejected: "duplicate" } as const;
        const ticket = ++this.sequence;
        this.agenda.set(ticket, { run, source: command.source });
        return { ...this.snapshot(), ticket };
      }
      case "session.release":
        if (this.agenda.get(command.ticket)?.run !== id(command.run))
          throw Error("Stale run ticket");
        this.agenda.delete(command.ticket);
        return this.snapshot();
      case "session.activate": {
        const lease = id(command.lease);
        if (
          typeof command.restore !== "boolean" ||
          typeof command.clock !== "string" ||
          command.clock.length > 1024
        )
          throw Error("Invalid activation");
        // Navigation and renderer recovery keep the original, possibly consumed, clock.
        if (!command.restore) this.opening = command.clock;
        this.lease = lease;
        return {};
      }
      case "session.clock": {
        if (
          id(command.lease) !== this.lease ||
          typeof command.consume !== "boolean"
        )
          throw Error("Expired lease");
        const clock = this.opening ?? null;
        if (command.consume) this.opening = undefined;
        return { clock };
      }
      default:
        throw Error("Unknown session operation");
    }
  }
}
