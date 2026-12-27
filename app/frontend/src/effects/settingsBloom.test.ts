import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {paceSettingsBloom} from "./settingsBloom";

class Track {
  playState = "running";
  currentTime = 0;
  constructor(readonly animationName: string) {}
  pause() { this.playState = "paused"; }
  finish() { this.playState = "finished"; }
}

const reduced = Object.assign(new EventTarget(), {matches: false});
const page = Object.assign(new EventTarget(), {hidden: false});
let tick: FrameRequestCallback | undefined;

function frame(ms: number) {
  vi.advanceTimersByTime(ms);
  const draw = tick;
  tick = undefined;
  draw?.(performance.now());
}

function start(mask = new Track("page-bloom")) {
  const drop = new Track("tx-drop");
  const unrelated = new Track("unrelated");
  const light = {getAnimations: () => [drop, unrelated]} as unknown as Element;
  const stop = paceSettingsBloom(mask as unknown as Animation, light, 560);
  return {mask, drop, unrelated, stop};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {setTimeout});
  vi.stubGlobal("document", page);
  vi.stubGlobal("CSSAnimation", Track);
  vi.stubGlobal("matchMedia", () => reduced);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { tick = cb; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { tick = undefined; });
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  reduced.matches = page.hidden = false;
  expect(tick).toBeUndefined();
});

it("runs on the original CSS time with timely frames", () => {
  const {mask, drop, unrelated} = start();
  for (let t = 16; t < 560; t += 16) {
    frame(16);
    expect(mask.currentTime).toBeCloseTo(t);
    expect(drop.currentTime).toBeCloseTo(t);
  }
  frame(16);
  expect(mask.playState).toBe("finished");
  expect(unrelated.playState).toBe("running");
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers intermediate ink after a slow paint without restarting at the end", () => {
  const {mask, drop} = start();
  frame(24);
  frame(260);
  expect(mask.currentTime).toBe(94);
  const middle = [];
  for (let i = 0; i < 18; i++) {
    frame(16);
    middle.push(mask.currentTime);
    expect(drop.currentTime).toBe(mask.currentTime);
  }
  expect(middle[0]).toBeGreaterThan(94);
  expect(middle[0]).toBeLessThan(164);
  expect(middle).toEqual([...middle].sort((a, b) => a - b));
  expect(mask.playState).toBe("finished");
  expect(tick).toBeUndefined();
});

it("releases input even if a fresh WebView stops delivering frames", () => {
  const {mask, drop} = start();
  frame(520);
  expect(mask.currentTime).toBe(70);
  vi.advanceTimersByTime(120);
  expect(mask.playState).toBe("finished");
  expect(drop.playState).toBe("finished");
  expect(tick).toBeUndefined();
});

it("never resumes an intentionally paused, hidden, or reduced transition", () => {
  const held = new Track("page-bloom");
  held.pause();
  expect(start(held).stop).toBeUndefined();
  page.hidden = true;
  expect(start().stop).toBeUndefined();
  page.hidden = false;
  reduced.matches = true;
  expect(start().stop).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["hidden", "reduce", "cancel", "unmount"])("stops on %s without reviving a cancelled sheet", reason => {
  const {mask, drop, stop} = start();
  frame(20);
  if (reason === "hidden") page.dispatchEvent(new Event("visibilitychange"));
  if (reason === "reduce") reduced.dispatchEvent(new Event("change"));
  if (reason === "cancel") { mask.playState = "idle"; frame(20); }
  if (reason === "unmount") stop?.();
  expect(mask.playState).toBe(reason === "cancel" ? "idle" : "finished");
  expect(drop.playState).toBe("finished");
  expect(vi.getTimerCount()).toBe(0);
  expect(tick).toBeUndefined();
});
