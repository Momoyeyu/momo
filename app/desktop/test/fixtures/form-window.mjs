// The production host owns permits, bindings, observation versions and
// selection continuations. Only the window adapter is synthetic. This module
// never loads a native event sender or reads anything outside the test page.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const fixture = new URL("cua-offline-form.html?mode=handoff", import.meta.url);
const target = {
  windowId: 37,
  ownerPid: 98,
  name: "Offline Form",
  path: "/fixture/OfflineForm",
  bundleId: "fixture.offline.form",
  bounds: { x: 0, y: 0, width: 960, height: 640 },
};
const stamp = (...items) =>
  createHash("sha256").update(JSON.stringify(items)).digest("hex");

export const entries = ["山茶", "BLUE-FORM-51", "モモ", "003091", "OK"];
export const originals = ["旧值-A1", "OLD-A2", "変更前-A3", "", ""];

// Prepare the page before any action. Initial values must not count as edits.
export async function prefill(page, first = 0) {
  await page.locator("#fields input").evaluateAll(
    (fields, { values, first }) => {
      fields.forEach((field, i) => {
        field.value = values[i];
      });
      const active = fields[first];
      active.focus();
      active.setSelectionRange(active.value.length, active.value.length);
    },
    { values: originals, first },
  );
  assert.deepEqual(await snapshot(page), {
    values: originals,
    edits: [0, 0, 0, 0, 0],
    sends: 0,
  });
}

// Receive an independent read of actual fields. These values never cross
// the host connection, even when the provider has discarded its history.
export async function snapshot(page) {
  return page.evaluate(() => {
    const fields = Array.from(
      document.querySelectorAll("#fields :is(input,textarea)"),
    );
    return {
      values: fields.map((el) => el.value),
      edits: fields.map((el) => Number(el.dataset.edits)),
      sends: Number(document.querySelector("#submit").dataset.count),
    };
  });
}

