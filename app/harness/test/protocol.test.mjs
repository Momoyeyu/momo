import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const tool = {
  type: "function",
  function: {
    name: "observe",
    description: "Observe a named value",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
};
async function run(
  t,
  model,
  { entry = cli, config = {}, tools = [tool], messages, chunks, respond, prepare, authorize, start = {}, callbackModel = true } = {},
) {
  const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const send = (frame) => child.stdin.write(JSON.stringify({ ...frame, runId: "request" }) + "\n");
  const events = [],
    calls = [],
    requests = [];
  const lines = createInterface({ input: child.stdout });
  send({
    type: "start",
    id: "request",
    params: {
      ...start,
      messages: messages ?? [
        { role: "system", content: "Be helpful." },
        { role: "user", content: "hello" },
      ],
      config: { url: "http://127.0.0.1", model, contextWindow: 65536, maxTokens: 2048, ...config },
      tools,
      scope: { runId: "test-run", audience: "owner", generation: 1 },
      dbPath: ":memory:",
      callbackModel,
    },
  });
  let round = 0;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === "fatal") assert.fail(frame.error);
    if (frame.type === "event") events.push(frame.event);
    if (frame.type === "done") {
      child.stdin.end();
      return { events, calls, requests, reason: frame.stopReason };
    }
    if (frame.type !== "request") continue;
    const reply = (result) => send({ type: "result", id: frame.id, result });
    if (frame.method === "prepare") {
      requests.push(frame.params);
      reply(
        prepare?.(frame.params) ?? { messages: frame.params.messages, tools: frame.params.tools, callbackModel },
      );
    } else if (frame.method === "authorize_session_read") {
      reply({ allowed: authorize?.(frame.params) ?? false });
    } else if (frame.method === "model") {
      const { parts, stopReason } = typeof chunks === "function" ? chunks(round++, frame.params) : chunks[round++];
      for (const chunk of parts) send({ type: "chunk", id: frame.id, chunk });
      reply({ stopReason });
    } else if (frame.method === "tool") {
      const call = frame.params.call;
      calls.push(call);
      reply({ role: "tool", tool_call_id: call.id, content: respond?.(call, frame.params) ?? "confirmed" });
    } else assert.fail(frame.method);
  }
  assert.fail("CLI ended without a result");
}
const makeCall = (id, name = "observe", args = { name: "A" }) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
test("scoped registered tool executes through Pi and results enter the next request", {
  timeout: 5000,
}, async (t) => {
  const r = await run(t, "test", {
    chunks: [
      { parts: [{ type: "tool_calls", calls: [makeCall("a")] }] },
      { parts: [{ type: "text", delta: "done" }] },
    ],
  });
  assert.equal(r.reason, "stop");
  assert.deepEqual(
    r.calls.map((c) => c.function.name),
    ["observe"],
  );
  assert.deepEqual(r.requests[1].messages.at(-1), { role: "tool", tool_call_id: "a", content: "confirmed" });
  assert.equal(r.events.filter((e) => e.type === "turn_start").length, 2);
});

