import { useEffect } from "react";
import type { MinecraftDecisionWake } from "../../../../contracts/runtime";
import { meetingIdentity, meetingSnapshot, subscribeMeeting } from "../../services/meetingClient";
import {
  minecraftSnapshot,
  readMinecraftStatus,
  subscribeMinecraftDecisions,
} from "../../services/minecraftClient";

const FALLBACK_MS = 2000;
type Owner = NonNullable<ReturnType<typeof meetingIdentity>>;

function stillOwner(owner: Owner) {
  const current = meetingIdentity();
  return current?.leaseId === owner.leaseId && current.clientId === owner.clientId;
}

/** The backend gates the claim. A notification can only request a fresh status read. */
export function watchMinecraftDecisions(sendDecision: (generation: number) => void) {
  let disposed = false,
    waitingForIdle = false,
    force = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: { owner: Owner; controller: AbortController } | undefined;
  let wake: { event: MinecraftDecisionWake; owner: Owner } | undefined;
  let attempted: MinecraftDecisionWake | undefined;

  function schedule(delay: number) {
    clearTimeout(timer);
    if (!disposed && !reading) timer = setTimeout(() => void poll(), delay);
  }

  async function poll() {
    if (disposed || reading) return;
    const expected = wake;
    let delay = FALLBACK_MS;
    try {
      const owner = meetingIdentity();
      const attention = meetingSnapshot().attention;
      if (!owner || (expected && !stillOwner(expected.owner)) || attention.focus) {
        wake = undefined;
        return;
      }
      if (attention.busy && expected) {
        waitingForIdle = true;
        return;
      }
      waitingForIdle = false;
      const controller = new AbortController();
      reading = { owner, controller };
      const game = await readMinecraftStatus(force || !!expected, controller.signal);
      if (disposed || controller.signal.aborted) return;
      force = false;
      if (expected !== wake || game !== minecraftSnapshot() || !stillOwner(owner)) return;
      if (
        expected &&
        (game.generation !== expected.event.generation ||
          (game.wakeRevision !== undefined && game.wakeRevision < expected.event.revision))
      ) {
        wake = undefined;
        return;
      }
      wake = undefined;
      const current = meetingSnapshot().attention;
      if (game.mode === "window" || !game.active || !game.autonomous || game.paused || !game.decisionNeeded || current.focus) return;
      if (current.busy) {
        waitingForIdle = true;
        wake = expected;
        return;
      }
      // Respect the server's minimum decision interval without waiting another full poll.
      if (game.decisionDelayMs && game.decisionDelayMs > 0) {
        force = true;
        wake = expected;
        delay = Math.min(FALLBACK_MS, Math.max(16, game.decisionDelayMs));
        return;
      }
      sendDecision(game.generation);
      if (game.wakeRevision !== undefined) {
        attempted = { generation: game.generation, revision: game.wakeRevision };
      }
    } catch {
      // A timeout evicts only its own read. The fallback can share a newer
      // panel request. A changed owner or pending hint still forces a fresh read.
      force = reading?.controller.signal.aborted === true;
    } finally {
      reading = undefined;
      schedule(wake && wake !== expected ? 0 : delay);
    }
  }

  const unsubscribe = subscribeMinecraftDecisions((event) => {
    // A fallback status read can observe the receipt before its IPC notification.
    if (attempted?.generation === event.generation && attempted.revision >= event.revision) return;
    const owner = meetingIdentity();
    if (!disposed && owner && !meetingSnapshot().attention.focus) {
      wake = { event, owner };
      schedule(0);
    }
  });
  const unwatch = subscribeMeeting(() => {
    if (disposed) return;
    const { focus, busy } = meetingSnapshot().attention;
    if (reading && (focus || !stillOwner(reading.owner))) reading.controller.abort();
    if (focus || (wake && !stillOwner(wake.owner))) {
      wake = undefined;
      waitingForIdle = false;
      return;
    }
    if (waitingForIdle && !busy) {
      waitingForIdle = false;
      force = true;
      schedule(0);
    }
  });
  void poll();
  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    reading?.controller.abort();
    unsubscribe();
    unwatch();
  };
}

export function useMinecraftDecisions(active: boolean, sendDecision: (generation: number) => void) {
  useEffect(() => {
    if (active) return watchMinecraftDecisions(sendDecision);
  }, [active, sendDecision]);
}
