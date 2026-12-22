import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  beginActivity,
  markReceipt,
  endActivity,
  hideActivity,
  readActivity,
  readMarks,
  resetStage,
  showActivity,
  stageSnapshot,
} from "./stageActivity";

const read = { t: "tool_activity", kind: "recall", phase: "started" } as const;
const checked = { ...read, phase: "checked" } as const;
beforeEach(() => {
  vi.useFakeTimers();
  resetStage("lease");
  beginActivity("run", "lease");
});
afterEach(() => {
  resetStage();
  vi.useRealTimers();
});

it("only recognizes the public vocabulary and strips extra fields", () => {
  expect(
    readActivity({
      ...checked,
      tool: "do-not-copy",
      args: { private: "hidden" },
    }),
  ).toEqual(checked);
  expect(readActivity({ ...read, phase: "found" })).toEqual(checked);
  expect(readActivity({ ...read, phase: "returned" })).toEqual(checked);
  expect(readActivity({ ...read, phase: "changed" })).toBeNull();
  expect(readActivity({ ...checked, kind: "play" })).toBeNull();
  expect(readActivity({ ...read, kind: "constructor" })).toBeNull();
  expect(readActivity({ ...read, phase: "arbitrary text" })).toBeNull();
  expect(readMarks(["invalid", "sight", "sight", "tune", {}])).toEqual([
    "tune",
    "sight",
  ]);
});
it("ignores an unsolicited result, stale run, interrupted turn and a previous meeting", () => {
  showActivity("run", checked);
  showActivity("stale", read);
  expect(stageSnapshot().activity).toBeNull();
  showActivity("run", read);
  endActivity("run", true);
  showActivity("run", checked);
  expect(stageSnapshot().activity).toBeNull();
  resetStage("other");
  markReceipt("lease")(["tune"]);
  expect(stageSnapshot().marks).toEqual([]);
});
it("earlier timers cannot close a new operation or resurrect a hidden result", () => {
  showActivity("run", read);
  showActivity("run", checked);
  expect(stageSnapshot().activity).toEqual(checked);
  vi.advanceTimersByTime(700);
  showActivity("run", { ...read, kind: "note" });
  vi.advanceTimersByTime(5000);
  expect(stageSnapshot().activity?.kind).toBe("note");
  hideActivity();
  showActivity("run", { ...read, kind: "note", phase: "pending" });
  expect(stageSnapshot().activity).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
it("only marks that were confirmed for the current owner arrive, once, with no earned count", () => {
  showActivity("run", { ...read, kind: "note" });
  showActivity("run", { ...read, kind: "note", phase: "pending" });
  expect(stageSnapshot().marks).toEqual([]);
  markReceipt("lease")(["journal", "unknown"]);
  expect(stageSnapshot().fresh).toEqual(["journal"]);
  endActivity("run");
  vi.runAllTimers();
  expect(stageSnapshot()).toEqual({
    marks: ["journal"],
    fresh: [],
    activity: null,
  });
  beginActivity("another", "lease");
  markReceipt("lease")(["journal"]);
  expect(stageSnapshot().fresh).toEqual([]);
  const receive = markReceipt("lease");
  hideActivity();
  receive(["tune"]);
  expect(stageSnapshot()).toEqual({
    marks: ["journal", "tune"],
    fresh: [],
    activity: null,
  });
  expect(vi.getTimerCount()).toBe(0);
  resetStage("fresh", ["journal", "tune"]);
  expect(stageSnapshot()).toEqual({
    marks: ["journal", "tune"],
    fresh: [],
    activity: null,
  });
});

it("a late completion cannot erase a new operation under the same owner", () => {
  const receive = markReceipt("lease");
  endActivity("run", true);
  beginActivity("next", "lease");
  showActivity("next", read);
  receive(["play"]);
  expect(stageSnapshot()).toEqual({ marks: [], fresh: [], activity: read });
});
