import { request, observeReplies } from "./runtime-probe.mjs";
import { createServer } from "node:http";
import { connectPackaged, completeIntro } from "./packaged-app.mjs";
import { expect } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const executable = process.env.MOMO_E2E_APP;
if (!executable) throw Error("Set MOMO_E2E_APP to a packaged executable");
const modDirectory = process.argv[2];
const candidateVersions = {
  "momo.qq": process.env.MOMO_E2E_QQ_VERSION,
  "momo.minecraft": process.env.MOMO_E2E_MINECRAFT_VERSION,
};
for (const [id, version] of Object.entries(candidateVersions)) {
  if (version === undefined) continue;
  assert.ok(
    modDirectory,
    "Pass a signed mod directory to test candidate versions",
  );
  assert.match(
    version,
    /^\d+\.\d+\.\d+$/,
    "Invalid candidate version for " + id,
  );
}
const testedMods = {};
const profile = await mkdtemp(path.join(tmpdir(), "momo-electron-smoke-"));
const evidence = path.resolve("target/native-smoke");
await mkdir(evidence, { recursive: true });
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || "{}");
  assert.equal(req.url, "/v1/chat/completions");
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ delta: { content: "桌面测试回复。" } }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          { message: { role: "assistant", content: "桌面测试回复。" } },
        ],
      }),
    );
  }
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
let child, browser, page, runtime;
const timings = [];
const performanceSamples = [];
async function sampleProcesses(scene) {
  const samples = [];
  for (let count = 0; count < 3; count++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,%cpu=,rss="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    const owned = new Set([child.pid]);
    for (let pass = 0; pass < 6; pass++)
      for (const [pid, parent] of rows) if (owned.has(parent)) owned.add(pid);
    const processes = rows.filter(([pid]) => owned.has(pid));
    samples.push({
      cpuPercent: processes.reduce((sum, row) => sum + row[2], 0),
      rssMiB: Math.round(
        processes.reduce((sum, row) => sum + row[3], 0) / 1024,
      ),
    });
  }
  performanceSamples.push({ scene, samples });
}

async function launch() {
  const started = performance.now();
  ({ child, browser } = await connectPackaged(executable, profile));
  const downloads = await browser.newBrowserCDPSession();
  await downloads.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: profile,
  });
  await downloads.detach();
  await expect
    .poll(
      () => browser.contexts().flatMap((context) => context.pages()).length,
      { timeout: 10000 },
    )
    .toBeGreaterThan(0);
  page = browser.contexts().flatMap((context) => context.pages())[0];
  page.setDefaultTimeout(15000);
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/"))
      throw Error("Unexpected desktop HTTP call");
  });
  page.on("pageerror", (error) => console.error("Renderer:", error.message));
  await expect(page.locator(".title-screen")).toBeVisible({ timeout: 60000 });
  timings.push({ titleReadyMs: Math.round(performance.now() - started) });
  runtime = await page.evaluate(() => window.momoDesktop.getRuntime());
  assert.equal(await page.evaluate(() => typeof window.require), "undefined");
  return runtime;
}
async function api(route, init = {}) {
  return request(page, route, init);
}
async function quit(fromTitle = false) {
  if (!child) return;
  const process = child;
  const workers = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().split(/\s+/, 2).map(Number));
  const owned = new Set([process.pid]);
  for (let pass = 0; pass < 5; pass++)
    for (const [pid, parent] of workers) if (owned.has(parent)) owned.add(pid);
  assert.ok(owned.size >= 4, "missing utility processes");
  // Main stops the application utility (12 s), then the plugin host (6.5 s).
  // Require a clean exit and check the original children independently.
  const startedAt = performance.now();
  const exit = new Promise((resolve) => process.once("exit", resolve));
  if (fromTitle) {
    const button = page.locator('.title-menu [data-intro="quit"]');
    await expect(button).toHaveAccessibleName("退出");
    await expect(button).toBeEnabled();
    // The native window can disappear before Playwright receives the click reply.
    await Promise.race([button.click(), exit]);
  } else if (page && !page.isClosed()) await page.close();
  let timer;
  try {
    const code = await Promise.race([
      exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Native quit timed out")), 20000);
      }),
    ]);
    assert.equal(code, 0, "Application exited abnormally");
  } finally {
    clearTimeout(timer);
  }
  const quitMs = Math.round(performance.now() - startedAt);
  timings.push({ quitMs });
  console.log("PASS clean exit", quitMs, "ms");
  await browser?.close();
  child = undefined;
  await expect
    .poll(
      () =>
        [...owned].filter((pid) => {
          try {
            globalThis.process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        }),
      { timeout: 12000 },
    )
    .toEqual([]);
}

