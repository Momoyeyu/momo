import { test, expect, type Page } from "./fixtures";
import { bootChat, waitForChatReady } from "./helpers";
import { IsolatedMeeting } from "./helpers/meeting";
import { defaults } from "../src/lib/settingsSchema";
import { zh } from "../src/i18n/zh";
import { en } from "../src/i18n/en";
import { ja } from "../src/i18n/ja";

const marks = ["journal", "tune", "sight", "tools", "play"] as const;
const event = (kind: string, phase: string) => ({
  t: "tool_activity",
  kind,
  phase,
});
const sentence = {
  t: "sentence",
  text: "和你一起去。",
  no: 0,
  runId: "a",
  eventId: "e",
  seq: 2,
  generation: 3,
  cues: [],
  presentationToken: "test",
};
const send = async (page: Page) => {
  const input = page.locator(".input-row input");
  await input.fill("一起走吗？");
  await input.press("Enter");
};

async function fixture(
  page: Page,
  lang: "zh" | "en" | "ja" = "zh",
  show = true,
  saved: readonly string[] = [],
) {
  const state = defaults();
  state.avatarId = lang === "ja" ? "momo-k2" : "momo-k1";
  Object.assign(state.settings.general, {
    lang,
    voiceMuted: true,
    microphoneEnabled: false,
    phonePresentation: "closed",
    showStatus: show,
    textSpeed: 100,
    sentenceSpeed: 100,
  });
  state.settings.llm = {
    url: "https://fixture.invalid",
    key: "",
    model: "local",
  };
  await page.route("**/api/state", (r) => r.fulfill({ json: state }));
  await page.route("**/api/intro", (r) =>
    r.fulfill({
      json: {
        phase: "completed",
        configurationValid: true,
        languageConfirmed: true,
      },
    }),
  );
  await page.route("**/api/onboarding", (r) =>
    r.fulfill({ json: { stage: "completed", configured: true } }),
  );
  await page.route("**/api/life/history**", (r) =>
    r.fulfill({ json: { messages: [], hasMore: false, nextBefore: null } }),
  );
  await page.route("**/api/memories", (r) =>
    r.fulfill({
      json: [
        {
          content: "那一天的船票。",
          createdAt: "2026-09-01T12:00:00Z",
          id: "note",
          pinned: true,
        },
      ],
    }),
  );
  await page.route("**/api/life/ack", (r) => r.fulfill({ status: 204 }));
  await page.route("**/api/chat/interrupt", (r) => r.fulfill({ status: 204 }));
  await page.route("**/api/meeting**", (r) =>
    r.fulfill(
      r.request().url().endsWith("/leave")
        ? { status: 204 }
        : {
            json: {
              leaseId: "art-session",
              activation: "active",
              epoch: 4,
              expiresIn: 60,
              roomMarks: saved,
            },
          },
    ),
  );
  await bootChat(page);
}

async function scripted(page: Page, events: unknown[]) {
  await page.route("**/api/chat", (r) =>
    r.fulfill({
      contentType: "text/event-stream",
      body: [...events, sentence, { t: "done" }]
        .map((x) => "data: " + JSON.stringify(x) + "\n\n")
        .join(""),
    }),
  );
}

test("a real Pi memory write only stamps a pennant after an acknowledged reply and keeps it through a new Boot", async ({
  page,
}, info) => {
  const meeting = new IsolatedMeeting();
  try {
    const profile = { legacy: true, writeNote: "两张星期六的船票。" };
    await meeting.attach(page, profile);
    await bootChat(page);
    await expect(page.locator("[data-flag]")).toHaveCount(0);
    const request = page.waitForResponse("**/api/chat");
    const presentation = page
      .waitForResponse("**/api/meeting/presentation")
      .then((r) => r.json())
      .catch(() => null);
    await send(page);
    const response = await request;
    const frames = (await response.text())
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)));
    expect(frames.slice(0, 2)).toEqual([
      event("note", "started"),
      event("note", "pending"),
    ]);
    expect(JSON.stringify(frames)).not.toContain("两张星期六");
    expect(await presentation).toMatchObject({ newMarks: ["journal"] });
    await expect(page.locator(".subtitle")).toHaveText("周六见。");
    const mark = page.locator("[data-flag=journal]");
    await expect(mark).toHaveCount(1);
    await expect(page.locator("[data-first=journal]")).toContainText(
      zh.stage.first.journal,
    );
    await expect(mark).toHaveCSS("opacity", "0.86");
    await expect(mark.locator(".flag-print")).toHaveCSS("opacity", "1");
    await page.screenshot({ path: info.outputPath("earned.png") });
    await page.locator("[data-intro=chat-back]").click();
    await expect(page.locator(".title-screen")).toBeVisible();
    await bootChat(page);
    await expect(mark).toHaveCount(1);
    await expect(mark).not.toHaveAttribute("data-fresh", "true");
    await page.locator(".phone-toggle").click();
    await page.locator("[data-app=notebook]").click();
    await expect(page.locator(".shared-moments li")).toHaveText([
      zh.stage.first.journal,
    ]);
    await page.screenshot({ path: info.outputPath("remembered.png") });
  } finally {
    await meeting.close(page);
  }
});

