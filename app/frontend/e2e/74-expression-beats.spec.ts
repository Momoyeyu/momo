import { test, expect, type Page } from "./fixtures";
import { bootChat, waitForChatReady } from "./helpers";
import { defaults } from "../src/lib/settingsSchema";

const text = "周六去看海，我们坐几点的船呀？";
const cues = [
  { id: "0:0", offset: 0, expression: { name: "happy", intensity: 1 } },
  { id: "0:1", offset: 6, expression: { name: "curious", intensity: 0.9 } },
];

async function prepare(
  page: Page,
  speed: number,
  id: "momo-k1" | "momo-k2",
  instant = false,
) {
  const state = defaults();
  state.avatarId = id;
  state.settings.llm = {
    url: "https://test.invalid",
    model: "fixture",
    key: "",
  };
  Object.assign(state.settings.general, {
    lang: "zh",
    textSpeed: speed,
    sentenceSpeed: instant ? 100 : 60,
    voiceMuted: true,
    microphoneEnabled: false,
  });
  await page.route("**/api/state", (r) => r.fulfill({ json: state }));
  await page.route("**/api/life/history**", (r) =>
    r.fulfill({ json: { messages: [], hasMore: false, nextBefore: null } }),
  );
  await page.route("**/api/chat/interrupt", (r) => r.fulfill({ status: 204 }));
  const acks: string[] = [];
  await page.route("**/api/life/ack", (r) => {
    acks.push(r.request().postDataJSON().text);
    return r.fulfill({ status: 204 });
  });
  await page.route("**/api/chat", (r) =>
    r.fulfill({
      contentType: "text/event-stream",
      body:
        "data: " +
        JSON.stringify({
          t: "sentence",
          no: 0,
          text,
          cues,
          at: "t",
          generation: 3,
          runId: "one",
          seq: 2,
          userSeq: 1,
        }) +
        '\n\ndata: {"t":"done"}\n\n',
    }),
  );
  await bootChat(page);
  const canvas = page.locator(".portrait-canvas");
  await expect(canvas).toHaveAttribute("data-plate", "listen");
  await expect(canvas).toHaveAttribute("data-avatar", id);
  const monitor = await canvas.evaluateHandle((node) => {
    const records: { plate: string | undefined; at: number; chars: number }[] =
      [];
    const frames = new MutationObserver(() => {
      const plate = node.dataset.plate;
      if (plate !== records.at(-1)?.plate)
        records.push({
          plate,
          at: performance.now(),
          chars:
            document.querySelector(".subtitle .terminal-output-text")
              ?.textContent?.length ?? 0,
        });
    });
    frames.observe(node, { attributes: true, attributeFilter: ["data-plate"] });
    return records;
  });
  const send = async () => {
    const input = page.locator(".input-row input");
    await input.fill("走吧");
    await input.press("Enter");
  };
  return { send, monitor, acks, canvas };
}

for (const id of ["momo-k1", "momo-k2"] as const) {
  for (const speed of [0, 60, 100]) {
    test(`${id} shows both drawings at ${speed}% reveal without pacing the text or receipts`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const { send, monitor, acks } = await prepare(page, speed, id);
      await send();
      await expect(page.locator(".subtitle")).toHaveText(text);
      await expect
        .poll(() =>
          monitor.evaluate((records) =>
            records.map((r) => r.plate).filter((p) => p !== "listen"),
          ),
        )
        .toEqual(["happy", "ear"]);
      const [first, second] = (await monitor.jsonValue()).filter(
        (r) => r.plate !== "listen",
      );
      expect(second.at - first.at).toBeGreaterThanOrEqual(270);
      if (speed === 100) {
        expect(first.chars).toBe(text.length);
        expect(acks).toEqual([text]);
      }
      expect(second.chars).toBeGreaterThanOrEqual(6);
      console.log(
        id,
        speed,
        "first visible ms",
        Math.round(second.at - first.at),
      );
      await page.screenshot({ path: info.outputPath("turn.png") });
    });
  }
}

test("a slow first drawing cannot lose its visible hold to decode time", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const { send, monitor, canvas, acks } = await prepare(
    page,
    100,
    "momo-k1",
    true,
  );
  let release!: () => void;
  const block = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/portraits/k1/happy.webp", async (r) => {
    await block;
    await r.continue();
  });
  try {
    await send();
    await expect.poll(() => acks, { intervals: [10, 20] }).toEqual([text]);
    await page.waitForTimeout(610);
    await expect(canvas).toHaveAttribute("data-plate", "listen");
  } finally {
    release();
  }
  await expect(canvas).toHaveAttribute("data-plate", "ear");
  const frames = (await monitor.jsonValue()).filter(
    (r) => r.plate !== "listen",
  );
  expect(frames.map((f) => f.plate)).toEqual(["happy", "ear"]);
  expect(frames[1].at - frames[0].at).toBeGreaterThanOrEqual(160);
  expect(acks).toEqual([text]);
});