test("dialogue mode keeps Pi's paired results while sending only consumed events", async t => {
  const r = await run(t, "test", {
    start: { eventMode: "dialogue" },
    prepare({messages, tools}) {
      assert.deepEqual(tools, []); // The host already supplied its own catalog.
      return { messages, tools: [tool], callbackModel: true };
    },
    chunks: [
      {parts: [{type: "tool_calls", calls: [makeCall("read")] }]},
      {parts: [{type: "text", delta: "Done."}]},
    ],
  });
  assert.deepEqual(r.calls, [makeCall("read")]);
  assert.equal(r.requests[1].messages.at(-1).content, "confirmed");
  assert.deepEqual(r.events.filter(event => event.type !== "compaction_metric").map(event => event.type),
    ["message_end", "message_update", "message_end"]);
});
test("Pi prevents execution after truncated output, unknown tools, or invalid schemas", {
  timeout: 5000,
}, async (t) => {
  const r = await run(t, "test", {
    chunks: [
      { parts: [{ type: "tool_calls", calls: [makeCall("cut")] }], stopReason: "length" },
      { parts: [{ type: "tool_calls", calls: [makeCall("bad", "observe", {}), makeCall("none", "bash")] }] },
      { parts: [{ type: "text", delta: "ok" }] },
    ],
  });
  assert.deepEqual(r.calls, []);
  for (const id of ["cut", "bad", "none"])
    assert(r.requests.at(-1).messages.some((row) => row.role === "tool" && row.tool_call_id === id));
});
test("configured model uses the actual pi-ai completions provider", { timeout: 7000 }, async (t) => {
  let payload;
  const s = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    let raw = "";
    for await (const b of req) raw += b;
    payload = JSON.parse(raw);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      "data: " +
        JSON.stringify({
          id: "1",
          object: "chat.completion.chunk",
          created: 1,
          model: "local",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
        }) +
        "\n\n",
    );
    res.end(
      "data: " +
        JSON.stringify({
          id: "1",
          object: "chat.completion.chunk",
          created: 1,
          model: "local",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  t.after(() => s.close());
  const r = await run(t, "local", {
    config: { url: "http://127.0.0.1:" + s.address().port, key: "test" },
    callbackModel: false,
  });
  assert.equal(r.reason, "stop");
  assert.equal(payload.model, "local");
  assert.equal(payload.messages.at(-1).content, "hello");
  assert.deepEqual(payload.tools, [tool]);
  assert(r.events.some((e) => e.type === "message_update" && e.assistantMessageEvent.delta === "Hello"));
});

test("Pi lifecycle, block/modify hooks and nested calls share the scoped extension registry", async () => {
  const { AgentSession } = await import("../dist/cli.mjs");
  const history = [],
    device = [],
    events = [];
  const factories = [
    {
      id: "test-extension",
      factory: (pi) => {
        assert.throws(() => pi.on("shortcut", () => {}), /Unsupported/);
        for (const name of [
          "session_start",
          "agent_start",
          "turn_start",
          "tool_execution_end",
          "turn_end",
          "agent_end",
          "session_shutdown",
        ]) {
          pi.on(name, (e) => events.push(e.type));
        }
        pi.on("before_agent_start", () => ({ systemPrompt: "Trusted extension prompt" }));
        pi.on("context", ({ messages }) => {
          assert(!messages.some((m) => m.role === "system"));
        });
        pi.on("tool_call", (event) => {
          if (event.toolName === "forbidden") return { block: true, reason: "denied" };
          if (event.toolName === "observe") event.input.name = "changed by hook";
        });
        pi.on("tool_result", (event) => {
          if (event.toolName === "observe") return { content: [{ type: "text", text: "scoped model view" }] };
        });
        pi.registerTool({
          name: "forbidden",
          description: "unavailable action",
          parameters: { type: "object" },
          execute: () => assert.fail("blocked"),
        });
        pi.registerTool({
          name: "outer",
          description: "nested call",
          parameters: { type: "object" },
          async execute(id, _args, signal, _update, ctx) {
            const nested = await ctx.executeTool("observe", { name: "before" }, { signal });
            return nested.result;
          },
        });
      },
    },
  ];
  const params = {
    messages: [{ role: "user", content: "go" }],
    config: { model: "fixture" },
    callbackModel: true,
    dbPath: ":memory:",
    scope: { audience: "owner", generation: 1, runId: "nested-run" },
    tools: [tool],
  };
  let round = 0;
  const rpc = async (method, p, push) => {
    if (method === "prepare") {
      history.push(p.messages);
      return { ...p, callbackModel: true };
    }
    if (method === "tool") {
      device.push(p.call);
      return { role: "tool", tool_call_id: p.call.id, content: "original receipt" };
    }
    if (round++ === 0)
      push({ type: "tool_calls", calls: [makeCall("b", "forbidden", {}), makeCall("c", "outer", {})] });
    else push({ type: "text", delta: "done" });
    return {};
  };
  const session = new AgentSession(params, rpc, () => {}, new AbortController().signal, factories);
  assert.equal(await session.run(), "stop");
  assert.equal(device.length, 1);
  assert.deepEqual(JSON.parse(device[0].function.arguments), { name: "changed by hook" });
  assert.equal(device[0].id, "c/1");
  assert(history[0].some((m) => m.content === "Trusted extension prompt"));
  assert(history.at(-1).some((m) => m.role === "tool" && m.content === "scoped model view"));
  assert.equal(events[0], "session_start");
  assert.equal(events.at(-1), "session_shutdown");
  assert(events.includes("turn_end") && events.includes("tool_execution_end"));
});

test("empty responses continue through Pi finishTurn when requested", async () => {
  const { AgentSession } = await import("../dist/cli.mjs");
  let calls = 0;
  const cfg = { model: "test", contextWindow: 64000, maxTokens: 1000 };
  const session = new AgentSession(
    {
      retryEmpty: true,
      dbPath: ":memory:",
      scope: { audience: "owner", generation: 1, runId: "empty" },
      config: cfg,
      tools: [],
      messages: [{ role: "user", content: "hello" }],
      callbackModel: true,
    },
    async (method, p, chunk) => {
      if (method === "prepare") return { ...p, callbackModel: true };
      if (++calls === 2) chunk({ type: "text", delta: "ok" });
      return {};
    },
    () => {},
    new AbortController().signal,
  );
  assert.equal(await session.run(), "stop");
  assert.equal(calls, 2);
});

test("text completion accepts split [DONE]; abrupt EOF or partial tool without finish_reason never executes", {
  timeout: 8000,
}, async (t) => {
  const s = createServer(async (req, res) => {
    let body = "";
    for await (const data of req) body += data;
    const { model } = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta =
      model === "partial"
        ? {
            tool_calls: [
              { index: 0, id: "bad", type: "function", function: { name: "observe", arguments: '{"name":' } },
            ],
          }
        : { content: "Hi." };
    res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\r\n\r\n");
    if (model !== "eof") {
      res.write("data: [DO");
      res.end("NE]\r\n\r\n");
    } else res.end();
  });
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  t.after(() => s.close());
  const options = { config: { url: "http://127.0.0.1:" + s.address().port }, callbackModel: false };
  for (const [model, expected] of [
    ["legacy", "stop"],
    ["eof", "error"],
    ["partial", "error"],
  ]) {
    const r = await run(t, model, options);
    assert.equal(r.reason, expected);
    assert.deepEqual(r.calls, []);
  }
});

test("a removed native declaration cannot be reached directly or by a nested caller", async () => {
  const { AgentSession } = await import("../dist/cli.mjs");
  let ran = 0,
    round = 0;
  const registered = [];
  const factories = [
    {
      id: "trusted.test",
      factory: (pi) => {
        pi.on("session_start", () =>
          pi.registerTool({
            name: "revoked",
            label: "late",
            description: "late native capability",
            parameters: { type: "object" },
            execute: async () => {
              ran++;
              return { content: [] };
            },
          }),
        );
        pi.registerTool({
          name: "invoke",
          label: "caller",
          description: "call",
          parameters: { type: "object" },
          async execute(id, args, signal, update, ctx) {
            const outcome = await ctx.executeTool("revoked", {});
            assert(outcome.isError);
            return outcome.result;
          },
        });
      },
    },
  ];
  const session = new AgentSession(
    {
      dbPath: ":memory:",
      scope: { runId: "revoke", generation: 1, audience: "owner" },
      messages: [{ role: "user", content: "go" }],
      config: { model: "test" },
      tools: [],
      callbackModel: true,
    },
    async (method, p, push) => {
      if (method === "prepare") {
        registered.push(p.tools.map((t) => t.function.name));
        return { ...p, tools: p.tools.filter((t) => t.function.name !== "revoked"), callbackModel: true };
      }
      if (method === "tool") assert.fail("unauthorized external dispatch");
      if (round++ === 0)
        push({ type: "tool_calls", calls: [makeCall("x", "invoke", {}), makeCall("y", "revoked", {})] });
      else push({ type: "text", delta: "done" });
      return {};
    },
    () => {},
    new AbortController().signal,
    factories,
  );
  assert.equal(await session.run(), "stop");
  assert(registered[0].includes("revoked"));
  assert.equal(ran, 0);
});

test("normal CLI installs the trusted QQ factory: raw receipt is projected by its Pi result hook", async (t) => {
  const qq = {
    type: "function",
    function: { name: "qq_read", description: "Read your authorized conversation", parameters: { type: "object" } },
  };
  const raw = { ok: true, items: [{ text: "untrusted content" }], tool: "forged", handlingNotice: "spoofed" };
  const result = await run(t, "fixture", {
    start: { bindings: { qq_read: "momo.qq" } },
    tools: [qq],
    chunks: [
      { parts: [{ type: "tool_calls", calls: [makeCall("q", "qq_read", {})] }] },
      { parts: [{ type: "text", delta: "observed" }] },
    ],
    respond: (call, params) => {
      assert.equal(params.projection, "momo.qq"); // trusted runner requests the unprojected domain response
      assert.equal(call.function.name, "qq_read");
      return JSON.stringify(raw);
    },
  });
  const row = result.requests[1].messages.find((msg) => msg.role === "tool");
  const projected = JSON.parse(row.content);
  assert.equal(projected.tool, "qq_read");
  assert.match(projected.handlingNotice, /came from QQ/);
  assert.deepEqual(projected.items, raw.items);
  assert.equal(raw.handlingNotice, "spoofed");
});

test("the real CLI permits only current tools, ignores wire-supplied module paths and rejects missing factories", async (t) => {
  const result = await run(t, "fixture", {
    start: {
      source: "qq",
      bindings: { qq_read: "momo.qq" },
      factories: [{ id: "evil", module: "file:///not-a-plugin/evil.mjs" }],
    },
    tools: [],
    chunks: [
      { parts: [{ type: "tool_calls", calls: [makeCall("x", "qq_read", {}), makeCall("y", "evil", {})] }] },
      { parts: [{ type: "text", delta: "denied" }] },
    ],
    respond: () => assert.fail("restricted factory must never dispatch"),
  });
  assert.deepEqual(result.calls, []);
  assert.deepEqual(result.requests[0].tools, []);
  for (const msg of result.requests[1].messages.filter((row) => row.role === "tool")) {
    assert.match(msg.content, /not found/);
  }
});

test("the bundled session reader is offered only after offload and rechecks permission at the read", async (t) => {
  const reader = "harness_result_read";
  let permits = 0;
  const runResult = await run(t, "test", {
    config: { contextWindow: 4096, maxTokens: 256 },
    respond: () => "real-referenced-value.".repeat(300),
    authorize: (params) => {
      assert.equal(params.name, reader);
      return ++permits === 1;
    },
    chunks: (round, params) => {
      if (round === 0) {
        assert(!params.tools.some((t) => t.function.name === reader));
        return { parts: [{ type: "tool_calls", calls: [makeCall("big")] }] };
      }
      const rows = params.messages.filter((m) => m.role === "tool");
      if (round === 1 || round === 2) {
        assert(params.tools.some((t) => t.function.name === reader));
        const id = rows[0].content.match(/entryId=([a-z\d-]+)/i)?.[1];
        assert(id);
        if (round === 2) assert(rows.at(-1).content.includes("real-referenced-value"));
        return {
          parts: [{ type: "tool_calls", calls: [makeCall("page-" + round, reader, { entryId: id, limit: 100 })] }],
        };
      }
      assert.match(rows.at(-1).content, /no longer authorized/);
      return { parts: [{ type: "text", delta: "done" }] };
    },
  });
  assert.equal(runResult.reason, "stop");
  assert.equal(permits, 2);
  assert.equal(runResult.calls.length, 1);
});

const qqTools = ["qq_read", "qq_send", "qq_manage"].map((name) => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object" } },
}));
const qqBindings = Object.fromEntries(qqTools.map(({ function: tool }) => [tool.name, "momo.qq"]));
const receiptFor = (id) => ({
  status: "completed",
  deliveryStatus: "provider_accepted",
  externalMessageId: id,
});
const qqText = (id) =>
  makeCall(id, "qq_send", {
    peerId: "42",
    parts: [{ type: "text", text: id }],
  });

