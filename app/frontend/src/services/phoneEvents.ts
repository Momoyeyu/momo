import type {PhoneChange, PhoneVersion} from "../../../contracts/phone";

type Listener = (event: PhoneChange) => void;
const listeners = new Set<Listener>();
let disconnect: (() => void) | undefined;
let latest: PhoneVersion | undefined;

function isVersion(value: unknown): value is PhoneVersion {
  const cursor = value as Partial<PhoneVersion> | undefined;
  return typeof cursor?.streamId === "string" && !!cursor.streamId &&
    typeof cursor.revision === "number" && Number.isSafeInteger(cursor.revision) && cursor.revision >= 0;
}

function accept(event: PhoneChange) {
  if (!isVersion(event)) return;
  const previous = latest?.streamId === event.streamId ? latest.revision : undefined;
  if (previous !== undefined && event.revision <= previous) return;
  const contiguous = previous !== undefined && event.revision === previous + 1;
  latest = event;
  const change: PhoneChange = contiguous ? event : {...event, kind: "reset"};
  for (const listener of listeners) listener(change);
}

/** The existing lease heartbeat repairs a missed final event, even during a quiet conversation. */
export function observePhoneVersion(value: unknown) {
  if (isVersion(value)) accept({...value, kind: "reset"});
}

function connect(): () => void {
  if (window.momoDesktop?.onPhoneChanged) {
    let live = true;
    const unsubscribe = window.momoDesktop.onPhoneChanged(event => {
      if (live) accept(event);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }
  // Web uses same-origin SSE. Reconnection always starts with the server's latest cursor.
  const stream = new EventSource("/api/phone/events");
  stream.onmessage = ({data}) => {
    let change: PhoneChange;
    try {
      change = JSON.parse(data);
    } catch {
      // A malformed frame cannot advance the cursor. The next revision exposes the gap.
      return;
    }
    accept(change);
  };
  return () => {
    stream.onmessage = null;
    stream.close();
  };
}

/** One transport per document, shared by the phone surface and the attention indicator. */
export function subscribePhoneChanges(listener: Listener) {
  listeners.add(listener);
  disconnect ??= connect();
  return () => {
    if (!listeners.delete(listener)) return;
    if (listeners.size === 0) {
      disconnect?.();
      disconnect = undefined;
      latest = undefined;
    }
  };
}
