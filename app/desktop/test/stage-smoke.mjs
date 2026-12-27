// Start a real packaged player. Both endpoints are synthetic and loopback-only.
// The Pi loop, SQLite, process bridge, MCP client, portraits and receipts are real.
import { expect } from "expect-webdriverio";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  closePackaged,
  completeIntro,
  connectPackaged,
} from "./packaged-app.mjs";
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
  instance = await connectPackaged(executable, profile);
  return instance.page;
}
async function close() {
  const previous = instance;
  instance = undefined;
  await closePackaged(previous);
}
async function seed(base) {
  const page = await open();
  const access = await request(page, "/api/computer/access");
  assert.equal(access.status, 200);
  const policy = await access.json();
  assert.equal(policy.available, process.platform === "darwin");
  if (policy.available) {
    const access = page.$(".desktop-permission-modal");
    await access.waitForDisplayed({ timeout: 30000 });
    const lang = (await page.$("html").getAttribute("lang"))?.split("-")[0];
    const skip = { zh: "暂不开启", en: "Not now", ja: "今は許可しない" }[lang];
    assert.ok(skip, "Unexpected language on first launch: " + lang);
    await access.$("aria/" + skip).click();
    await access.waitForExist({ reverse: true });
    const saved = await request(page, "/api/computer/access");
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).granted, false);
  } else {
    await page.$(".intro-guide[data-ready=true]").waitForDisplayed();
    await page.$(".desktop-permission-modal").waitForExist({ reverse: true });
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
  await page.$("[data-intro=boot]").click();
  await page.$(".chat-page:not([inert]) .input-row input").waitForDisplayed();
}

const marks = (page) =>
  page.execute(() =>
    Array.from(
      document.querySelectorAll("[data-flag]"),
      (el) => el.dataset.flag,
    ),
  );

// Compare the first intact pane to the actor actually drawn in this run.
// A completely opaque background alone used to pass the glass smoke test.
async function verifyHomeFrame(page) {
  const animate = await page.execute(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
    const actor = document.querySelector(".portrait-canvas");
    const sampler = document.createElement("canvas");
    sampler.width = 200;
    sampler.height = 112;
    const pen = sampler.getContext("2d", { willReadFrequently: true });
    const sample = (image) => {
      pen.clearRect(0, 0, 200, 112);
      pen.drawImage(image, 0, 0, 200, 112);
      return pen.getImageData(0, 0, 200, 66).data;
    };
    const original = sample(actor);
    const area = document.querySelector(".app-stage");
    const observer = new MutationObserver(() => {
      const pane = area.querySelector(
        '.glass-return-canvas[data-textured="true"]',
      );
      if (!pane?.width) return;
      observer.disconnect();
      const frame = sample(pane);
      let count = 0,
        matches = 0;
      // Ignore translucent edges, dark fabric that resembles the room,
      // and the lower part of the image behind the translucent dialogue.
      for (let i = 0; i < frame.length; i += 4) {
        const [r, g, b, a] = original.subarray(i, i + 4);
        if (a < 250 || r + g + b < 320) continue;
        count++;
        const delta =
          Math.abs(r - frame[i]) +
          Math.abs(g - frame[i + 1]) +
          Math.abs(b - frame[i + 2]);
        if (delta < 100) matches++;
      }
      window.stageProbe.pane = { count, matches };
    });
    observer.observe(area, {
      childList: true,
      attributes: true,
      subtree: true,
      attributeFilter: ["data-textured"],
    });
    return true;
  });
  await page.$("[data-intro=chat-back]").click();
  await page.$(".title-screen").waitForDisplayed();
  await page
    .$(".app-stage:not([inert]) .page-wrap:not([inert]) .title-screen")
    .waitForDisplayed();
  await page.$(".glass-return-canvas").waitForExist({ reverse: true });
  if (!animate) return;
  const pane = await page.execute(() => window.stageProbe.pane ?? null);
  assert.ok(
    pane && pane.count > 60 && pane.matches > pane.count * 0.65,
    "Home lost the portrait: " + JSON.stringify(pane),
  );
  console.log("PASS same portrait in the first home frame", pane);
}