for (const lang of ["zh", "en", "ja"] as const) {
  test(`verified operation and five keepsakes in ${lang}`, async ({
    page,
  }, info) => {
    const copy = { zh, en, ja }[lang];
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.emulateMedia({
      reducedMotion: lang === "en" ? "reduce" : "no-preference",
    });
    await fixture(page, lang, true, marks);
    await expect(page.locator(".room-prints [data-flag]")).toHaveCount(5);
    await expect(page.locator("[data-flag=journal]")).toBeVisible();
    if (lang === "en")
      await expect(page.locator(".room-lights")).not.toBeVisible();
    const input = page.locator(".input-row");
    const placement = await input.boundingBox();
    await scripted(page, [
      event("sight", "started"),
      event("sight", "returned"),
    ]);
    await send(page);
    await expect(page.locator(".chat-status")).toContainText(
      copy.stage.result.returned,
    );
    await expect(page.locator(".tool-trip")).toHaveAttribute(
      "data-phase",
      "returned",
    );
    await expect(page.locator(".subtitle")).toHaveText(sentence.text);
    expect(await input.boundingBox()).toEqual(placement);
    if (lang === "en")
      await expect(page.locator(".tool-letter")).toHaveCSS(
        "animation-name",
        "none",
      );
    await page.screenshot({
      path: info.outputPath("receipt-" + lang + ".png"),
    });
    await page.locator(".phone-toggle").click();
    await page.locator("[data-app=notebook]").click();
    await expect(page.locator(".shared-moments li")).toHaveText(
      marks.map((mark) => copy.stage.first[mark]),
    );
    await page.screenshot({
      path: info.outputPath("notebook-" + lang + ".png"),
    });
    await page.setViewportSize({ width: 640, height: 360 });
    const list = page.locator(".phone-notes");
    expect(
      await list.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.locator(".shared-moments li").last().scrollIntoViewIfNeeded();
    await expect(page.locator(".shared-moments li").last()).toBeInViewport();
    await page.screenshot({ path: info.outputPath("small-" + lang + ".png") });
  });
}

for (const reason of ["failed", "empty", "pending", "unconfirmed"]) {
  test(
    "a " + reason + " receipt never grants a stamp or changes the response",
    async ({ page }, info) => {
      await fixture(page);
      await scripted(page, [
        event("play", "started"),
        { ...event("play", reason), args: "not-visible" },
      ]);
      await send(page);
      await expect(page.locator(".chat-status")).toHaveAttribute(
        "data-tool-phase",
        reason,
      );
      await expect(page.locator(".subtitle")).toHaveText(sentence.text);
      await expect(page.locator(".chat-page")).not.toContainText("not-visible");
      await expect(page.locator("[data-flag]")).toHaveCount(0);
      if (reason === "failed")
        await page.screenshot({ path: info.outputPath("failed.png") });
      await expect(page.locator(".tool-trip")).toHaveCount(0);
      await expect(page.locator("[data-flag]")).toHaveCount(0);
    },
  );
}

test("no event can borrow a future caption or reappear after an interrupt", async ({
  page,
}, info) => {
  await fixture(page);
  // Hold a real stream open at the tool boundary until the player interrupts it.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).endsWith("/api/chat")) return original(url, init);
      const stream = new ReadableStream({
        start(controller) {
          const data = { t: "tool_activity", kind: "recall", phase: "started" };
          controller.enqueue(
            new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n"),
          );
          init?.signal?.addEventListener("abort", () => controller.close(), {
            once: true,
          });
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    };
  });
  await send(page);
  await expect(page.locator(".tool-trip")).toHaveAttribute(
    "data-phase",
    "started",
  );
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-plate",
    "notes",
  );
  await page.screenshot({ path: info.outputPath("working.png") });
  await page.locator(".send-btn").click();
  await expect(page.locator(".tool-trip")).toHaveCount(0);
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-plate",
    "listen",
  );
  await page.locator("[data-intro=chat-settings]").click();
  await page.locator("[data-intro=settings-back]").click();
  await waitForChatReady(page);
  await expect(page.locator(".tool-trip")).toHaveCount(0);
});

