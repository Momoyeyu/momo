import {useEffect} from 'react';
import {readMinecraftStatus} from '../../services/minecraftClient';
import {meetingIdentity, meetingSnapshot} from '../../services/meetingClient';

/** Schedule an existing game decision. The backend owns the body and its heartbeat. */
export function useMinecraftDecisions(active: boolean, sendDecision: (generation: number) => void) {
 useEffect(() => {
  if (!active) return;
  let disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
   try {
    const owner = meetingIdentity();
    if (owner && !meetingSnapshot().attention.focus) {
     const game = await readMinecraftStatus();
     if (!disposed && game.active && game.autonomous && !game.paused && game.decisionNeeded &&
         meetingIdentity()?.leaseId === owner.leaseId && !meetingSnapshot().attention.focus) {
      sendDecision(game.generation);
     }
    }
   } catch { /* A failed read never starts an action. */ }
   if (!disposed) timer = setTimeout(() => void poll(), 2000);
  };
  void poll();
  return () => {disposed = true; clearTimeout(timer);};
 }, [active, sendDecision]);
}
