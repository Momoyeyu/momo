// Compare the headless session adapter to an unadapted Pi Agent, using the
// exact same deterministic provider and actions. Group tool results separately:
// native completion notifications may arrive in a different wall-clock order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AgentSession } from "../dist/cli.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const sources = path.join(root, "vendor/pi/packages");
const hashed = await readFile(path.join(sources, "agent/src/agent-loop.ts"));
assert.equal(
  createHash("sha256").update(hashed).digest("hex"),
  "a2c7dc92644bae8655a263e1f5b6ecca6a0d3057002f978e709ed27ec8dd5a92",
);

const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    contents: `
export {Agent} from './vendor/pi/packages/agent/src/agent.ts';
export {AssistantMessageEventStream as Events} from './src/pi-ai.ts';`,
  },
  format: "esm",
  platform: "node",
  bundle: true,
  write: false,
  alias: {
    "@earendil-works/pi-ai": path.join(root, "src/pi-ai.ts"),
    "@earendil-works/pi-schema/formats": path.join(sources, "schema/src/formats/index.ts"),
    "@earendil-works/pi-schema": path.join(sources, "schema/src/index.ts"),
  },
});
const { Agent, Events } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const model = {
  id: "fixture",
  provider: "momo",
  api: "openai-completions",
  contextWindow: 65536,
  maxTokens: 4096,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const schema = {
  name: "probe",
  description: "Return a property",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: { n: { type: "integer" } },
    required: ["n"],
  },
};
const complete = { type: "text", text: "done" };
const call = (id, args, name = "probe") => ({ type: "toolCall", id, name, arguments: args });
async function trace(mode, frames, abortFirst = false) {
  let round = 0,
    session;
  const events = [],
    executed = [],
    results = [],
    controller = new AbortController();
  const record = (event) => {
    const { type } = event;
    if (type === "message_end") {
      const m = event.message;
      if (m.role === "toolResult") results.push([m.toolCallId, m.isError, m.content]);
      events.push(type + ":" + m.role);
    } else if (type === "turn_start" || type === "turn_end" || type === "agent_start" || type === "agent_end")
      events.push(type);
  };
  async function execute(id, args) {
    executed.push([id, args]);
    if (abortFirst && executed.length === 1) {
      controller.abort();
      if (mode === "reference") session.abort();
    }
    if (id === "slow") await new Promise((r) => setTimeout(r, 20));
    return String(args.n);
  }
  if (mode === "reference") {
    session = new Agent({
      initialState: { model },
      prepareNextTurnWithContext: (_turn, signal) => signal?.throwIfAborted(),
      streamFn: () => {
        const stream = new Events(),
          frame = frames[round++];
        const message = {
          role: "assistant",
          model: model.id,
          provider: model.provider,
          api: model.api,
          content: frame.content,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: model.cost },
          timestamp: 0,
          stopReason: frame.reason,
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", message, reason: frame.reason });
        stream.end();
        return stream;
      },
    });
    session.state.tools = [
      {
        ...schema,
        label: "probe",
        execute: async (id, args) => ({ content: [{ type: "text", text: await execute(id, args) }], details: {} }),
      },
    ];
    session.subscribe(record);
    await session.prompt([{ role: "user", content: "run", timestamp: 0 }]);
  } else {
    const config = { model: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens };
    session = new AgentSession(
      {
        messages: [{ role: "user", content: "run" }],
        tools: [{ type: "function", function: schema }],
        readOnlyTools: [schema.name],
        config,
        callbackModel: true,
        dbPath: ":memory:",
        scope: { runId: "differential", audience: "owner", generation: 1 },
      },
      async (method, params, push) => {
        if (method === "prepare") return { ...params, callbackModel: true };
        if (method === "tool")
          return {
            role: "tool",
            tool_call_id: params.call.id,
            content: await execute(params.call.id, JSON.parse(params.call.function.arguments)),
          };
        const frame = frames[round++];
        for (const p of frame.content) {
          if (p.type === "toolCall")
            push({
              type: "tool_calls",
              calls: [
                { type: "function", id: p.id, function: { name: p.name, arguments: JSON.stringify(p.arguments) } },
              ],
            });
          else push({ type: "text", delta: p.text });
        }
        return { stopReason: frame.reason };
      },
      record,
      controller.signal,
    );
    await session.run();
  }
  return { events, executed, results, round };
}
for (const [name, calls, reason, abort] of [
  [
    "parallel results preserve declaration order",
    [call("slow", { n: 1 }), call("fast", { n: 2 })],
    "toolUse",
    false,
  ],
  ["length truncates the entire batch", [call("a", { n: 1 }), call("b", { n: 2 })], "length", false],
  ["cancel during pending calls", [call("a", { n: 1 }), call("b", { n: 2 })], "toolUse", true],
  ["unknown and invalid calls receive paired results", [call("a", {}), call("b", {}, "unknown")], "toolUse", false],
]) {
  test("upstream differential: " + name, async () => {
    const frames = [
      { content: calls, reason },
      { content: [complete], reason: "stop" },
    ];
    assert.deepEqual(await trace("session", frames, abort), await trace("reference", frames, abort));
  });
}
