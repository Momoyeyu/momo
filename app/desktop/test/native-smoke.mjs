import { request, observeReplies } from "./runtime-probe.mjs";
import { createServer } from "node:http";
import {
  closePackaged,
  connectPackaged,
  completeIntro,
} from "./packaged-app.mjs";
import { expect } from "expect-webdriverio";
import { expect as check } from "@playwright/test";
import { fileURLToPath } from "node:url";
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
const profile = await mkdtemp(path.join(tmpdir(), "momo-native-smoke-"));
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
let child, instance, page, runtime;
const timings = [];
const performanceSamples = [];
async function sampleProcesses(scene) {
  if (process.platform === "win32") return;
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
  // Start in a different system language than the profile restored below.
  instance = await connectPackaged(executable, profile, { macLanguage: "en" });
  ({ child, page } = instance);
  assert.equal(
    await page.execute(() =>
      performance
        .getEntriesByType("resource")
        .some((entry) => new URL(entry.name).pathname.startsWith("/api/")),
    ),
    false,
  );
  timings.push({ titleReadyMs: Math.round(performance.now() - started) });
  runtime = await page.execute(() => window.momoDesktop.getRuntime());
  assert.equal(await page.execute(() => typeof window.require), "undefined");
  return runtime;
}
async function api(route, init = {}) {
  return request(page, route, init);
}
async function quit(fromTitle = false) {
  if (!child) return;
  const owned = new Set([child.pid]);
  if (process.platform === "win32") {
    const pids = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter 'ParentProcessId=" +
          child.pid +
          "' | Select-Object -ExpandProperty ProcessId",
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    for (const id of pids) if (id > 0) owned.add(id);
    assert.ok(owned.size >= 2, "Missing native child processes");
  } else {
    const workers = execFileSync("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    for (let pass = 0; pass < 5; pass++) {
      for (const [pid, parent] of workers)
        if (owned.has(parent)) owned.add(pid);
    }
    assert.ok(owned.size >= 2, "missing application service");
  }
  const startedAt = performance.now();
  const button = page.$('.title-menu [data-intro="quit"]');
  if (fromTitle) {
    // A restored profile must ask again for desktop access. Keep the test
    // local by declining any prompt before interacting with the title.
    const reminder = page.$(".desktop-permission-modal");
    if (await reminder.isDisplayed()) {
      await reminder.$("aria/暂不开启").click();
      await reminder.waitForExist({ reverse: true });
    }
    await page.waitUntil(() =>
      page.execute(() => {
        const element = document.querySelector(
          '.title-menu [data-intro="quit"]',
        );
        if (
          !element ||
          element.closest("[inert]") ||
          document.querySelector(".tx-active,.page-wrap.is-leaving")
        )
          return false;
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          ),
        );
      }),
    );
    await expect(button).toBeEnabled();
    assert.equal(await button.$(".mi-label").getText(), "退出");
    assert.equal(
      await button.$(".mi-hint").getAttribute("aria-hidden"),
      "true",
    );
  }
  await closePackaged(instance, fromTitle ? () => button.click() : undefined);
  const quitMs = Math.round(performance.now() - startedAt);
  timings.push({ quitMs });
  console.log("PASS clean exit", quitMs, "ms");
  child = instance = undefined;
  await check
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
  const decoded = await page.execute(async () => {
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
  assert.equal(runtime.transport, "tauri-channel");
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
  const access = page.$(".desktop-permission-modal");
  const initialAccess = await api("/api/computer/access");
  assert.equal(initialAccess.status, 200);
  const initialPolicy = await initialAccess.json();
  assert.equal(initialPolicy.available, process.platform === "darwin");
  if (initialPolicy.available) {
    assert.equal(initialPolicy.granted, null);
    await access.waitForDisplayed({ timeout: 30000 });
    await expect(page.$("html")).toHaveAttribute("lang", "en");
    await expect(page.$(".intro-guide")).not.toExist();
    const passiveStatus = await api("/api/computer/access/system");
    if (passiveStatus.ok) {
      const { screenPermission, inputPermission } = await passiveStatus.json();
      console.log("Native permission status", {
        screenPermission,
        inputPermission,
      });
    }
    await access.$("aria/Not now").click();
    await access.waitForExist({ reverse: true });
    assert.equal(
      (await (await api("/api/computer/access")).json()).granted,
      false,
    );
  }
  await expect(page.$('.intro-guide[data-ready="true"]')).toBeDisplayed();
  await page.saveScreenshot(path.join(evidence, "fresh-intro.png"));
  await sampleProcesses("title");
  await expect(page.$('.title-menu [data-intro="quit"]')).toBeEnabled();
  await expect(page.$(".portrait-canvas")).toHaveAttribute(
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
    (await page.execute(() => window.momoDesktop.getRuntime())).instanceId,
    runtime.instanceId,
  );
  const state = await (await api("/api/state")).json();
  state.settings ??= {};
  state.settings.general ??= {};
  state.settings.general.lang = "zh";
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
  await expect(page.$("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.$$(".title-menu .menu-item")).toBeElementsArrayOfSize(3);
  await page.execute(async () => {
    await document.fonts.ready;
    await Promise.allSettled(
      document
        .querySelector(".title-menu")
        .getAnimations({ subtree: true })
        .filter((anim) => anim.effect.getTiming().iterations !== Infinity)
        .map((anim) => anim.finished),
    );
  });
  if (process.platform === "win32") {
    const bounds = () =>
      page.execute(() => [outerWidth, outerHeight, screenX, screenY]);
    const fullscreen = () =>
      page.execute(
        async () => (await window.momoDesktop.getWindowState()).fullscreen,
      );
    const original = await bounds();
    // The embedded driver creates synthetic DOM events, which the app ignores.
    // Post only to the visible WebView owned by this specific test process.
    const pressF11 = () =>
      execFileSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        fileURLToPath(new URL("./windows-f11.ps1", import.meta.url)),
        "-Owner",
        String(child.pid),
      ]);
    for (let index = 0; index < 3; index++) {
      pressF11();
      await check.poll(fullscreen).toBe(true);
      pressF11();
      await check.poll(fullscreen).toBe(false);
      await check.poll(bounds).toEqual(original);
    }
    console.log("PASS F11 round trips", original);
  }
  await page.saveScreenshot(path.join(evidence, "title.png"));
  await page.$("[data-intro=boot]").click();
  await page
    .$(".chat-page:not([inert]) .input-row input")
    .waitForDisplayed({ timeout: 30000 });
  await page.$(".portrait-canvas").waitForDisplayed();
  const firstMeeting = await page.execute(() =>
    sessionStorage.getItem("momo.meeting-owner.v1"),
  );
  assert.ok(JSON.parse(firstMeeting ?? "null")?.leaseId);
  if (initialPolicy.available) {
    // A skipped permission guide must still allow the same conversation in a pet window.
    assert.equal(
      (await (await api("/api/computer/access")).json()).granted,
      false,
    );
    const enterDesktop = () => page.$("aria/进入桌面").click();
    const companion = () => page.$("aria/仅陪伴").click();
    await observeReplies(page);
    const lastVisit = () => page.execute(() => window.nativeVisits.at(-1));
    await enterDesktop();
    await companion();
    await expect(page.$("html")).toHaveAttribute(
      "class",
      expect.stringMatching(/desktop-pet/),
    );
    await check.poll(async () => (await lastVisit())?.observation).toBe(false);
    await page.$("aria/返回对话").click();
    await enterDesktop();
    const screenCheck = await api("/api/computer/access/system");
    assert.equal(screenCheck.status, 200);
    const screenStatus = await screenCheck.json();
    assert.equal(typeof screenStatus.screenPermission, "boolean");
    await page.$("aria/本次允许").click();
    // The helper has up to 12 seconds to answer a screen precheck. Wait for
    // its outcome before checking the native mode and the visit receipt.
    await page
      .$('.confirm-box[aria-label="允许 momo 查看屏幕？"]')
      .waitForExist({ reverse: true, timeout: 15000 });
    if (!screenStatus.screenPermission) {
      const rows = page.$(".desktop-permission-row");
      assert.equal(await page.$$(".desktop-permission-row").length, 1);
      assert.match(await rows.getText(), /屏幕录制/);
      await companion();
    }
    await expect(page.$("html")).toHaveAttribute(
      "class",
      expect.stringMatching(/desktop-pet/),
    );
    await check.poll(lastVisit).toMatchObject({
      mode: "pet",
      observation: screenStatus.screenPermission,
    });
    assert.equal(
      (await (await api("/api/computer/access")).json()).granted,
      false,
    );
    await page.$("aria/返回对话").click();
    await expect(page.$("html")).not.toHaveAttribute(
      "class",
      expect.stringMatching(/desktop-pet/),
    );
    assert.equal(
      await page.execute(() => sessionStorage.getItem("momo.meeting-owner.v1")),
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
      await expect(page.$("html")).toHaveAttribute(
        "class",
        expect.stringMatching(/desktop-pet/),
        { wait: 15000 },
      );
    }
    async function reloadMeeting() {
      await page.refresh();
      await page.$(".chat-page:not([inert])").waitForDisplayed();
      await observeReplies(page);
      const reminder = page.$(".desktop-permission-modal footer button");
      if (await reminder.isDisplayed()) await reminder.click();
    }
    await reloadMeeting();
    await page.$(".portrait-canvas").waitForDisplayed();
    const meetingBeforePet = await page.execute(() =>
      sessionStorage.getItem("momo.meeting-owner.v1"),
    );
    assert.ok(JSON.parse(meetingBeforePet ?? "null")?.leaseId);
    await page.execute(() => {
      window.originalCanvas = document.querySelector(".portrait-canvas");
    });
    const sameCanvas = () =>
      page.execute(
        () =>
          window.originalCanvas.isConnected &&
          window.originalCanvas === document.querySelector(".portrait-canvas"),
      );
    const windowBounds = () =>
      page.execute(() => ({
        x: screenX,
        y: screenY,
        width: outerWidth,
        height: outerHeight,
      }));
    const originalWindow = await windowBounds();
    const proactive = page.$("aria/主动回应");
    await expect(proactive).toBeDisplayed();
    await expect(proactive).toHaveAttribute("aria-pressed", "false");
    const proactiveShape = await proactive
      .$("svg")
      .getHTML({ includeSelectorTag: false });
    await enterGrantedPet();
    await check
      .poll(() => page.execute(() => window.momoDesktop.getWindowState()))
      .toMatchObject({ mode: "pet", clickThrough: false });
    await expect(page.$("html")).toHaveAttribute(
      "class",
      expect.stringMatching(/desktop-pet/),
    );
    await expect(proactive).toBeDisplayed();
    assert.equal(
      await proactive.$("svg").getHTML({ includeSelectorTag: false }),
      proactiveShape,
    );
    await expect(page.$(".chat-page")).toHaveAttribute(
      "class",
      expect.stringMatching(/pet-dialog-collapsed/),
    );
    await expect(page.$(".dialog-drawer")).not.toBeDisplayed();
    // Pet entry authorizes observation for the visit and does not bind a control target.
    await check.poll(lastVisit).toMatchObject({
      mode: "pet",
      observation: screenStatus.screenPermission,
    });
    const desktopStatus = await (await api("/api/computer/status")).json();
    assert.equal(desktopStatus.executionAvailable, false);
    assert.equal(desktopStatus.observationAvailable, false);
    await expect(page.$("aria/展开对话框")).toBeDisplayed();
    await page.saveScreenshot(path.join(evidence, "desktop-pet-folded.png"));
    await page.$("aria/展开对话框").click();
    await expect(page.$(".chat-page")).not.toHaveAttribute(
      "class",
      expect.stringMatching(/pet-dialog-collapsed/),
    );
    const checkPetLayout = async () =>
      page.execute(() => {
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
    await check.poll(checkPetLayout).toEqual({ transparent: true, fits: true });
    assert.equal(await sameCanvas(), true);
    assert.equal(
      await page.execute(() => sessionStorage.getItem("momo.meeting-owner.v1")),
      meetingBeforePet,
    );
    assert.equal(
      (await (await api("/api/computer/native/status")).json()).active,
      false,
    );
    await page.saveScreenshot(path.join(evidence, "desktop-pet.png"));
    await page.$("aria/返回对话").click();
    await check
      .poll(() => page.execute(() => window.momoDesktop.getWindowState()))
      .toMatchObject({ mode: "chat", clickThrough: false });
    await check.poll(windowBounds).toEqual(originalWindow);
    assert.equal(await sameCanvas(), true);
    assert.equal(
      await page.execute(() => sessionStorage.getItem("momo.meeting-owner.v1")),
      meetingBeforePet,
    );
    await page.execute(() => {
      delete window.originalCanvas;
    });
    // Preferences survive real native mode transitions and renderer reload.
    await enterGrantedPet();
    await expect(page.$(".dialog-drawer")).toBeDisplayed();
    await page.$("aria/半身").click();
    await page.$("aria/返回对话").click();
    await check
      .poll(async () => {
        const snapshot = await (await api("/api/state")).json();
        return snapshot.settings.general.petCloseUp;
      })
      .toBe(true);
    await reloadMeeting();
    await expect(page.$("aria/进入桌面")).toBeDisplayed();
    await enterGrantedPet();
    await expect(
      page.$(".desktop-pet-controls").$("aria/全身"),
    ).toBeDisplayed();
    await expect(page.$(".dialog-drawer")).toBeDisplayed();
    await page.saveScreenshot(
      path.join(evidence, "desktop-preferences-restored.png"),
    );
    await page.$("aria/返回对话").click();
  } else {
    // Platforms without native computer control still support the local pet.
    await observeReplies(page);
    await page.execute(() => {
      window.originalCanvas = document.querySelector(".portrait-canvas");
    });
    await page.$("aria/进入桌面").click();
    await page.$("html.desktop-pet").waitForExist();
    await page.$("aria/展开对话框").click();
    await page.$(".dialog-drawer").waitForDisplayed();
    await page.saveScreenshot(path.join(evidence, "desktop-pet.png"));
    await page.$("aria/返回对话").click();
    await page.$("html.desktop-pet").waitForExist({ reverse: true });
    assert.equal(
      await page.execute(() => sessionStorage.getItem("momo.meeting-owner.v1")),
      firstMeeting,
    );
    assert.ok(
      await page.execute(
        () =>
          window.originalCanvas === document.querySelector(".portrait-canvas"),
      ),
    );
  }
  await page.$(".input-row input").setValue("native smoke");
  await expect(page.$(".input-row input")).toHaveValue("native smoke");
  await expect(page.$("aria/发送")).toBeEnabled();
  await page.$("aria/发送").click();
  await check
    .poll(() => page.execute(() => window.nativeReplies.length), {
      timeout: 30000,
    })
    .toBeGreaterThan(0);
  await expect(page.$(".chat-page")).toHaveText(
    expect.stringContaining("桌面测试回复"),
    { wait: 30000 },
  );
  await page.saveScreenshot(path.join(evidence, "chat.png"));
  await sampleProcesses("chat-portrait");
  await page.$("aria/设置").click();
  await expect(page.$(".settings-page")).toBeDisplayed();
  await expect(page.$(".app-stage")).not.toHaveAttribute(
    "class",
    expect.stringMatching(/tx-active/),
  );
  assert.equal(
    await page.execute(
      () => !!document.querySelector(".settings-page").closest("[inert]"),
    ),
    false,
  );
  await page.saveScreenshot(path.join(evidence, "settings.png"));
  await page.$('[aria-controls="config-customize"]').click();
  await expect(
    page.$('.config-index [aria-controls="config-customize"]'),
  ).toHaveAttribute("aria-current", "location");
  await expect(page.$$(".portrait-picker button")).toBeElementsArrayOfSize(2);
  assert.equal(await page.$$(".portrait-picker input").length, 0);
  await page.$('[data-appearance="momo-k2"]').click();
  await expect(page.$(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await check
    .poll(async () => (await (await api("/api/state")).json()).avatarId)
    .toBe("momo-k2");

  await page.execute(() =>
    Promise.all(
      [...document.querySelectorAll(".portrait-picker img")].map((image) =>
        image.decode(),
      ),
    ),
  );
  await page.saveScreenshot(path.join(evidence, "costumes.png"));
  await page.execute(async () => {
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
  const backup = path.join(profile, "momo-backup.zip");
  await page.$('[aria-controls="config-data"]').click();
  await page.$('#config-data [aria-label="导出备份"]').click();
  await check
    .poll(async () => (await readFile(backup).catch(() => null))?.length ?? 0, {
      timeout: 15000,
    })
    .toBeGreaterThan(0);
  const exported = (await readFile(backup)).toString("base64");
  execFileSync(process.platform === "win32" ? "python" : "python3", [
    "-c",
    "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.read('avatars/portable-smoke.zip')==b'synthetic-avatar-bytes'; assert z.read('momo.db').startswith(b'SQLite format 3')",
    backup,
  ]);
  await api("/api/memories/" + savedMemory.id, { method: "DELETE" });
  await page.execute(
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
  await expect(page.$("dialog.data-transfer-busy")).not.toBeDisplayed();
  // WebKit's native picker is OS-owned. Exercise the real change handler with
  // the bytes just exported, without taking over the user's file chooser.
  await page.execute((data) => {
    window.restoreStatuses = [];
    window.momoDesktop.onRuntimeReply((frame) => {
      if (frame.type === "response" && frame.status)
        window.restoreStatuses.push(frame.status);
    });
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.fromBase64(data)], "backup.zip", {
        type: "application/zip",
      }),
    );
    const input = document.querySelector(
      '#config-data input[type=file][accept=".zip"]',
    );
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, exported);
  await page.$("button=恢复备份").click();
  await page.waitUntil(
    () =>
      page.execute(
        () =>
          Boolean(
            document.querySelector(
              ".data-transfer-error, .confirm-box [role=alert]",
            ),
          ) ||
          (!window.restoreStatuses &&
            !!window.momoDesktop &&
            !document.querySelector("#startup") &&
            !!document.querySelector(".settings-page")),
      ),
    { timeout: 45000 },
  );
  const failedRestore = await page.execute(
    () => window.restoreStatuses ?? null,
  );
  assert.equal(
    failedRestore,
    null,
    "Restore rejected during native upload: " + JSON.stringify(failedRestore),
  );
  await check
    .poll(async () =>
      (await (await api("/api/memories")).json()).some(
        (row) => row.id === savedMemory.id,
      ),
    )
    .toBe(true);
  await check
    .poll(() =>
      page.execute(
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
  const back = page.$(".settings-page").$("aria/返回");
  // Import retires the previous owner. Back must not open a revoked chat.
  assert.equal(
    await page.execute(() => sessionStorage.getItem("momo.meeting-owner.v1")),
    null,
  );
  await back.click();
  await expect(page.$(".title-screen")).toBeDisplayed({ timeout: 30000 });
  assert.equal(await page.$$(".meeting-gate").length, 0);
  await expect(page.$(".portrait-canvas")).toHaveAttribute(
    "data-avatar",
    "momo-k2",
  );
  await quit(true);
  console.log("PASS migrated memory and IndexedDB attachment round trip");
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
} catch (error) {
  if (page && child?.exitCode === null) {
    await page
      .saveScreenshot(path.join(evidence, "diagnostic.png"))
      .catch(() => {});
    const states = await page
      .execute(() => window.restoreStatuses)
      .catch(() => null);
    if (states) console.error("Native restore statuses", states);
    await closePackaged(instance).catch(() => {});
  }
  throw error;
} finally {
  if (child?.exitCode === null && !child.signalCode) {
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

  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  await rm(profile, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 150,
  });
}
