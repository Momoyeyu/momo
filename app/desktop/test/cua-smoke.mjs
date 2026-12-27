// Opt-in macOS acceptance. Only the model and audio source are simulated.
// Never target an existing window or request TCC access from a test build.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  connectPackaged,
  closePackaged,
  completeIntro,
} from "./packaged-app.mjs";
import { request } from "./runtime-probe.mjs";
import { buildWindow } from "./fixtures/controlled-window.mjs";
import { followUp, narration, scenario } from "./fixtures/window-scenario.mjs";
import {
  echoCases,
  guardMicrophone,
  installProbe,
  replyWithAudio,
  verifyOverlap,
  waitForOverlap,
} from "./fixtures/window-speech.mjs";

const executable = process.env.MOMO_E2E_APP;
assert(
  process.platform === "darwin" && executable,
  "Use a macOS native-e2e package",
);
const wav = process.argv[2] ? await readFile(process.argv[2]) : null;
if (wav) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert(wav.length < 2_000_000);
}
const recording = process.env.MOMO_ECHO_PCM
  ? await readFile(process.env.MOMO_ECHO_PCM)
  : null;
if (recording) {
  assert(wav, "Pass the correction WAV along with MOMO_ECHO_PCM");
  assert(
    recording.length % 2 === 0 &&
      recording.length > 48000 * 2 * 5 &&
      recording.length < 48000 * 2 * 15,
    "Expected 5–15 seconds of 48 kHz mono s16le PCM",
  );
}

const profile = await mkdtemp(path.join(tmpdir(), "momo-window-"));
let instance, current, failure;

async function open() {
  const start = performance.now();
  instance = await connectPackaged(executable, profile);
  await instance.page.execute(guardMicrophone);
  console.log("title ready ms", Math.round(performance.now() - start));
  return instance.page;
}
async function close() {
  const old = instance;
  instance = undefined;
  await closePackaged(old);
}

const service = createServer(async (req, res) => {
  try {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (recording && req.url !== "/v1/chat/completions")
      return replyWithAudio(req, res, raw, recording);
    assert.equal(req.url, "/v1/chat/completions");
    const body = JSON.parse(raw);
    if (!body.stream) {
      let content = "[]";
      if (body.messages[0]?.content?.[1]?.type === "image_url") {
        assert.equal(body.messages.length, 1);
        assert.equal(
          body.messages[0].content[0].text,
          "Read the six digits in this image. Reply only with those digits.",
        );
        content = execFileSync(
          "backend/.venv/bin/python",
          ["scripts/vision-fixture.py"],
          { input: raw, encoding: "utf8", timeout: 25000 },
        ).trim();
        assert.match(content, /^[2-9]{6}$/);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: "assistant", content }, finish_reason: "stop" },
          ],
        }),
      );
      return;
    }
    assert(current, "Unexpected model request outside an active scenario");
    assert(!failure);
    const delta = await current.model(body, res);
    if (!delta) return;
    const choice = {
      index: 0,
      delta: { role: "assistant", ...delta },
      finish_reason: delta.tool_calls ? "tool_calls" : "stop",
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n",
    );
  } catch (error) {
    failure ??= error;
    res.writeHead(400).end();
  }
});

async function prepare() {
  const page = await open();
  const permissions = await (
    await request(page, "/api/computer/access/system")
  ).json();
  assert.equal(
    permissions.inputPermission,
    true,
    "Missing existing Accessibility permission",
  );
  assert.equal(
    permissions.screenPermission,
    true,
    "Missing existing Screen Recording permission",
  );
  const access = page.$(".desktop-permission-modal");
  await access.waitForDisplayed({ timeout: 30000 });
  const lang = (await page.$("html").getAttribute("lang"))?.split("-")[0];
  const skip = { zh: "暂不开启", en: "Not now", ja: "今は許可しない" }[lang];
  assert.ok(skip, "Unexpected language on first launch: " + lang);
  await access.$("aria/" + skip).click();
  await access.waitForExist({ reverse: true });
  assert.equal(
    (await (await request(page, "/api/computer/access")).json()).granted,
    false,
  );
  if (recording) {
    const form = new FormData();
    form.append(
      "file",
      new Blob([wav], { type: "audio/wav" }),
      "test-voice.wav",
    );
    assert(
      (await request(page, "/api/tts/ref", { method: "POST", body: form })).ok,
    );
  }
  const data = await (await request(page, "/api/state")).json();
  data.settings ??= {};
  data.settings.general ??= {};
  Object.assign(data.settings.general, {
    lang: "zh",
    voiceInput: false,
    microphoneEnabled: false,
    voiceMuted: !recording,
    voiceVolume: 100,
    musicMuted: true,
    sfxMuted: true,
    asrCorrection: false,
    textSpeed: recording ? 40 : 100,
    sentenceSpeed: recording ? 40 : 100,
    phonePresentation: "closed",
  });
  data.settings.extensions = [];
  data.settings.llm = {
    key: "fixture",
    url: "http://127.0.0.1:" + service.address().port,
    model: "desktop-lab",
    thinking: false,
  };
  if (recording) {
    assert(data.settings.tts.voice);
    Object.assign(data.settings.tts, {
      engine: "gpt-sovits",
      url: data.settings.llm.url,
      key: "fixture",
      prompt: "等一下先不要点击告诉我在哪里",
    });
  }
  const result = await request(page, "/api/vision/probe", {
    method: "POST",
    body: JSON.stringify(data.settings.llm),
  });
  assert.ifError(failure);
  assert((await result.json()).ok, "Synthetic image was not verified");
  data.settings.llm.vision = true;
  assert.equal(
    (
      await request(page, "/api/state", {
        method: "PUT",
        body: JSON.stringify(data),
      })
    ).status,
    204,
  );
  await close();
  completeIntro(profile);
}

