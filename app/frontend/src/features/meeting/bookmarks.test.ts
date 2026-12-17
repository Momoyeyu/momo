import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {meetingBookmarks, openBookmarks} from "./bookmarks";
import {addMemory, deleteMemory, setMemoryPinned} from "../../services/memoryClient";

beforeEach(() => openBookmarks());
afterEach(() => vi.unstubAllGlobals());

it("coalesces saved pins until a visible chat consumes them once", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({id:"a", pinned:true}))
    .mockResolvedValueOnce(Response.json({id:"b", pinned:true}))
    .mockResolvedValueOnce(Response.json({id:"b", pinned:false}));
  vi.stubGlobal("fetch", fetch);
  await addMemory("private test content", true);
  await setMemoryPinned("b", true);
  await setMemoryPinned("b", false);
  const show = vi.fn();
  meetingBookmarks()!.watch(show)();
  meetingBookmarks()!.watch(show)();
  expect(show.mock.calls).toEqual([["saved"]]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("never reports failed, mismatched, unpinned or deleted saves", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(null, {status:503}))
    .mockResolvedValueOnce(Response.json({id:"elsewhere", pinned:true}))
    .mockResolvedValueOnce(Response.json({id:"a", pinned:false}))
    .mockResolvedValueOnce(Response.json({id:"b", pinned:true}))
    .mockResolvedValueOnce(new Response(null, {status:204})));
  await expect(setMemoryPinned("a", true)).rejects.toThrow();
  await setMemoryPinned("a", true);
  await addMemory("plain");
  await setMemoryPinned("b", true);
  await deleteMemory("b");
  const show = vi.fn();
  meetingBookmarks()!.watch(show)();
  expect(show).not.toHaveBeenCalled();
});

it("discards receipts when the meeting ends before the response", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({id:"a", pinned:true})));
  const task = setMemoryPinned("a", true);
  const close = openBookmarks();
  try {
    await task;
    const show = vi.fn();
    meetingBookmarks()!.watch(show)();
    expect(show).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("drops prefetched search hints on undo and never replays one after leaving chat", () => {
  const session = meetingBookmarks()!;
  const show = vi.fn();
  const hide = session.watch(show);
  const found = session.beginReply();
  session.removed("a");
  found();
  hide();
  session.beginReply()();
  session.watch(show)();
  expect(show).not.toHaveBeenCalledWith("found");
});

it("shows at most one ribbon after repeated actions and discards a reverted pin", () => {
  const session = meetingBookmarks()!;
  const show = vi.fn();
  for (let i=0; i<10; i++) session.saved("a");
  session.removed("a");
  session.watch(show)();
  expect(show).not.toHaveBeenCalled();
  for (let i=0; i<10; i++) session.saved("b");
  for (let i=0; i<10; i++) session.watch(show)();
  expect(show.mock.calls).toEqual([["saved"]]);
});
