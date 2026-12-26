/** For reads, renewals and idempotent display or interrupt receipts only.
 * Never retry meeting entry, chat, control or tool execution here. */
export const retryDelay = [250, 750];

/** The server still owns this paused token. Only resume may wait for a
 * competing activity. Revoked or stale tokens have no recovery operation. */
export class PresentationBusy extends Error {}

export function transientMeetingError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof SyntaxError) return false;
  if (!("status" in error)) return true;
  const status = error.status;
  return (
    typeof status === "number" &&
    (status === 408 || status === 429 || (status >= 500 && status < 600))
  );
}

export function waitForRecovery(
  delay: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
}