async function verifyPackagedAudio(page) {
  const decoded = await page.evaluate(async () => {
    const manifest = await (await fetch("/audio/manifest.json")).json();
    const clips = [
      ...Object.values(manifest.music),
      ...Object.values(manifest.sfx),
    ];
    const context = new OfflineAudioContext(2, 1, 48000);
    for (const clip of clips) {
      const response = await fetch("/audio/" + clip.file);
      if (!response.ok) throw Error("Missing packaged clip: " + clip.file);
      const audio = await context.decodeAudioData(await response.arrayBuffer());
      if (
        audio.sampleRate !== clip.sampleRate ||
        audio.length !== clip.frames ||
        audio.numberOfChannels !== 2
      )
        throw Error(
          "Packaged sample rate or frame count changed: " + clip.file,
        );
    }
    return clips.length;
  });
  assert.equal(decoded, 50);
  console.log("PASS packaged Web Audio clips:", decoded);
}

try {
  await launch();
  assert.equal((await api("/api/health")).status, 200);
  await verifyPackagedAudio(page);
  assert.equal(runtime.transport, "message-port");
  assert.ok(runtime.instanceId);
  assert.ok(!("baseUrl" in runtime) && !("token" in runtime));
  await assert.rejects(
    api({ command: "settings.commit", args: [], query: "" }),
    /Operation rejected/,
  );
  await assert.rejects(
    api({ command: "mods.asset", args: ["fake", "../escape"], query: "" }),
    /Operation rejected/,
  );
  const mods = await api("/api/mods");
  assert.equal(mods.status, 200);
  assert.deepEqual((await mods.json()).mods, []);
  const intro = await (await api("/api/intro")).json();
  assert.equal(intro.phase, "setup");
  const access = page.getByRole("dialog", { name: "桌面访问", exact: true });
  // A mounted title can still be behind the startup curtain. Desktop access
  // is requested only once startup has released the actual game controls.
  await expect(page.locator("#startup")).toHaveCount(0, { timeout: 30000 });
  const initialAccess = await api("/api/computer/access");
  assert.equal(initialAccess.status, 200);
  const initialPolicy = await initialAccess.json();
  assert.equal(initialPolicy.available, true);
  assert.equal(initialPolicy.granted, null);
  await expect(access).toBeVisible({ timeout: 30000 });
  const passiveStatus = await api("/api/computer/access/system");
  if (passiveStatus.ok) {
    const { screenPermission, inputPermission } = await passiveStatus.json();
    console.log("Native permission status", {
      screenPermission,
      inputPermission,
    });
  }
  await access.getByRole("button", { name: "暂不开启", exact: true }).click();
  await expect(access).toHaveCount(0);
  assert.equal(
    (await (await api("/api/computer/access")).json()).granted,
    false,
  );
  await expect(page.locator('.intro-guide[data-ready="true"]')).toBeVisible();
  await page.screenshot({ path: path.join(evidence, "fresh-intro.png") });
  await sampleProcesses("title");
  await expect(page.locator('.title-menu [data-intro="quit"]')).toBeEnabled();
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k1",
  );
  const second = spawn(executable, [], {
    env: { ...process.env, MOMO_DESKTOP_DATA_DIR: profile },
    stdio: "ignore",
  });
  assert.equal(
    await new Promise((resolve, reject) => {
      second.once("exit", resolve);
      setTimeout(() => {
        second.kill("SIGKILL");
        reject(Error("Second instance did not exit"));
      }, 10000).unref();
    }),
    0,
  );
  assert.equal(
    (await page.evaluate(() => window.momoDesktop.getRuntime())).instanceId,
    runtime.instanceId,
  );
  const state = await (await api("/api/state")).json();
  state.settings ??= {};
  state.settings.general ??= {};
  state.settings.general.musicVolume = 0;
  state.settings.general.sfxVolume = 0;
  state.settings.general.textSpeed = 100;
  state.settings.llm = {
    url: `http://127.0.0.1:${provider.address().port}`,
    model: "native-smoke",
    key: "synthetic",
    thinking: false,
  };
  assert.equal(
    (await api("/api/state", { method: "PUT", body: JSON.stringify(state) }))
      .status,
    204,
  );
  assert.equal(
    (await (await api("/api/extensions/activities")).json()).enabled.computer,
    false,
  );
  if (modDirectory) {
    const { mods: catalog } = await (await api("/api/mods/official")).json();
    for (const [id, candidate] of Object.entries(candidateVersions)) {
      const item = catalog.find((mod) => mod.id === id);
      assert.match(item?.version ?? "", /^\d+\.\d+\.\d+$/);
      const version = candidate ?? item.version;
      const filename = id + "-" + version + ".momomod";
      const form = new FormData();
      form.append(
        "file",
        new Blob([await readFile(path.join(modDirectory, filename))]),
        filename,
      );
      const installed = await api("/api/mods", {
        method: "POST",
        body: form,
      });
      assert.equal(installed.status, 200);
      const record = await installed.json();
      assert.equal(record.enabled, false);
      assert.equal(record.id, id);
      assert.equal(record.version, version);
      const activationStart = performance.now();
      const activated = await api("/api/mods/" + id, {
        method: "PATCH",
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(activated.status, 200, id);
      const enabled = await activated.json();
      assert.equal(enabled.id, id);
      assert.equal(enabled.enabled, true, id);
      assert.equal(enabled.version, version);
      testedMods[id] = version;
      console.log(
        "PASS enabled",
        id,
        version,
        Math.round(performance.now() - activationStart),
        "ms",
      );
    }
    // Exercise the real policy store in this disposable profile, without
    // signing in or starting the QQ engine.
    const { accounts } = await (await api("/api/social/accounts")).json();
    const qq = accounts.find((account) => account.provider === "qq");
    assert.equal(qq.enabled, false);
    assert.equal(qq.ownerOnly, true);
    assert.equal(qq.permissions.groups, false);
    const policy = await api("/api/social/accounts/qq", {
      method: "PUT",
      body: JSON.stringify({
        ownerOnly: false,
        allowlistEnabled: true,
        allowlist: [{ peerId: "20002" }],
        groupAllowlist: [{ peerId: "30003" }],
        permissions: { groups: true, groupProactiveReply: false },
      }),
    });
    assert.equal(policy.status, 200);
    const saved = await policy.json();
    assert.equal(saved.enabled, false);
    assert.equal(saved.allowlistEnabled, true);
    assert.deepEqual(
      saved.allowlist.map((row) => row.peerId),
      ["20002"],
    );
    assert.deepEqual(
      saved.groupAllowlist.map((row) => row.peerId),
      ["30003"],
    );
    assert.equal(saved.permissions.groups, true);
    assert.equal(saved.permissions.groupProactiveReply, false);
    console.log("PASS QQ defaults, people, allowed groups and mentions only");
    assert.equal(
      (await api("/api/mods/momo.qq", { method: "DELETE" })).status,
      200,
    );
    const retained = await (await api("/api/mods")).json();
    assert.deepEqual(
      retained.mods.map((mod) => [mod.id, mod.enabled]),
      [["momo.minecraft", true]],
    );
    assert.equal(
      (await api("/api/mods/momo.minecraft", { method: "DELETE" })).status,
      200,
    );
  }
  await quit();
  completeIntro(profile);
  await launch();
  await expect(page.locator(".title-menu .menu-item")).toHaveCount(3);
  await page.evaluate(() => document.fonts.ready);
  await page.locator(".title-menu").evaluate(async (node) => {
    await Promise.allSettled(
      node
        .getAnimations({ subtree: true })
        .filter((anim) => anim.effect.getTiming().iterations !== Infinity)
        .map((anim) => anim.finished),
    );
  });
  await page.screenshot({ path: path.join(evidence, "title.png") });
  await page
    .locator(".menu-item")
    .filter({ hasText: /启动|Boot/ })
    .click();
  await expect(page.locator(".chat-page, .chat-screen")).toBeVisible({
    timeout: 30000,
  });
  await expect(page.locator("canvas").first()).toBeVisible();
  await expect(page.locator(".chat-page")).not.toHaveAttribute("inert", "", {
    timeout: 30000,
  });
  const firstMeeting = await page.evaluate(() =>
    sessionStorage.getItem("momo.meeting-owner.v1"),
  );
  assert.ok(JSON.parse(firstMeeting ?? "null")?.leaseId);
  // A skipped permission guide must still allow the same conversation in a pet window.
  assert.equal(
    (await (await api("/api/computer/access")).json()).granted,
    false,
  );
  const enterDesktop = () =>
    page.getByRole("button", { name: "进入桌面", exact: true }).click();
  const companion = () =>
    page.getByRole("button", { name: "仅陪伴", exact: true }).click();
  await observeReplies(page);
  const lastVisit = () => page.evaluate(() => window.nativeVisits.at(-1));
  await enterDesktop();
  await companion();
  await expect(page.locator("html")).toHaveClass(/desktop-pet/);
  await expect.poll(async () => (await lastVisit())?.observation).toBe(false);
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  await enterDesktop();
  const screenCheck = await api("/api/computer/access/system");
  assert.equal(screenCheck.status, 200);
  const screenStatus = await screenCheck.json();
  assert.equal(typeof screenStatus.screenPermission, "boolean");
  await page.getByRole("button", { name: "本次允许", exact: true }).click();
  // The helper has up to 12 seconds to answer a screen precheck. Wait for
  // its outcome before checking the native mode and the visit receipt.
  const observation = page.getByRole("dialog", {
    name: "允许 momo 查看屏幕？",
    exact: true,
  });
  await expect(observation).toHaveCount(0, { timeout: 15000 });
  if (!screenStatus.screenPermission) {
    const rows = page.locator(".desktop-permission-row");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("屏幕录制");
    await companion();
  }
  await expect(page.locator("html")).toHaveClass(/desktop-pet/);
  await expect.poll(lastVisit).toMatchObject({
    mode: "pet",
    observation: screenStatus.screenPermission,
  });
  assert.equal(
    (await (await api("/api/computer/access")).json()).granted,
    false,
  );
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  await expect(page.locator("html")).not.toHaveClass(/desktop-pet/);
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("momo.meeting-owner.v1")),
    firstMeeting,
  );
  assert.equal(
    (
      await api("/api/computer/access/consent", {
        method: "PUT",
        body: JSON.stringify({ granted: true }),
      })
    ).status,
    200,
  );
  async function enterGrantedPet() {
    await enterDesktop();
    // The same session already measured screen access. A second probe here
    // would race the application's own check and double the helper load.
    if (!screenStatus.screenPermission) await companion();
    await expect(page.locator("html")).toHaveClass(/desktop-pet/, {
      timeout: 15000,
    });
  }
  const reminder = page.getByRole("dialog", { name: "桌面访问", exact: true });
  await page.addLocatorHandler(reminder, async () => {
    await reminder
      .locator("footer")
      .getByRole("button", { name: /^(关闭|暂不开启)$/ })
      .click();
  });
  await page.reload();
  await observeReplies(page);
  await expect(page.locator("canvas").first()).toBeVisible();
  const meetingBeforePet = await page.evaluate(() =>
    sessionStorage.getItem("momo.meeting-owner.v1"),
  );
  assert.ok(JSON.parse(meetingBeforePet ?? "null")?.leaseId);
  const canvasBeforePet = await page.locator("canvas").first().elementHandle();
  assert.ok(canvasBeforePet);
  // Electron does not expose Chrome's Browser.getWindowForTarget CDP command.
  const windowBounds = () =>
    page.evaluate(() => ({
      x: screenX,
      y: screenY,
      width: outerWidth,
      height: outerHeight,
    }));
  const originalWindow = await windowBounds();
  const proactive = page.getByRole("button", { name: "主动回应", exact: true });
  await expect(proactive).toBeVisible();
  await expect(proactive).toHaveAttribute("aria-pressed", "false");
  const proactiveShape = await proactive.locator("svg").innerHTML();
  await enterGrantedPet();
  await expect
    .poll(() => page.evaluate(() => window.momoDesktop.getWindowState()))
    .toMatchObject({ mode: "pet", clickThrough: false });
  await expect(page.locator("html")).toHaveClass(/desktop-pet/);
  await expect(proactive).toBeVisible();
  assert.equal(await proactive.locator("svg").innerHTML(), proactiveShape);
  await expect(page.locator(".chat-page")).toHaveClass(/pet-dialog-collapsed/);
  await expect(page.locator(".dialog-drawer")).toBeHidden();
  // Pet entry authorizes observation for the visit and does not bind a control target.
  await expect.poll(lastVisit).toMatchObject({
    mode: "pet",
    observation: screenStatus.screenPermission,
  });
  const desktopStatus = await (await api("/api/computer/status")).json();
  assert.equal(desktopStatus.executionAvailable, false);
  assert.equal(desktopStatus.observationAvailable, false);
  await expect(
    page.getByRole("button", { name: "展开对话框", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: path.join(evidence, "desktop-pet-folded.png"),
    omitBackground: true,
  });
  await page.getByRole("button", { name: "展开对话框", exact: true }).click();
  await expect(page.locator(".chat-page")).not.toHaveClass(
    /pet-dialog-collapsed/,
  );
  const checkPetLayout = async () =>
    page.evaluate(() => {
      const box = document
        .querySelector(".dialog-box")
        ?.getBoundingClientRect();
      const transparent = [
        document.documentElement,
        document.body,
        document.querySelector("#root"),
        document.querySelector(".app-stage"),
      ].every(
        (element) =>
          element &&
          getComputedStyle(element).backgroundColor === "rgba(0, 0, 0, 0)",
      );
      return {
        transparent,
        fits:
          !!box &&
          box.width > 0 &&
          box.height > 0 &&
          box.left >= 0 &&
          box.top >= 0 &&
          box.right <= innerWidth + 1 &&
          box.bottom <= innerHeight + 1,
      };
    });
  await expect.poll(checkPetLayout).toEqual({ transparent: true, fits: true });
  assert.equal(
    await canvasBeforePet.evaluate(
      (canvas) =>
        canvas.isConnected && canvas === document.querySelector("canvas"),
    ),
    true,
  );
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("momo.meeting-owner.v1")),
    meetingBeforePet,
  );
  assert.equal(
    (await (await api("/api/computer/native/status")).json()).active,
    false,
  );
  await page.screenshot({
    path: path.join(evidence, "desktop-pet.png"),
    omitBackground: true,
  });
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.momoDesktop.getWindowState()))
    .toMatchObject({ mode: "chat", clickThrough: false });
  await expect.poll(windowBounds).toEqual(originalWindow);
  assert.equal(
    await canvasBeforePet.evaluate(
      (canvas) =>
        canvas.isConnected && canvas === document.querySelector("canvas"),
    ),
    true,
  );
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("momo.meeting-owner.v1")),
    meetingBeforePet,
  );
  await canvasBeforePet.dispose();
  // Preferences survive real native mode transitions and renderer reload.
  await enterGrantedPet();
  await expect(page.locator(".dialog-drawer")).toBeVisible();
  await page.getByRole("button", { name: "半身", exact: true }).click();
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  await expect
    .poll(async () => {
      const snapshot = await (await api("/api/state")).json();
      return snapshot.settings.general.petCloseUp;
    })
    .toBe(true);
  await page.reload();
  await observeReplies(page);
  await expect(
    page.getByRole("button", { name: "进入桌面", exact: true }),
  ).toBeVisible();
  await enterGrantedPet();
  await expect(
    page
      .locator(".desktop-pet-controls")
      .getByRole("button", { name: "全身", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".dialog-drawer")).toBeVisible();
  await page.screenshot({
    path: path.join(evidence, "desktop-preferences-restored.png"),
    omitBackground: true,
  });
  await page.getByRole("button", { name: "返回对话", exact: true }).click();
  await page.locator(".input-row input").fill("native smoke");
  await expect(page.locator(".input-row input")).toHaveValue("native smoke");
  await expect(
    page.getByRole("button", { name: "发送", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.nativeReplies.length), {
      timeout: 30000,
    })
    .toBeGreaterThan(0);
  await expect(page.locator(".chat-page")).toContainText("桌面测试回复", {
    timeout: 30000,
  });
  await page.screenshot({ path: path.join(evidence, "chat.png") });
  await sampleProcesses("chat-portrait");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.locator(".settings-page")).toBeVisible();
  await expect(page.locator(".app-stage")).not.toHaveClass(/tx-active/);
  await expect(
    page
      .locator(".settings-page")
      .locator("xpath=ancestor::*[contains(@class, 'page-wrap')]"),
  ).not.toHaveAttribute("inert", "");
  await page.screenshot({ path: path.join(evidence, "settings.png") });
  await page.locator('[aria-controls="config-customize"]').click();
  await expect(
    page.locator('.config-index [aria-controls="config-customize"]'),
  ).toHaveAttribute("aria-current", "location");
  await expect(page.locator(".portrait-picker button")).toHaveCount(2);
  await expect(page.locator(".portrait-picker input")).toHaveCount(0);
  await page.locator('[data-appearance="momo-k2"]').click();
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await expect
    .poll(async () => (await (await api("/api/state")).json()).avatarId)
    .toBe("momo-k2");
  await page.mouse.move(5, 5);
  await page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll(".portrait-picker img")].map((image) =>
        image.decode(),
      ),
    ),
  );
  await page.screenshot({ path: path.join(evidence, "costumes.png") });
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("momo-web", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("avatars");
      request.onsuccess = () => {
        const db = request.result,
          tx = db.transaction("avatars", "readwrite");
        tx.objectStore("avatars").put(
          new Blob(["synthetic-avatar-bytes"]),
          "portable-smoke",
        );
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  });
  const savedMemory = await (
    await api("/api/memories", {
      method: "POST",
      body: JSON.stringify({ content: "native backup smoke" }),
    })
  ).json();
  await page.evaluate(() => {
    const create = URL.createObjectURL,
      click = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = function (blob) {
      window.smokeExport = blob;
      return create.call(URL, blob);
    };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.href.startsWith("blob:")) {
        URL.createObjectURL = create;
        HTMLAnchorElement.prototype.click = click;
        return;
      }
      return click.call(this);
    };
  });
  await page
    .locator(".config-index")
    .getByRole("button", { name: "数据", exact: true })
    .click();
  const backupRow = page.locator("#config-data .opt-row").filter({
    has: page.getByText("备份", { exact: true }),
  });
  await backupRow
    .getByRole("button", { name: "导出备份", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => Boolean(window.smokeExport)))
    .toBe(true);
  const bytes = await page.evaluate(async () =>
    Array.from(new Uint8Array(await window.smokeExport.arrayBuffer())),
  );
  const backup = path.join(profile, "backup.zip");
  await writeFile(backup, Buffer.from(bytes));
  execFileSync("python3", [
    "-c",
    "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.read('avatars/portable-smoke.zip')==b'synthetic-avatar-bytes'; assert z.read('momo.db').startswith(b'SQLite format 3')",
    backup,
  ]);
  await api("/api/memories/" + savedMemory.id, { method: "DELETE" });
  await page.evaluate(
    async () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("momo-web", 1);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction("avatars", "readwrite");
          tx.objectStore("avatars").clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  await expect(page.locator("dialog.data-transfer-busy")).toBeHidden();
  const chooser = page.waitForEvent("filechooser");
  await backupRow
    .getByRole("button", { name: "导入备份", exact: true })
    .click();
  await (await chooser).setFiles(backup);
  const restoreDialog = page.getByRole("dialog", {
    name: "恢复备份",
    exact: true,
  });
  const reloaded = page.waitForEvent("load", { timeout: 45000 });
  await restoreDialog
    .getByRole("button", { name: "恢复备份", exact: true })
    .click();
  try {
    await reloaded;
  } catch (error) {
    await page.screenshot({ path: path.join(evidence, "import-failure.png") });
    console.error("Backup import UI:", await page.locator("body").innerText());
    throw error;
  }
  await expect
    .poll(async () =>
      (await (await api("/api/memories")).json()).some(
        (row) => row.id === savedMemory.id,
      ),
    )
    .toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          new Promise((resolve, reject) => {
            const request = indexedDB.open("momo-web", 1);
            request.onsuccess = () => {
              const db = request.result,
                tx = db.transaction("avatars", "readonly"),
                blob = tx.objectStore("avatars").get("portable-smoke");
              blob.onsuccess = async () => {
                resolve(await blob.result?.text());
                db.close();
              };
              blob.onerror = () => reject(blob.error);
            };
          }),
      ),
    )
    .toBe("synthetic-avatar-bytes");
  const back = page
    .locator(".settings-page")
    .getByRole("button", { name: "返回", exact: true });
  // Import retires the previous owner. Back must not open a revoked chat.
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("momo.meeting-owner.v1")),
    null,
  );
  await back.click();
  await expect(page.locator(".title-screen")).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".meeting-gate")).toHaveCount(0);
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await quit(true);
  await writeFile(
    path.join(evidence, "result.json"),
    JSON.stringify(
      {
        desktopPetWithoutConsent: true,
        desktopPetSameRendererAndLease: true,
        freshIntro: true,
        isolatedRestart: true,
        auth: true,
        officialModsAbsent: true,
        testedMods,
        titleBootChatSettingsHome: true,
        titleQuitReclaimsWorkers: true,
        exitReclaimsBackend: true,
        twoBundledPortraits: true,
        singleInstance: true,
        timings,
        backupRoundTrip: true,
        performanceSamples,
      },
      null,
      2,
    ),
  );
  console.log("PASS packaged native smoke");
} finally {
  if (child) {
    const owned = child;
    owned.kill("SIGTERM");
    await new Promise((resolve) => {
      owned.once("exit", resolve);
      setTimeout(() => {
        owned.kill("SIGKILL");
        resolve();
      }, 8000).unref();
    });
  }
  await browser?.close().catch(() => {});
  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
