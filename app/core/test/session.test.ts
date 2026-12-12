import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../session/index.ts";

function session() {
  const manager = new SessionManager();
  const issue = (key: string, args: object = {}) =>
    manager.handle("session." + key, { session: "a", ...args });
  issue("open");
  return issue;
}

test("one FIFO for player input and phone follow-ups, cancellation is scoped to one ticket", () => {
  const issue = session();
  assert.deepEqual(issue("enqueue", { run: "a", source: "qq" }), {
    head: 1,
    size: 1,
    ticket: 1,
  });
  assert.deepEqual(issue("enqueue", { run: "b", source: "meeting" }), {
    head: 1,
    size: 2,
    ticket: 2,
  });
  assert.deepEqual(issue("enqueue", { run: "c", source: "virtual" }), {
    head: 1,
    size: 3,
    ticket: 3,
  });
  assert.deepEqual(issue("release", { run: "b", ticket: 2 }), {
    head: 1,
    size: 2,
  });
  assert.deepEqual(issue("release", { run: "a", ticket: 1 }), {
    head: 3,
    size: 1,
  });
  assert.deepEqual(issue("enqueue", { run: "a", source: "meeting" }), {
    head: 3,
    size: 2,
    ticket: 4,
  });
  assert.throws(() => issue("release", { run: "a", ticket: 1 }));
  assert.deepEqual(issue("release", { run: "c", ticket: 3 }), {
    head: 4,
    size: 1,
  });
  assert.deepEqual(issue("release", { run: "a", ticket: 4 }), {
    head: null,
    size: 0,
  });
});
test("admission is bounded and stale process identities cannot affect a restored session", () => {
  const issue = session();
  for (let i = 0; i < 32; i++)
    issue("enqueue", { run: String(i), source: "meeting" });
  assert.deepEqual(issue("enqueue", { run: "overflow", source: "qq" }), {
    rejected: "full",
  });
  assert.throws(() => issue("enqueue", { run: "other", source: "anonymous" }));
  assert.deepEqual(issue("open", { session: "b" }), { head: null, size: 0 });
  assert.throws(() => issue("release", { run: "0", ticket: 1 }));
});
test("opening clock is consumed once, retained across rebinds and reset on a new Boot", () => {
  const issue = session();
  const clock = (lease: string, consume = false) =>
    issue("clock", { lease, consume });
  const activate = (lease: string, restore = false) =>
    issue("activate", { lease, clock: lease, restore });
  activate("one");
  assert.deepEqual(clock("one"), { clock: "one" });
  activate("two", true);
  assert.throws(() => clock("one", true));
  assert.deepEqual(clock("two", true), { clock: "one" });
  activate("three", true);
  assert.deepEqual(clock("three"), { clock: null });
  activate("four");
  assert.deepEqual(clock("four"), { clock: "four" });
});
