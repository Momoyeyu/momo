import type { meetingIdentity } from "../services/meetingClient";

type Owner = NonNullable<ReturnType<typeof meetingIdentity>>;

function matches(a: Owner | undefined, b: Owner | undefined) {
  return !!a && !!b && a.clientId === b.clientId && a.leaseId === b.leaseId;
}

/** Own the editor for the last confirmed meeting, independently of page visibility. */
export class DraftOwnership {
  private owner?: Owner;
  private pending?: symbol;

  constructor(private readonly read: typeof meetingIdentity) {}

  changed() {
    const next = this.read();
    // A failed heartbeat is not evidence that the player has changed.
    if (!next || matches(this.owner, next)) return false;
    const replacing = !!this.owner;
    this.owner = next;
    this.retire();
    return replacing;
  }

  canSend(rendered: Owner | undefined) {
    return matches(this.owner, rendered) && matches(rendered, this.read());
  }

  retire() {
    this.pending = undefined;
  }

  /** Explicitly leaving ends the editor even if the lease later reappears. */
  clear() {
    const hadOwner = !!this.owner;
    this.owner = undefined;
    this.retire();
    return hadOwner;
  }

  receipt(deliver: (accepted: boolean) => void) {
    const ticket = Symbol();
    this.pending = ticket;
    return (accepted: boolean) => {
      if (this.pending !== ticket) return;
      this.retire();
      // A receipt can arrive after publication but before React renders the
      // new owner. A brief disconnection still belongs to the same editor.
      const now = this.read();
      if (this.owner && (!now || matches(this.owner, now))) deliver(accepted);
    };
  }
}
