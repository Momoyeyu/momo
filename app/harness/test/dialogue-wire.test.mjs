import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../dist/cli.mjs";

const tool = {
  type: "function",
  function: {
    name: "observe",
    description: "Read",
    parameters: { type: "object", properties: { value: { type: "string" } } },
  },
};

function start(source = "meeting") {
  return {
    eventMode: "dialogue", dialogueWire: 2, plainTextStart: true,
    source, dbPath: ":memory:", scope: { audience: "owner", runId: "run", generation: 1 },
    config: { model: "test", url: "http://fixture.invalid" },
    messages: [{ role: "system", content: "initial" }, { role: "user", content: "hello" }],
    tools: [tool], bindings: { observe: "momo.dialogue" }, readOnlyTools: ["observe"],
    callbackModel: true,
  };
}

async function checkInstantMessage(t, source) {
  const directory = mkdtempSync(join(tmpdir(), "im-reply-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const params = { ...start(source), dbPath: join(directory, "journal.db") };
  params.scope = { ...params.scope, audience: "external", accountId: "app", peerId: "chat" };
  const answer = "Hi!\n<momo-break/>\n再见。";
  params.messages.splice(1, 0,
    { role: "user", content: "old input" },
    { role: "assistant", content: "private historical reply" },
  );
  const events = [], calls = [], requests = [];
  const rpc = async (method, packet, push) => {
    if (method === "prepare") {
      requests.push(packet);
      if (!packet.round) return { initialMessages: true, initialCatalog: true, callbackModel: true };
      // Withdraw the tool before the next model step.
      return { messages: packet.messages, tools: [], bindings: {}, readOnlyTools: [], callbackModel: true };
    }
    if (method === "tool") {
      calls.push(packet.call.id);
      return { role: "tool", tool_call_id: packet.call.id, content: "read result" };
    }
    assert.equal(method, "model");
    if (packet.round === 0) {
      assert.deepEqual(packet.messages, params.messages);
      assert.deepEqual(packet.tools, [tool]);
    } else {
      assert.deepEqual(packet.tools, []);
    }
    if (packet.round < 2) {
      push({ type: "text", delta: "private commentary" });
      push({ type: "tool_calls", calls: [{
        id: "call-" + packet.round, type: "function",
        function: { name: "observe", arguments: JSON.stringify({ value: "secret argument" }) },
      }] });
    } else {
      push({ type: "text", delta: "<think>private" });
      push({ type: "text", delta: " thought</think>Hi!<ANALY" });
      push({ type: "text", delta: "SIS>private again</analysis>\n<momo-" });
      push({ type: "text", delta: "break/>\n再见。" });
    }
    return { reasoning: { reasoning_content: "internal" }, usage: { prompt_tokens: 12 } };
  };
  const session = new AgentSession(params, rpc, event => events.push(event), new AbortController().signal);
  assert.equal(await session.run(), "stop");
  assert.deepEqual(calls, ["call-0"]);
  assert.equal(requests[0].initialMessages, true);
  assert.equal("messages" in requests[0], false);
  assert.equal(requests[1].messages.at(-1).content, "read result");
  assert.equal(requests[1].messages.at(-2).content, "private commentary");
  assert.equal(requests[2].messages.at(-1).tool_call_id, "call-1");
  assert.doesNotMatch(JSON.stringify(events), /private|secret argument|internal/);
  assert.equal(events.some(event => event.type === "message_update"), false);
  const summaries = events.filter(event => event.type === "message_end").map(event => event.message);
  assert.equal(summaries.length, 3);
  assert.deepEqual(summaries[0].content, [{ type: "toolCall", name: "observe" }]);
  assert.deepEqual(summaries.at(-1).content, [{ type: "text", text: answer }]);
  assert.equal(summaries.at(-1).usage.input, 12);

  const db = new DatabaseSync(params.dbPath, {readOnly: true});
  try {
    const journal = db.prepare("SELECT body FROM pi_harness_entries ORDER BY ordinal").all()
      .map(row => JSON.parse(row.body).message);
    assert.doesNotMatch(JSON.stringify(journal), /private commentary|private thought|private again|internal/);
    assert.deepEqual(journal.at(-1).content, [{type: "text", text: answer}]);
    assert.deepEqual(journal.filter(row => row.role === "toolResult").map(row => row.toolCallId),
      ["call-0", "call-1"]);
  } finally {
    db.close();
  }
}

for (const source of ["qq", "im"]) {
  test(source + " keeps ordered tools, scoped permissions and only settled public replies",
    t => checkInstantMessage(t, source));
}

test("provider IDs cannot select a Pi runtime mode", () => {
  for (const source of ["feishu", "random", "IM", "im:tenant", null]) {
    assert.throws(() => new AgentSession(start(source), assert.fail, assert.fail, new AbortController().signal),
      /source/i);
  }
});

test("IM legacy wire and custom hooks cannot forward private provider events", async () => {
  const cases = [
    ["OK <THINKING>hidden<analysis>nested</analysis></thinking>done", "OK done"],
    ["hello<reasoning >hidden", "hello"],
    ["<analysis>hidden</think>wrong", ""],
    ["missing opener</analysis>unsafe", ""],
    ["Show `<think>` or 「<analysis>」", "Show `<think>` or 「<analysis>」"],
    ["<reasoning>hidden</reasoning>first\n<momo-break/>\nsecond", "first\n<momo-break/>\nsecond"],
    ["<think>hidden</think>OK<tool_code>private-args</tool_code>", "OK"],
    ["`<tool_code>` is literal", "`<tool_code>` is literal"],
    ["unfinished", "", "length"],
  ];
  for (const source of ["qq", "im"]) {
    for (const [raw, expected, reason = "stop"] of cases) {
      const params = { ...start(source), dialogueWire: 1 };
      params.messages.unshift({ role: "assistant", content: "old response" });
      const events = [], seen = [];
      const hooks = source === "qq" ? [] : [{ id: "reviewed", factory(pi) {
        pi.on("message_update", e => seen.push(e.assistantMessageEvent.type));
      }}];
      const rpc = async (method, packet, push) => {
        if (method === "prepare") return { ...packet, callbackModel: true, streamLocalOutput: true };
        assert.equal(method, "model");
        for (const delta of raw) push({type: "text", delta});
        return {stopReason: reason, reasoning: {reasoning_content: "hidden"}};
      };
      const session = new AgentSession(params, rpc, event => events.push(event), new AbortController().signal, hooks);
      assert.equal(await session.run(), reason);
      if (hooks.length) assert.ok(seen.includes("text_delta"));
      assert.deepEqual(events.filter(e => e.type !== "compaction_metric").map(e => e.type), ["message_end"]);
      const answer = events.find(e => e.type === "message_end").message;
      assert.deepEqual(answer.content, expected ? [{type: "text", text: expected}] : [], raw);
      assert.doesNotMatch(JSON.stringify(events), /hidden|private-args|old response/);
    }
  }
});

test("IM SSE drops intermediate narration and ungranted tool attempts without losing reply boundaries", async t => {
  const params = { ...start("im"), callbackModel: false, tools: [], bindings: {}, readOnlyTools: [] };
  const requests = [], events = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const first = requests.length === 1;
    const parts = first ? [
      {role:"assistant", content:"intermediate commentary"},
      {tool_calls:[{index:0, id:"forbidden", type:"function", function:{name:"qq_send", arguments:"{}"}}]},
    ] : [{role:"assistant", content:"<thi"}, {content:"nk>hidden</think>好！\n<momo-"}, {content:"break/>\n见。"}];
    const sse = parts.map((delta, index) => "data: " + JSON.stringify({
      id:"fixture", model:"test", object:"chat.completion.chunk", created:1,
      choices:[{index:0, delta, finish_reason:index === parts.length - 1 ? (first ? "tool_calls" : "stop") : null}],
    }) + "\n\n").join("");
    return new Response(sse + "data: [DONE]\n\n", {headers: {"content-type": "text/event-stream"}});
  });
  const rpc = async (method, packet) => {
    assert.equal(method, "prepare");
    return {messages:packet.messages ?? params.messages, tools:[], callbackModel:false};
  };
  const session = new AgentSession(params, rpc, event => events.push(event), new AbortController().signal);
  assert.equal(await session.run(), "stop");
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => !request.tools));
  assert.equal(requests[1].messages.at(-1).tool_call_id, "forbidden");
  assert.match(requests[1].messages.at(-1).content, /not found/);
  assert.doesNotMatch(JSON.stringify(events), /intermediate|hidden|message_update/);
  assert.deepEqual(events.filter(e => e.type === "message_end").map(e => e.message.content), [
    [{type:"toolCall", name:"qq_send"}], [{type:"text", text:"好！\n<momo-break/>\n见。"}],
  ]);
});

