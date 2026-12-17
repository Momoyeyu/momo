import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { expect, test, type Page } from "./fixtures";
import { bootChat, readState, useStateRestore, writeState } from "./helpers";
import { presentation } from "./helpers/runtime";
import type { PersistedState } from "../src/lib/types";
import { openModLibrary } from "./mod-fixtures";

const id = "fixture.paper";
const packName = "Paper costume";
const restore = useStateRestore();

test.beforeEach(async ({ page, request }) => {
  // Earlier phone tests deliberately preserve an open drawer. The
  // character cases start in dialogue and exercise opening it themselves.
  const saved = await readState(request);
  const settings = saved.settings as PersistedState["settings"];
  await writeState(request, {
    ...saved, avatarId: "momo-k1",
    settings: {...settings, general: {...settings.general, phonePresentation: "closed"}},
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.afterEach(async ({ request }) => {
  await request.delete("/api/mods/" + id);
  await restore({ request });
});

// Paint a saturated test swatch on transparent paper. Check actual canvas pixels
// instead of testing a data attribute set by the code under test.
async function costume(page: Page) {
  const zip = new JSZip();
  const files: Record<string, string> = {};
  for (const slot of ["listen", "thumb"]) {
    const path = "portraits/k1/" + slot + ".png";
    const encoded = await page.evaluate(thumb => {
      const sheet = document.createElement("canvas");
      sheet.width = thumb ? 156 : 1024;
      sheet.height = thumb ? 156 : 1536;
      const pen = sheet.getContext("2d")!;
      pen.fillStyle = "rgb(10, 251, 106)";
      pen.fillRect(20, 20, sheet.width - 40, sheet.height - 40);
      return sheet.toDataURL("image/png").split(",")[1];
    }, slot === "thumb");
    const data = Buffer.from(encoded, "base64");
    files[path] = createHash("sha256").update(data).digest("hex");
    zip.file(path, data);
  }
  zip.file("manifest.json", JSON.stringify({
    formatVersion: 1, kind: "content", id, name: packName, version: "1.0.0",
    momoApi: "^1.0.0", platforms: ["*"], files,
    resources: Object.keys(files).map(path => ({ type: "portrait", path })),
  }));
  return { name: "paper.momomod", mimeType: "application/zip", buffer: await zip.generateAsync({type: "nodebuffer"}) };
}

function swatch(page: Page) {
  return page.locator(".portrait-canvas").evaluate((actor: HTMLCanvasElement) => {
    const [r, g, b, a] = actor.getContext("2d")!.getImageData(actor.width * .5, actor.height * .61, 1, 1).data;
    return g > 245 && r < 15 && b > 102 && b < 110 && a === 255;
  });
}

test("a local costume repaints the picker and stage; disabling restores the same actor", async ({page, request}) => {
  const library = await openModLibrary(page);
  const file = await costume(page);
  await library.getByRole("button", { name: "获取模组", exact: true }).click();
  await library.locator('input[type="file"]').setInputFiles(file);
  const toggle = library.getByRole("switch", {name: packName, exact: true});
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await library.getByRole("button", {name: "返回", exact: true}).click();
  await expect(library).toHaveCount(0);
  const k1 = page.locator('.portrait-picker [data-appearance="momo-k1"] img').first();
  const k2 = page.locator('.portrait-picker [data-appearance="momo-k2"] img').first();
  await expect(k1).toHaveAttribute("src", /^blob:/);
  await expect(page.locator(".preview-stamp img")).toHaveAttribute("src", /^blob:/);
  await expect(k2).toHaveAttribute("src", /^\/portraits\/k2\//);
  await bootChat(page);
  const actor = page.locator(".portrait-canvas");
  await expect(actor).toHaveAttribute("data-plate", "listen");
  await expect.poll(() => swatch(page)).toBe(true);
  const original = await presentation(page);
  expect(original).toEqual({
    avatarId: "momo-k1", revision: expect.any(String), expressionState: {name: null, intensity: 0},
  });
  await page.route("**/api/memories", route => route.fulfill({json: [
    {id: "journal", content: "等下次晴天一起看海。", createdAt: "2026-10-21T12:00:00Z", pinned: true},
  ]}));
  await expect(page.locator(".phone-toggle")).toHaveAttribute("aria-expanded","false");
  await page.locator(".phone-toggle").click();
  await page.locator(".phone-app[data-app=notebook]").click();
  await expect(actor).toHaveAttribute("data-plate", "notes");
  expect(await swatch(page)).toBe(false);
  await page.locator(".phone-close").click();
  await expect.poll(() => swatch(page)).toBe(true);
  expect((await request.patch("/api/mods/" + id, {data: {enabled: false}})).ok()).toBe(true);
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await expect.poll(() => swatch(page)).toBe(false);
  expect(await presentation(page)).toEqual(original);
  await expect(actor).toHaveCount(1);
});

test("an obsolete asset cannot repaint the stage after a failed replacement", async ({page, request}) => {
  await bootChat(page);
  const file = await costume(page);
  const install = () => request.post("/api/mods", {multipart: {file}});
  const update = async () => {
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/mods");
    await page.evaluate(() => dispatchEvent(new Event("focus")));
    await loaded;
  };
  expect((await install()).ok()).toBe(true);
  expect((await request.patch("/api/mods/" + id, {data: {enabled: true}})).ok()).toBe(true);
  const original = await presentation(page);
  let started = 0;
  let resume!: () => void;
  const pause = new Promise<void>(resolve => {resume = resolve;});
  await page.route("**/assets/portraits/k1/listen.png?*", async route => {
    if (++started === 1) {
      const previous = await route.fetch();
      await pause;
      await route.fulfill({response: previous}).catch(() => {});
    } else if (started === 2) {
      await route.fulfill({contentType: "image/png", body: "unreadable"});
    } else await route.continue();
  });
  try {
    await update();
    await expect.poll(() => started).toBe(1);
    expect((await install()).ok()).toBe(true);
    await update();
    await expect.poll(() => started).toBe(2);
    resume();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await swatch(page)).toBe(false);
    expect((await install()).ok()).toBe(true);
    await update();
    await expect.poll(() => swatch(page)).toBe(true);
    expect((await request.delete("/api/mods/" + id)).ok()).toBe(true);
    await update();
    await expect.poll(() => swatch(page)).toBe(false);
    expect(await presentation(page)).toEqual(original);
  } finally {
    resume();
  }
});

test("settings_update and ACT share a live performance while the next costume loads", async ({page, request}) => {
  const actor = page.locator(".portrait-canvas");
  let unhold!: () => void;
  const pending = new Promise<void>(resolve => { unhold = resolve; });
  let requested = false;
  await page.route("**/portraits/k2/listen.webp", async route => {
    requested = true;
    await pending;
    await route.continue();
  });
  const cue = (name: string) => '<|ACT ' + JSON.stringify({expression: {name, intensity: .8}}) + '|>';
  const answer = cue("shy") + "我已经换好衣服啦，稍微等一下再告诉我你最喜欢哪个颜色好吗，"
    + cue("curious") + "你觉得这件看起来怎么样？";
  let receipt: unknown;
  const model = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const bytes of incoming) body += bytes;
    const input = JSON.parse(body);
    if (!input.stream) {
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ choices: [{ message: { content: "[]" } }] }));
      return;
    }
    const result = input.messages.find((message: { role: string }) => message.role === "tool");
    if (result) receipt = JSON.parse(result.content);
    const delta = result ? { content: answer } : {
      tool_calls: [{ index: 0, id: "change-portrait", type: "function",
        function: { name: "settings_update", arguments: JSON.stringify({avatarId: "momo-k2"}) } }],
    };
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    outgoing.end("data: " + JSON.stringify({ choices: [{
      index: 0, delta: { role: "assistant", ...delta }, finish_reason: result ? "stop" : "tool_calls",
    }] }) + "\n\ndata: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  try {
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("No local test model");
    const state = await readState(request) as unknown as PersistedState;
    state.settings.llm.url = "http://127.0.0.1:" + address.port;
    Object.assign(state.settings.general, {lang: "zh", voiceMuted: true, textSpeed: 0});
    await writeState(request, state as unknown as Record<string, unknown>);
    await bootChat(page);
    await expect(actor).toHaveAttribute("data-avatar", "momo-k1");
    const original = await presentation(page);
    const node = await actor.elementHandle();
    await page.locator(".input-row input").fill("帮我换成 K2，然后笑一笑。");
    await expect(page.locator(".input-row input")).toHaveValue("帮我换成 K2，然后笑一笑。");
    await page.getByLabel("发送", {exact: true}).click();
    await expect.poll(() => requested).toBe(true);
    await expect(actor).toHaveAttribute("data-plate", "shy");
    expect(receipt).toMatchObject({ok:true, avatar:{id:"momo-k2"}});
    expect((await readState(request)).avatarId).toBe("momo-k2");
    const reacting = {name: "shy", intensity: .8};
    expect((await presentation(page))?.expressionState).toEqual(reacting);
    unhold();
    await expect(actor).toHaveAttribute("data-avatar", "momo-k2");
    expect(await node!.evaluate(canvas => canvas.isConnected)).toBe(true);
    expect(await presentation(page)).toEqual({
      avatarId: "momo-k2", revision: original?.revision, expressionState: reacting,
    });
    await expect(actor).toHaveAttribute("data-plate", "ear");
    await expect(actor).toHaveAttribute("data-plate", "listen");
    await expect(page.locator(".subtitle")).not.toContainText("ACT");
  } finally {
    unhold();
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
});
