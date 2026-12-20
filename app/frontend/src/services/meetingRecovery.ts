/** Only the meeting heartbeat and the initial read have this policy. Never
 * retry a chat, an entry, a presentation receipt, or a tool operation here. */
export const retryDelay = [250, 750];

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
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}
