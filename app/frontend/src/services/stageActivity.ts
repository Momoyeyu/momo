/** The stage understands a small, closed vocabulary. Never copy tool payloads
 * (including names, arguments and returned text) into a component or log. */
export const activityKinds = [
  "recall",
  "note",
  "clock",
  "sight",
  "tune",
  "tools",
  "letter",
  "play",
] as const;
export const phases = [
  "started",
  "checked",
  "empty",
  "changed",
  "returned",
  "pending",
  "unconfirmed",
  "failed",
] as const;
export const flags = ["journal", "tune", "sight", "tools", "play"] as const;
export type Flag = (typeof flags)[number];
export type ActivityKind = (typeof activityKinds)[number];
export type Activity = {
  t: "tool_activity";
  kind: ActivityKind;
  phase: (typeof phases)[number];
};

export function readActivity(row: Record<string, unknown>): Activity | null {
  const kind = activityKinds.find((value) => row.kind === value);
  // The previous preview sent "found" for every nonempty result set.
  const wirePhase =
    kind === "recall" && (row.phase === "found" || row.phase === "returned")
      ? "checked"
      : row.phase;
  const phase = phases.find((value) => wirePhase === value);
  if (phase === "checked" && kind !== "recall") return null;
  if (phase === "changed" && kind !== "tune") return null;
  return kind && phase ? { t: "tool_activity", kind, phase } : null;
}

export function readMarks(value: unknown): readonly Flag[] {
  if (!Array.isArray(value)) return [];
  const subset: unknown[] = value.slice(0, flags.length);
  return flags.filter((mark) => subset.includes(mark));
}

type Stage = {
  marks: readonly Flag[];
  fresh: readonly Flag[];
  activity: Activity | null;
};

const empty: Stage = { marks: [], fresh: [], activity: null };
const subscribers = new Set<() => void>();
let current = empty;
let lease: string | undefined;
let run: string | undefined;
let visible = false;
let timer: ReturnType<typeof setTimeout> | undefined;

export function stageSnapshot() {
  return current;
}
export function subscribeStage(notify: () => void) {
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
  };
}

function publish(next: Stage) {
  clearTimeout(timer);
  timer = undefined;
  current = next;
  for (const notify of subscribers) notify();
}

function clearTransient() {
  if (current.activity || current.fresh.length)
    publish({ ...current, activity: null, fresh: [] });
}

export function resetStage(owner?: string, marks?: unknown) {
  lease = owner;
  run = undefined;
  visible = false;
  publish(owner ? { ...empty, marks: readMarks(marks) } : empty);
}

export function beginActivity(id: string, owner?: string) {
  if (!owner || owner !== lease) return;
  run = id;
  visible = true;
  clearTransient();
}

export function showActivity(id: string, event: Activity) {
  if (id !== run) return;
  // The Pi broker serializes tool dispatch. A result without its visible start
  // belongs to a hidden, interrupted or replaced operation.
  if (
    event.phase !== "started" &&
    (current.activity?.kind !== event.kind ||
      current.activity.phase !== "started")
  )
    return;
  visible = true;
  publish({ ...current, activity: event });
  if (event.phase !== "started") timer = setTimeout(clearTransient, 1350);
}

export function endActivity(id: string, interrupted = false) {
  if (id !== run) return;
  run = undefined;
  visible = false;
  if (interrupted || current.activity?.phase === "started") clearTransient();
}

export function hideActivity() {
  visible = false;
  clearTransient();
}

/** Only the server's completed presentation may award a new paper mark.
 * Ignore old owners and repeated completions, including responses after Home. */
export function markReceipt(owner: string) {
  const expected = run;
  return (marks: unknown) => {
    if (lease !== owner || !expected || run !== expected) return;
    const fresh = readMarks(marks).filter(
      (kind) => !current.marks.includes(kind),
    );
    if (!fresh.length) return;
    const earned = flags.filter(
      (kind) => current.marks.includes(kind) || fresh.includes(kind),
    );
    // A full receipt can arrive while viewing settings. Keep the ink in the
    // notebook without starting a late animation when the player returns.
    if (!visible) return publish({ ...empty, marks: earned });
    publish({ marks: earned, fresh, activity: null });
    timer = setTimeout(clearTransient, 2850);
  };
}
