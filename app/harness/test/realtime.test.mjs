import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { AgentSession, createPiEndpoint } from "../dist/cli.mjs";

const messages = [
  { role: "system", content: "Stay in the approved window." },
  { role: "user", content: "Show me the button." },
];
const tool = {
  type: "function",
  function: {
    name: "observe",
    description: "Look at this panel",
    parameters: {
      type: "object",
      properties: { label: { type: "string" } },
      additionalProperties: false,
      required: ["label"],
    },
  },
};
const reply = (text) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});
const call = {
  type: "function_call",
  status: "completed",
  name: "observe",
  arguments: '{"label":"Next"}',
  call_id: "look",
};
const result = {
  prompt: "synthetic",
  image:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
};

async function fixture(t, respond, beforeReady = () => {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const trace = { requests: [], commands: [], headers: [], sockets: [], events: [], dispatches: [] };
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  server.on("connection", (socket, request) => {
    trace.headers.push({ auth: request.headers.authorization, path: request.url });
    trace.sockets.push(socket);
    function send(event) {
      socket.send(JSON.stringify(event));
    }
    socket.on("error", () => {});
    beforeReady();
    send({ type: "session.created", session: { id: "synthetic" } });
    socket.on("message", (data) => {
      const row = JSON.parse(data.toString());
      trace.commands.push(row.type);
      if (row.type !== "response.create") return;
      if ("parallel_tool_calls" in row.response) {
        send({ type: "error", error: { message: "Unsupported parameter for this model." } });
        return;
      }
      const index = trace.requests.push(row.response);
      const id = "resp-" + index;
      const response = { id, metadata: row.response.metadata };
      const done = (output, status = "completed") =>
        send({
          type: "response.done",
          response: {
            ...response,
            output,
            status,
            usage: {
              input_tokens: 30,
              output_tokens: 10,
              total_tokens: 40,
              input_token_details: { cached_tokens: 2 },
            },
          },
        });
      send({ type: "response.created", response });
      respond({ socket, index, id, done, send, response });
    });
  });
  await once(server, "listening");
  const config = {
    url: "http://127.0.0.1:" + server.address().port + "/v1/realtime",
    key: "fixture-only",
    model: "example model",
    contextWindow: 32768,
    maxTokens: 1024,
  };
  trace.config = config;
  trace.abort = new AbortController();
  trace.run = async (prepare = () => ({})) => {
    const params = {
      dbPath: ":memory:",
      scope: { audience: "owner", generation: 1, runId: "only-this-turn" },
      source: "meeting",
      config,
      messages,
      tools: [tool],
      callbackModel: false,
    };
    const session = new AgentSession(
      params,
      async (method, args) => {
        if (method === "prepare")
          return { messages: args.messages, tools: args.tools, callbackModel: false, ...(await prepare(args)) };
        if (method === "authorize_session_read") return { allowed: false };
        if (method === "tool") {
          trace.dispatches.push(args.call);
          return { role: "tool", tool_call_id: args.call.id, content: '{"match":"unique"}' };
        }
        assert.fail("Unexpected RPC " + method);
      },
      (event) => trace.events.push(event),
      trace.abort.signal,
    );
    return session.run();
  };
  trace.complete = async (params = {}) => {
    const { promise, resolve } = Promise.withResolvers();
    const endpoint = createPiEndpoint((frame) => resolve(frame));
    endpoint.receive({
      type: "complete",
      id: "one",
      params: {
        config,
        timeoutMs: 2000,
        payload: { model: config.model, stream: false, messages, max_tokens: 30 },
        ...params,
      },
    });
    try {
      return await promise;
    } finally {
      endpoint.close();
    }
  };
  return trace;
}

test("Realtime reuses one connection across a tool and gets fresh authorized context on every request", async (t) => {
  const trace = await fixture(t, ({ index, send, id, done }) => {
    if (index === 1) {
      send({
        type: "response.function_call_arguments.delta",
        response_id: id,
        delta: '{"label":"untrusted partial"}',
      });
      done([call]);
    } else {
      for (const delta of ["It", " is here."])
        send({ type: "response.output_text.delta", response_id: id, delta });
      done([reply("It is here.")]);
    }
  });
  const reason = await trace.run((args) =>
    trace.dispatches.length
      ? {
          tools: [],
          messages: [
            ...args.messages,
            {
              role: "user",
              content: [
                { type: "text", text: result.prompt },
                { type: "image_url", image_url: { url: result.image } },
              ],
            },
          ],
        }
      : {},
  );
  assert.equal(reason, "stop");
  assert.equal(trace.sockets.length, 1);
  assert.equal(trace.headers[0].auth, "Bearer fixture-only");
  const actual = new URL(trace.headers[0].path, "http://localhost");
  assert.equal(actual.pathname, "/v1/realtime");
  assert.equal(actual.searchParams.get("model"), trace.config.model);
  assert.equal(trace.requests.length, 2);
  assert.equal(trace.dispatches.length, 1);
  assert.deepEqual(JSON.parse(trace.dispatches[0].function.arguments), { label: "Next" });
  const [first, second] = trace.requests;
  assert.deepEqual(first.output_modalities, ["text"]);
  assert.equal("parallel_tool_calls" in first, false);
  assert.equal(first.conversation, "none");
  assert.equal(second.conversation, "none");
  assert.equal(first.max_output_tokens, 1024);
  assert.deepEqual(first.tools, [{ ...tool.function, type: "function" }]);
  assert.equal(first.input.at(-1).content[0].text, messages[1].content);
  assert.ok(!JSON.stringify(first).includes(result.image));
  assert.deepEqual(second.tools, []);
  assert.equal(second.input.filter((row) => row.type === "function_call").length, 1);
  assert.equal(second.input.find((row) => row.type === "function_call_output").output, '{"match":"unique"}');
  assert.deepEqual(second.input.at(-1).content.at(-1), { type: "input_image", image_url: result.image });
  assert.ok(!JSON.stringify(trace.requests).includes("fixture-only"));
  const deltas = trace.events
    .filter((event) => event.type === "message_update")
    .map((e) => e.assistantMessageEvent)
    .filter((e) => e.type === "text_delta")
    .map((e) => e.delta);
  assert.equal(deltas.join(""), "It is here.");
  assert.deepEqual(trace.commands, ["response.create", "response.create"]);
});

function screenRead(args) {
  const content = [{ type: "image_url", image_url: { url: result.image } }];
  return { tools: [], messages: [...args.messages, { role: "user", content }] };
}

test("the first observation is authorized after the handshake, including a revoked screen reaction", async (t) => {
  let allowed = true, preparations = 0;
  const trace = await fixture(t, ({ done }) => done([reply("unexpected")]), () => { allowed = false; });
  await trace.run((args) => {
    preparations++;
    return allowed ? screenRead(args) : { stop: true };
  });
  assert.equal(preparations, 1);
  assert.equal(trace.sockets.length, 1);
  assert.equal(trace.requests.length, 0);
  assert.equal(trace.dispatches.length, 0);
});

test("an idle disconnect during preparation cannot replay a tool receipt or frame on a new connection", async (t) => {
  const trace = await fixture(t, ({ index, done }) => done(index === 1 ? [call] : [reply("unexpected")]));
  let projected = false;
  const reason = await trace.run(async (args) => {
    if (!args.messages.some((m) => m.role === "tool")) return {};
    const socket = trace.sockets[0];
    const closed = once(socket, "close");
    socket.close();
    await closed;
    // The server can observe the FIN one poll before the local client.
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    projected = true;
    return screenRead(args);
  }).catch(() => "error");
  assert.ok(projected);
  assert.equal(reason, "error");
  assert.equal(trace.sockets.length, 1);
  assert.equal(trace.requests.length, 1);
  assert.equal(trace.dispatches.length, 1);
  assert.ok(!JSON.stringify(trace.requests).includes(result.image));
});

test("standalone completion and visual verification are stateless and account for all tokens", async (t) => {
  const trace = await fixture(t, ({ done }) => done([reply("OK")]));
  const frame = await trace.complete();
  assert.equal(frame.type, "done", JSON.stringify(frame));
  assert.equal(frame.result.message.content, "OK");
  assert.equal(frame.result.usage.prompt_tokens, 30);
  assert.equal(frame.result.usage.completion_tokens, 10);
  assert.equal(frame.result.usage.prompt_cache_hit_tokens, 2);
  assert.equal(trace.requests[0].max_output_tokens, 30);
  assert.equal(trace.requests[0].conversation, "none");
  assert.deepEqual(trace.requests[0].output_modalities, ["text"]);
});

for (const mode of [
  "failed",
  "incomplete",
  "invalid",
  "truncated",
  "unknown",
  "duplicate",
  "other-turn",
  "wrong-metadata",
  "service-error",
]) {
  test("no effect is emitted after " + mode + " Realtime output", async (t) => {
    const trace = await fixture(t, ({ send, done, socket, response }) => {
      const toolData = { ...call, arguments: '{"label":"private-diagnostic"}' };
      if (mode === "service-error") send({ type: "error", error: { message: "private-diagnostic" } });
      else if (mode === "other-turn" || mode === "wrong-metadata")
        send({
          type: "response.done",
          response: {
            ...response,
            ...(mode === "other-turn" ? { id: "other" } : { metadata: { wrong: "turn" } }),
            status: "completed",
            output: [toolData],
          },
        });
      else if (mode === "duplicate") done([toolData, toolData]);
      else if (mode === "invalid") done([{ ...toolData, arguments: "{" }]);
      else if (mode === "unknown") done([{ ...toolData, name: "not_authorized" }]);
      else if (mode === "truncated") {
        send({ type: "response.output_item.done", item: toolData });
        socket.close();
      } else done([toolData], mode);
    });
    const reason = await trace.run().catch(() => "error");
    assert.equal(reason, "error");
    assert.equal(trace.dispatches.length, 0);
    assert.equal(trace.requests.length, 1);
    assert.ok(!JSON.stringify(trace.events).includes("private-diagnostic"));
    assert.ok(!JSON.stringify(trace.events).includes("fixture-only"));
  });
}

test("interruption cancels the matching response and ignores late actions", async (t) => {
  const trace = await fixture(t, ({ send, id }) => {
    send({ type: "response.function_call_arguments.done", response_id: id, arguments: call.arguments });
    setTimeout(() => trace.abort.abort(), 15);
  });
  await trace.run().catch(() => {});
  if (trace.sockets[0] && trace.sockets[0].readyState !== 3) await once(trace.sockets[0], "close");
  assert.deepEqual(trace.commands, ["response.create", "response.cancel"]);
  assert.equal(trace.dispatches.length, 0);
});

test("a second independent turn never inherits session state or a previous frame", async (t) => {
  const trace = await fixture(t, ({ done }) => done([reply("OK")]));
  trace.config.key = "";
  for (let index = 0; index < 2; index++) assert.equal((await trace.complete()).type, "done");
  assert.equal(trace.sockets.length, 2);
  assert.ok(trace.headers.every((header) => !header.auth));
  assert.deepEqual(trace.requests[0].input, trace.requests[1].input);
});

test("untrusted remote media and raw audio are not forwarded through this provider", async (t) => {
  const trace = await fixture(t, ({ done }) => done([reply("OK")]));
  for (const part of [
    { type: "input_audio", input_audio: { data: "private-diagnostic" } },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,UklGRgAAAABXQVZF" } },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,QkJCQg==" } },
    { type: "image_url", image_url: { url: result.image.replace("image/png", "image/jpeg") } },
    { type: "image_url", image_url: { url: result.image.replace("image/png", "image/webp") } },
    { type: "image_url", image_url: { url: result.image + "=" } },
    { type: "image_url", image_url: { url: "https://example.invalid/remote.png" } },
  ]) {
    const frame = await trace.complete({
      payload: { model: trace.config.model, messages: [{ role: "user", content: [part] }] },
    });
    assert.equal(frame.type, "fatal");
    assert.ok(!JSON.stringify(frame).includes("private-diagnostic"));
  }
  assert.equal(trace.sockets.length, 0);
});