test("interrupt withdraws a delayed reaction and leaves no timer that can overwrite another turn", async ({
  page,
}) => {
  const { send, monitor, canvas } = await prepare(page, 100, "momo-k1");
  await send();
  await canvas.evaluate(async (node) => {
    if (node.dataset.plate !== "happy")
      await new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (node.dataset.plate === "happy") {
            observer.disconnect();
            resolve();
          }
        });
        observer.observe(node, { attributes: true });
      });
    (
      document.querySelector(
        ".chat-page .input-row .send-btn",
      ) as HTMLButtonElement
    ).click();
  });
  await expect(canvas).toHaveAttribute("data-plate", "listen");
  await page.waitForTimeout(520);
  expect((await monitor.jsonValue()).map((r) => r.plate)).not.toContain("ear");
});

test("reduced motion lands directly on the final face", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { send, monitor, canvas } = await prepare(page, 100, "momo-k2");
  await send();
  await expect(canvas).toHaveAttribute("data-plate", "ear");
  expect((await monitor.jsonValue()).map((r) => r.plate)).not.toContain(
    "happy",
  );
});

test("the next sentence never waits on the old one or paints a late pose over it", async ({
  page,
}) => {
  const { send, monitor, canvas } = await prepare(page, 100, "momo-k2", true);
  const events = [
    {
      t: "sentence",
      text: "好。",
      cues: [cues[0], { ...cues[1], offset: 2 }],
      no: 0,
    },
    {
      t: "sentence",
      text: "怎么了？",
      cues: [
        { id: "1:0", offset: 0, expression: { name: "concern", intensity: 1 } },
      ],
      no: 1,
    },
    { t: "done" },
  ];
  await page.route("**/api/chat", (r) =>
    r.fulfill({
      contentType: "text/event-stream",
      body: events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
    }),
  );
  let release!: () => void;
  const block = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/portraits/k2/happy.webp", async (r) => {
    await block;
    await r.continue();
  });
  try {
    await send();
    await expect(page.locator(".subtitle")).toHaveText("怎么了？");
    await expect(canvas).toHaveAttribute("data-plate", "quiet");
  } finally {
    release();
  }
  await page.waitForTimeout(580);
  expect((await monitor.jsonValue()).map((r) => r.plate)).not.toContain(
    "happy",
  );
  await expect(canvas).toHaveAttribute("data-plate", "quiet");
});

test("backgrounding pauses the hold while the same drawing stays with the same sentence", async ({
  page,
}) => {
  const { send, monitor, canvas } = await prepare(page, 100, "momo-k2");
  await send();
  await canvas.evaluate(async (node) => {
    if (node.dataset.plate !== "happy")
      await new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (node.dataset.plate === "happy") {
            observer.disconnect();
            resolve();
          }
        });
        observer.observe(node, { attributes: true });
      });
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(700);
  expect((await monitor.jsonValue()).map((r) => r.plate)).not.toContain("ear");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitForChatReady(page);
  await expect(canvas).toHaveAttribute("data-plate", "ear");
});

test("a short sentence finishes both expressions before the next caption", async ({
  page,
}) => {
  const { send, monitor } = await prepare(page, 100, "momo-k2", true);
  const events = [
    {
      t: "sentence",
      text: "真的？",
      cues: [cues[0], { ...cues[1], offset: 2 }],
      no: 0,
    },
    {
      t: "sentence",
      text: "再说一遍嘛。",
      cues: [
        { id: "1:0", offset: 0, expression: { name: "shy", intensity: 1 } },
      ],
      no: 1,
    },
    { t: "done" },
  ];
  await page.route("**/api/chat", (r) =>
    r.fulfill({
      contentType: "text/event-stream",
      body: events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
    }),
  );
  await send();
  await expect(page.locator(".subtitle")).toHaveText("再说一遍嘛。");
  await expect
    .poll(() =>
      monitor.evaluate((frames) =>
        frames
          .filter((f) => f.plate !== "listen")
          .map((f) => [f.plate, f.chars]),
      ),
    )
    .toEqual([
      ["happy", 3],
      ["ear", 3],
      ["shy", 6],
    ]);
});
