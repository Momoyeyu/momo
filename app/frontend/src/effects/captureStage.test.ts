import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {toCanvas} from "html-to-image";
import {captureStage} from "./captureStage";

vi.mock("html-to-image", () => ({toCanvas:vi.fn()}));
vi.mock("./captureFonts", () => ({captureFonts:async () => ""}));
vi.mock("../stage/stage", () => ({getStage:vi.fn()}));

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

const matte = {
  getBoundingClientRect: () => ({left: 0, top: 56, width: 1280, height: 720}),
} as HTMLElement;

function webview() {
  const snapshotStage = vi.fn().mockResolvedValue(new ArrayBuffer(12));
  const bitmap = {width: 1280, height: 720, close: vi.fn()};
  const decode = vi.fn().mockResolvedValue(bitmap);
  const drawImage = vi.fn();
  const texture = {width: 0, height: 0, getContext: () => ({drawImage})};
  Object.assign(window, {innerWidth: 1280, innerHeight: 800, momoDesktop: {snapshotStage}});
  Object.assign(document, {createElement: () => texture});
  vi.stubGlobal("createImageBitmap", decode);
  return {snapshotStage, decode, drawImage, texture, bitmap};
}

it("uses only the registered stage inside the native window and releases its bitmap", async () => {
  const {snapshotStage, drawImage, texture, bitmap} = webview();
  expect(await captureStage(matte)).toBe(texture);
  expect(snapshotStage).toHaveBeenCalledWith([0, 0.07, 1, 0.9]);
  expect(texture).toMatchObject({width: 1280, height: 720});
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
  expect(bitmap.close).toHaveBeenCalledTimes(1);
  expect(toCanvas).not.toHaveBeenCalled();
});

it("discards a late native texture even if decoding finishes after Home", async () => {
  const {decode, drawImage, bitmap} = webview();
  let finish!: (decoded: typeof bitmap) => void;
  decode.mockReturnValueOnce(new Promise(resolve => {finish = resolve;}));
  const frame = captureStage(matte);
  await vi.advanceTimersByTimeAsync(1400);
  expect(await frame).toBeNull();
  finish(bitmap);
  await vi.advanceTimersByTimeAsync(0);
  expect(drawImage).not.toHaveBeenCalled();
  expect(bitmap.close).toHaveBeenCalledTimes(1);
});

it("allows navigation on snapshot failure without substituting a partial SVG", async () => {
  const {snapshotStage, decode} = webview();
  snapshotStage.mockRejectedValueOnce(new Error("view closed"));
  expect(await captureStage(matte)).toBeNull();
  expect(decode).not.toHaveBeenCalled();
  expect(toCanvas).not.toHaveBeenCalled();
});
