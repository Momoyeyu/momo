import { describe, expect, it } from "vitest";
import { dueCues, expressionHoldMs } from "./cueScheduler";

const cues = [
  { id: "0", offset: 0, expression: { name: "happy", intensity: 1 } },
  { id: "1", offset: 2, motion: "show-letter" },
  { id: "2", offset: 3, expression: { name: "curious", intensity: 1 } },
  { id: "3", offset: 4, expression: null },
];

describe("presentation cursor", () => {
  it("honors the sentence-end position and consumes exactly once", () => {
    const first = dueCues(cues, 0, 0, 4);
    expect(first.next).toBe(1);
    expect(first.cues[0].expression?.name).toBe("happy");
    expect(dueCues(cues, 1, 1, 4).cues).toEqual([]);
    const mid = dueCues(cues, 1, 3, 4);
    expect(mid.next).toBe(3);
    expect(mid.cues).toHaveLength(1);
    expect(mid.cues[0]).toMatchObject({
      motion: "show-letter",
      expression: { name: "curious" },
    });
    expect(dueCues(cues, 3, 3, 4).cues).toEqual([]);
    expect(dueCues(cues, 3, 4, 4).cues[0].expression).toBeNull();
    expect(dueCues(cues, 4, 4, 4).cues).toEqual([]);
  });
  it("keeps distinct face anchors when all the text appears in a single frame", () => {
    const result = dueCues(
      [...cues, { id: "bad", offset: 99, motion: "wrong" }],
      0,
      4,
      4,
    );
    expect(result.next).toBe(5);
    expect(result.cues.map((cue) => cue.expression?.name ?? null)).toEqual([
      "happy",
      "curious",
      null,
    ]);
    expect(
      result.cues.filter((cue) => cue.motion).map((cue) => cue.motion),
    ).toEqual(["show-letter"]);
  });
  it("coalesces the same anchor and changes music only once on an instant page", () => {
    const result = dueCues(
      [
        { id: "music", offset: 0, music: "next" },
        { id: "mood", offset: 0, mood: "quiet" },
        { id: "face", offset: 0, expression: null },
        { id: "a", offset: 0, expression: { name: "shy", intensity: 0.8 } },
        { id: "b", offset: 3, music: "night", expression: null },
      ],
      0,
      5,
      5,
    );
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]).toMatchObject({
      music: "night",
      mood: "quiet",
      expression: { name: "shy" },
    });
    expect(result.cues[1]).toEqual({ id: "b", offset: 3, expression: null });
    expect(dueCues([], result.next, 1, 5).cues).toEqual([]);
  });
});

it("bounds the visual interval independently of speech and resets for a single pose", () => {
  expect(expressionHoldMs(cues, 4, 100)).toBe(165);
  expect(expressionHoldMs(cues, 40, 0)).toBe(290);
  expect(expressionHoldMs(cues.slice(0, 2), 4, 100)).toBe(0);
});