test("ordinary provider deltas remain live and a changed preflight replaces initial rows", async t => {
  const params = { ...start(), callbackModel: false };
  const events = [];
  const rows = [{ role: "system", content: "clock" }, ...params.messages];
  let body;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    body = JSON.parse(options.body);
    const wire = ["First. ", "Next."].map((content, i) => "data: " + JSON.stringify({
      id: "fixture", model: "test", object: "chat.completion.chunk", created: 1,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: i ? "stop" : null }],
    }) + "\n\n").join("");
    return new Response(wire + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const rpc = async (method, request) => {
    assert.equal(method, "prepare");
    assert.equal(request.initialMessages, true);
    return { messages: rows, initialCatalog: true, callbackModel: false };
  };
  const session = new AgentSession(params, rpc, event => events.push(event), new AbortController().signal);
  assert.equal(await session.run(), "stop");
  assert.deepEqual(body.messages, rows);
  assert.deepEqual(body.tools, [tool]);
  assert.deepEqual(events.filter(event => event.type === "message_update")
    .map(event => event.assistantMessageEvent.delta), ["First. ", "Next."]);
  assert.deepEqual(events.find(event => event.type === "message_end").message.content, []);
});

test("custom hooks keep the original full projection protocol and receive every update", async () => {
  const seen = [];
  const factory = pi => {
    pi.on("before_agent_start", () => ({ systemPrompt: "from hook" }));
    pi.on("message_update", event => seen.push(event.assistantMessageEvent.type));
  };
  const rpc = async (method, packet, push) => {
    if (method === "prepare") {
      assert.equal(packet.dialogueWire, undefined);
      assert.equal(packet.initialMessages, undefined);
      assert.equal(packet.messages[0].content, "from hook");
      return { ...packet, callbackModel: true };
    }
    push({ type: "text", delta: "visible" });
    return {};
  };
  const session = new AgentSession(start(), rpc, () => {}, new AbortController().signal, [{ id: "fixture", factory }]);
  assert.equal(await session.run(), "stop");
  assert.ok(seen.includes("text_delta"));
});

