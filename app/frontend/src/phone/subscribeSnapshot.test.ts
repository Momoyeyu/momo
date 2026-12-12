import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {PhoneChange, PhoneVersion} from "../../../contracts/phone";
import {phoneSnapshot, type PhoneSnapshot} from "../services/phoneClient";
import {observePhoneVersion, subscribePhoneChanges} from "../services/phoneEvents";
import {subscribeSnapshot} from "./subscribeSnapshot";

vi.mock("../services/phoneClient", () => ({phoneSnapshot: vi.fn()}));

const fetchSnapshot = vi.mocked(phoneSnapshot);
const dispose = new Set<() => void>();
const cursor = (revision: number, streamId = "first"): PhoneVersion => ({streamId, revision});
const view = (revision: number, streamId?: string): PhoneSnapshot => ({
  ...cursor(revision, streamId),
  apps: [], pending: 0, accountKey: "test", activity: null, nextBefore: null,
  hasMore: false, conversations: [], messages: [], operations: [],
});
const detached = vi.fn();
let receive: (event: PhoneChange) => void;
const bridge = vi.fn((listener: typeof receive) => {
  receive = listener;
  listener({...cursor(0), kind: "reset"});
  return detached;
});

function start(open = true, peer: string | undefined = "contact") {
  const update = vi.fn();
  const unavailable = vi.fn();
  const subscription = subscribeSnapshot({app: "momo-qq", peer, open, update, unavailable});
  dispose.add(subscription.dispose);
  return {update, unavailable, ...subscription};
}

function delayRead() {
  let resolve!: (next: PhoneSnapshot) => void;
  fetchSnapshot.mockReturnValueOnce(new Promise<PhoneSnapshot>(done => { resolve = done; }));
  return resolve;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {momoDesktop: {onPhoneChanged: bridge}});
  fetchSnapshot.mockReset().mockResolvedValue(view(0));
  bridge.mockClear();
  detached.mockClear();
});

afterEach(() => {
  for (const stop of dispose) stop();
  dispose.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("phone view subscriptions", () => {
  it("shares a single desktop source, rejects duplicates and repairs gaps and restarts", async () => {
    const events = vi.fn();
    const stop = subscribePhoneChanges(events);
    dispose.add(stop);
    const first = start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(bridge).toHaveBeenCalledTimes(1);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    receive({...cursor(1), kind: "attention"});
    receive({...cursor(1), kind: "message"});
    receive({...cursor(0), kind: "message"});
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    fetchSnapshot.mockResolvedValue(view(3));
    receive({...cursor(3), kind: "typing"});
    await vi.advanceTimersByTimeAsync(50);
    expect(first.update).toHaveBeenLastCalledWith(view(3));
    fetchSnapshot.mockResolvedValue(view(5));
    observePhoneVersion(cursor(5));
    await vi.advanceTimersByTimeAsync(50);
    expect(first.update).toHaveBeenLastCalledWith(view(5));
    fetchSnapshot.mockResolvedValue(view(0, "replacement"));
    receive({...cursor(0, "replacement"), kind: "reset"});
    await vi.advanceTimersByTimeAsync(50);
    expect(first.update).toHaveBeenLastCalledWith(view(0, "replacement"));
    expect(events.mock.calls.map(([event]) => event.kind)).toEqual(["reset", "attention", "reset", "reset", "reset"]);
    first.dispose();
    expect(detached).not.toHaveBeenCalled();
    stop();
    expect(detached).toHaveBeenCalledOnce();
  });

  it("coalesces a burst without continually delaying the next read", async () => {
    const feed = start();
    await vi.advanceTimersByTimeAsync(1);
    for (let revision = 1; revision <= 20; revision++) {
      fetchSnapshot.mockResolvedValue(view(revision));
      receive({...cursor(revision), kind: "typing"});
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30);
    expect(feed.update).toHaveBeenLastCalledWith(view(20));
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it("does not fetch a hidden draft until reopening, including while an earlier read is pending", async () => {
    const resolve = delayRead();
    const feed = start(false);
    receive({...cursor(1), kind: "typing"});
    receive({...cursor(2), kind: "typing"});
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    feed.setOpen(true);
    fetchSnapshot.mockResolvedValue(view(2));
    resolve(view(0));
    await vi.advanceTimersByTimeAsync(50);
    expect(feed.update).toHaveBeenLastCalledWith(view(2));
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    feed.setOpen(false);
    receive({...cursor(3), kind: "typing"});
    fetchSnapshot.mockResolvedValue(view(4));
    receive({...cursor(4), kind: "delivery"});
    await vi.advanceTimersByTimeAsync(50);
    feed.setOpen(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it("does not fetch on typing with no selected conversation", async () => {
    const feed = start(false, "");
    await vi.advanceTimersByTimeAsync(50);
    receive({...cursor(1), kind: "typing"});
    feed.setOpen(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchSnapshot).toHaveBeenCalledOnce();
  });

  it("never presents data from a superseded account or a disposed peer", async () => {
    const flushed = delayRead();
    const first = start();
    receive({...cursor(1), kind: "account"});
    fetchSnapshot.mockResolvedValueOnce(view(1));
    flushed(view(0));
    await vi.advanceTimersByTimeAsync(50);
    expect(first.update.mock.calls).toEqual([[view(1)]]);
    const late = delayRead();
    receive({...cursor(2), kind: "conversation"});
    await vi.advanceTimersByTimeAsync(50);
    const signal = fetchSnapshot.mock.calls.at(-1)?.[2];
    first.dispose();
    expect(signal?.aborted).toBe(true);
    const stale = receive;
    const next = start(true, "other");
    stale({...cursor(3), kind: "account"});
    late(view(2));
    await vi.advanceTimersByTimeAsync(300);
    expect(first.update).toHaveBeenCalledOnce();
    expect(next.update).toHaveBeenCalledOnce();
    expect(fetchSnapshot).toHaveBeenCalledTimes(4);
  });

  it("backs off after a failed read, then stops retrying when recovered or disposed", async () => {
    fetchSnapshot.mockRejectedValueOnce(new Error("Temporary failure"));
    const feed = start();
    await vi.advanceTimersByTimeAsync(499);
    expect(feed.unavailable).toHaveBeenCalledOnce();
    expect(fetchSnapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(feed.update).toHaveBeenCalledOnce();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    fetchSnapshot.mockRejectedValueOnce(new Error("Offline"));
    receive({...cursor(1), kind: "message"});
    await vi.advanceTimersByTimeAsync(50);
    feed.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
  });
});
