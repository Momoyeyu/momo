import { test, expect, type Page } from "./fixtures";
import { bootChat } from "./helpers";
import { zh } from "../src/i18n/zh";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";

const windows = [
  { windowId: 21, ownerPid: 82, name: "Game", title: "Minecraft A", selection: "ab".repeat(16) },
  { windowId: 34, ownerPid: 95, name: "Game", title: "Minecraft B", selection: "cd".repeat(16) },
];
const scope = { plugin: "computer", purpose: "minecraft" };

async function openGame(page: Page, baseURL: string, lang: "zh" | "en" | "ja", fabric = false, vision = true) {
  const copy = { zh, en, ja }[lang];
  const calls = {
    targets: [] as unknown[], starts: [] as unknown[], stops: [] as unknown[], checks: [] as string[],
    presence: [] as { mode: string; observation: boolean }[], unexpected: [] as string[],
    missing: [] as string[], available: windows,
  };
  await page.setViewportSize({ width: 800, height: 450 });
  await page.addInitScript(base => {
    let state: { mode: "chat" | "pet"; clickThrough: boolean } = { mode: "chat", clickThrough: false };
    const listeners = new Set<(value: typeof state) => void>();
    window.momoDesktop = {
      getRuntime: async () => ({ baseUrl: base, token: "isolated-game-window" }),
      getWindowState: async () => state,
      setWindowMode: async mode => {
        state = { mode, clickThrough: false };
        listeners.forEach(fn => fn(state));
        return state;
      },
      setGameOverlay: async enabled => { if (enabled) document.documentElement.dataset.overlayStarted = "true"; },
      onWindowStateChanged: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    };
  }, baseURL);
  // Only the isolated renderer sees these preferences, including an existing Fabric control grant.
  await page.route("**/api/state", async route => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 204 });
    const response = await route.fetch();
    const data = await response.json();
    data.settings.llm.vision = vision;
    Object.assign(data.settings.general, { lang, minecraftPlay: true, petClickThrough: false });
    return route.fulfill({ response, json: data });
  });
  await page.route("**/api/extensions/activities", route => route.fulfill({ json: {
    enabled: { computer: false, browser: false, minecraft: fabric }, gameWindow: true,
  } }));
  await page.route("**/api/computer/access", route => route.fulfill({ json: { available: true, granted: true } }));
  await page.route("**/api/computer/access/system", route => route.fulfill({ json: { screenPermission: true, inputPermission: true } }));
  await page.route("**/api/computer/access/precheck", route => {
    calls.checks.push(route.request().postDataJSON().operation);
    return route.fulfill({ json: { missing: calls.missing } });
  });
  await page.route("**/api/computer/desktop/presence", route => {
    calls.presence.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  let current: typeof windows[number] | undefined;
  let move = false;
  const generation = 43;
  await page.route("**/api/minecraft/status", route => route.fulfill({ json: {
    active: !!current, generation, paused: false, autonomous: false, decisionNeeded: false, tasks: [], goal: null,
    ...(current && {
      mode: "window", sessionId: `window-${current.windowId}-${current.ownerPid}`, windowTitle: current.title,
      permissions: move ? ["game.observe", "game.move"] : ["game.observe"],
    }),
  } }));
  await page.route("**/api/minecraft/sessions", route => route.fulfill({ json: { sessions: [
    { id: "world", pid: 5, playerName: "Player", account: "fixture", world: "Fixture", ready: true },
  ] } }));
  for (const path of ["chat/minecraft-decision", "minecraft/stop", "minecraft/attach", "computer/desktop/frame", "computer/native/frame"]) {
    await page.route("**/api/" + path, route => {
      calls.unexpected.push(path);
      return route.fulfill({ json: {} });
    });
  }
  await page.route("**/api/computer/native/targets", route => {
    calls.targets.push(route.request().postDataJSON());
    return route.fulfill({ json: { targets: calls.available } });
  });
  await page.route("**/api/computer/native/start", route => {
    const body = route.request().postDataJSON();
    calls.starts.push(body);
    current = calls.available.find(entry => entry.selection === body.selection);
    move = body.permissions.includes("interact");
    return route.fulfill({ status: current ? 200 : 409, json: { active: !!current } });
  });
  await page.route("**/api/computer/native/stop", route => {
    calls.stops.push(route.request().postDataJSON());
    current = undefined;
    return route.fulfill({ json: { active: false } });
  });
  await bootChat(page);
  const owner = await page.evaluate(() => JSON.parse(sessionStorage.getItem("momo.meeting-owner.v1")!));
  const panel = page.locator("#chat-game-activity");
  await page.getByRole("button", { name: copy.minecraft.title, exact: true }).click();
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  const choose = async (index: number) => {
    await panel.locator(".sel-face").click();
    await panel.getByRole("option", { name: windows[index].title, exact: true }).click();
  };
  if (vision) await expect(button(copy.minecraft.window.find)).toBeVisible();
  expect(calls.targets).toHaveLength(0);
  expect(calls.checks).toHaveLength(0);
  return { panel, button, choose, owner, calls, generation };
}

test("a disabled visual model gets guidance before window access and leaves Fabric available", async ({page, baseURL}) => {
  const { panel, button, calls } = await openGame(page, baseURL!, "zh", true, false);
  await expect(panel.getByText(zh.vision.disabled, { exact: true })).toBeVisible();
  await expect(button(zh.minecraft.window.find)).toHaveCount(0);
  await button(zh.minecraft.window.fabric).click();
  await expect(panel.getByRole("switch", { name: zh.minecraft.play })).toBeVisible();
  expect(calls.targets).toHaveLength(0);
  expect(calls.checks).toHaveLength(0);
});

test("window-only sharing works without Fabric and stays confined to the game in the pet", async ({ page, baseURL }) => {
  const { panel, button, choose, owner, calls, generation } = await openGame(page, baseURL!, "zh");
  const copy = zh.minecraft;
  await expect(button(copy.window.fabric)).toHaveCount(0);
  await button(copy.window.find).click();
  await expect(button(copy.start)).toBeDisabled();
  await choose(1);
  await expect(panel.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  await button(copy.start).click();
  await expect(panel.getByText(copy.window.viewAccess)).toBeVisible();
  await expect(panel.getByText(copy.window.viewExample)).toBeVisible();
  await expect(page.locator("html")).not.toHaveClass(/desktop-pet/);
  const { windowId, ownerPid, selection } = windows[1];
  expect(calls.targets).toEqual([scope]);
  expect(calls.starts).toEqual([{ ...owner, ...scope, windowId, ownerPid, selection, permissions: ["observe"] }]);
  expect(calls.checks).toEqual(["targets", "observe"]);
  await button(copy.dismiss).click();
  await page.getByRole("button", { name: zh.desktop.enter, exact: true }).click();
  await page.setViewportSize({ width: 320, height: 440 });
  await expect(page.locator("html")).toHaveClass(/desktop-pet/);
  await expect.poll(() => calls.presence.at(-1)).toMatchObject({ mode: "pet", observation: false });
  const pet = page.locator(".desktop-pet-controls").getByRole("button", { name: copy.title, exact: true });
  await pet.click();
  const utility = page.locator(".pet-utility");
  await expect(utility.getByText(windows[1].title, { exact: true })).toBeVisible();
  expect(await utility.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await utility.getByRole("button", { name: copy.stop, exact: true }).click();
  await expect(pet).toHaveCount(0);
  expect(calls.stops).toEqual([{ purpose: "minecraft", generation }]);
  expect(calls.presence.some(entry => entry.observation)).toBe(false);
  await expect(page.locator("html")).not.toHaveAttribute("data-overlay-started", "true");
  expect(calls.unexpected).toEqual([]);
  // Stopping the selected window must leave the ordinary, separately granted pet policy intact.
  await page.getByRole("button", { name: zh.desktop.return, exact: true }).click();
  await page.setViewportSize({ width: 800, height: 450 });
  await expect(page.locator("html")).not.toHaveClass(/desktop-pet/);
  await page.getByRole("button", { name: zh.desktop.enter, exact: true }).click();
  await expect.poll(() => calls.presence.at(-1)).toMatchObject({ mode: "pet", observation: true });
  expect(calls.targets).toEqual([scope]);
  expect(calls.starts).toHaveLength(1);
});

test("Fabric stays available and short actions require explicit permission for the chosen window", async ({ page, baseURL }) => {
  const { panel, button, choose, owner, calls } = await openGame(page, baseURL!, "en", true);
  const copy = en.minecraft;
  await expect(button(copy.window.mode)).toHaveAttribute("aria-pressed", "true");
  await button(copy.window.fabric).click();
  await expect(panel.getByRole("switch", { name: copy.play })).toHaveAttribute("aria-checked", "true");
  await button(copy.window.mode).click();
  expect(calls.targets).toHaveLength(0);
  await button(copy.window.find).click();
  await choose(0);
  const allow = panel.getByRole("switch", { name: copy.window.control });
  await allow.click();
  await choose(1);
  await expect(allow).toHaveAttribute("aria-checked", "false");
  await allow.click();
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  calls.missing = ["input"];
  await button(copy.start).click();
  const modal = page.getByRole("dialog", { name: en.desktopAccess.requestTitle });
  const proceed = modal.getByRole("button", { name: en.desktopAccess.continueOperation });
  await expect(proceed).toBeDisabled();
  await modal.getByRole("button", { name: en.desktopAccess.cancelOperation }).click();
  await expect(panel).toBeVisible();
  expect(calls.starts).toHaveLength(0);
  await button(copy.start).click();
  await expect(proceed).toBeDisabled();
  calls.missing = [];
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(proceed).toBeEnabled();
  expect(calls.starts).toHaveLength(0);
  await proceed.click();
  await expect(panel.getByText(copy.window.moveAccess)).toBeVisible();
  await expect(panel.getByText(copy.window.moveExample)).toBeVisible();
  await expect(button(copy.pausePlay)).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveClass(/desktop-pet/);
  const { windowId, ownerPid, selection } = windows[1];
  expect(calls.starts).toEqual([{ ...owner, ...scope, windowId, ownerPid, selection, permissions: ["observe", "interact"] }]);
  expect(calls.checks).toContain("control");
  await button(copy.stop).click();
  await expect(button(copy.window.find)).toBeVisible();
  expect(calls.unexpected).toEqual([]);
});

test("empty or replaced windows require a fresh player choice", async ({ page, baseURL }) => {
  const { panel, button, choose, calls } = await openGame(page, baseURL!, "ja");
  const copy = ja.minecraft;
  calls.available = [];
  await button(copy.window.find).click();
  await expect(panel.getByText(copy.window.empty)).toBeVisible();
  calls.available = windows;
  await button(copy.window.find).click();
  await choose(0);
  const allow = panel.getByRole("switch");
  await allow.click();
  calls.available = [{ ...windows[0], selection: "ef".repeat(16) }];
  await button(copy.start).click();
  await expect(panel.getByRole("alert")).toHaveText(copy.window.startError);
  await button(copy.window.find).click();
  await expect(button(copy.start)).toBeDisabled();
  await choose(0);
  await expect(allow).toHaveAttribute("aria-checked", "false");
  await button(copy.start).click();
  await expect(panel.getByText(copy.window.viewAccess)).toBeVisible();
  await button(copy.stop).click();
  await expect(button(copy.window.find)).toBeVisible();
  expect(calls.unexpected).toEqual([]);
});
