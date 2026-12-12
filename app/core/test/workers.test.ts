import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { WorkerRequest, WorkerReply } from "../../contracts/workers";
import { bindWorkers } from "../workers.ts";

const primary = {
  type: "worker",
  worker: "plugin",
  channel: "a".repeat(32),
} as const;
const probe = { ...primary, channel: "b".repeat(32) };
const pi = { ...primary, worker: "pi", channel: "c".repeat(32) } as const;

class Port extends EventEmitter {
  requests: WorkerRequest[] = [];
  start() {}
  postMessage(frame: WorkerRequest) {
    this.requests.push(frame);
  }
  reply(frame: unknown) {
    this.emit("message", { data: frame });
  }
  close() {
    this.emit("close");
  }
}

function setup(t: TestContext) {
  const port = new Port();
  const replies: WorkerReply[] = [];
  const callbacks: ((packet: object) => void)[] = [];
  const cancellations: number[] = [];
  const workers = bindWorkers(
    {
      port,
      send(frame) {
        if (frame.op === "packet" && "tooLarge" in frame.packet)
          throw Error("size");
        replies.push(frame);
      },
    },
    (send) => {
      const id = callbacks.push(send);
      return {
        receive: send,
        close() {
          cancellations.push(id);
          send({ type: "fatal", error: "cancelled" });
        },
      };
    },
  );
  t.after(workers.shutdown);
  return { ...workers, port, replies, callbacks, cancellations };
}

test("MCP probe cannot be promoted, issue side effects, or inject channel events", (t) => {
  const { port, receive, replies } = setup(t);
  receive({ ...primary, op: "open" });
  receive({ ...probe, op: "open", purpose: "probe" });
  receive({ ...probe, op: "open" });
  const send = (method: string, params: object = {}) =>
    receive({
      ...probe,
      op: "send",
      packet: { v: 1, id: "req", method, params },
    });
  send("hello");
  send("heartbeat");
  send("plugins.configure", { plugins: [{ type: "mcp", id: "probe" }] });
  send("plugins.listTools");
  assert.equal(port.requests.length, 6);
  send("hello", { qqRuntime: {} });
  send("plugins.configure", { plugins: [{ type: "channel", id: "probe" }] });
  send("plugins.configure", {
    plugins: [
      { type: "mcp", id: "probe" },
      { type: "mcp", id: "other" },
    ],
  });
  send("channels.send");
  send("plugins.callTool");
  send("native.screen");
  assert.equal(port.requests.length, 6);
  assert.equal(replies.length, 6);
  for (const reply of replies)
    assert.deepEqual(reply, {
      ...probe,
      op: "packet",
      packet: { v: 1, id: "req", ok: false, error: { code: "FORBIDDEN" } },
    });
  const inbox = { op: "packet", packet: { v: 1, event: "inbox", data: {} } };
  port.reply({ ...probe, ...inbox });
  port.reply({ ...primary, ...inbox });
  assert.equal(replies.length, 7);
  assert.deepEqual(replies.at(-1), { ...primary, ...inbox });
  send("shutdown");
  receive({ ...probe, op: "close" });
  receive({ ...primary, op: "send", packet: { method: "plugins.callTool" } });
  assert.equal(port.requests.length, 9);
  assert.equal(port.requests.at(-1)?.channel, primary.channel);
});

test("a plugin cannot redirect packets or impersonate Pi; channel teardown drops stale output", (t) => {
  const { port, receive, replies } = setup(t);
  receive({ ...primary, op: "open" });
  receive({ ...pi, op: "open" });
  const reply = {
    op: "packet",
    packet: { v: 1, id: "one", ok: true, result: {} },
  };
  port.reply({ ...pi, ...reply });
  port.reply({ ...primary, ...reply, worker: "pi" });
  port.reply({ ...primary, ...reply, channel: pi.channel });
  port.reply({ ...primary, ...reply, type: "call" });
  assert.deepEqual(replies, []);
  port.reply({
    ...primary,
    ...reply,
    type: "worker",
    method: "settings.patch",
  });
  assert.deepEqual(replies, [{ ...primary, ...reply }]);
  receive({ ...primary, op: "close" });
  port.reply({ ...primary, ...reply });
  assert.equal(replies.length, 1);
});

test("Pi cancellation rejects late callbacks even after the same channel is reused", async (t) => {
  const { receive, replies, callbacks, cancellations, shutdown } = setup(t);
  receive({ ...pi, op: "open" });
  receive({ ...pi, op: "close" });
  receive({ ...pi, op: "open" });
  callbacks[0]({ type: "done", runId: "old" });
  callbacks[1]({ type: "event", runId: "new" });
  await shutdown();
  await shutdown();
  callbacks[1]({ type: "done", runId: "new" });
  assert.deepEqual(cancellations, [1, 2]);
  assert.deepEqual(replies, [
    { ...pi, op: "packet", packet: { type: "event", runId: "new" } },
  ]);
});

test("a lost plugin utility withdraws its sessions exactly once and leaves Pi routable", (t) => {
  const { receive, replies, port } = setup(t);
  receive({ ...primary, op: "open" });
  receive({ ...probe, op: "open", purpose: "probe" });
  receive({ ...pi, op: "open" });
  port.close();
  port.close();
  receive({ ...primary, op: "send", packet: { v: 1, id: "old" } });
  receive({ ...pi, op: "send", packet: { type: "event" } });
  assert.deepEqual(replies, [
    { ...primary, op: "closed" },
    { ...probe, op: "closed" },
    { ...pi, op: "packet", packet: { type: "event" } },
  ]);
  receive({ ...probe, op: "open", purpose: "probe" });
  assert.deepEqual(replies.at(-1), { ...probe, op: "closed" });
});

test("invalid and oversized results withdraw only the affected channel", (t) => {
  const { receive, replies, port } = setup(t);
  receive({ ...primary, op: "open" });
  receive({ ...probe, op: "open", purpose: "probe" });
  port.reply({
    ...probe,
    op: "packet",
    packet: { v: 4, id: "rejected", ok: true },
  });
  port.reply({
    ...primary,
    op: "packet",
    packet: { v: 1, id: "ok", ok: true },
  });
  port.reply({
    ...primary,
    op: "packet",
    packet: { v: 1, id: "huge", ok: true, tooLarge: true },
  });
  assert.deepEqual(replies, [
    { ...probe, op: "closed" },
    { ...primary, op: "packet", packet: { v: 1, id: "ok", ok: true } },
    { ...primary, op: "closed" },
  ]);
});
