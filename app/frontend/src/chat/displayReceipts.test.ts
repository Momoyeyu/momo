import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {acknowledgePresentation} from "../services/meetingClient";
import {acknowledgeDisplay} from "../services/chatClient";
import {DisplayReceipts} from "./displayReceipts";
import {appendSubtitle} from "./subtitles";

vi.mock("../services/chatClient", () => ({acknowledgeDisplay: vi.fn()}));
vi.mock("../services/meetingClient", () => ({acknowledgePresentation: vi.fn()}));

const ack = vi.mocked(acknowledgeDisplay);
const present = vi.mocked(acknowledgePresentation);
const error = vi.fn();

function makeTurn() {
  const turn = {
    id: "client", runId: "run", generation: 7, presentationToken:"token",
    owner: {clientId:"owner", leaseId:"lease"},
    text: "", sentences: [],
    disp: {idx:0, reveal:0, doneAt:0, pausedUntil:0, emitted:""},
  };
  appendSubtitle(turn, "你🌙好呀", [], {});
  return turn;
}

beforeEach(() => {
  vi.useFakeTimers();
  ack.mockResolvedValue(undefined);
  present.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("can flush a final prefix that overtook a slow receipt, preserving full Unicode characters", async () => {
  let finish!:() => void;
  ack.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const queue = new DisplayReceipts(error);
  const turn = makeTurn();
  turn.disp.reveal = 2;
  void queue.record(turn);
  expect(ack.mock.calls).toEqual([["run", 7, "你🌙", turn.owner]]);
  turn.disp.reveal = 3;
  void queue.record(turn, true);
  turn.disp.reveal = 4;
  const flushed = queue.record(turn, true);
  expect(ack).toHaveBeenCalledOnce();
  finish();
  await flushed;
  expect(ack).toHaveBeenCalledTimes(2);
  expect(ack.mock.calls.at(-1)).toEqual(["run", 7, "你🌙好呀", turn.owner]);
  await queue.record(turn, true);
  expect(ack).toHaveBeenCalledTimes(2);
});

it("retries the latest prefix at most once per failure and permits a later explicit flush", async () => {
  ack.mockRejectedValueOnce(new Error("Offline")).mockRejectedValueOnce(new Error("Still offline"));
  const turn = makeTurn();
  const queue = new DisplayReceipts(error);
  turn.disp.reveal = 1;
  void queue.record(turn);
  turn.disp.reveal = 3;
  const pending = queue.record(turn, true);
  await vi.advanceTimersByTimeAsync(100);
  await pending;
  expect(ack.mock.calls.map(([, , text]) => text)).toEqual(["你", "你🌙好"]);
  expect(error).toHaveBeenCalledOnce();
  await queue.record(turn, true);
  expect(ack.mock.calls.at(-1)).toEqual(["run", 7, "你🌙好", turn.owner]);
});

it("does not retry, report or pause a retired reply after a late display rejection", async () => {
  const turn = makeTurn();
  const queue = new DisplayReceipts(error);
  let reject!: (reason: unknown) => void;
  ack.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
  const failed = vi.fn();
  turn.disp.reveal = 1;
  const prior = queue.record(turn);
  queue.suspend(turn, failed);
  queue.retire();
  reject(new Error("Stale generation"));
  await vi.advanceTimersByTimeAsync(300);
  await prior;
  await queue.record(turn, true);
  await queue.present(turn, "resume");
  expect(ack).toHaveBeenCalledOnce();
  expect(present).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it("reserves each received capability and resumes only the latest after its stop lands", async () => {
  const turn = makeTurn();
  const queue = new DisplayReceipts(error);
  const retry = vi.fn();
  let finish!:() => void;
  present.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  queue.suspend(turn, retry);
  queue.suspend(turn, retry);
  turn.presentationToken = "new";
  queue.suspend(turn, retry);
  const resumed = queue.present(turn, "resume");
  await vi.advanceTimersByTimeAsync(0);
  expect(present).toHaveBeenCalledOnce();
  expect(queue.suspended).toBe(true);
  finish();
  await resumed;
  expect(present.mock.calls.map(([, token, , outcome]) => [token, outcome])).toEqual([
    ["token", "stopped"], ["new", "stopped"], ["new", "resume"],
  ]);
  expect(queue.suspended).toBe(false);
  expect(retry).not.toHaveBeenCalled();
});