test("interleaved sessions resolve initial references only against their own request", async () => {
  const ready = Promise.withResolvers();
  let prepared = 0;
  async function execute(id) {
    const params = start();
    params.scope.runId = id;
    params.messages[1].content = id;
    params.tools = [{ ...tool, function: { ...tool.function, description: id } }];
    const rpc = async (method, packet, push) => {
      if (method === "prepare") {
        assert.equal(packet.initialMessages, true);
        if (++prepared === 2) ready.resolve();
        await ready.promise;
        return { initialMessages: true, initialCatalog: true, callbackModel: true };
      }
      assert.equal(packet.messages[1].content, id);
      assert.equal(packet.tools[0].function.description, id);
      push({ type: "text", delta: id });
      return {};
    };
    return new AgentSession(params, rpc, () => {}, new AbortController().signal).run();
  }
  assert.deepEqual(await Promise.all([execute("private"), execute("group")]), ["stop", "stop"]);
});

const minecraft = {
  type:"function",
  function:{name:"minecraft_action", description:"Game", parameters:{type:"object", properties:{
    action:{type:"string"}, query:{type:"string"}, taskId:{type:"string"}, skill:{type:"string"}, args:{type:"object"},
  }}},
};

async function replayLocalTurns({first, second, last, source="meeting", audience="owner", response={food:15}, retry=true}) {
  const params = {...start(source), tools:[minecraft], bindings:{minecraft_action:"momo.minecraft"},
    readOnlyTools:[], retryEmpty:retry};
  params.scope.audience = audience;
  const requests = [], calls = [], events = [], entries = [];
  const rpc = async (method, packet, push) => {
    if (method === "prepare") {
      requests.push(packet);
      if (packet.round > 3) throw new Error("Unbounded retry");
      return { messages:packet.messages || params.messages, initialCatalog:true, callbackModel:true };
    }
    if (method === "tool") {
      calls.push(packet.call);
      return {role:"tool", tool_call_id:packet.call.id, content:JSON.stringify(response)};
    }
    assert.equal(method, "model");
    const output = [first, second, last, "Done"][packet.round];
    if (typeof output === "object") {
      push({type:"tool_calls", calls:[{id:"call-"+packet.round, type:"function", function:{
        name:"minecraft_action", arguments:JSON.stringify(output),
      }}]});
    } else {
      for (const chunk of output || "") push({type:"text", delta:chunk});
    }
    return {};
  };
  const session = new AgentSession(params, rpc, event => events.push(event), new AbortController().signal);
  const append = session.manager.appendMessage.bind(session.manager);
  session.manager.appendMessage = message => {entries.push(structuredClone(message));return append(message);};
  assert.equal(await session.run(), "stop");
  return {calls,requests,entries,events};
}