test("turning off status leaves no tool trail or automatic pose", async ({
  page,
}) => {
  await fixture(page, "zh", false);
  await scripted(page, [event("sight", "started"), event("sight", "returned")]);
  await send(page);
  await expect(page.locator(".subtitle")).toHaveText(sentence.text);
  await expect(page.locator(".tool-trip")).not.toBeVisible();
  await expect(page.locator(".chat-status")).toHaveCount(0);
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-plate",
    "listen",
  );
});

for (const scenario of [
  "lost completion",
  "navigation during completion",
  "suspend and resume",
] as const) {
  test(`${scenario} never repeats the tool or loses a confirmed mark`, async ({
    page,
  }) => {
    const meeting = new IsolatedMeeting();
    try {
      const profile = { legacy: true, writeNote: "两张星期六的船票。" };
      await meeting.attach(page, profile);
      if (scenario === "suspend and resume") {
        await page.route("**/api/state", async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          const state = JSON.parse(
            (await meeting.call("/api/state", "GET", undefined, profile)).body,
          );
          state.settings.general.sentenceSpeed = 0;
          return route.fulfill({ json: state });
        });
      }
      let sends = 0;
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/chat") sends++;
      });
      const attempts: Record<string, string[]> = {};
      const outcomes: string[] = [];
      let release!: () => void;
      const show = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/meeting/presentation", async (route) => {
        const body = route.request().postDataJSON();
        const result = await meeting.call(
          "/api/meeting/presentation",
          "POST",
          body,
          profile,
        );
        const { outcome, requestId } = body;
        const calls = (attempts[outcome] ??= []);
        calls.push(requestId);
        if (result.status === 200) outcomes.push(outcome);
        if (
          scenario === "navigation during completion" &&
          outcome === "completed"
        )
          await show;
        if (calls.length === 1 && scenario !== "navigation during completion") {
          return route.fulfill({ status: 503 });
        }
        return route.fulfill(result);
      });
      await bootChat(page);
      await send(page);
      if (scenario !== "lost completion") {
        if (scenario === "suspend and resume")
          await expect(page.locator(".subtitle")).toHaveText("周六见。");
        else await expect.poll(() => outcomes).toContain("completed");
        await page.locator("[data-intro=chat-settings]").click();
        await expect(page.locator("[data-intro=settings-back]")).toBeVisible();
        if (scenario === "suspend and resume")
          await expect.poll(() => outcomes).toContain("stopped");
        release();
        await page.locator("[data-intro=settings-back]").click();
      }
      await expect(page.locator("[data-flag=journal]")).toHaveCount(1, {
        timeout: 9000,
      });
      await expect(
        page.getByRole("button", { name: "发送", exact: true }),
      ).toBeVisible();
      await expect(page.locator(".chat-error")).toHaveCount(0);
      await expect(page.locator(".subtitle")).toHaveText("周六见。");
      expect(sends).toBe(1);
      if (scenario === "navigation during completion")
        expect(outcomes).toEqual(["completed"]);
      else {
        const expected =
          scenario === "lost completion"
            ? ["completed"]
            : ["stopped", "resume", "completed"];
        expect(Object.keys(attempts)).toEqual(expected);
        for (const key of expected) {
          expect(attempts[key]).toHaveLength(2);
          expect(attempts[key][0]).toBeTruthy();
          expect(new Set(attempts[key]).size).toBe(1);
        }
        expect(new Set(Object.values(attempts).flat()).size).toBe(
          expected.length,
        );
      }
      await page.locator(".phone-toggle").click();
      await page.locator("[data-app=notebook]").click();
      await expect(page.locator(".shared-moments li")).toHaveText([
        zh.stage.first.journal,
      ]);
    } finally {
      await meeting.close(page);
    }
  });
}

