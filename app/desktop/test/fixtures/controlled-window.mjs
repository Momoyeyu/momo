// Single-use, foreground AppKit window. Never enumerate or activate the user's apps.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

export const phrase = "momo 你好、こんにちは 👋🏽 Bonjour！";

export async function buildWindow(directory) {
  const bundle = path.join(directory, "MomoSynthetic.app");
  const contents = path.join(bundle, "Contents");
  const program = path.join(contents, "MacOS", "MomoSynthetic");
  await mkdir(path.dirname(program), { recursive: true });
  await copyFile(
    new URL("WindowProbe.plist", import.meta.url),
    path.join(contents, "Info.plist"),
  );
  const developer = execFileSync("xcode-select", ["-p"], {
    encoding: "utf8",
  }).trim();
  execFileSync(
    "swiftc",
    [
      "-sdk",
      path.join(developer, "SDKs/MacOSX.sdk"),
      path.join(import.meta.dirname, "WindowProbe.swift"),
      "-o",
      program,
    ],
    { timeout: 120000 },
  );
  execFileSync("codesign", ["--sign", "-", "--timestamp=none", bundle]);
  return program;
}

export async function openWindow(program) {
  const child = spawn(program, [], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 90000,
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  async function state(command = "check") {
    assert.equal(child.exitCode, null);
    child.stdin.write(command + "\n");
    const line = await lines.next();
    assert(!line.done, "Test window exited early");
    const reply = JSON.parse(line.value);
    assert.equal(reply.pid, child.pid);
    assert.equal(reply.presses, 0, "Unexpected button press");
    return reply;
  }
  async function close() {
    if (!child.stdin.destroyed) child.stdin.end("close\n");
    const [code] = await exit;
    assert.equal(code, 0, "Test window did not exit normally");
  }
  try {
    const initial = await state();
    assert(initial.windowId > 0);
    // A new AppKit window can be key before WindowServer exposes a stable
    // accessibility tree. Wait for foreground ownership to settle once.
    const deadline = performance.now() + 5000;
    let since;
    while (since === undefined || performance.now() - since < 400) {
      const current = await state();
      assert.equal(current.windowId, initial.windowId);
      assert(performance.now() < deadline, "Test window did not settle");
      since = current.active ? (since ?? performance.now()) : undefined;
      await delay(50);
    }
    assert.equal(initial.flips, 0);
    const target = { windowId: initial.windowId, ownerPid: child.pid };
    return {
      target,
      close,
      inspect: () => state(),
      mark: () => state("mark"),
      async check(checked, typed = false, focusField = false) {
        let reply = await state(focusField ? "field" : "check");
        // Quartz posts to the application queue. A dispatch receipt can
        // precede AppKit visibly updating the field. Only poll, never retype.
        const deadline = performance.now() + 1500;
        while (
          typed &&
          reply.active &&
          reply.length < phrase.length &&
          performance.now() < deadline
        ) {
          await delay(16);
          reply = await state();
        }
        assert.equal(reply.windowId, target.windowId);
        assert.equal(
          reply.flips,
          Number(checked),
          "Unexpected checkbox change count",
        );
        assert.equal(reply.checked, checked);
        assert.equal(
          reply.exact,
          typed,
          "Unexpected field contents (" + reply.length + " UTF-16 units)",
        );
        assert.equal(reply.length, typed ? phrase.length : 0);
        return reply;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
