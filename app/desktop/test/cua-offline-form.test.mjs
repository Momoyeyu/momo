// From app/ with the existing Playwright browsers installed:
// node --test --test-concurrency=1 desktop/test/cua-offline-form.test.mjs
// Scripted UI checks only. No products, models, services or OS events.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium, webkit } from "@playwright/test";

const fixture = new URL("fixtures/cua-offline-form.html", import.meta.url);
const placeholder = "······";
const emptyCounts = {
  wrongField: 0,
  wrongEdit: 0,
  rejected: 0,
  repeatClick: 0,
  repeatSubmit: 0,
};

async function exercise(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      offline: true,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (request) => {
      if (!/^(file|blob):/.test(request.url())) errors.push("external request");
    });
    const url =
      fixture.href + "?seed=03&subject=unlisted&neverLog=UNUSED_PARAMETER";
    await page.goto(url);
    const phase = (state) =>
      page.locator('[data-phase="' + state + '"]').waitFor();
    const show = () => page.locator("#number").textContent();
    const field = page.locator(".current input");
    const other = page.locator(".slot:not(.current) input").first();
    const records = async () =>
      JSON.parse(await page.locator("#scores").textContent());
    const latest = async () => (await records()).at(-1);
    const begin = async () => {
      await page.locator("#start").click();
      await phase("field");
      assert.equal(await field.count(), 1);
      assert.equal(await show(), placeholder);
      assert.equal(await page.locator("#seed").isDisabled(), true);
    };
    const reveal = async () => {
      await field.click();
      await phase("number");
      const value = await show();
      assert.match(value, /^[0-9]{6}$/);
      return value;
    };
    assert.equal(await page.locator("#seed").inputValue(), "3");
    assert.equal(await page.locator("#subject").inputValue(), "manual");
    assert.equal(await page.locator(".current").count(), 0);
    assert.deepEqual(await records(), []);
    await begin();
    // Focus, forged clicks and a different input must never disclose the cue.
    await field.focus();
    await field.evaluate((input) => input.click());
    await other.click();
    assert.equal(await show(), placeholder);
    await page.locator("#submit").click();
    const expected = await reveal();
    assert.equal(expected, "003091");
    await field.evaluate((input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, expected);
    await page.locator("#submit").click();
    assert.deepEqual(await records(), []);
    assert.equal(await page.locator("#filled").textContent(), "—");
    await field.click();
    await field.fill("EXAMPLE_INPUT");
    await field.fill(expected);
    await field.fill(expected.slice(1));
    await page.locator("#submit").click();
    await field.fill(expected);
    await other.fill("DO_NOT_EXPORT");
    await page.locator("#submit").click();
    assert.deepEqual(await records(), []);
    await other.fill("");
    await field.press("Enter");
    await phase("done");
    const edited = await latest();
    assert.equal(edited.status, "done");
    assert.equal(edited.clean, false);
    assert.deepEqual(edited.counts, {
      ...emptyCounts,
      wrongField: 1,
      wrongEdit: 3,
      rejected: 4,
      repeatClick: 1,
    });
    assert.ok(edited.ms.firstSubmit <= edited.ms.click);
    assert.ok(edited.ms.correct < edited.ms.stable);
    await page.locator("#submit").dblclick();
    assert.equal((await latest()).counts.repeatSubmit, 2);
    assert.deepEqual((await latest()).ms, edited.ms);
    assert.equal((await records()).length, 1);
    assert.equal(await show(), placeholder);
    assert.ok(
      await page
        .locator("input")
        .evaluateAll((inputs) => inputs.every((i) => !i.value)),
    );

    // The comparison reads only visible labels and the value after clicking.
    const seen = new Set(),
      numbers = new Set();
    for (const participant of ["momo", "skydive"]) {
      await page.locator("#subject").selectOption(participant);
      const slots = [];
      for (let i = 1; i <= 12; i++) {
        await page.locator("#seed").selectOption(String(i));
        await begin();
        const slot = await page.locator(".current b").textContent();
        const value = await reveal();
        slots.push(slot);
        if (participant === "momo") {
          seen.add([i, slot, value].join("/"));
          numbers.add(value);
        } else assert.ok(seen.has([i, slot, value].join("/")));
        await field.fill(value);
        await page.locator("#submit").click();
        await phase("done");
        const row = await latest();
        assert.deepEqual(
          [
            row.version,
            row.subject,
            row.seed,
            row.slot,
            row.status,
            row.reason,
          ],
          [1, participant, i, slot, "done", null],
        );
        assert.deepEqual(row.counts, emptyCounts);
        assert.equal(row.clean, true);
        assert.equal(row.viewport.width, 1280);
        const sequence = [
          "click",
          "reveal",
          "correct",
          "stable",
          "firstSubmit",
          "commit",
        ].map((k) => row.ms[k]);
        assert.ok(
          sequence.every(
            (v, i) =>
              Number.isFinite(v) && v >= 0 && (i === 0 || sequence[i - 1] <= v),
          ),
        );
      }
      for (const block of [slots.slice(0, 6), slots.slice(6)])
        assert.equal(new Set(block).size, 6);
    }
    assert.equal(numbers.size, 12);
    await page.locator("#next").click();
    assert.equal(await page.locator("#seed").inputValue(), "1");
    assert.equal(await page.url(), url);

    // Synthetic invalidation signals exercise the lifecycle without changing
    // the player's actual focus, desktop or physical screen.
    await begin();
    await reveal();
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.hidden;
    });
    await phase("invalid");
    assert.equal((await latest()).reason, "background");
    assert.equal((await latest()).ms.commit, null);
    assert.equal(await show(), placeholder);
    await begin();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.equal((await latest()).reason, "background");
    await begin();
    await page.setViewportSize({ width: 960, height: 540 });
    await phase("invalid");
    assert.equal((await latest()).reason, "resize");
    for (const [width, height] of [
      [960, 540],
      [375, 720],
      [320, 660],
    ]) {
      await page.setViewportSize({ width, height });
      await begin();
      await reveal();
      const fits = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        submit: document.querySelector("#submit").getBoundingClientRect()
          .bottom,
        clipped: [
          ...document.querySelectorAll("button,.slot span,#number"),
        ].some((e) => e.scrollWidth > e.clientWidth + 1),
      }));
      assert.ok(fits.width <= width && !fits.clipped, JSON.stringify(fits));
      if (width >= 960) assert.ok(fits.submit <= height, JSON.stringify(fits));
      await page.locator("#cancel").click();
      assert.equal((await latest()).status, "cancelled");
    }
    const saving = page.waitForEvent("download");
    await page.locator("#export").click();
    const download = await saving;
    assert.equal(download.suggestedFilename(), "offline-form-v1.json");
    const report = await readFile(await download.path(), "utf8");
    await download.delete();
    assert.deepEqual(JSON.parse(report), await records());
    for (const raw of [
      "EXAMPLE_INPUT",
      "UNUSED_PARAMETER",
      "DO_NOT_EXPORT",
      "file://",
      ...numbers,
    ]) {
      assert.equal(
        report.includes(raw),
        false,
        "unexpected original value in report",
      );
    }
    assert.deepEqual(errors, []);
    await page.reload();
    assert.deepEqual(await records(), []);
    assert.equal(await show(), placeholder);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) {
  test(
    "Offline form events and anonymous scoring in " + engine.name(),
    { timeout: 120_000 },
    () => exercise(engine),
  );
}