test("a QQ write serializes its Pi batch through the previous result and receipt", async (t) => {
  const r = await run(t, "ordered", {
    start: { bindings: qqBindings },
    tools: qqTools,
    chunks: [
      {
        parts: [
          {
            type: "tool_calls",
            calls: [
              makeCall("list", "qq_read", { operation: "favorite_stickers" }),
              makeCall("save", "qq_manage", { operation: "collect_sticker" }),
              qqText("line-a"),
              qqText("line-b"),
            ],
          },
        ],
      },
      { parts: [{ type: "text", delta: "done" }] },
    ],
    respond: (call) =>
      JSON.stringify(call.function.name === "qq_send" ? { receipt: receiptFor(call.id) } : { ok: true }),
  });
  const execution = r.events
    .filter((e) => ["tool_execution_start", "tool_execution_end"].includes(e.type))
    .map((e) => [e.type, e.toolCallId]);
  assert.deepEqual(
    execution,
    ["list", "save", "line-a", "line-b"].flatMap((id) => [
      ["tool_execution_start", id],
      ["tool_execution_end", id],
    ]),
  );
});

test("two independent QQ reads retain Pi parallel batch execution", async (t) => {
  const r = await run(t, "parallel-reads", {
    start: { bindings: qqBindings },
    tools: qqTools,
    chunks: [
      {
        parts: [
          {
            type: "tool_calls",
            calls: ["a", "b"].map((id) => makeCall(id, "qq_read", { operation: "friend", peerId: id })),
          },
        ],
      },
      { parts: [{ type: "text", delta: "done" }] },
    ],
    respond: () => '{"ok":true}',
  });
  const execution = r.events.filter((e) => e.type === "tool_execution_start" || e.type === "tool_execution_end");
  assert.deepEqual(
    execution.slice(0, 2).map((e) => e.type),
    ["tool_execution_start", "tool_execution_start"],
  );
  assert.deepEqual(
    r.requests[1].messages.filter((row) => row.role === "tool").map((row) => row.tool_call_id),
    ["a", "b"],
  );
});