test("a custom background owns its own decorations, the shared record stays in the notebook", async ({
  page,
}) => {
  const id = "example.room",
    path = "room.png",
    url = "/api/mods/example.room/assets/room.png?v=sample";
  await page.route("**/api/mods", (r) =>
    r.fulfill({
      json: {
        mods: [
          {
            id,
            name: "Test",
            kind: "content",
            source: "local",
            platforms: ["*"],
            enabled: true,
            version: "1.0.0",
            resources: [{ type: "background", path, url }],
          },
        ],
      },
    }),
  );
  await page.route("**/assets/room.png?*", (r) =>
    r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iXioAAAAASUVORK5CYII=",
        "base64",
      ),
    }),
  );
  await fixture(page, "zh", true, ["tune"]);
  await expect(page.locator("[data-mod-background]")).toHaveCount(1);
  await scripted(page, [event("clock", "started"), event("clock", "returned")]);
  await send(page);
  await expect(page.locator('[data-tool-phase="returned"]')).toHaveCount(1);
  await expect(page.locator(".room-prints")).toHaveCount(0);
  await page.route("**/api/memories", (r) => r.fulfill({ json: [] }));
  await page.locator(".phone-toggle").click();
  await page.locator('[data-app="notebook"]').click();
  await expect(page.locator(".phone-notes .phone-empty")).toHaveCount(0);
  await expect(page.locator(".shared-moments li")).toHaveText([
    zh.stage.first.tune,
  ]);
  await expect(page.locator(".portrait-canvas")).toHaveAttribute(
    "data-plate",
    "notes",
  );
});

for (const [lang, checked, answer] of [
  ["zh", "翻过记录了", "我想不起来了，你能再告诉我一次吗？"],
  ["en", "Checked notes", "I can’t remember. Could you remind me?"],
  ["ja", "記録を確認", "思い出せないな。もう一度教えてくれる？"],
] as const) {
  test(`a lookup is neutral even when the answer is unknown in ${lang}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 960, height: 540 });
    await fixture(page, lang);
    await page.route("**/api/chat", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: [
          event("recall", "started"),
          event("recall", "checked"),
          { ...sentence, text: answer },
          { t: "done" },
        ]
          .map((row) => "data: " + JSON.stringify(row) + "\n\n")
          .join(""),
      }),
    );
    await send(page);
    await expect(page.locator(".subtitle")).toHaveText(answer);
    await expect(page.locator(".chat-status")).toHaveText(checked);
    await expect(page.locator(".tool-trip")).toHaveAttribute(
      "data-phase",
      "checked",
    );
    await expect(page.locator(".tool-trip .tool-verdict")).toHaveCount(0);
    await expect(page.locator("[data-flag=journal]")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("recall-" + lang + ".png") });
    await expect(
      page.getByRole("button", {
        name: { zh: "发送", en: "Send", ja: "送信" }[lang],
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.locator("[data-flag=journal]")).toHaveCount(0);
  });
}

test("Pi can retrieve a pinned entry without creating a keepsake", async ({
  page,
}) => {
  const meeting = new IsolatedMeeting();
  try {
    const profile = { legacy: true, searchQuery: "船票" };
    await meeting.attach(page, profile);
    const saved = await meeting.call(
      "/api/memories",
      "POST",
      { content: "两张星期六的船票。", pinned: true },
      profile,
    );
    expect(saved.status).toBe(201);
    await bootChat(page);
    const receipt = page.waitForResponse("**/api/meeting/presentation");
    await send(page);
    await expect(page.locator(".chat-status")).toHaveText("翻过记录了");
    await expect(page.locator("[data-bookmark=found]")).toBeVisible();
    expect((await (await receipt).json()).newMarks ?? []).toEqual([]);
    await expect(page.locator("[data-flag]")).toHaveCount(0);
    await page.locator("[data-intro=chat-back]").click();
    await bootChat(page);
    await expect(page.locator("[data-flag]")).toHaveCount(0);
    await page.locator(".phone-toggle").click();
    await page.locator("[data-app=notebook]").click();
    await expect(page.locator(".phone-notes")).toContainText("星期六的船票");
    await expect(page.locator(".shared-moments")).toHaveCount(0);
  } finally {
    await meeting.close(page);
  }
});
