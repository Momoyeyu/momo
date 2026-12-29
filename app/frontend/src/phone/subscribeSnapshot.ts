import type {PhoneVersion} from "../../../contracts/phone";
import {phoneSnapshot, type PhoneSnapshot} from "../services/phoneClient";
import {subscribePhoneChanges} from "../services/phoneEvents";

interface View {
  app?: string;
  peer?: string;
  open: boolean;
  update: (next: PhoneSnapshot) => void;
  unavailable: () => void;
  invalidate?: () => void;
}

function covers(snapshot: PhoneVersion | undefined, event: PhoneVersion) {
  return snapshot && snapshot.streamId === event.streamId && snapshot.revision >= event.revision;
}

/** One outstanding read per view. Changes during that read request at most one follow-up. */
export function subscribeSnapshot(view: View) {
  let active = true;
  let open = view.open;
  let hiddenDraft: PhoneVersion | undefined;
  let request: AbortController | undefined;
  let required: PhoneVersion | undefined;
  let displayed: PhoneVersion | undefined;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule(delay = 16) {
    if (request || timer) return;
    timer = setTimeout(() => void read(), delay);
  }

  async function read() {
    clearTimeout(timer);
    timer = undefined;
    const started = required;
    request = new AbortController();
    const timeout = setTimeout(() => request?.abort(), 8000);
    try {
      const next = await phoneSnapshot(view.peer, undefined, request.signal, view.app);
      if (!active) return;
      if (required && !covers(next, required)) {
        // The next event can arrive while the server is still building this snapshot.
        // Back off only when a read started after the event and is still behind.
        if (started === required) failures++;
        return;
      }
      if (hiddenDraft && covers(next, hiddenDraft)) hiddenDraft = undefined;
      required = undefined;
      displayed = next;
      failures = 0;
      view.update(next);
    } catch {
      if (!active) return;
      failures++;
      view.unavailable();
    } finally {
      clearTimeout(timeout);
      request = undefined;
      if (active && (required || failures)) schedule(failures ? Math.min(8000, 250 * 2 ** failures) : 16);
    }
  }

  const unsubscribe = subscribePhoneChanges(change => {
    if (change.kind === "attention" || covers(displayed, change)) return;
    // Block old pages immediately, including a page already being fetched.
    if (change.kind === "account" || change.kind === "reset") view.invalidate?.();
    hiddenDraft = undefined;
    if (change.kind === "typing" && (!open || !view.peer)) {
      if (view.peer) hiddenDraft = change;
      return;
    }
    required = change;
    schedule();
  });
  void read();
  return {
    refresh: () => schedule(),
    setOpen(value: boolean) {
      open = value;
      if (open && hiddenDraft) {
        required = hiddenDraft;
        hiddenDraft = undefined;
        schedule();
      }
    },
    dispose() {
      active = false;
      unsubscribe();
      clearTimeout(timer);
      request?.abort();
    },
  };
}
