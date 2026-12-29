// Run after changing the native dependency graph. Normal builds copy the
// checked-in notices and need neither cargo-about nor an extra network step.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../../", import.meta.url));
const { licenses } = JSON.parse(
  execFileSync(
    "cargo",
    [
      "about",
      "generate",
      "--frozen",
      "--workspace",
      "--features",
      "custom-protocol",
      "--config",
      "desktop/notices/about.toml",
      "--format",
      "json",
    ],
    { cwd: app, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  ),
);

const lines = [
  "momo | Rust desktop software and third-party notices",
  "For the momo application, runtime and SDK, see the accompanying LICENSE.md.",
  "Third-party sources for each version are available from the linked registry pages.",
  "This list covers all supported desktop targets. It excludes the test driver.",
  "",
];
const packages = new Set();
for (const { name, id, text, used_by } of licenses) {
  lines.push("-".repeat(64), name + " (" + id + ")", "");
  for (const { crate } of used_by) {
    const { name, version } = crate;
    const url = `https://crates.io/crates/${name}/${version}`;
    lines.push(`  ${name} ${version}   ${url}`);
    packages.add(name);
  }
  lines.push("", text.trimEnd(), "");
}
for (const name of ["tauri", "wry", "webview2-com-sys", "webkit2gtk"]) {
  if (!packages.has(name)) throw Error("Incomplete notices: " + name);
}
if (packages.has("tauri-plugin-wdio-webdriver"))
  throw Error("Unexpected test driver");
if (["momo-sdk", "momo-runtime", "momo-desktop"].some((n) => packages.has(n)))
  throw Error("First-party code must use the bundled LICENSE.md");
const output = lines
  .join("\n")
  .replace(/\r\n/g, "\n")
  .replace(/[ \t]+$/gm, "");
await writeFile(new URL("RUST-NOTICES.txt", import.meta.url), output);