test("a text-shaped pseudo action can only trigger one new decision after a read", async () => {
  const legitimate = {action:"submit",taskId:"real",skill:"follow",args:{entityId:7,ticks:100}};
  const report = await replayLocalTurns({
    first:{action:"observe",query:"entities"},
    second:'<tool_code>{"taskId":"NEVER_DISPATCH","action":"submit"}</tool_code>',
    last:legitimate,
  });
  assert.equal(report.requests.length,4);
  assert.deepEqual(report.calls.map(c => JSON.parse(c.function.arguments)),[{action:"observe",query:"entities"},legitimate]);
  assert.equal(report.requests[2].messages.at(-1).role,"system");
  assert.match(report.requests[2].messages.at(-1).content,/No action was executed/);
  assert.doesNotMatch(JSON.stringify(report.requests[3]),/No action was executed/);
  assert.doesNotMatch(JSON.stringify(report),/NEVER_DISPATCH|tool_code/);
});

test("repeated malformed output stops without another retry", async () => {
  const report = await replayLocalTurns({
    first:{action:"observe",query:"entities"},second:"<function=x>",last:"<tool_call>bogus",
  });
  assert.equal(report.requests.length, 3);
  assert.equal(report.calls.length,1);
  assert.doesNotMatch(JSON.stringify(report),/bogus/);
});

test("never repair a command, an unavailable result, a visual read or ordinary visible speech", async () => {
  for (const options of [
    {first:{action:"submit",taskId:"real",skill:"follow"}, response:{accepted:true}},
    {first:{action:"submit",taskId:"uncertain"},response:{ok:false,code:"MINECRAFT_RESULT_UNKNOWN"}},
    {first:{action:"observe",query:"center"}},
    {response:{pixelsFollow:true,version:1}},
    {response:{ok:false}},
    {second:"Public answer.<image id=\"PRIVATE\">"},
    {retry:false},
    {source:"qq"},
    {audience:"visitor"},
  ]) {
    const report=await replayLocalTurns({
      first:{action:"observe",query:"vitals"},second:"<tool_code>PRIVATE",last:"should not run",...options,
    });
    assert.equal(report.requests.length,2,JSON.stringify(options));
    assert.equal(report.calls.length,1);
    if (!options.source) assert.doesNotMatch(JSON.stringify(report.entries),/PRIVATE/);
    if (options.second) assert.match(JSON.stringify(report.entries),/Public answer\./);
  }
});