// Read the durable projection after the app has quit. A 204 alone can also
// acknowledge an obsolete interrupt without actually closing the intended turn.
function verifyHistory(kind, expected, interrupted, marks) {
  const db = new DatabaseSync(path.join(profile, "data/momo.db"), {
    readOnly: true,
  });
  try {
    const runs = db
      .prepare(
        `SELECT i.seq, r.id, r.status, r.generation
      FROM inbox AS i LEFT JOIN runs AS r ON r.id=i.run_id
      WHERE i.source='meeting' AND i.seq>? ORDER BY i.seq`,
      )
      .all(cursor);
    assert.equal(
      runs.length,
      interrupted ? 2 : 1,
      "Unexpected local submission count",
    );
    const spoken =
      db.prepare(`SELECT coalesce(display_text,text) as shown FROM messages
      WHERE run_id=? AND role='assistant' AND visible=1 ORDER BY seq`);
    const visible = (run) =>
      spoken
        .all(run.id)
        .map((m) => m.shown)
        .join("");
    const final = runs.at(-1);
    if (interrupted) {
      const previous = runs[0];
      assert.equal(previous.status, "interrupted");
      assert.equal(marks.generation, previous.generation + 1);
      assert.equal(final.generation, marks.generation);
      const prefix = visible(previous);
      if (kind === "presenting" || recording) {
        assert(
          prefix.length > 0 &&
            prefix.length < narration.length &&
            narration.startsWith(prefix),
          "History retained unshown text",
        );
      } else assert.equal(prefix, "");
    }
    assert.equal(visible(final), expected);
    assert.equal(final.status, "shown");
    cursor = final.seq;
  } finally {
    db.close();
  }
}
let cursor = 0;

