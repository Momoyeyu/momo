export type Bookmark = "saved" | "found";
type Display = (bookmark: Bookmark | null) => void;

/** Settings and chat do not share a mounted page. Keep only confirmed pins
 * awaiting a return to chat, never note contents or a second memory list. */
class MeetingBookmarks {
  private readonly pending = new Set<string>();
  private display?: Display;
  private revision = 0;

  watch(display: Display) {
    this.display = display;
    this.deliver();
    return () => {
      if (this.display === display) this.display = undefined;
    };
  }

  private deliver() {
    if (!this.display || !this.pending.size) return;
    this.pending.clear();
    this.display("saved");
  }

  saved(id: string) {
    this.pending.add(id);
    this.deliver();
  }

  removed(id: string) {
    this.pending.delete(id);
    this.revision++;
    this.display?.(null);
  }

  /** A subtitle can be waiting for its turn while the player unpins a note.
   * Without exposing IDs in the stream, discard any such stale receipt. */
  beginReply() {
    const revision = this.revision;
    this.display?.(null);
    return () => {
      if (revision === this.revision) this.display?.("found");
    };
  }
}

// Each in-flight request captures its own meeting's mailbox. Late receipts
// cannot follow the player through Home, Restore or a change of lease.
let current: MeetingBookmarks | undefined;
export const meetingBookmarks = () => current;

export function openBookmarks() {
  const session = current = new MeetingBookmarks();
  return () => {
    if (current === session) current = undefined;
  };
}
