/** Reap the lost pet's meeting before a fresh renderer can request a runtime. */
export function createPetRecovery(actions: {
  active: () => boolean;
  isPet: () => boolean;
  stop: () => Promise<void>;
  reopen: () => Promise<void>;
}) {
  let pending: Promise<void> | undefined;
  return (reason: string) => {
    if (pending) return pending;
    if (reason === "clean-exit" || !actions.active() || !actions.isPet())
      return Promise.resolve();
    pending = (async () => {
      await actions.stop();
      if (actions.active()) await actions.reopen();
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