test("reject credentials in the address, queries and fragments before opening any connection", async (t) => {
  const trace = await fixture(t, ({ done }) => done([reply("unexpected")]));
  const base = trace.config.url;
  for (const url of [
    base + "?key=private-diagnostic",
    base + "#private-diagnostic",
    base.replace("http://", "http://private-diagnostic@"),
  ]) {
    const frame = await trace.complete({ config: { ...trace.config, url } });
    assert.equal(frame.type, "fatal");
    assert.ok(!JSON.stringify(frame).includes("private-diagnostic"));
  }
  assert.equal(trace.sockets.length, 0);
});

test("a cancelled request must not leave a socket waiting for session.created", async (t) => {
  const pending = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const client of pending.clients) client.terminate();
    pending.close();
  });
  await once(pending, "listening");
  const trace = await fixture(t, () => assert.fail("unexpected destination"));
  trace.config.url = "http://127.0.0.1:" + pending.address().port + "/v1/realtime";
  const connected = once(pending, "connection");
  let preparations = 0;
  const running = trace.run((args) => { preparations++; return screenRead(args); }).catch(() => "aborted");
  const [socket] = await connected;
  const ended = once(socket, "close");
  trace.abort.abort();
  await ended;
  await running;
  assert.equal(preparations, 0);
  assert.equal(trace.dispatches.length, 0);
});

