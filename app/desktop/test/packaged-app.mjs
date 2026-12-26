import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { remote } from "webdriverio";

// Only the test target contains the loopback driver. The normal desktop
// binary neither ships the driver nor interprets TAURI_WEBDRIVER_PORT.
export async function connectPackaged(
  executable,
  profile,
  { macLanguage } = {},
) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  // Locale tests override just this process. Other suites use the host language.
  const args =
    process.platform === "darwin" && macLanguage
      ? ["-AppleLanguages", `(${macLanguage})`]
      : [];
  const child = spawn(executable, args, {
    env: {
      ...process.env,
      MOMO_DESKTOP_DATA_DIR: profile,
      TAURI_WEBDRIVER_PORT: String(port),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let diagnostic = "";
  child.stderr.on("data", (bytes) => {
    diagnostic = (diagnostic + bytes).slice(-2048);
  });
  const exited = once(child, "exit");
  const deadline = Date.now() + 60000;
  try {
    while (true) {
      if (child.exitCode !== null || child.signalCode)
        throw Error("Desktop stopped before WebDriver startup");
      if (Date.now() > deadline)
        throw Error(
          "Missing native-e2e build or timed out waiting for the native WebView",
        );
      const status = await fetch("http://127.0.0.1:" + port + "/status", {
        signal: AbortSignal.timeout(800),
      }).catch(() => null);
      if (status?.ok) break;
      await delay(100);
    }
    const page = await remote({
      hostname: "127.0.0.1",
      port,
      logLevel: "error",
      capabilities: { "wdio:enforceWebDriverClassic": true },
      connectionRetryCount: 0,
      waitforTimeout: 20000,
      connectionRetryTimeout: 315000,
    });
    await page.setTimeout({ script: 305000 });
    await page.$(".title-screen").waitForDisplayed({ timeout: 60000 });
    await page.$("#startup").waitForExist({ reverse: true, timeout: 60000 });
    assert.equal(
      await page.execute(
        async () => (await window.momoDesktop.getRuntime()).transport,
      ),
      "tauri-channel",
    );
    return { child, page, exited, diagnostic: () => diagnostic };
  } catch (error) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    if (diagnostic) console.error(diagnostic);
    throw error;
  }
}

export async function closePackaged(instance, trigger) {
  if (!instance) return;
  const { child, page, exited } = instance;
  let timer;
  try {
    if (child.exitCode === null && !child.signalCode) {
      const action = trigger
        ? trigger()
        : page.execute(() => {
            setTimeout(() => window.momoDesktop.quit(), 50);
          });
      const closing = Promise.race([action, exited]).then(() => exited);
      const [code] = await Promise.race([
        closing,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error("Native quit timed out")),
            20000,
          );
        }),
      ]);
      assert.equal(code, 0, "Application exited abnormally");
    }
  } catch (error) {
    if (child.exitCode === null && !child.signalCode) {
      console.error(
        "Quit state",
        await page
          .execute(() => ({
            route: location.hash,
            busy: document
              .querySelector('[data-intro="quit"]')
              ?.getAttribute("aria-busy"),
            error: document.querySelector('[role="alert"]')?.textContent,
          }))
          .catch(() => null),
      );
      console.error(instance.diagnostic());
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  }
}

export function completeIntro(profile) {
  // Seed a completed intro in this disposable profile only; no production bypass endpoint.
  const python =
    process.platform === "win32"
      ? fileURLToPath(
          new URL("../../backend/.venv/Scripts/python.exe", import.meta.url),
        )
      : "python3";
  execFileSync(python, [
    "-c",
    `import sqlite3,json,sys
c=sqlite3.connect(sys.argv[1])
for key,value in [('intro_v1',{'version':1,'phase':'completed','languageConfirmed':True}),('first_meeting',{'version':1,'stage':'completed'})]:
 c.execute('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)',(key,json.dumps(value)))
c.commit()`,
    path.join(profile, "data/momo.db"),
  ]);
}
