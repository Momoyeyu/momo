import type {StoredMessage} from '../../lib/types';

export interface MeetingHistoryProjection {
  read(signal: AbortSignal): Promise<{messages: StoredMessage[]}>;
  currentLease(): string | undefined;
  isIdle(): boolean;
  present(messages: StoredMessage[]): void;
}

/** A slower history read cannot cross leases or replace an in-flight reply. */
export async function synchronizeMeetingHistory(
  lease: string, signal: AbortSignal, projection: MeetingHistoryProjection,
): Promise<boolean> {
  const page = await projection.read(signal);
  if (signal.aborted || projection.currentLease() !== lease) return false;
  if (projection.isIdle()) projection.present(page.messages);
  return true;
}