// The host attaches a staged frame to exactly one projection. An uploaded
// image, on the other hand, remains available to ordinary question answering.
const visualReads = ["computer_request","computer_observe","screen_observe","computer_action","minecraft_action"];
async function imageTurn(steps, {upload = false, receipt = {pixelsFollow:true, version:1}} = {}) {
  const params = {...start(), retryEmpty:true, readOnlyTools:[]};
  params.messages.at(-1).content = 'A user can quote {"pixelsFollow":true}';
  const names = [...visualReads, "observe"];
  params.tools = names.map(name => ({type:"function", function:{...tool.function,name}}));
  params.bindings = {...Object.fromEntries(visualReads.map(name => [name, "momo.computer"])),
    minecraft_action:"momo.minecraft", observe:"momo.dialogue"};
  const image = {role:"user", content:[{type:"image_url", image_url:{
    url:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
  }}]};
  const calls = [], frames = [];
  const rpc = async (method, packet, push) => {
    if (method === "prepare") {
      if (packet.round > steps.length) throw new Error("Unbounded retry");
      const messages = [...(packet.messages ?? params.messages)];
      if (upload || (packet.round === 1 && receipt.pixelsFollow)) messages.push(image);
      return {messages, initialCatalog:true, callbackModel:true};
    }
    if (method === "tool") {
      calls.push(packet.call.function.name);
      return {role:"tool", tool_call_id:packet.call.id,
        content:JSON.stringify(calls.length === 1 ? receipt : {ok:true})};
    }
    assert.equal(method, "model");
    frames.push(packet.messages.some(row => Array.isArray(row.content)));
    const step = steps[packet.round] ?? "Done";
    if (names.includes(step)) {
      push({type:"tool_calls", calls:[{id:"call-"+packet.round, type:"function",
        function:{name:step,arguments:"{}"}}]});
    } else if (step) push({type:"text",delta:step});
    return {};
  };
  const session = new AgentSession(params, rpc, () => {}, new AbortController().signal);
  assert.equal(await session.run(), "stop");
  return {calls, frames};
}

test("empty replies never retry with a receipt for a consumed frame", async () => {
  for (const read of visualReads) {
    for (const answer of ["", "  ", "<tool_code>bogus"]) {
      assert.deepEqual(await imageTurn([read, answer, "computer_action"]),
        {calls:[read], frames:[false,true]}, read + answer);
    }
  }
  assert.deepEqual(await imageTurn(["computer_observe", "observe", "", "computer_action"]),
    {calls:["computer_observe","observe"], frames:[false,true,false]});
});

test("a fresh visual decision can act and a regular uploaded image can retry", async () => {
  assert.deepEqual(await imageTurn(["computer_observe","computer_action"]),
    {calls:["computer_observe","computer_action"],frames:[false,true,false]});
  assert.deepEqual(await imageTurn([""], {upload:true}), {calls:[],frames:[true,true]});
  assert.deepEqual(await imageTurn(["computer_observe",""], {receipt:{pixelsFollow:false, version:1}}),
    {calls:["computer_observe"],frames:[false,false,false]});
  assert.deepEqual(await imageTurn(["observe", ""], {upload:true}),
    {calls:["observe"],frames:[true,true,true]});
});

test("broken tool delimiters stay out of dialogue and Pi history at every chunk boundary",async()=>{
  const fragment = "call:screen_observe{}<tool_call|><|tool_response>";
  const quoted = "Example: `" + fragment + "`";
  const examples = [
    [fragment,""], ["ひとつ。\n" + fragment,"ひとつ。\n"],
    ["<tool_call|><|tool_response>",""], ["<|tool_response>",""],
    ["<｜tool_response｜>PRIVATE",""], ["</tool_response>",""],
    ["call:observe{PRIVATE",""], ["call:screen_observe{PRIVATE",""],
    [quoted,quoted], ["Please call","Please call"], ["call:observe","call:observe"],
    ["recall:observe{}","recall:observe{}"], ["call:unknown{}","call:unknown{}"],
    ["普通の会話。","普通の会話。"],
  ];
  for (const [raw, expected] of examples) {
    for (const width of [1,7,raw.length]) {
      const seen=[], entries=[];
      const session=new AgentSession(start(),async(method,_packet,push)=>{
        if(method==="prepare")return {initialMessages:true,initialCatalog:true,streamLocalOutput:true,callbackModel:true};
        // Broken syntax must never become a tool dispatch or repair call.
        assert.equal(method,"model");
        for(let i=0;i<raw.length;i+=width)push({type:"text",delta:raw.slice(i,i+width)});
        return {};
      },event=>seen.push(event),new AbortController().signal);
      const append=session.manager.appendMessage.bind(session.manager);
      session.manager.appendMessage=message=>{
        if(message.role==="assistant")entries.push(structuredClone(message));
        return append(message);
      };
      assert.equal(await session.run(),"stop");
      assert.equal(entries.length,1);
      const stream=seen.filter(e=>e.type==="message_update").map(e=>e.assistantMessageEvent.delta).join("");
      const saved=entries[0].content.filter(p=>p.type==="text").map(p=>p.text).join("");
      assert.deepEqual([stream,saved],[expected,expected],JSON.stringify({raw,width}));
    }
  }
});

