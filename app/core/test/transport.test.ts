import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { address, resolveAddress, routes } from "../../contracts/commands.ts";
import { DocumentChannel } from "../transport/index.ts";
import { CHUNK_SIZE, FrameDecoder, sendFrame } from "../transport/framing.ts";

test("every published desktop operation round-trips against the HTTP adapter", () => {
  const { paths } = JSON.parse(
    readFileSync(join(__dirname, "../../../backend/openapi.json"), "utf8"),
  );
  const normalize = (url: string) => url.replace(/[:*]\w+|\{[^}]+\}/g, "#");
  const operations = new Set(Object.values(routes).map(normalize));
  for (const [name, methods] of Object.entries(paths)) {
    for (const method of Object.keys(methods as object)) {
      const route = normalize(method.toUpperCase() + " " + name);
      // Phone changes have their own event port. Historical mutations return 410.
      if (
        route === "GET /api/phone/events" ||
        route === "POST /api/computer/ask" ||
        route === "POST /api/computer/react" ||
        (name.startsWith("/api/checkpoints") && method !== "get")
      )
        continue;
      assert.ok(operations.delete(route), route);
    }
  }
  assert.equal(operations.size, 0);
  for (const [command, route] of Object.entries(routes)) {
    const [method, spec] = route.split(" ");
    const pathname = spec
      .replace(/:\w+/g, "中文用户名")
      .replace("*path", "icons/a.png");
    const resolved = address(method, encodeURI(pathname) + "?cursor=45");
    assert.equal(resolved.command, command);
    assert.deepEqual(resolveAddress(resolved), {
      method,
      path: pathname,
      query: "cursor=45",
    });
  }
});

test("incremental frames tolerate any prefix split, concatenation and binary data", () => {
  const output = new PassThrough();
  const binary = Uint8Array.from([0, 255, 128, 0]);
  const first = { type: "result", id: 42, label: "夜" };
  const second = { type: "closed", id: 43 };
  sendFrame(output, first, binary);
  sendFrame(output, second);
  const all = output.read();
  for (let i = 0; i <= all.length; i++) {
    const values: unknown[] = [];
    const decoder = new FrameDecoder((...parts) => values.push(parts));
    decoder.push(all.subarray(0, i));
    decoder.push(all.subarray(i));
    assert.deepEqual(values, [
      [first, binary],
      [second, new Uint8Array()],
    ]);
  }
  for (const length of [0, 64 * 1024 * 1024 + 1]) {
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(length);
    assert.throws(() => new FrameDecoder(() => assert.fail()).push(prefix));
  }
  assert.throws(() => sendFrame(output, {}, new Uint8Array(CHUNK_SIZE + 1)));
});

function fixture(view?: Uint8Array) {
  const port = new EventEmitter();
  const replies: Record<string, any>[] = [];
  const writes: Record<string, any>[] = [];
  const client = Object.assign(port, {
    start() {},
    close() {},
    postMessage(value: object) {
      replies.push(value);
    },
  });
  let workerId = 100;
  const channel = new DocumentChannel(
    client as unknown as Electron.MessagePortMain,
    (header) => {
      writes.push(header);
    },
    () => ++workerId,
    (name) =>
      name === "settings.read" && view
        ? { status: 200, body: view }
        : undefined,
  );
  const send = (value: object) => port.emit("message", { data: value });
  return { send, writes, replies, channel };
}

test("private calls, traversal, forged headers and oversized writes do not reach the worker", () => {
  const { send, replies, writes } = fixture();
  for (const frame of [
    { command: "settings.commit" },
    { command: "session.open" },
    { command: "__proto__" },
    { command: "mods.asset", args: ["momo.qq", "../config"] },
    { command: "mods.asset", args: ["s", "a//b"] },
    { command: "mods.remove", args: ["a/b"] },
    { command: "mods.remove", args: ["."] },
    { command: "settings.apply", ifMatch: "1\r\nfoo" },
    { command: "memory.list", query: "\x00" },
    { command: "memory.list", body: new Uint8Array(1) },
    { command: "settings.replace", body: new Uint8Array(CHUNK_SIZE + 1) },
  ]) {
    send({ type: "request", id: 7, args: [], query: "", ...frame });
    assert.deepEqual(replies.pop(), { type: "failed", id: 7 });
  }
  assert.deepEqual(writes, []);
});

test("closing a document cancels only its own exchanges and drops late replies", () => {
  const { send, writes, replies, channel } = fixture();
  send({ type: "request", id: 12, ...address("POST", "/api/chat") });
  send({ type: "mic", id: 5 });
  channel.reply(
    { type: "response", id: 101, status: 200, end: false },
    new Uint8Array([97]),
  );
  assert.equal(replies[0].id, 12);
  send({ type: "finalize", id: 5 });
  channel.close();
  channel.close();
  assert.deepEqual(writes.slice(-3), [
    { type: "finalize", id: 102 },
    { type: "cancel", id: 101 },
    { type: "cancel", id: 102 },
  ]);
  channel.reply({ type: "response", id: 101, end: true }, new Uint8Array([98]));
  assert.equal(replies.length, 1);
});

test("binary uploads require a worker credit per chunk", () => {
  const { send, writes, replies, channel } = fixture();
  send({
    type: "request",
    id: 3,
    ...address("POST", "/api/mods"),
    upload: true,
  });
  channel.reply({ type: "upload", id: 101 }, new Uint8Array());
  const frame = { type: "body", id: 3, body: new Uint8Array([1]), end: false };
  send(frame);
  send(frame);
  assert.deepEqual(
    writes.map((item) => item.type),
    ["request", "body", "cancel"],
  );
  assert.equal(replies.at(-1)?.type, "failed");
});

test("large local snapshots support backpressure and never fall through on query strings", () => {
  const { send, writes, replies } = fixture(new Uint8Array(CHUNK_SIZE * 2 + 1));
  send({ type: "request", id: 2, ...address("GET", "/api/state?refresh=1") });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].body.byteLength, CHUNK_SIZE);
  send({ type: "pull", id: 2 });
  send({ type: "pull", id: 2 });
  send({ type: "pull", id: 2 });
  assert.deepEqual(
    replies.map((r) => r.end),
    [false, false, true],
  );
  assert.equal(replies[2].body.byteLength, 1);
  assert.equal(writes.length, 0);
});

test("retired screen prompts cannot use the native channel", () => {
  for (const endpoint of ["ask", "react"]) {
    assert.throws(() => address("POST", "/api/computer/" + endpoint));
  }
  assert.equal(
    address("POST", "/api/chat/screen-reaction").command,
    "conversation.screenReaction",
  );
});