async function verify() {
  const page = await open();
  const seedNote = await request(page, "/api/memories", {
    method: "POST",
    body: JSON.stringify({ content: "周六坐船去看海。", pinned: true }),
  });
  assert.equal(seedNote.status, 201);
  await boot(page);
  const actor = page.$(".portrait-canvas");
  await expect(actor).toHaveAttribute("data-avatar", "momo-k1");
  await page.execute(() => {
    const canvas = document.querySelector(".portrait-canvas");
    const seen = [];
    const animated = !matchMedia(
      "(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)",
    ).matches;
    const probe = (window.stageProbe = {
      canvas,
      seen,
      animated,
      done: false,
      lease: sessionStorage.getItem("momo.meeting-owner.v1"),
    });
    // The production CSS may retain the animation name but lose all timing.
    // Inspect the visible return journey, even on a very fast tool result.
    if (animated) {
      const letter = document.querySelector(".room-air .post-fold");
      if (!letter) throw Error("Missing room letter");
      const watch = () => {
        if (probe.done || !letter.isConnected) return;
        if (
          getComputedStyle(letter).animationName === "inbound" &&
          Number(getComputedStyle(letter.parentElement).opacity) > 0.2
        ) {
          const x = letter.getBoundingClientRect().x;
          probe.startX ??= x;
          probe.travel = probe.startX - x;
        }
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    }
    const observer = new MutationObserver(() => {
      if (canvas.dataset.plate !== seen.at(-1)) seen.push(canvas.dataset.plate);
      if (seen.includes("happy") && seen.at(-1) === "ear")
        observer.disconnect();
    });
    observer.observe(canvas, {
      attributes: true,
      attributeFilter: ["data-plate"],
    });
  });
  const expected = [];
  assert.deepEqual(await marks(page), expected);
  for (const trip of trips) {
    const input = page.$(".input-row input");
    await input.setValue(trip.ask);
    await expect(input).toHaveValue(trip.ask);
    await page.$("aria/发送").click();
    if (trip.mark) expected.push(trip.mark);
    const reply = trip.reply.replace(/<\|ACT \w+\|>/g, "");
    await page.waitUntil(
      async () => failure || (await page.$(".subtitle").getText()) === reply,
      { timeout: 30000, timeoutMsg: "missing subtitle for " + trip.tool },
    );
    assert.ifError(failure);
    await page.waitUntil(
      async () =>
        JSON.stringify(await marks(page)) === JSON.stringify(expected),
      { timeout: 30000 },
    );
    await page.$("aria/发送").waitForDisplayed();
    if (trip.tool === "memory_search") {
      assert.deepEqual(await marks(page), []);
      const { seen, animated, travel } = await page.execute(() => {
        const probe = window.stageProbe;
        probe.done = true;
        return {
          seen: probe.seen,
          animated: probe.animated,
          travel: probe.travel ?? 0,
        };
      });
      if (animated) {
        assert.ok(travel > 150, "Missing visible return letter: " + travel);
        console.log("PASS return letter moved left", Math.round(travel), "px");
        assert.ok(
          seen.includes("happy") && seen.indexOf("ear") > seen.indexOf("happy"),
          "Missing turn at full subtitle speed",
        );
      } else {
        assert.ok(
          seen.includes("ear"),
          "Missing settled pose with reduced motion",
        );
      }
    }
    console.log("PASS", trip.tool, trip.mark ?? "read only");
  }
  assert.equal(lookups, 1);
  await expect(page.$(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await page.$("[data-intro=chat-settings]").click();
  // The first click after the ink clears must reach the real settings sheet.
  const language = '.page-wrap:not([inert]) [data-intro="language"]';
  const trigger = page.$(language + " .sel-face");
  await trigger.click();
  const choices = page.$(language + ' [role="listbox"]');
  await choices.waitForDisplayed();
  await expect(choices.$$('[role="option"]')).toBeElementsArrayOfSize(3);
  await trigger.click();
  await choices.waitForExist({ reverse: true });
  console.log("PASS first settings click opens and closes the language list");
  await page.$(".page-wrap:not([inert]) [data-intro=settings-back]").click();
  await page
    .$(".page-wrap:not([inert]) .chat-page:not([inert]) .input-row input")
    .waitForDisplayed();
  assert.ok(
    await page.execute(() => {
      const { canvas } = window.stageProbe;
      return (
        canvas.isConnected &&
        canvas === document.querySelector(".portrait-canvas")
      );
    }),
  );
  await page.$("aria/记录").click();
  const log = page.$(".backlog-page");
  await expect(log).toHaveText(expect.stringContaining(trips.at(-1).reply));
  assert.doesNotMatch(
    await log.getText(),
    /test-only boat|Harbor_departures|memory_search|settings_update|<\|ACT/,
  );
  await log.$("aria/返回对话").click();
  await page
    .$(".page-wrap:not([inert]) .chat-page:not([inert]) .input-row input")
    .waitForDisplayed();
  assert.ok(
    await page.execute(
      () =>
        !!window.stageProbe.lease &&
        window.stageProbe.lease ===
          sessionStorage.getItem("momo.meeting-owner.v1"),
    ),
  );
  await verifyHomeFrame(page);
  await close();

  const next = await open();
  await boot(next);
  await next.waitUntil(
    async () => JSON.stringify(await marks(next)) === JSON.stringify(expected),
  );
  assert.equal(await next.$$(".room-prints [data-fresh=true]").length, 0);
  await expect(next.$(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await next.$(".phone-toggle").click();
  await next.$('[data-app="notebook"]').click();
  await expect(next.$$(".shared-moments li")).toBeElementsArrayOfSize(3);
  await expect(next.$(".portrait-canvas")).toHaveAttribute(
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
    await rm(profile, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 150,
    });
  }
}