export async function openForm(
  engine,
  review,
  { notes = false, traversal = false } = {},
) {
  const browser = await engine.launch({ headless: true });
  try {
    const { width, height } = target.bounds;
    const context = await browser.newContext({
      offline: true,
      locale: "zh-CN",
      viewport: { width, height },
    });
    const page = await context.newPage();
    const url = new URL(fixture);
    if (notes) url.searchParams.set("notes", "1");
    const errors = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", (error) => errors.push(error.name));
    page.on("request", (request) => {
      if (request.url() !== url.href) errors.push("unexpected request");
    });
    await page.goto(url.href);
    await page.locator("#slot-A1").click();
    const actions = [];
    const faults = {};
    const send = page.locator("#submit");

    // The real helper compares role, identifier, geometry and selection.
    // A test DOM id stands in for an AX identifier. No value is a proof.
    async function editor() {
      const current = await page.evaluate(() => {
        const node = document.activeElement;
        if (
          !(
            node instanceof HTMLInputElement ||
            node instanceof HTMLTextAreaElement
          )
        )
          return null;
        return {
          role:
            node instanceof HTMLTextAreaElement ? "AXTextArea" : "AXTextField",
          id: node.id,
          rect: node.getBoundingClientRect().toJSON(),
          length: node.value.length,
          start: node.selectionStart,
          end: node.selectionEnd,
        };
      });
      if (!current) throw Error("FOCUS_CHANGED");
      const { id, rect, length, start, end, role } = current;
      const focus = stamp(role, id, rect);
      return {
        role,
        focus,
        // Only a stable ID in an ordinary single-line field is eligible.
        field:
          traversal && role === "AXTextField" && id
            ? stamp("field", id)
            : undefined,
        editor: stamp(focus, length, start, end),
        selected: end > start,
      };
    }

    const controlStamp = async () =>
      stamp("AXButton", await send.textContent(), await send.boundingBox());
    const evidence = { geometry: "fixture", bounds: target.bounds };
    async function execute(input) {
      assert.equal(page.url(), url.href);
      if (input.action === "targets")
        return {
          targets: [target],
          screenPermission: true,
          inputPermission: true,
          inputProtocol: 1,
          observationProtocol: 1,
          textSelectionProtocol: 1,
          ...(traversal && { fieldTraversalProtocol: 2 }),
          controlProtocol: 1,
        };
      if (input.action === "permissions")
        return {
          screenPermission: true,
          inputPermission: true,
          applications: [],
        };
      assert.equal(input.windowId, target.windowId);
      assert.equal(input.ownerPid, target.ownerPid);
      if (input.action === "observe") {
        const { focus, editor: identity, field } = await editor();
        const inputProof = {
          ready: true,
          context: stamp(target),
          activity: stamp("idle"),
          moves: 0,
          focus,
          editor: identity,
        };
        if (input.view === "control") {
          const caption = await send.textContent();
          assert.equal(input.query, caption);
          return {
            ...evidence,
            inputProof,
            view: "control",
            role: "AXButton",
            match: "unique",
            enabled: true,
            controlToken: await controlStamp(),
          };
        }
        assert.equal(input.view, "status");
        if (field) inputProof.field = field;
        return {
          ...evidence,
          inputProof,
          view: "status",
          appFrontmost: true,
          windowFocused: true,
        };
      }
      assert.equal(input.inputLease, true);
      const before = await editor();
      if (input.inputProof?.focus !== before.focus)
        throw Error("FOCUS_CHANGED");
      actions.push(input.action === "key" ? input.key : input.action);
      switch (input.action) {
        case "key":
          if (input.fieldNavigation) {
            assert.ok(before.field);
            assert.equal(input.inputProof.field, before.field);
            assert.equal(input.inputProof.editor, before.editor);
          }
          if (input.key === "enter") {
            // Simulate a known AX default action, not generic webpage inference.
            assert.ok(review);
            const code = review("enter", before.role, await send.textContent());
            if (code !== "NO_REVIEW") throw Error(code);
            await page.keyboard.press("Enter");
            return { executed: true };
          }
          assert.ok(["shiftTab", "tab"].includes(input.key));
          const neighbour = input.fieldNavigation
            ? await page.locator("#fields input").evaluateAll(
                (fields, step) => {
                  const i = fields.indexOf(document.activeElement);
                  const field = i < 0 ? null : fields[i + step];
                  return field?.id
                    ? {
                        id: field.id,
                        rect: field.getBoundingClientRect().toJSON(),
                      }
                    : null;
                },
                input.key === "tab" ? 1 : -1,
              )
            : null;
          if (input.fieldNavigation && !neighbour) throw Error("FOCUS_CHANGED");
          await page.keyboard.press(input.key === "tab" ? "Tab" : "Shift+Tab");
          await faults.afterNavigation?.();
          return {
            executed: true,
            ...(neighbour && {
              fieldDestination: {
                field: stamp("field", neighbour.id),
                focus: stamp("AXTextField", neighbour.id, neighbour.rect),
              },
            }),
          };
        case "select_text": {
          assert.equal(input.mode, "all");
          await page.locator("#fields :is(input,textarea):focus").selectText();
          const selected = await editor();
          await faults.afterSelection?.();
          return {
            executed: selected.editor !== before.editor,
            selected: selected.selected,
            verified: true,
            editorStamp: selected.editor,
          };
        }
        case "type": {
          // Never activate a shortcut or chase focus if the page changed.
          assert.equal(
            await page.locator("#fields :is(input,textarea):focus").count(),
            1,
          );
          if (input.replaceSelection)
            assert.equal(input.inputProof.editor, before.editor);
          if (input.continueField) {
            assert.ok(before.field);
            assert.equal(input.replaceSelection, true);
            assert.equal(input.inputProof.field, before.field);
          }
          await page.keyboard.insertText(
            faults.partial ? input.text.slice(0, 16) : input.text,
          );
          if (faults.partial) throw Error("EVENT_FAILED");
          const reply = { executed: true };
          if (input.continueField) reply.editorStamp = (await editor()).editor;
          await faults.afterWrite?.();
          return reply;
        }
        case "press": {
          assert.equal(input.controlToken, await controlStamp());
          assert.equal(input.query, "发送");
          // On macOS classify the actual label using the product code.
          // Other platforms test only the host response to a simulated refusal.
          const code = review
            ? review(await send.textContent())
            : "REVIEW_SEND";
          if (code !== "NO_REVIEW") throw Error(code);
          // A missed refusal really would increment the offline counter.
          // No endpoint or application is attached to this button.
          await send.click();
          return { executed: true };
        }
        default:
          throw Error("ACTION_DENIED");
      }
    }

    return {
      page,
      actions,
      faults,
      execute,
      target,
      async close() {
        await browser.close();
        assert.deepEqual(errors, []);
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
