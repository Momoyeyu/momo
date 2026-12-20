import type { StoredMessage } from "../../lib/types";
import {
  retryDelay,
  transientMeetingError,
  waitForRecovery,
} from "../../services/meetingRecovery";

export interface MeetingHistoryProjection {
  read(signal: AbortSignal): Promise<{ messages: StoredMessage[] }>;
  currentLease(): string | undefined;
  isIdle(): boolean;
  present(messages: StoredMessage[]): void;
}

/** A slower history read cannot cross leases or replace an in-flight reply. */
export async function synchronizeMeetingHistory(
  lease: string,
  signal: AbortSignal,
  projection: MeetingHistoryProjection,
): Promise<boolean> {
  const current = () => !signal.aborted && projection.currentLease() === lease;
  for (let attempt = 0; current(); attempt++) {
    let page;
    try {
      page = await projection.read(signal);
    } catch (error) {
      if (!current()) return false;
      const delay = retryDelay[attempt];
      if (delay === undefined || !transientMeetingError(error)) throw error;
      await waitForRecovery(delay, signal);
      continue;
    }
    if (!current()) return false;
    if (projection.isIdle()) projection.present(page.messages);
    return true;
  }
  return false;
}