async function exercise(program, kind) {
  const echo = recording && echoCases[kind];
  current = scenario(kind, program, !!echo);
  const { interrupted, verdict } = current;
  let result;
  const page = await open();
  const mic = page.$(".chat-page:not([inert]) .input-row .mic-btn");
  const send = async (text) => {
    const input = page.$(".chat-page:not([inert]) .input-row input");
    await input.setValue(text);
    assert.equal(await input.getValue(), text);
    await page.$(".chat-page:not([inert]) .send-btn:not(.is-stopping)").click();
  };
  const wait = async (predicate, message) => {
    await page.waitUntil(async () => failure || (await predicate()), {
      timeout: 45000,
      interval: kind === "inflight" ? 15 : 60,
      timeoutMsg: message,
    });
    assert.ifError(failure);
  };
  const marks = () => page.execute(() => window.cuaTiming);
  const micOff = async () => {
    const { settings } = await (await request(page, "/api/state")).json();
    return (
      settings.general.microphoneEnabled === false &&
      (await page.execute(() => {
        const pending = JSON.parse(
          localStorage.getItem("momo-general.pending.v1") ?? "{}",
        );
        return !Object.hasOwn(pending, "microphoneEnabled");
      }))
    );
  };
  try {
    assert(await micOff(), "Previous microphone choice was not committed");
    const vision = await (await request(page, "/api/vision/status")).json();
    assert.equal(vision.enabled, true);
    const consent = async (granted) => {
      const response = await request(page, "/api/computer/access/consent", {
        method: "PUT",
        body: JSON.stringify({ granted, plugin: "computer" }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).granted, granted);
    };
    await consent(true);
    await page.$("[data-intro=boot]").click();
    await page.$(".chat-page:not([inert]) .input-row input").waitForDisplayed();
    await page.execute(installProbe, {
      encoded: current.voice ? wav.toString("base64") : null,
      expected: current.verdict,
      echo,
    });
    if (echo && kind !== "late") {
      await mic.click();
      await wait(async () => !!(await marks()).readyAt, "No ASR ready");
    }
    await send(current.ask);
    if (interrupted) {
      await wait(
        () => current.ready(),
        "Action did not reach its receipt before interruption",
      );
      const stop = page.$(".chat-page:not([inert]) .send-btn.is-stopping");
      await stop.waitForDisplayed();
      if (current.presenting) {
        await wait(
          async () =>
            (await page.$(".subtitle").getText()).includes("已经勾选"),
          "No visible sentence to interrupt",
        );
      }
      if (kind === "revoked") {
        await consent(false);
        const status = await (
          await request(page, "/api/computer/native/status")
        ).json();
        assert(!status.active && !status.target && !status.stopUnconfirmed);
      }
      current.resume();
      if (current.voice) {
        if (echo) await waitForOverlap(kind, mic, marks, wait);
        else await mic.click();
        await page.execute(() => window.startCorrection());
        await wait(
          async () => (await marks()).onsets === 1,
          "Missing voice onset",
        );
        if (current.cancel) {
          await mic.click();
          await wait(
            async () => !(await mic.getAttribute("class")).includes("mic-on"),
            "Microphone still on",
          );
          // Let the full prerecorded sentence and its endpoint pass. A late
          // request for the discarded draft would fail the model assertion.
          await delay((await marks()).durationMs + 1100);
          assert.equal((await marks()).finals, 0);
          await send(followUp);
        }
      } else {
        await stop.click();
        await send(followUp);
      }
    }
    await wait(
      async () => (await page.$(".subtitle").getText()) === current.verdict,
      "Missing final reply for " + kind,
    );
    await page
      .$(".chat-page:not([inert]) .send-btn:not(.is-stopping)")
      .waitForDisplayed({ timeout: 15000 });
    result = await marks();
    assert(
      result.sendAt &&
        result.replyAt >= result.sendAt &&
        result.fullAt >= result.replyAt,
      "Did not observe the final public subtitle",
    );
    assert.equal(result.stops, Number(interrupted));
    assert.equal(result.captures, Number(current.voice));
    assert.equal(result.onsets, Number(current.voice));
    if (echo) verifyOverlap(result);
    assert.equal(result.finals, Number(current.voice && !current.cancel));
    if (interrupted)
      assert(
        result.stoppedAt <= result.replyAt,
        "Reply arrived before stop acknowledgement",
      );
    if (current.voice && !current.cancel) {
      assert(
        result.negated &&
          result.onsetAt <= result.stoppedAt &&
          result.stoppedAt < result.finalAt,
      );
      await mic.click();
    }
    if (current.voice) {
      await wait(
        async () =>
          !(await mic.getAttribute("class")).includes("mic-on") &&
          (await micOff()),
        "Microphone off was not committed before closing",
      );
      result.micOff = true;
    }
    await page.execute(() => window.stopProbe());
    assert.equal(await page.execute(() => window.unexpectedCapture), false);
    const status = await (
      await request(page, "/api/computer/native/status")
    ).json();
    assert(
      !status.active &&
        !status.stopping &&
        !status.stopUnconfirmed &&
        !status.target,
    );
    assert.ifError(failure);
    await current.verify();
  } catch (error) {
    console.error(
      "Probe",
      kind,
      JSON.stringify(await marks().catch(() => null)),
    );
    throw error;
  } finally {
    try {
      await current.cleanup();
    } finally {
      current = undefined;
      await close();
    }
  }
  assert.ifError(failure);
  verifyHistory(kind, verdict, interrupted, result);
  console.log("PASS", kind, JSON.stringify(result));
}

try {
  const program = await buildWindow(profile);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  await prepare();
  const modes = recording
    ? Object.keys(echoCases)
    : [
        "release",
        "pixels",
        "point",
        "revoked",
        "stale",
        "inflight",
        "button",
        "bound",
        "released",
        "presenting",
        ...(wav ? ["voice", "cancel"] : []),
      ];
  const selected = process.env.MOMO_CUA_CASE;
  if (selected)
    assert(modes.includes(selected), "Unknown or unavailable CUA test case");
  for (const mode of selected ? [selected] : modes) {
    console.log("Checking", mode);
    await exercise(program, mode);
  }
} finally {
  service.closeAllConnections();
  service.close();
  try {
    await close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
