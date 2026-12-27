import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
const root = fileURLToPath(new URL("../", import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ["src/cli.ts"],
  outfile: "dist/cli.mjs",
  platform: "node",
  target: "node22.19",
  format: "esm",
  bundle: true,
  legalComments: "eof",
  banner: {
    js: "import {createRequire as buildRequire} from 'node:module';const require=buildRequire(import.meta.url);",
  },
  alias: {
    "@earendil-works/pi-ai": path.join(root, "src/pi-ai.ts"),
    "@earendil-works/pi-schema/formats": path.join(root, "vendor/pi/packages/schema/src/formats/index.ts"),
    "@earendil-works/pi-schema": path.join(root, "vendor/pi/packages/schema/src/index.ts"),
  },
});
await mkdir(root + "dist/licenses", { recursive: true });
for (const [from, to] of [
  ["vendor/pi/LICENSE", "pi"],
  ["vendor/pi/packages/schema/THIRD_PARTY_NOTICES/typebox-LICENSE", "typebox"],
  ["node_modules/openai/LICENSE", "openai"],
  ["node_modules/partial-json/LICENSE", "partial-json"],
  ["node_modules/ws/LICENSE", "ws"],
])
  await cp(path.join(root, from), path.join(root, "dist/licenses", to));