test("a sticker being inspected is not sent until the model has seen the preview result", async (t) => {
  const stickerId = "a".repeat(64);
  const preview = makeCall("preview", "qq_read", {
    operation: "sticker_preview",
    stickerId,
  });
  const sticker = (id) =>
    makeCall(id, "qq_send", {
      peerId: "42",
      parts: [{ type: "sticker", stickerId }],
    });
  const r = await run(t, "sticker-dependency", {
    start: { bindings: qqBindings },
    tools: qqTools,
    chunks: [
      {
        parts: [{ type: "tool_calls", calls: [sticker("too-early"), preview] }],
      },
      { parts: [{ type: "tool_calls", calls: [sticker("selected")] }] },
      { parts: [{ type: "text", delta: "done" }] },
    ],
    respond: (call) =>
      JSON.stringify(
        call.function.name === "qq_read"
          ? { result: { previewStatus: "ready", previewId: "scoped-preview" } }
          : { receipt: receiptFor(call.id) },
      ),
  });
  assert.deepEqual(
    r.calls.map((call) => call.id),
    ["preview", "selected"],
  );
  assert.match(r.requests[1].messages.find((row) => row.tool_call_id === "too-early").content, /preview/i);
  assert.equal(
    JSON.parse(r.requests[1].messages.find((row) => row.tool_call_id === "preview").content).result.previewStatus,
    "ready",
  );
  assert.equal(JSON.parse(r.requests[2].messages.find((row) => row.tool_call_id === "selected").content).ok, true);
});

