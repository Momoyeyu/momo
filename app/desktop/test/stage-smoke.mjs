// Start a real packaged player. Both endpoints are synthetic and loopback-only.
// The Pi loop, SQLite, process bridge, MCP client, portraits and receipts are real.
import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { completeIntro, connectPackaged } from "./packaged-app.mjs";
import { request } from "./runtime-probe.mjs";

const executable = process.env.MOMO_E2E_APP;
if (!executable) throw Error("Set MOMO_E2E_APP to the packaged executable");

const trips = [
  {
    ask: "还记得周六的约定吗？",
    tool: "memory_search",
    args: { query: "周六坐船去看海" },
    result: "坐船去看海",
    reply: "<|ACT happy|>周六去看海，<|ACT curious|>坐几点的船呀？",
    mark: null,
  },
  {
    ask: "记下来，顺路去吃早饭。",
    tool: "memory_add",
    args: { content: "出门时，顺路去吃早饭。" },
    reply: "一起吃早饭，记下啦。",
    mark: "journal",
  },
  {
    ask: "换成 K2。",
    tool: "settings_update",
    args: { avatarId: "momo-k2" },
    result: "momo-k2",
    reply: "换好啦，认得出我吗？",
    mark: "tune",
  },
  {
    ask: "查一下早上的船期。",
    tool: "Harbor_departures",
    args: {},
    result: "09:30",
    reply: "九点半那班还来得及。",
    mark: "tools",
  },
];
let sent = 0,
  returned = 0,
  lookups = 0;
let failure;

function model(body, response) {
  if (!body.stream)
    return response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "[]" } }],
      }),
    );
  const trip = trips[returned];
  assert.ok(trip, "Unexpected turn");
  let delta;
  if (sent === returned) {
    assert.ok(
      body.tools.some((item) => item.function.name === trip.tool),
      trip.tool + " was not offered",
    );
    delta = {
      tool_calls: [
        {
          index: 0,
          id: "day_trip_" + sent++,
          type: "function",
          function: { name: trip.tool, arguments: JSON.stringify(trip.args) },
        },
      ],
    };
  } else {
    const result = body.messages.findLast((row) => row.role === "tool");
    assert.equal(result?.tool_call_id, "day_trip_" + returned);
    if (trip.tool === "memory_add") {
      const saved =
        typeof result.content === "string"
          ? JSON.parse(result.content)
          : result.content;
      assert.equal(saved.ok, true);
      assert.ok(saved.id);
    } else {
      assert.ok(
        JSON.stringify(result.content).includes(trip.result),
        trip.tool + " returned no evidence",
      );
    }
    returned++;
    delta = { content: trip.reply };
  }
  const chunk = {
    choices: [
      {
        index: 0,
        delta: { role: "assistant", ...delta },
        finish_reason: delta.content ? "stop" : "tool_calls",
      },
    ],
  };
  response
    .writeHead(200, { "content-type": "text/event-stream" })
    .end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
}

function harbor({ method, params }) {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "harbor", version: "1.0.0" },
    };
  if (method === "tools/list")
    return {
      tools: [
        {
          name: "departures",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    };
  assert.equal(method, "tools/call");
  assert.equal(params.name, "departures");
  lookups++;
  return {
    isError: false,
    content: [{ type: "text", text: "09:30, test-only boat #874" }],
  };
}

const service = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  try {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (req.url === "/v1/chat/completions") return model(body, res);
    assert.equal(req.url, "/mcp");
    if (body.id === undefined) return res.writeHead(202).end();
    const result = harbor(body);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  } catch (error) {
    failure ??= error;
    res.writeHead(500).end();
  }
});

const profile = await mkdtemp(path.join(tmpdir(), "momo-stage-"));
let instance;
async function open() {
  instance = await connectPackaged(executable, profile, ["--mute-audio"]);
  const page = instance.browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((p) => p.url().startsWith("momo://app/"));
  page.setDefaultTimeout(20000);
  await expect(page.locator(".title-screen")).toBeVisible({ timeout: 60000 });
  await expect(page.locator("#startup")).toHaveCount(0, { timeout: 60000 });
  return page;
}
async function close() {
  if (!instance) return;
  const { child, browser } = instance;
  instance = undefined;
  try {
    if (child.exitCode !== null || child.signalCode) return;
    const exit = once(child, "exit", { signal: AbortSignal.timeout(20000) });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    await Promise.race([
      exit,
      page.evaluate(() => window.momoDesktop.quit()).catch(() => {}),
    ]);
    await exit;
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await browser.close().catch(() => {});
  }
}
async function seed(base) {
  const page = await open();
  const access = await request(page, "/api/computer/access");
  assert.equal(access.status, 200);
  const policy = await access.json();
  assert.equal(policy.available, process.platform === "darwin");
  if (policy.available) {
    await page.getByRole("button", { name: "暂不开启", exact: true }).click();
    await expect(page.locator(".desktop-permission-modal")).toHaveCount(0);
  } else {
    await expect(page.locator(".intro-guide[data-ready=true]")).toBeVisible();
    await expect(page.locator(".desktop-permission-modal")).toHaveCount(0);
  }
  const state = await (await request(page, "/api/state")).json();
  state.settings ??= {};
  state.settings.general ??= {};
  Object.assign(state.settings.general, {
    lang: "zh",
    textSpeed: 100,
    sentenceSpeed: 50,
    voiceMuted: true,
    voiceInput: false,
    microphoneEnabled: false,
    showStatus: true,
    phonePresentation: "closed",
  });
  state.settings.llm = {
    url: base,
    key: "synthetic",
    model: "stage-check",
    thinking: false,
  };
  state.settings.extensions = [
    {
      name: "Harbor",
      transport: "http",
      enabled: true,
      endpoint: base + "/mcp",
      headers: {},
      command: "",
      args: [],
      env: {},
    },
  ];
  assert.equal(
    (
      await request(page, "/api/state", {
        method: "PUT",
        body: JSON.stringify(state),
      })
    ).status,
    204,
  );
  await close();
  completeIntro(profile);
}