test("stream chunks and Pi history apply one public text policy, including tool-free acknowledgements",async()=>{
  for (const marker of [
    "<|vision_pad|>","</||tool_calls||>","<｜｜DSML｜｜ invoke","<|image_start|>","<parameter=x>",
    "<system-note>","<system-reminder>","<image id='17'>","<tool_code>","</function>",
  ]) {
    for (const split of [1,3,30]) {
      const params={...start(),tools:[minecraft],bindings:{minecraft_action:"momo.minecraft"}};
      const prefix="A < B. `<image>` is literal. ";
      const raw=prefix+marker+"SENSITIVE";
      const seen=[],entries=[];
      const session=new AgentSession(params,async(method,_packet,push)=>{
        if(method==="prepare")return {initialMessages:true,initialCatalog:true,streamLocalOutput:true,callbackModel:true};
        assert.equal(method,"model");
        for(let i=0;i<raw.length;i+=split)push({type:"text",delta:raw.slice(i,i+split)});
        return {};
      },event=>seen.push(event),new AbortController().signal);
      const append=session.manager.appendMessage.bind(session.manager);
      session.manager.appendMessage=message=>{entries.push(structuredClone(message));return append(message)};
      assert.equal(await session.run(),"stop");
      const stream=seen.filter(x=>x.type==="message_update").map(x=>x.assistantMessageEvent.delta).join("");
      assert.equal(stream,prefix);
      assert.equal(entries.at(-1).content[0].text,prefix);
      assert.doesNotMatch(JSON.stringify(entries),/SENSITIVE/);
    }
  }
});

for (const callbackModel of [true, false]) {
  test("each tool result keeps a distinct call ID when a provider reuses one " +
    (callbackModel ? "(callback)" : "(SSE)"), async t => {
    const params = { ...start(), callbackModel };
    const requests = [], actual = [];
    const decision = round => round < 2
      ? {tool_calls:Array.from({length:2}, (_, index) => ({
          id:"call_0", index, type:"function",
          function:{name:"observe",arguments:JSON.stringify({value:`${round}-${index}`})},
        }))}
      : {content:"Done."};
    if (!callbackModel) t.mock.method(globalThis,"fetch",async (_url, options) => {
      requests.push(JSON.parse(options.body).messages);
      const delta=decision(requests.length-1);
      const data=JSON.stringify({
        id:"test", model:"test", object:"chat.completion.chunk", created:1,
        choices:[{index:0,delta:{role:"assistant",...delta},finish_reason:delta.tool_calls?"tool_calls":"stop"}],
      });
      return new Response("data: "+data+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
    });
    const rpc=async (method, packet, push) => {
      if (method==="prepare") return packet.round
        ? {messages: packet.messages, tools:[tool], bindings:params.bindings, callbackModel}
        : {initialMessages:true, initialCatalog:true, callbackModel};
      if (method==="tool") {
        actual.push(packet.call.id);
        return {role:"tool",tool_call_id:packet.call.id,
          content:JSON.parse(packet.call.function.arguments).value};
      }
      assert.equal(method,"model");
      requests.push(packet.messages);
      const {tool_calls,content}=decision(packet.round);
      push(tool_calls ? {type:"tool_calls",calls:tool_calls} : {type:"text",delta:content});
      return {};
    };
    const session=new AgentSession(params,rpc,()=>{},new AbortController().signal);
    assert.equal(await session.run(),"stop");
    assert.equal(requests.length,3);
    assert.equal(actual.length,4);
    assert.equal(actual[0],"call_0");
    assert.equal(new Set(actual).size,4);
    const messages=requests.at(-1);
    const pairs=new Map(messages.filter(row=>row.role==="tool").map(row=>[row.tool_call_id,row.content]));
    assert.equal(pairs.size,4);
    for (const call of messages.flatMap(row=>row.tool_calls ?? [])) {
      assert.equal(pairs.get(call.id),JSON.parse(call.function.arguments).value);
    }
  });
}