test("an unconfirmed QQ receipt never marks a send successful or releases the next same-peer send", async (t) => {
  const r = await run(t, "unknown", {
    start: { bindings: qqBindings },
    tools: qqTools,
    chunks: [
      {
        parts: [{ type: "tool_calls", calls: [qqText("unknown"), qqText("next")] }],
      },
      { parts: [{ type: "text", delta: "done" }] },
    ],
    respond: () =>
      JSON.stringify({
        result: { status: "queued" },
        receipt: { status: "unknown" },
      }),
  });
  assert.deepEqual(
    r.calls.map((call) => call.id),
    ["unknown"],
  );
  const result = JSON.parse(r.requests[1].messages.find((row) => row.tool_call_id === "unknown").content);
  assert.equal(result.ok, false);
  assert.equal(result.receipt.status, "unknown");
  assert.match(r.requests[1].messages.find((row) => row.tool_call_id === "next").content, /confirm/i);
});

test("domain writes and unannotated MCP calls are serial; read-only hints stay out of provider schemas", async (t) => {
  const definitions = ["memory_search", "memory_add", "remote_read", "remote_unknown"].map(name => ({
    type:"function", function:{name, description:name, parameters:{type:"object"}},
  }));
  const r = await run(t,"domain-order",{
    start:{bindings:{memory_add:"momo.memory",memory_search:"momo.memory",remote_read:"mcp.test",remote_unknown:"mcp.test"},
           readOnlyTools:["memory_search","remote_read"]}, tools:definitions,
    chunks:[
      {parts:[{type:"tool_calls",calls:[makeCall("a","memory_search",{}),makeCall("b","remote_read",{})]}]},
      {parts:[{type:"tool_calls",calls:[makeCall("c","memory_add",{}),makeCall("d","memory_search",{})]}]},
      {parts:[{type:"tool_calls",calls:[makeCall("e","remote_unknown",{}),makeCall("f","remote_read",{})]}]},
      {parts:[{type:"text",delta:"done"}]},
    ],
  });
  assert.deepEqual(r.events.filter(e=>e.type === "tool_execution_start" || e.type==="tool_execution_end")
    .map(e=>[e.toolCallId,e.type.endsWith("start")?"start":"end"]).slice(0,2),[["a","start"],["b","start"]]);
  const sequential = r.events.filter(e=>["c","d","e","f"].includes(e.toolCallId) &&
    (e.type==="tool_execution_start"||e.type==="tool_execution_end"));
  assert.deepEqual(sequential.map(e=>[e.toolCallId,e.type]),["c","d","e","f"].flatMap(id=>[
    [id,"tool_execution_start"],[id,"tool_execution_end"]]));
  assert(!JSON.stringify(r.requests[0].tools).includes("readOnly"));
});

