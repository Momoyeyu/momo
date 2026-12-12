import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {toCanvas} from "html-to-image";
import {captureStage} from "./captureStage";

vi.mock("html-to-image", () => ({toCanvas:vi.fn()}));
vi.mock("./captureFonts", () => ({captureFonts:async () => ""}));
vi.mock("../live2d/stage", () => ({getStage:vi.fn()}));

class Layer {
  opacity = "1";
  visibility = "visible";
  backgroundImage = "url(/stage/stage-room.jpg)";
  backgroundSize = "cover";
  matches() { return false; }
}

const grid = new Layer();
const room = Object.assign(new Layer(), {parentElement: new Layer(), getClientRects: () => [{}]});
const stage = {
  querySelector: (selector: string) => selector.endsWith(".grid-backdrop") ? grid : room,
  getBoundingClientRect: () => ({width:1280, height:720}),
} as unknown as HTMLElement;
const canvas = {width:1280, height:720} as HTMLCanvasElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {setTimeout});
  vi.stubGlobal("Element", Layer);
  vi.stubGlobal("HTMLCanvasElement", class {});
  vi.stubGlobal("Image", class { decode() { return Promise.resolve(); } });
  vi.stubGlobal("document", {documentElement:["color", "--theme", "width", "transition-delay"]});
  vi.stubGlobal("getComputedStyle", (element: unknown) => element);
  vi.mocked(toCanvas).mockResolvedValue(canvas);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("skips the grid only behind the opaque room and retains its resolved styles", async () => {
  expect(await captureStage(stage)).toBe(canvas);
  const options = vi.mocked(toCanvas).mock.calls[0][1]!;
  expect(options.includeStyleProperties).toEqual(["color", "width"]);
  expect(options.filter!(grid as unknown as HTMLElement)).toBe(false);
  expect(options.filter!(room as unknown as HTMLElement)).toBe(true);
  room.opacity = "0.5";
  try {
    await captureStage(stage);
    const second = vi.mocked(toCanvas).mock.calls[1][1]!;
    expect(second.filter!(grid as unknown as HTMLElement)).toBe(true);
  } finally {
    room.opacity = "1";
  }
});

it("abandons an expired texture without retaining its canvas or finishing the clone", async () => {
  let finish!: (frame: HTMLCanvasElement) => void;
  vi.mocked(toCanvas).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const frame = {...canvas} as HTMLCanvasElement;
  const work = captureStage(stage);
  await vi.advanceTimersByTimeAsync(1400);
  expect(await work).toBeNull();
  const options = vi.mocked(toCanvas).mock.calls[0][1]!;
  expect(options.filter!(room as unknown as HTMLElement)).toBe(false);
  finish(frame);
  await vi.advanceTimersByTimeAsync(0);
  expect([frame.width,frame.height]).toEqual([0,0]);
});
