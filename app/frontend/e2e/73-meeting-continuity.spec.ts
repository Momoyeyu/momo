import { test, expect, type Page } from "./fixtures";
import { bootChat, waitForChatReady } from "./helpers";
import { defaults } from "../src/lib/settingsSchema";

async function profile(page: Page) {
  const state = defaults();
  Object.assign(state.settings.general, {
    lang: "zh",
    voiceMuted: true,
    microphoneEnabled: false,
    phonePresentation: "closed",
  });
  state.settings.llm = {
    url: "https://fixture.invalid",
    key: "",
    model: "fixture",
  };
  const counters = { entries: 0, reads: 0, renewals: 0, sends: 0 };
  const reply = {
    role: "assistant",
    text: "周六见。",
    seq: 1,
    runId: "previous",
    eventId: "last",
    at: "2026-11-21T12:00:00Z",
    source: "meeting",
  };
  const session = () => ({
    leaseId: "owner-" + counters.entries,
    epoch: 1,
    expiresIn: 6,
    activation: "active",
  });
  await page.route("**/api/state", (r) => r.fulfill({ json: state }));
  await page.route("**/api/memories", (r) =>
    r.fulfill({
      json: [
        {
          id: "note-1",
          createdAt: "2026-11-21T12:00:00Z",
          content: reply.text,
          pinned: true,
        },
      ],
    }),
  );
  await page.route("**/api/onboarding", (r) =>
    r.fulfill({ json: { stage: "completed", configured: true } }),
  );
  await page.route("**/api/intro", (r) =>
    r.fulfill({
      json: {
        phase: "completed",
        languageConfirmed: true,
        configurationValid: true,
      },
    }),
  );
  await page.route("**/api/meeting**", (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith("/leave")) return r.fulfill({ status: 204 });
    if (path.endsWith("/enter")) counters.entries++;
    if (path.endsWith("/heartbeat")) counters.renewals++;
    return r.fulfill({ json: session() });
  });
  await page.route("**/api/life/history**", (r) => {
    if (counters.entries) counters.reads++;
    return r.fulfill({
      json: { messages: [reply], hasMore: false, nextBefore: null },
    });
  });
  await page.route("**/api/chat", (r) => {
    counters.sends++;
    return r.fulfill({ status: 409 });
  });
  return counters;
}

for (const change of [false, true]) {
  test(`a dropped renewal while in settings keeps the same chat and phone, change portrait = ${change}`, async ({
    page,
  }) => {
    const calls = await profile(page);
    await bootChat(page);
    await expect(page.locator(".subtitle")).toHaveText("周六见。");
    const before = await page.locator(".portrait-canvas").elementHandle();
    await page.locator("[data-intro=chat-settings]").click();
    await page.locator("[aria-controls=config-customize]").click();
    const beats = calls.renewals;
    let dropped = false;
    await page.route("**/api/meeting/heartbeat", (r) => {
      if (dropped) return r.fallback();
      dropped = true;
      return r.fulfill({ status: 503 });
    });
    if (change) {
      await page.locator("[data-appearance=momo-k2]").press("Enter");
      await expect(page.locator(".portrait-canvas")).toHaveAttribute(
        "data-avatar",
        "momo-k2",
      );
    }
    await expect.poll(() => dropped && calls.renewals > beats).toBe(true);
    await page.locator("[data-intro=settings-back]").click();
    await waitForChatReady(page);
    await page.locator(".phone-toggle").click();
    await page.locator(".phone-app[data-app=notebook]").click();
    await expect(page.locator(".portrait-canvas")).toHaveAttribute(
      "data-plate",
      "notes",
    );
    await page.locator(".phone-close").click();
    await page.getByRole("button", { name: "记录", exact: true }).click();
    await expect(page.locator(".bl-text")).toHaveText(["周六见。"]);
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await waitForChatReady(page);
    await expect(page.locator(".meeting-gate, .chat-entry-canvas")).toHaveCount(
      0,
    );
    await expect(page.locator(".subtitle")).toHaveText("周六见。");
    expect(
      await before!.evaluate(
        (el) => el === document.querySelector(".portrait-canvas"),
      ),
    ).toBe(true);
    expect(calls).toMatchObject({ entries: 1, sends: 0 });
  });
}

test("history retry is keyboard reachable and never acquires a new meeting", async ({
  page,
}, info) => {
  const calls = await profile(page);
  let lost = 0;
  await page.route("**/api/life/history**", (r) =>
    calls.entries > 0 && ++lost <= 3
      ? r.fulfill({ status: 503 })
      : r.fallback(),
  );
  await page.goto("/#/title");
  await page.locator("[data-intro=boot]").click();
  const gate = page.locator(".meeting-gate");
  await expect(gate.getByRole("alert")).toContainText("上次的对话");
  await expect(gate.getByRole("button", { name: "重新加载" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("reload.png") });
  await page.keyboard.press("Enter");
  await waitForChatReady(page);
  await expect(page.locator(".subtitle")).toHaveText("周六见。");
  expect(calls).toMatchObject({ entries: 1, reads: 1, sends: 0 });
});

test("ownership is never taken back on a page change and reconnect requires a click", async ({
  page,
}, info) => {
  const calls = await profile(page);
  await bootChat(page);
  await page.locator("[data-intro=chat-settings]").click();
  const rejected = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/meeting/heartbeat") &&
      response.status() === 409,
  );
  await page.route(
    "**/api/meeting/heartbeat",
    (r) =>
      r.fulfill({
        status: 409,
        json: {
          detail: "Activation lease expired or belongs to another window",
        },
      }),
    { times: 1 },
  );
  await rejected;
  await page.locator("[data-intro=settings-back]").click();
  const gate = page.locator(".meeting-gate");
  await expect(gate.getByRole("alert")).toContainText("连接已结束");
  await expect
    .poll(() =>
      page
        .locator(".input-row input")
        .evaluate((el) => Boolean(el.closest("[inert]"))),
    )
    .toBe(true);
  expect(calls).toMatchObject({ entries: 1, sends: 0 });
  await page.screenshot({ path: info.outputPath("expired.png") });
  await gate.getByRole("button", { name: "重新连接" }).click();
  await waitForChatReady(page);
  await expect(page.locator(".subtitle")).toHaveText("周六见。");
  expect(calls).toMatchObject({ entries: 2, sends: 0 });
});