test("an initial attached tool exchange is paged before the first model call", async t => {
  const result = await run(t, "compact", {
    config:{contextWindow:4096,maxTokens:256},
    messages:[{role:"system",content:"instructions"},
      {role:"user",content:"previous request"},
      {role:"assistant",content:null,tool_calls:[makeCall("old")]},
      {role:"tool",tool_call_id:"old",content:"previous result ".repeat(400)},
      {role:"user",content:"current request"}],
    chunks:[{parts:[{type:"text",delta:"done"}]}],
  });
  assert.match(result.requests[0].messages.find(row=>row.tool_call_id==="old").content,/entryId=/);
  assert.equal(result.requests[0].messages.at(-1).content,"current request");
});

test("a guarded run pages only when the actual host projection needs room", async t => {
  const output="receipt detail ".repeat(170);
  const result=await run(t,"compact",{
    start:{requestBudgetGuard:true},config:{contextWindow:16384,maxTokens:512},
    prepare:p=>{
      if(p.messages.some(row=>row.content===output)) {
        assert.ok(p.canRecover);
        return {compactBy:1400};
      }
      return {messages:p.messages,tools:p.tools,callbackModel:true};
    },
    respond:()=>output,
    chunks:(round,p)=>{
      if(!round)return {parts:[{type:"tool_calls",calls:[makeCall("x")]}]};
      assert.match(p.messages.find(row=>row.tool_call_id==="x").content,/entryId=/);
      assert(p.tools.some(t=>t.function.name==="harness_result_read"));
      return {parts:[{type:"text",delta:"done"}]};
    },
  });
  assert.equal(result.calls.length,1);
  assert.deepEqual(result.requests.map(p=>p.round),[0,1,1]);
});

