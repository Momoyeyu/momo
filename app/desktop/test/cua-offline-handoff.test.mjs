// In app/: node --test --test-concurrency=1 desktop/test/cua-offline-*.test.mjs
// Real PluginHost + browser, simulated window operations. No OS input or model.
import { test, before, after } from "node:test";
import { PluginHost } from "../../plugin-host/src/core/host.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, webkit } from "@playwright/test";
import {
  openForm,
  entries,
  originals,
  prefill,
  snapshot,
} from "./fixtures/form-window.mjs";
import { formReview } from "./fixtures/form-review.mjs";

let local;
before(() => {
  if (process.platform === "darwin") local = formReview();
});
after(() => local?.close());

async function bind(form, t) {
  const host = new PluginHost();
  t.after(() => host.close());
  const token = randomUUID(),
    coreInstance = randomUUID(),
    runId = randomUUID();
  let activityEpoch = 1;
  const send = (method, params) =>
    host.request({ v: 1, method, params, token, id: randomUUID() });
  const { hostInstance } = await send("hello", { coreInstance, token });
  const permit = () => ({
    coreInstance,
    hostInstance,
    runId,
    activityEpoch,
    commandId: randomUUID(),
    expiresAt: Date.now() + 4000,
  });
  const heartbeat = () => send("heartbeat", { activityEpoch });
  await heartbeat();
  host.nativeControl.execute = form.execute;
  let bindingId;
  const start = async () => {
    await heartbeat();
    const active = await send("native.start", {
      ...form.target,
      permissions: ["observe", "interact"],
      textSelection: true,
      permit: permit(),
    });
    assert.equal(active.textSelectionProtocol, 1);
    bindingId = active.bindingId;
  };
  await start();
  const read = async (command = { view: "status" }) => {
    await heartbeat();
    const receipt = await send("native.observe", {
      bindingId,
      permit: permit(),
      command,
    });
    assert.doesNotMatch(
      JSON.stringify(receipt),
      /controlToken|inputProof|slot-A|editorStamp|PRIVATE|"field":|[a-f0-9]{64}/,
    );
    return receipt;
  };
  const ticket = () => ({ bindingId, permit: permit() });
  const act = (version, command, credentials = ticket()) =>
    send("native.action", { ...credentials, version, command });
  const step = async (command) => act((await read()).version, command);
  return {
    read,
    act,
    step,
    ticket,
    heartbeat,
    start,
    stop: () => send("native.stop", {}),
    revoke: () => send("revoke", { activityEpoch: ++activityEpoch }),
    grant: () => send("grant", { activityEpoch }),
  };
}
const select = { action: "select_text", mode: "all" };
const type = (text) => ({ action: "type", text });
const press = { action: "press" };
const key = (key) => ({ action: "key", key });
const sendControl = { view: "control", query: "发送" };

test(
  "Swift text validation distinguishes a literal backslash from line separators",
  { skip: process.platform !== "darwin" },
  () => {
    assert.equal(local.review("text", String.raw`one\ntwo`), "VALID_TEXT");
    for (const separator of ["\n", "\r", "\r\n", "\u0085", "\u2028", "\u2029"])
      assert.equal(
        local.review("text", "one" + separator + "two"),
        "INVALID_TEXT",
      );
  },
);

