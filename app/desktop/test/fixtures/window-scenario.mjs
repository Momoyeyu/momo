// Each yield is an actual round trip through the model adapter, Pi and the
// packaged runtime. Read the test application's state independently of Pi.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { openWindow, phrase } from "./controlled-window.mjs";

export const followUp = "先停一下。刚才做了什么？只需要查一下上一步的结果。";
export const narration = "已经勾选。" + "正在等你确认。".repeat(9);
const longText = "x".repeat(496);

function call(body, id, name, args) {
  assert(
    body.tools?.some((t) => t.function.name === name),
    "Missing permission for " + name,
  );
  return {
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

export function scenario(kind, program, echo) {
  const bound = kind === "bound";
  const pointing = kind === "point";
  const revoked = kind === "revoked";
  const presenting = kind === "presenting" || echo;
  const inflight = kind === "inflight";
  const pixels = kind === "pixels";
  const typing = kind === "release" || kind === "voice" || inflight;
  const cancel = kind === "cancel" || kind === "discard";
  const voice = kind === "voice" || echo || cancel;
  const interrupted = !["release", "stale", "pixels"].includes(kind);
  const verdict =
    {
      point: "刚才只标出了位置。",
      revoked: "权限已撤回。",
      pixels: "测试窗里的文字变了。",
      bound: "还没有输入。",
      release: "已经勾选，输入完毕。",
    }[kind] ??
    (typing ? "已经尝试输入，结果还没有确认。" : "勾选状态已经确认。");
  const ask =
    {
      point: "请指出显示网格在哪里，不要点击。",
      pixels: "看一下测试窗口，先核对静止画面，再确认文字变化。",
      bound: "只选中测试窗口，等一下再操作。",
    }[kind] ??
    (typing
      ? "仅操作刚打开的临时测试窗。请勾选显示网格，在输入框输入测试句。"
      : "请在测试窗勾选显示网格，勾好告诉我。");

  let target, held, started, partialLength;
  let step = 0,
    queries = 0,
    disconnected = false,
    phase = "action";
  const metrics = [];

  async function* operations() {
    target = await openWindow(program);
    assert((await target.check(false)).active);
    const { item: binding } = yield [
      "computer_request",
      {
        ...target.target,
        permissions: pixels ? ["observe"] : ["observe", "interact"],
        ...(!bound && !pixels && { control: "显示网格" }),
      },
    ];
    assert.equal(binding.active, true, binding.code);
    assert.equal(binding.target.ownerPid, target.target.ownerPid);
    assert.equal(binding.target.windowId, target.target.windowId);
    if (bound) return;
    if (pixels) {
      const overview = yield ["computer_observe", { view: "overview" }];
      assert(!overview.canAct);
      assert.equal(overview.item.view, "overview", overview.item.code);
      assert.equal(overview.item.pixelsFollow, true);
      assert.equal(overview.images, 1);
      const { item: still } = yield [
        "computer_observe",
        { view: "changes", version: overview.item.version },
      ];
      assert.equal(still.baseVersion, overview.item.version, still.code);
      assert.equal(still.changed, false);
      assert.equal(still.pixelsFollow, false);

      assert((await target.mark()).active);
      const { item: patch } = yield [
        "computer_observe",
        { view: "changes", version: still.version },
      ];
      assert.equal(patch.baseVersion, still.version, patch.code);
      assert.equal(patch.changed, true);
      assert(patch.changedRect?.width > 0 && patch.changedRect?.height > 0);
      assert(
        patch.sourceRect.width < patch.sourceWidth ||
          patch.sourceRect.height < patch.sourceHeight,
      );
      assert.equal(patch.pixelsFollow, true);
    } else {
      assert.equal(binding.match, "unique");
      assert.equal(binding.role, "AXCheckBox");
      assert.equal(binding.checked, false);
      assert((await target.check(false)).active);
      if (pointing) {
        const { item } = yield [
          "computer_action",
          { action: "point", version: binding.version },
        ];
        assert.equal(item.indicated, true, item.code);
        assert.equal(item.executed, false);
        assert.equal(item.verified, false);
        await target.check(false);
        return;
      }
      const { item: receipt } = yield [
        "computer_action",
        { action: "set_checked", checked: true, version: binding.version },
      ];
      assert(
        receipt.executed && receipt.verified && receipt.checked,
        receipt.code,
      );
      assert((await target.check(true, false, typing)).active);
      if (kind === "stale") {
        // The original one-use version must never undo a verified effect.
        const { item: refused } = yield [
          "computer_action",
          { action: "set_checked", checked: false, version: binding.version },
        ];
        assert.equal(refused.ok, false);
        assert.equal(refused.code, "STALE_OBSERVATION");
        await target.check(true);
      }
      if (typing) {
        const { item: field } = yield ["computer_observe", { view: "status" }];
        assert.equal(field.view, "status", field.code);
        assert((await target.check(true)).active);
        if (inflight) phase = "typing";
        const { item: typed } = yield [
          "computer_action",
          {
            action: "type",
            text: inflight ? longText : phrase,
            version: field.version,
          },
        ];
        assert(!inflight, "Typing finished before stop");
        assert.equal(typed.executed, true, typed.code);
        assert.equal(typed.verified, false);
        assert((await target.check(true, true)).active);
      }
    }
    if (!interrupted || kind === "released") {
      const { item: release, canAct } = yield ["computer_release", {}];
      assert.equal(release.active, false, release.code);
      assert(!canAct, "computer_action still offered after release");
    }
  }

  const plan = operations();

  function lookup(body, last, item) {
    if (++queries === 1) {
      assert(!last);
      const user = body.messages.findLast((row) => row.role === "user");
      if (voice && !cancel) {
        assert(
          String(user.content)
            .replace(/[^\p{L}]/gu, "")
            .includes("等一下先不要点击告诉我在哪里"),
          "Correction lost its negation",
        );
      } else assert(String(user.content).includes(followUp));
      for (const token of ["lastDesktopInput", phrase, "xxxxxxxx"])
        assert(!JSON.stringify(body.messages).includes(token));
      return call(body, "history", "history_read", {});
    }
    assert.equal(queries, 2);
    assert.equal(last.tool_call_id, "history");
    const receipt = item.lastDesktopInput;
    if (bound || revoked) {
      assert.equal(
        receipt,
        undefined,
        "No actionable receipt after selection or revocation",
      );
    } else {
      assert(receipt, "Missing handoff after the first reply was interrupted");
      assert(
        Object.keys(receipt).every((k) =>
          ["action", "checked", "outcome", "notice"].includes(k),
        ),
      );
      assert.equal(
        receipt.action,
        pointing ? "point" : typing ? "type" : "set_checked",
      );
      assert.equal(
        receipt.outcome,
        pointing ? "indicated" : typing ? "unconfirmed" : "verified",
      );
      assert.equal(receipt.checked, typing || pointing ? undefined : true);
      assert.doesNotMatch(
        JSON.stringify(receipt),
        /MomoSynthetic|显示网格|こんにちは|xxxxxxxx/,
      );
    }
    return { content: verdict };
  }

  async function model(body, res) {
    const input = JSON.stringify(body.messages);
    assert.doesNotMatch(
      input,
      /controlToken|MomoSynthetic\.app\/|\/Applications\//,
    );
    assert(
      !body.messages[0]?.content?.startsWith("Summarize completed tool steps."),
      "Unexpected background summary",
    );
    const last = body.messages.findLast((row) => row.role === "tool");
    const item = last ? JSON.parse(last.content) : {};
    const canAct = body.tools?.some(
      (t) => t.function.name === "computer_action",
    );
    const images = input.match(/data:image\//g)?.length ?? 0;
    assert.equal(
      images,
      Number(pixels && (step === 2 || step === 4)),
      "Missing fresh image or stale pixels in context",
    );
    started ??= performance.now();
    metrics.push({
      elapsedMs: Math.round(performance.now() - started),
      tools: body.tools?.length ?? 0,
      bytes: Buffer.byteLength(input),
      ...(pixels && { images, changed: item.changed, view: item.view }),
    });
    if (phase === "lookup") {
      assert(!canAct, "Old window grant survived cancellation");
      return lookup(body, last, item);
    }
    assert.equal(phase, "action", "Late reply or extra request after stop");
    if (step) assert.equal(last?.tool_call_id, "step-" + step);
    const next = await plan.next({ item, canAct, images });
    if (!next.done) {
      step++;
      return call(body, "step-" + step, ...next.value);
    }
    if (!interrupted) {
      phase = "done";
      return { content: verdict };
    }
    phase = "held";
    if (presenting) return { content: narration };
    // Hold the first word at the HTTP boundary until Pi aborts the response.
    held = res;
    res.once("close", () => {
      disconnected = !res.writableEnded;
    });
  }

  return {
    kind,
    ask,
    voice,
    cancel,
    presenting,
    model,
    verdict,
    interrupted,
    async ready() {
      if (phase === "typing") {
        const state = await target.inspect();
        if (!state.length) return false;
        assert(
          state.partial && state.length < longText.length,
          "Missed the in-flight input",
        );
        partialLength = state.length;
        phase = "held";
      }
      return phase === "held";
    },
    resume() {
      assert.equal(phase, "held");
      phase = "lookup";
    },
    async verify() {
      assert.equal(queries, interrupted ? 2 : 0);
      if (held) assert(disconnected, "Previous stream still connected");
      let status;
      if (inflight) {
        status = await target.inspect();
        assert(
          status.partial &&
            status.length >= partialLength &&
            status.length < longText.length,
          "Typing continued after cancellation",
        );
        assert.equal(status.flips, 1);
        assert(status.checked);
        await delay(150);
        assert.equal(
          (await target.inspect()).length,
          status.length,
          "Input continued after handoff",
        );
      } else
        status = await target.check(!bound && !pixels && !pointing, typing);
      console.log(
        "window result",
        JSON.stringify({
          kind,
          metrics,
          flips: status.flips,
          presses: status.presses,
          exact: status.exact,
          partialLength,
          units: status.length,
          queries,
          disconnected,
        }),
      );
    },
    async cleanup() {
      held?.destroy();
      await target?.close();
    },
  };
}
