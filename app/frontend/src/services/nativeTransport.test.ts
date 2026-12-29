import { command, address, withQuery } from "../../../contracts/commands";
import { expect, it, vi } from "vitest";
import type { ReplyFrame, RequestFrame } from "../../../contracts/runtime";
import { NativeTransport } from "./nativeTransport";

function fixture() {
  let reply!: (frame: ReplyFrame) => void;
  const frames: RequestFrame[] = [];
  const detach = vi.fn(),
    disconnect = vi.fn();
  const transport = new NativeTransport(
    {
      postRuntime: (data) => frames.push(data),
      onRuntimeReply: (fn) => {
        reply = fn;
        return detach;
      },
    },
    disconnect,
  );
  return { reply, frames, detach, disconnect, transport };
}

it("concurrent commands resolve by id and carry only approved metadata", async () => {
  const { transport, frames, reply } = fixture();
  const patch = transport.request(command("settings.apply"), {
    headers: {
      "if-match": '"9"',
      authorization: "forged",
      "content-type": "application/json",
    },
    body: '{"lang":"zh"}',
  });
  const read = transport.request(command("memory.list"));
  expect(frames[0]).toMatchObject({
    command: "settings.apply",
    ifMatch: '"9"',
  });
  expect(JSON.stringify(frames)).not.toContain("forged");
  reply({
    type: "response",
    id: 2,
    status: 200,
    end: true,
    body: new TextEncoder().encode("[]"),
  });
  reply({
    type: "response",
    id: 1,
    status: 204,
    end: true,
    headers: { "x-momo-settings-revision": "10" },
  });
  expect(await (await read).json()).toEqual([]);
  expect((await patch).headers.get("x-momo-settings-revision")).toBe("10");
  expect(() => address("GET", "/api/not-published")).toThrow();
});

it("aborting an in-flight stream rejects the reader and releases the exchange exactly once", async () => {
  const { transport, reply, frames } = fixture();
  const controller = new AbortController();
  const pending = transport.request(command("conversation.send"), {
    signal: controller.signal,
  });
  reply({
    type: "response",
    id: 1,
    status: 200,
    end: false,
    body: Uint8Array.of(97),
  });
  const reader = (await pending).body!.getReader();
  expect((await reader.read()).value).toEqual(Uint8Array.of(97));
  const next = reader.read();
  controller.abort();
  await expect(next).rejects.toMatchObject({ name: "AbortError" });
  reply({ type: "response", id: 1, end: true });
  expect(frames.filter((f) => f.type === "cancel")).toHaveLength(1);
});

it("a disconnected document fails requests, microphone and listener together", async () => {
  const { transport, reply, detach, disconnect } = fixture();
  const wait = transport.request(command("settings.read"));
  const close = vi.fn(),
    speech = vi.fn();
  const mic = transport.microphone(speech, close);
  reply({ type: "speech", id: 2, text: "ready" });
  mic.send(new Uint8Array([20, 40]));
  mic.finalize();
  reply({ type: "disconnected" });
  await expect(wait).rejects.toThrow("disconnected");
  expect(close).toHaveBeenCalledWith(1011);
  expect(speech).toHaveBeenCalledWith("ready");
  expect(detach).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
});

async function uploadedText({
  reply,
  frames,
}: Pick<ReturnType<typeof fixture>, "reply" | "frames">) {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < 24; i++) {
    reply({ type: "upload", id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frame = frames.at(-1)!;
    if (frame.type !== "body") throw Error("expected upload bytes");
    expect(frame.body.byteLength).toBeLessThanOrEqual(262144);
    parts.push(frame.body);
    if (frame.end) return Buffer.concat(parts).toString();
  }
  throw Error("upload did not finish");
}

it("keeps an IM replacement revision separate from the multipart upload and reads a new 409", async () => {
  const { transport, reply, frames } = fixture();
  const file = new File(["synthetic-package"], "fixture.momomod");
  const body = new FormData();
  body.append("file", file);
  const revision = "ab".repeat(32);
  const target = withQuery(
    command("mods.install"),
    new URLSearchParams({ replaceRevision: revision }),
  );
  const response = transport.request(target, { body });
  expect(frames[0]).toMatchObject({
    type: "request",
    command: "mods.install",
    query: "replaceRevision=" + revision,
    upload: true,
    contentType: expect.stringContaining("multipart/form-data"),
  });
  const payload = await uploadedText({ reply, frames });
  expect(payload).toContain('name="file"; filename="fixture.momomod"');
  expect(payload).toContain("synthetic-package");
  expect(payload).not.toContain(revision);
  const result = { detail: { code: "IM_REPLACE", revision: "cd".repeat(32) } };
  reply({
    type: "response",
    id: 1,
    status: 409,
    body: new TextEncoder().encode(JSON.stringify(result)),
    end: true,
  });
  const conflict = await response;
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual(result);
});

it("a large JSON body is sent lazily and reconstructs exact UTF-8 bytes", async () => {
  const { transport, reply, frames } = fixture();
  const body = JSON.stringify({ label: "你好".repeat(135000) });
  const pending = transport.request(command("settings.replace"), { body });
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    command: "settings.replace",
    upload: true,
  });
  expect(await uploadedText({ reply, frames })).toBe(body);
  reply({ type: "response", id: 1, status: 204, end: true });
  expect((await pending).ok).toBe(true);
});