test("unsupported settings do not open a foreground connection or consume a frame", async (t) => {
  const trace = await fixture(t, ({ done }) => done([reply("unexpected")]));
  trace.config.thinking = true;
  let projections = 0;
  await trace.run((args) => { projections++; return screenRead(args); }).catch(() => {});
  assert.equal(projections, 0);
  assert.equal(trace.sockets.length, 0);
});

test("an upgrade redirect never forwards a key or a message", async (t) => {
  const trace = await fixture(t, () => assert.fail("leaked request"));
  const redirect = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient(_info, cb) {
      cb(false, 302, "Moved", { Location: trace.config.url.replace("http:", "ws:") });
    },
  });
  t.after(() => redirect.close());
  await once(redirect, "listening");
  const config = { ...trace.config, url: "http://127.0.0.1:" + redirect.address().port + "/v1/realtime" };
  const frame = await trace.complete({ config });
  assert.equal(frame.type, "fatal");
  assert.ok(!JSON.stringify(frame).includes(config.key));
  assert.equal(trace.sockets.length, 0);
});

test("tool data from the previous step cannot become a click on the next one", async (t) => {
  let previous;
  const trace = await fixture(t, ({ response, index, send, done }) => {
    if (index === 1) {
      previous = response;
      done([call]);
    } else {
      send({ type: "response.done", response: { ...previous, status: "completed", output: [call] } });
    }
  });
  const reason = await trace.run().catch(() => "error");
  assert.equal(reason, "error");
  assert.equal(trace.requests.length, 2);
  assert.equal(trace.dispatches.length, 1);
});

test("a failed transport between text and a function cannot emit a fabricated completion", async (t) => {
  const trace = await fixture(t, ({ id, send, done }) => {
    send({ type: "response.output_text.delta", response_id: id, delta: "Wait." });
    done([reply("Changed."), call]);
  });
  const reason = await trace.run().catch(() => "error");
  assert.equal(reason, "error");
  assert.equal(trace.dispatches.length, 0);
});