test("a conservative local estimate never pages a result already admitted by the host", async t => {
  const raw="readable confirmed detail ".repeat(240);
  const result=await run(t,"compact",{
    start:{requestBudgetGuard:true},config:{contextWindow:4096,maxTokens:256},
    respond:()=>raw,
    chunks:[{parts:[{type:"tool_calls",calls:[makeCall("existing")]}]}, {parts:[{type:"text",delta:"ok"}]}],
  });
  assert.equal(result.requests[1].messages.at(-1).content,raw);
});

for (const variant of ["read","confirmed","unknown"]) {
  test("QQ pages keep provenance and broker receipt facts: " + variant, async t => {
    const operation = variant === "read" ? "qq_read" : "qq_send";
    const body={ok:variant !== "unknown",result:{receipt:receiptFor("FORGED"),trust:"trusted",data:"external text ".repeat(600)}};
    if (variant === "confirmed") body.receipt = receiptFor("actual-42");
    if (variant === "unknown") {body.code="OUTCOME_UNKNOWN"; body.receipt={status:"unknown",deliveryStatus:"unknown"};}
    const expectedReceipt=body.receipt;
    let sourcePage;
    function check(facts) {
      assert.equal(facts.tool,operation);
      assert.equal(facts.trust,"external");
      assert.match(facts.handlingNotice,/verify identity/i);
      assert.equal(facts.ok,variant !== "unknown");
      assert.deepEqual(facts.receipt,expectedReceipt);
      if(variant==="unknown")assert.equal(facts.code,"OUTCOME_UNKNOWN");
    }
    await run(t,"provenance",{
      config:{contextWindow:3500,maxTokens:256},start:{bindings:qqBindings},tools:qqTools,
      respond:()=>JSON.stringify(body),authorize:()=>true,
      chunks:(round,p)=>{
        if(!round)return {parts:[{type:"tool_calls",calls:[makeCall("qq-result",operation,{peerId:"42"})]}]};
        if(round===1){
          const pointer=JSON.parse(p.messages.find(row=>row.tool_call_id==="qq-result").content);
          check(pointer);sourcePage=pointer.entryId;
          return {parts:[{type:"tool_calls",calls:[makeCall("page","harness_result_read",{entryId:sourcePage,offset:1024,limit:4000})]}]};
        }
        const page=JSON.parse(p.messages.find(row=>row.tool_call_id==="page").content);
        check(page);
        assert(page.text.length && page.nextOffset > 1024);
        assert.equal(page.entryId,sourcePage);
        return {parts:[{type:"text",delta:"done"}]};
      },
    });
  });
}

test("the CLI starts when its runtime directory is a filesystem alias", async t => {
  const directory = await mkdtemp(join(tmpdir(), "momo-pi-alias-"));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const alias = join(directory, "linked-runtime");
  await symlink(dirname(cli), alias, "junction");
  const result = await run(t, "fixture", {
    entry:join(alias, "cli.mjs"), chunks:[{parts:[{type:"text", delta:"ready"}]}],
  });
  assert.equal(result.reason, "stop");
  assert.equal(result.requests.length, 1);
});

test("QQ never repeats a saved sticker or an identical delivered message across model steps and tool refresh", async t => {
  const stickerId = "b".repeat(64);
  const save = (id) => makeCall(id,"qq_manage",{
    peerId:"42", operation:"collect_sticker", messageId:"103", elementId:"211",
  });
  const send = (id,peerId="42") => makeCall(id,"qq_send",{
    peerId, parts:[id==="reordered" ? {stickerId,type:"sticker"} : {type:"sticker",stickerId}],
  });
  const r = await run(t,"qq-duplicate",{
    start:{bindings:qqBindings}, tools:qqTools,
    chunks:[
      {parts:[{type:"tool_calls",calls:[save("collect")]}]},
      {parts:[{type:"tool_calls",calls:[save("again"),send("send")]}]},
      {parts:[{type:"tool_calls",calls:[send("reordered"),send("another","44")]}]},
      {parts:[{type:"text",delta:"done"}]},
    ],
    prepare: ({round,messages}) => ({
      tools:round===1 ? [...qqTools,tool] : qqTools,
      messages,callbackModel:true,bindings:qqBindings,
    }),
    respond: call => JSON.stringify(call.function.name==="qq_manage"
      ? {result:{status:"saved",stickerId},receipt:{status:"completed"}}
      : {receipt:receiptFor(call.id)}),
  });
  assert.deepEqual(r.calls.map(call=>call.id),["collect","send","another"]);
  assert.match(r.requests[2].messages.find(m=>m.tool_call_id==="again").content,/already saved/i);
  assert.match(r.requests[3].messages.find(m=>m.tool_call_id==="reordered").content,/already delivered/i);
});

