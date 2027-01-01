// Run only as the child of the isolated Pi form test. The host's own stdio
// endpoint, protocol, permit checks and action pipeline stay in place.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { writeFileSync, renameSync } from "node:fs";
import { chromium, webkit } from "@playwright/test";
import { PluginHost } from "../../../plugin-host/src/core/host.mjs";
import { NativeControl } from "../../../plugin-host/src/core/native-control.mjs";
import {
  openForm,
  entries,
  originals,
  prefill,
  snapshot,
} from "./form-window.mjs";

const transport = { chromium, webkit }[process.env.FORM_ENGINE];
const scenario = process.env.FORM_CASE;
assert.ok(
  transport &&
    [
      "handoff",
      "replacement",
      "partial",
      "interrupt",
      "prefilled",
      "linebreak",
      "return",
    ].includes(scenario),
);
const form = await openForm(
  transport,
  process.env.FORM_REVIEW
    ? (...args) => {
        const result = execFileSync(process.env.FORM_REVIEW, args, {
          encoding: "utf8",
          timeout: 4000,
        });
        return result.trim();
      }
    : undefined,
  { notes: scenario === "return" || scenario === "linebreak" },
);
const { page, actions, faults } = form;
const fields = page.locator("#fields input");
const evidence = async (stage = "observed") => {
  const { edits, values: filled, sends } = await snapshot(page);
  const report = {
    stage,
    edits,
    actions,
    expected: filled.map((v, i) => v === entries[i]),
    unchanged: filled.map((v, i) => v === originals[i]),
    empty: filled.map((v) => !v),
    prefix: filled[0] === "0123456789abcdef",
    twoLines: filled[0] === "one\ntwo",
    replaced: (await fields.nth(1).getAttribute("id")) !== "slot-A2",
    sends,
  };
  const file = process.env.FORM_RESULT;
  writeFileSync(file + ".tmp", JSON.stringify(report));
  renameSync(file + ".tmp", file);
};
async function start() {
  if (scenario === "prefilled") {
    await prefill(page);
    faults.afterWrite = () => evidence("edited");
  }
  if (scenario === "replacement") {
    await fields.nth(1).fill("private");
    faults.afterSelection = async () =>
      page.locator("#replace").evaluate((el) => el.click());
  }
  if (scenario === "partial") faults.partial = true;
  if (scenario === "interrupt") {
    // Withhold the reply to a real input already reflected in the page.
    // Release it only once the product has retired the binding.
    const halted = Promise.withResolvers();
    const stop = NativeControl.prototype.stop;
    let writing = false;
    mock.method(NativeControl.prototype, "stop", async function () {
      const result = await stop.call(this);
      if (writing) halted.resolve();
      return result;
    });
    faults.afterWrite = async () => {
      writing = true;
      await evidence();
      writeFileSync(process.env.FORM_RESULT + ".pending", "ready");
      await halted.promise;
    };
  }
  mock.method(NativeControl.prototype, "invoke", async function (input) {
    try {
      return await form.execute(input);
    } finally {
      if (input.action === "type" && scenario === "interrupt") {
        await evidence("returned");
        writeFileSync(process.env.FORM_RESULT + ".returned", "done");
      }
    }
  });
  // The production stdio reader closes before the parent ends stdin.
  // Join Playwright during host shutdown so no child outlives the probe.
  const close = PluginHost.prototype.close;
  let closed;
  mock.method(PluginHost.prototype, "close", async function () {
    try {
      return await close.call(this);
    } finally {
      closed ??= evidence("closed").finally(() => form.close());
      await closed;
    }
  });
  await import("../../../plugin-host/src/index.mjs");
  writeFileSync(process.env.FORM_RESULT + ".ready", "ready");
}

try {
  await start();
} catch (error) {
  await form.close();
  throw error;
}
