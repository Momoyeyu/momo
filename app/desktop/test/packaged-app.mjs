import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

export async function connectPackaged(executable, profile, args = []) {
  const child = spawn(
    executable,
    [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      ...args,
    ],
    {
      env: { ...process.env, MOMO_DESKTOP_DATA_DIR: profile },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.resume();
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Native startup timeout")),
        60000,
      );
      let output = "";
      let found = false;
      child.stderr.on("data", (chunk) => {
        if (found) return;
        output = (output + chunk.toString()).slice(-1024);
        const match = output.match(
          /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/,
        );
        if (match) {
          found = true;
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error(`Native process exited: ${code}`));
      });
    });
    const debugOrigin = new URL(endpoint).origin.replace("ws:", "http:");
    await expect
      .poll(
        async () => {
          const targets = await (
            await fetch(debugOrigin + "/json/list")
          ).json();
          return targets.some(
            (target) =>
              target.type === "page" && target.url.startsWith("momo://app/"),
          );
        },
        { timeout: 60000 },
      )
      .toBe(true);
    const browser = await chromium.connectOverCDP(endpoint);

    return { child, browser };
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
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