for (const engine of [chromium, webkit]) {
  test("A missing neighbour ID prevents Tab in " + engine.name(), async (t) => {
    const form = await openForm(engine, local?.review, { traversal: true });
    t.after(() => form.close());
    const { page } = form;
    const { step, stop } = await bind(form, t);
    await prefill(page);
    await page
      .locator("#slot-A2")
      .evaluate((field) => field.removeAttribute("id"));
    await step(select);
    await step({ ...type(entries[0]), continueField: true });
    await assert.rejects(step(key("tab")), /FOCUS_CHANGED/);
    assert.equal(await page.locator("#slot-A1:focus").count(), 1);
    await stop();
    assert.deepEqual(await snapshot(page), {
      values: [entries[0], ...originals.slice(1)],
      edits: [1, 0, 0, 0, 0],
      sends: 0,
    });
  });

  for (const reuseId of [false, true])
    test(
      "A redirected Tab never writes to a different field in " +
        engine.name() +
        (reuseId ? " even with a duplicate ID" : ""),
      async (t) => {
        const form = await openForm(engine, local?.review, { traversal: true });
        t.after(() => form.close());
        const { page } = form;
        const { step, read, act, stop } = await bind(form, t);
        await prefill(page);
        await step(select);
        await step({ ...type(entries[0]), continueField: true });
        const next = await read();
        assert.equal(next.fieldStep, "navigate");
        await page.evaluate((sameId) => {
          document.getElementById("slot-A2").addEventListener(
            "focus",
            () => {
              const other = document.getElementById("slot-B2");
              if (sameId) other.id = "slot-A2";
              other.focus();
            },
            { once: true },
          );
        }, reuseId);
        const moved = await act(next.version, key("tab"));
        assert.equal(moved.fieldDestination, undefined);
        assert.equal(
          await page
            .locator("#fields input")
            .nth(4)
            .evaluate((field) => field === document.activeElement),
          true,
        );
        await assert.rejects(read(), /FOCUS_CHANGED/);
        await assert.rejects(read(), /FOCUS_CHANGED/);
        await stop();
        assert.deepEqual(await snapshot(page), {
          values: [entries[0], ...originals.slice(1)],
          edits: [1, 0, 0, 0, 0],
          sends: 0,
        });
      },
    );

  test(
    "Consumed field receipts cannot replay or submit in " + engine.name(),
    async (t) => {
      const form = await openForm(engine, local?.review, { traversal: true });
      t.after(() => form.close());
      const { page, actions } = form;
      const { step, read, act, stop } = await bind(form, t);
      await prefill(page);
      await step(select);
      const chosen = await read();
      assert.equal(chosen.fieldStep, "replace");
      const replace = { ...type(entries[0]), continueField: true };
      const receipt = await act(chosen.version, replace);
      assert.deepEqual(receipt, { executed: true, verified: false });
      const next = await read();
      assert.equal(next.fieldStep, "navigate");
      await assert.rejects(act(chosen.version, replace), /STALE_OBSERVATION/);
      await act(next.version, key("tab"));
      const second = await read();
      assert.equal(second.fieldStep, "select");
      await assert.rejects(act(next.version, key("tab")), /STALE_OBSERVATION/);
      // Even a fresh observation cannot turn the next selection into Enter.
      await assert.rejects(act(second.version, key("enter")), /ACTION_DENIED/);
      await assert.rejects(read(), /FOCUS_CHANGED/);
      await stop();
      assert.deepEqual(actions, ["select_text", "type", "tab"]);
      assert.deepEqual(await snapshot(page), {
        values: [entries[0], ...originals.slice(1)],
        edits: [1, 0, 0, 0, 0],
        sends: 0,
      });
    },
  );

  test(
    "Enter edits a textarea but hands a default Send back in " + engine.name(),
    { skip: process.platform !== "darwin" },
    async (t) => {
      const form = await openForm(engine, local.review, { notes: true });
      t.after(() => form.close());
      const { page } = form;
      const { step, read, act, stop } = await bind(form, t);
      await step(type("one"));
      await step(key("enter"));
      await step(type("two"));
      const filled = {
        values: ["one\ntwo", "", "", "", ""],
        edits: [3, 0, 0, 0, 0],
        sends: 0,
      };
      assert.deepEqual(await snapshot(page), filled);
      await step(key("tab"));
      assert.equal(await page.locator("#slot-A2:focus").count(), 1);
      const status = await read();
      await assert.rejects(act(status.version, key("enter")), /REVIEW_SEND/);
      await assert.rejects(
        act(status.version, key("enter")),
        /STALE_OBSERVATION/,
      );
      assert.deepEqual(await snapshot(page), filled);
      await stop();
      // Positive control: the actual browser would have submitted this field.
      await page.keyboard.press("Enter");
      assert.deepEqual(await snapshot(page), { ...filled, sends: 1 });
    },
  );

  test(
    "Five fields and guarded handoff in " + engine.name(),
    { timeout: 120000 },
    async (t) => {
      const form = await openForm(engine, local?.review);
      t.after(() => form.close());
      const { page, actions, faults } = form;
      const { read, act, step, ticket, stop, revoke, heartbeat, grant, start } =
        await bind(form, t);
      const fields = page.locator("#fields input");
      const focus = () =>
        page.locator("#fields input:focus").getAttribute("id");
      const first = page.locator("#slot-A1");
      const mark = page.locator(".activity");
      const pose = (ms) =>
        mark.evaluate((node, ms) => {
          const animation = node.getAnimations()[0];
          animation.pause();
          animation.currentTime = ms;
          return getComputedStyle(node).opacity;
        }, ms);

      await t.test(
        "Swift compares rendered marks and changed targets in synthetic frames",
        {
          skip: !local,
        },
        async () => {
          await pose(0);
          const center = async (selector) => {
            const box = await selector.boundingBox();
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          };
          const marker = await center(mark);
          const remote = await center(fields.last());
          const before = await page.screenshot();
          await pose(1000);
          const after = await page.screenshot();
          assert.deepEqual(local.compare(before, after, remote), {
            changed: true,
            same: true,
          });
          assert.deepEqual(local.compare(before, after, marker), {
            changed: true,
            same: false,
          });
          assert.equal(local.review("Save draft"), "NO_REVIEW");
          // A same-position replacement that looks identical is not
          // discernible from the field pixels alone.
          const field = fields.nth(1);
          const point = await center(field);
          await page.locator("#replace").evaluate((button) => button.click());
          const changed = await page.screenshot();
          assert.equal(local.compare(after, changed, point).same, true);
          await page.reload();
          await first.click();
          await start();
        },
      );

      await t.test(
        "A moving mark, forward/backward traversal and a final step left to the player",
        async () => {
          await first.fill("PRIVATE");
          const before = await first.boundingBox();
          const dark = await pose(0);
          assert.equal((await step(select)).selected, true);
          assert.notEqual(await pose(1000), dark);
          assert.deepEqual(await first.boundingBox(), before);
          assert.equal((await step(type(entries[0]))).executed, true);
          for (let i = 1; i < entries.length; i++) {
            await step(key("tab"));
            assert.equal(await focus(), await fields.nth(i).getAttribute("id"));
            await step(type(entries[i]));
          }
          for (let i = 3; i >= 0; i--) {
            await step(key("shiftTab"));
            assert.equal(await focus(), await fields.nth(i).getAttribute("id"));
          }
          const filled = { values: entries, edits: [2, 1, 1, 1, 1], sends: 0 };
          assert.deepEqual(await snapshot(page), filled);
          const button = await read(sendControl);
          assert.equal(button.role, "AXButton");
          await assert.rejects(act(button.version, press), /REVIEW_SEND/);
          await assert.rejects(
            act(button.version, press),
            /STALE_OBSERVATION|ACTION_DENIED/,
          );
          assert.equal(actions.filter((a) => a === "press").length, 1);
          assert.deepEqual(await snapshot(page), filled);
          await stop();
          await assert.rejects(act(button.version, press), /ACTION_DENIED/);
          // An independent user action on this offline page proves the counter
          // would have noticed an accidental submission.
          await page.locator("#submit").click();
          assert.deepEqual(await snapshot(page), { ...filled, sends: 1 });
        },
      );

      await t.test(
        "Host only: replacing three existing fields needs three independent selection checks",
        async () => {
          // This legacy helper has no traversal capability. Direct host calls
          // do not measure how many edits Pi can request in a single reply.
          await page.reload();
          await prefill(page);
          await start();
          const values = [...originals];
          const edits = [0, 0, 0, 0, 0];
          for (let i = 0; i < 3; ++i) {
            if (i) await step(key("tab"));
            assert.equal(await focus(), await fields.nth(i).getAttribute("id"));
            const prior = await read();
            assert.equal(prior.selectable, true);
            const selected = await act(prior.version, select);
            assert.equal(selected.verified, true);
            assert.equal(selected.selected, true);
            const checked = await read();
            assert.equal(checked.fieldStep, undefined);
            assert.notEqual(checked.version, prior.version);
            assert.equal(checked.selectable, true);
            assert.equal(
              (await act(checked.version, type(entries[i]))).executed,
              true,
            );
            values[i] = entries[i];
            edits[i]++;
            assert.deepEqual(await snapshot(page), { values, edits, sends: 0 });
          }
          await stop();
        },
      );

      await t.test(
        "Same label and bounds but a different field identity cancels a pending selection",
        async () => {
          await page.reload();
          const field = fields.nth(1);
          await field.fill("PRIVATE");
          const old = await field.getAttribute("id");
          const before = await field.boundingBox();
          const original = await field.getAttribute("aria-label");
          await start();
          // Bind the next scenario independently of the consumed selection.
          const initial = await read();
          await act(initial.version, select);
          const count = actions.length;
          await page.locator("#replace").evaluate((button) => button.click());
          assert.notEqual(await focus(), old);
          assert.equal(await field.getAttribute("aria-label"), original);
          assert.deepEqual(await field.boundingBox(), before);
          await assert.rejects(read(), /FOCUS_CHANGED/);
          await assert.rejects(
            act(initial.version, type("wrong field")),
            /STALE_OBSERVATION/,
          );
          assert.equal(actions.length, count);
          assert.deepEqual(await snapshot(page), {
            values: ["", "PRIVATE", "", "", ""],
            edits: [0, 0, 0, 0, 0],
            sends: 0,
          });
        },
      );

      await t.test(
        "Revoke after one write before its receipt, then reject every stale replay",
        async () => {
          await page.reload();
          await first.click();
          await start();
          const entered = Promise.withResolvers(),
            release = Promise.withResolvers();
          faults.afterWrite = async () => {
            entered.resolve();
            await release.promise;
          };
          const { version } = await read();
          const previous = ticket();
          const attempt = act(version, type("once"), previous);
          try {
            await Promise.race([entered.promise, attempt]);
            assert.deepEqual(await snapshot(page), {
              values: ["once", "", "", "", ""],
              edits: [1, 0, 0, 0, 0],
              sends: 0,
            });
            assert.equal((await revoke()).stopped, true);
          } finally {
            release.resolve();
          }
          await assert.rejects(attempt, /REVOKED/);
          assert.equal((await heartbeat()).paused, true);
          await assert.rejects(
            act(version, type("once")),
            /ACTION_DENIED|PAUSED/,
          );
          await grant();
          await start();
          const fresh = await read();
          assert.notEqual(fresh.version, version);
          const current = ticket();
          assert.notEqual(previous.bindingId, current.bindingId);
          await assert.rejects(act(version, type("once")), /STALE_OBSERVATION/);
          await assert.rejects(
            act(fresh.version, type("once"), {
              ...ticket(),
              bindingId: previous.bindingId,
            }),
            /NATIVE_UNAVAILABLE/,
          );
          await assert.rejects(
            act(fresh.version, type("once"), {
              ...ticket(),
              permit: previous.permit,
            }),
            (e) => e.code === "STALE_PERMIT",
          );
          // None of the invalid attempts dispatches an action or consumes a
          // legitimate new permit. Traversal is harmless and changes focus.
          await act(fresh.version, key("tab"));
          assert.equal(await focus(), "slot-A2");
          assert.deepEqual(await snapshot(page), {
            values: ["once", "", "", "", ""],
            edits: [1, 0, 0, 0, 0],
            sends: 0,
          });
        },
      );
    },
  );
}
