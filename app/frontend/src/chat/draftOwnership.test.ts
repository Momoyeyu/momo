import { expect, it, vi } from "vitest";
import { DraftOwnership } from "./draftOwnership";
import { releaseImageDrafts, type ImageDraft } from "./useImageDraft";
import { deleteImage } from "../services/visionClient";

vi.mock("../services/visionClient",()=>({deleteImage:vi.fn(async()=>{})}));

const first = {clientId:"client-a", leaseId:"lease-a"};
const nextClient = {clientId:"client-b", leaseId:"lease-a"};
const nextLease = {clientId:"client-a", leaseId:"lease-b"};

function editor() {
  let owner: typeof first | undefined = first;
  let text = "private";
  const pictures = new Set(["image-a"]);
  const reset = vi.fn(() => { text = ""; pictures.clear(); });
  const session = new DraftOwnership(() => owner);
  const sync = (value: typeof owner) => {
    owner = value;
    if (session.changed()) reset();
  };
  const send = () => {
    const previous = text;
    text = "";
    return session.receipt(ok => {
      if (ok) pictures.clear();
      else text ||= previous;
    });
  };
  sync(first);
  return {session, pictures, reset, sync, send, text:()=>text,
    replace:(value:string)=>{text=value;}, beforePaint:(value: typeof first)=>{owner=value;}};
}

it("keeps an unfinished message through a settings visit, heartbeat and transient connection loss", () => {
  const draft = editor();
  for (const holder of [{...first}, undefined, undefined, first, {...first}]) {
    draft.sync(holder);
    expect(draft.text()).toBe("private");
    expect([...draft.pictures]).toEqual(["image-a"]);
  }
  expect(draft.reset).not.toHaveBeenCalled();
});

it.each([nextClient,nextLease])("resets exactly once on a confirmed replacement %o", owner => {
  const draft = editor();
  draft.sync(undefined);
  draft.sync(owner);
  draft.sync({...owner});
  expect(draft.text()).toBe("");
  expect(draft.pictures.size).toBe(0);
  expect(draft.reset).toHaveBeenCalledTimes(1);
});

it.each([true,false])("an old image receipt cannot change the new holder's draft (accepted=%s)", ok => {
  const draft = editor();
  const reply = draft.send();
  draft.sync(undefined);
  draft.sync(nextLease);
  draft.pictures.add("image-b");
  reply(ok);
  expect(draft.text()).toBe("");
  expect([...draft.pictures]).toEqual(["image-b"]);
});

it.each([true,false])("checks the live owner even before the replacement renders (accepted=%s)", ok => {
  const draft = editor();
  const reply = draft.send();
  draft.beforePaint(nextClient);
  reply(ok);
  expect(draft.text()).toBe("");
  expect([...draft.pictures]).toEqual(["image-a"]);
  draft.sync(nextClient);
  expect(draft.pictures.size).toBe(0);
});

it("restores failed text for the original holder and ignores duplicate success or unmounted callbacks", () => {
  const draft = editor();
  const reply = draft.send();
  draft.sync(undefined);
  reply(false);
  draft.sync(first);
  expect(draft.text()).toBe("private");
  reply(true);
  expect(draft.pictures.size).toBe(1);
  const late = draft.send();
  draft.session.retire();
  late(false);
  expect(draft.text()).toBe("");
});

it("a late negative receipt does not overwrite new typing by the same owner", () => {
  const draft = editor();
  const reply = draft.send();
  draft.replace("new typing");
  reply(false);
  expect(draft.text()).toBe("new typing");
  expect([...draft.pictures]).toEqual(["image-a"]);
});

it("leaving retires the editor and late receipts even if the same lease is reopened", () => {
  const draft = editor();
  const rejected = draft.send();
  expect(draft.session.clear()).toBe(true);
  expect(draft.session.clear()).toBe(false);
  expect(draft.session.canSend(first)).toBe(false);
  draft.sync(first);
  rejected(false);
  expect(draft.text()).toBe("");
  expect(draft.session.canSend(first)).toBe(true);
});

it.each([true,false])("an old receipt cannot consume the replacement send ticket (accepted=%s)", ok => {
  const draft = editor();
  const prior = draft.send();
  draft.sync(undefined);
  draft.sync(nextClient);
  draft.replace("replacement");
  draft.pictures.add("image-b");
  const fresh = draft.send();
  prior(ok);
  expect(draft.text()).toBe("");
  expect([...draft.pictures]).toEqual(["image-b"]);
  fresh(false);
  expect(draft.text()).toBe("replacement");
});

it("an earlier callback does not become current after switching away and back", () => {
  const draft = editor();
  const reply = draft.send();
  draft.sync(nextLease);
  draft.sync(first);
  reply(false);
  expect(draft.text()).toBe("");
  expect(draft.reset).toHaveBeenCalledTimes(2);
});

it("blocks stale handlers between owner publication and the next render", () => {
  const draft = editor();
  expect(draft.session.canSend(first)).toBe(true);
  draft.beforePaint(nextClient);
  expect(draft.session.canSend(first)).toBe(false);
  draft.sync(nextClient);
  expect(draft.session.canSend(first)).toBe(false);
  expect(draft.session.canSend(nextClient)).toBe(true);
});

it.each([false,true])("detaches uploads and releases local previews before a new batch (accepted=%s)", accepted => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.mocked(deleteImage).mockClear();
  const image = (key:string): ImageDraft => ({
    key, file:new File(["x"], "test.png"), url:"blob:"+key,
    pending:key==="pending", abort:new AbortController(),
    ...(key!=="pending" && {image:{id:key,mime:"image/png",width:1,height:1}}),
  });
  const submitted = image("earlier"), pending = image("pending"), current = image("current");
  const batch = {current:[submitted, pending]};
  const aborted = vi.fn(() => batch.current.includes(submitted));
  submitted.abort.signal.addEventListener("abort",aborted);
  try {
    releaseImageDrafts(batch, accepted);
    batch.current.push(current);
    expect(aborted).toHaveReturnedWith(false);
    expect(submitted.abort.signal.aborted).toBe(true);
    expect(pending.abort.signal.aborted).toBe(true);
    expect(current.abort.signal.aborted).toBe(false);
    expect(revoke.mock.calls.map(([url])=>url)).toEqual(["blob:earlier","blob:pending"]);
    expect(vi.mocked(deleteImage).mock.calls).toEqual(accepted ? [] : [["earlier"]]);
  } finally { revoke.mockRestore(); }
});
