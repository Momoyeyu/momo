import assert from "node:assert/strict";
import { test } from "node:test";
import { createPetRecovery } from "../main/pet-recovery.ts";

test("only loss of a pet renderer reaps its old backend before reopening", async () => {
  const events: string[] = [];
  let pet = false;
  let release!: () => void;
  const recovery = createPetRecovery({
    active: () => true,
    isPet: () => pet,
    stop: async () => {
      events.push("stop");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    reopen: async () => {
      events.push("reopen");
    },
  });
  await recovery("crashed");
  pet = true;
  await recovery("clean-exit");
  assert.deepEqual(events, []);
  const crash = recovery("killed");
  assert.equal(crash, recovery("crashed"));
  assert.deepEqual(events, ["stop"]);
  release();
  await crash;
  assert.deepEqual(events, ["stop", "reopen"]);
});

test("quit during cleanup and an unconfirmed stop do not reopen the application", async () => {
  for (const stopFails of [false, true]) {
    let active = true;
    const recovery = createPetRecovery({
      active: () => active,
      isPet: () => true,
      stop: async () => {
        if (stopFails) throw Error("owned backend could not stop");
        active = false;
      },
      reopen: async () => {
        assert.fail("Must not restart");
      },
    });
    if (stopFails) await assert.rejects(recovery("oom"), /could not stop/);
    else await recovery("crashed");
  }
});