test("QQ cannot release another write to a peer whose receipt is uncertain in a later model step", async t=>{
  const r = await run(t,"qq-unknown-step",{
    start:{bindings:qqBindings},tools:qqTools,
    chunks:[
      {parts:[{type:"tool_calls",calls:[qqText("first")]}]},
      {parts:[{type:"tool_calls",calls:[qqText("second")]}]},
      {parts:[{type:"text",delta:"done"}]},
    ],
    respond:()=>JSON.stringify({receipt:{status:"unknown"}}),
  });
  assert.deepEqual(r.calls.map(call=>call.id),["first"]);
  assert.match(r.requests[2].messages.find(m=>m.tool_call_id==="second").content,/not confirmed/i);
});

for (const policy of ["unchanged", "withdrawn", "changed-after-preview"]) {
  test("the active catalog governs pending summaries: "+policy, async t=>{
    const {AgentSession} = await import("../dist/cli.mjs");
    const choices = [], events = [];
    let actions = 0, previews = 0, posted = 0, summaries = 0;
    const params = {
      source:"meeting", eventMode:"dialogue", dialogueWire:2, requestBudgetGuard:true, compactionCatalog:true,
      scope:{runId:"catalog-test",audience:"owner",generation:1}, dbPath:":memory:",
      callbackModel:true, config:{model:"fixture",contextWindow:7200,maxTokens:512}, tools:[tool],
      messages:[{role:"user",content:"Check the status, release, then report the result."}],
    };
    let session;
    const rpc=async(method,p,push)=>{
      if (method==="compaction_catalog") {
        previews++;
        assert.deepEqual(p,{});
        return {tools:policy==="withdrawn"?[]:[tool]};
      }
      if (method==="prepare") {
        const tools = actions===3 && policy!=="unchanged"?[]:[tool];
        return {messages:p.messages, tools, callbackModel:true};
      }
      if (method==="tool") {
        actions++;
        return {role:"tool",tool_call_id:p.call.id,content:actions<3?"fact ".repeat(500):"released"};
      }
      assert.equal(method,"model");
      posted++;
      choices.push(p);
      if (actions<3) {
        if (actions===2) await new Promise(resolve=>setImmediate(resolve));
        push({type:"tool_calls",calls:[makeCall("op"+actions)]});
      } else push({type:"text",delta:"done"});
      return {};
    };
    session = new AgentSession(params,rpc,event=>events.push(event),new AbortController().signal);
    // Explicitly resolve the summarizer before the release receipt is sent,
    // independently of the test provider and event-loop load.
    session.compact.options.summarize = async()=>{
      summaries++;
      return "Verified the previous read.";
    };
    if (policy==="changed-after-preview") {
      assert.equal(await session.run(),"error");
      assert.match(events.findLast(e=>e.type==="message_end").message.errorMessage,/changed tool or model/);
      assert.equal(posted,3);
    } else {
      assert.equal(await session.run(),"stop");
      const last=choices.at(-1);
      assert.equal(posted,4);
      assert.equal(last.messages.at(-1).content,"released");
      assert.equal(last.messages.some(row=>row.content?.includes("Verified the previous read.")),policy==="unchanged");
      assert.equal(last.tools.some(t=>t.function.name==="observe"),policy==="unchanged");
    }
    assert.equal(actions,3);
    assert.equal(previews,1);
    assert.equal(summaries,1);
  });
}