async function boot(page) {
  await page.locator("[data-intro=boot]").click();
  await page.locator(".chat-page:not([inert]) .input-row input").waitFor();
}
const marks = async (page) =>
  page
    .locator("[data-flag]")
    .evaluateAll((nodes) => nodes.map((el) => el.dataset.flag));
async function verify() {
  const page = await open();
  const seedNote = await request(page, "/api/memories", {
    method: "POST",
    body: JSON.stringify({ content: "周六坐船去看海。", pinned: true }),
  });
  assert.equal(seedNote.status, 201);
  await boot(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const actor = page.locator(".portrait-canvas");
  await expect(actor).toHaveAttribute("data-avatar", "momo-k1");
  const initial = await actor.elementHandle();
  const sameSession = await page.evaluateHandle(() => {
    const lease = sessionStorage.getItem("momo.meeting-owner.v1");
    return () =>
      !!lease && lease === sessionStorage.getItem("momo.meeting-owner.v1");
  });
  const plates = await actor.evaluateHandle((canvas) => {
    const seen = [];
    const observer = new MutationObserver(() => {
      if (canvas.dataset.plate !== seen.at(-1)) seen.push(canvas.dataset.plate);
      if (seen.includes("happy") && seen.at(-1) === "ear")
        observer.disconnect();
    });
    observer.observe(canvas, {
      attributes: true,
      attributeFilter: ["data-plate"],
    });
    return seen;
  });
  const expected = [];
  assert.deepEqual(await marks(page), expected);
  const input = page.locator(".input-row input");
  for (const trip of trips) {
    await input.fill(trip.ask);
    await input.press("Enter");
    if (trip.mark) expected.push(trip.mark);
    await expect
      .poll(
        async () => {
          if (failure) throw failure;
          return page.locator(".subtitle").textContent();
        },
        { timeout: 30000 },
      )
      .toBe(trip.reply.replace(/<\|ACT \w+\|>/g, ""));
    await expect
      .poll(
        async () => {
          if (failure) throw failure;
          return marks(page);
        },
        { timeout: 30000 },
      )
      .toEqual(expected);
    await expect(
      page.getByRole("button", { name: "发送", exact: true }),
    ).toBeVisible();
    if (trip.tool === "memory_search") {
      assert.deepEqual(await marks(page), []);
      const seen = await plates.jsonValue();
      assert.ok(
        seen.includes("happy") && seen.indexOf("ear") > seen.indexOf("happy"),
        "Missing turn at full subtitle speed",
      );
    }
    console.log("PASS", trip.tool, trip.mark ?? "read only");
  }
  assert.equal(lookups, 1);
  await expect(actor).toHaveAttribute("data-avatar", "momo-k2");
  await page.locator("[data-intro=chat-settings]").click();
  await page.locator("[data-intro=settings-back]").click();
  await input.waitFor();
  assert.ok(
    await initial.evaluate(
      (node) =>
        node.isConnected && node === document.querySelector(".portrait-canvas"),
    ),
  );
  await page.getByRole("button", { name: "记录", exact: true }).click();
  const log = page.locator(".backlog-page");
  await expect(log).toContainText(trips.at(-1).reply);
  await expect(log).not.toContainText(
    /test-only boat|Harbor_departures|memory_search|settings_update|<\|ACT/,
  );
  await page
    .locator(".backlog-page")
    .getByRole("button", { name: "返回对话", exact: true })
    .click();
  await input.waitFor();
  assert.ok(await sameSession.evaluate((check) => check()));
  await close();

  const next = await open();
  await boot(next);
  await expect.poll(() => marks(next)).toEqual(expected);
  await expect(next.locator(".room-prints [data-fresh=true]")).toHaveCount(0);
  await expect(next.locator(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await next.locator(".phone-toggle").click();
  await next.locator('[data-app="notebook"]').click();
  await expect(next.locator(".shared-moments li")).toHaveCount(3);
  await expect(next.locator(".portrait-canvas")).toHaveAttribute(
    "data-plate",
    "notes",
  );
  assert.equal(sent, trips.length);
  assert.equal(returned, trips.length);
  assert.equal(lookups, 1);
  assert.ifError(failure);
  console.log("PASS persisted three marks without repeating any action");
}

try {
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  await seed("http://127.0.0.1:" + service.address().port);
  await verify();
} finally {
  try {
    await close();
  } finally {
    service.closeAllConnections();
    service.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
