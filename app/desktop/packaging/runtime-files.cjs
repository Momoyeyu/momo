/** Architecture checks and the installer must agree on which sources can ship. */
const { readdirSync } = require("node:fs");
const { join } = require("node:path");

const roots = ["contracts", "frontend/src", "harness/src", "plugin-host/src"];
const code = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const declaration = /\.d\.[cm]?ts$/i;
const development =
  /(^|\/)(?:__tests__|tests?|__fixtures__|fixtures|node_modules)(?:\/|$)|\.(?:test|spec)\./i;

function runtimeFiles(root) {
  const files = new Set();
  function add(directory) {
    for (const entry of readdirSync(join(root, directory), {
      withFileTypes: true,
    })) {
      const name = directory + "/" + entry.name;
      if (development.test(name)) continue;
      if (entry.isDirectory()) add(name);
      else if (entry.isFile() && code.test(name)) files.add(name);
    }
  }
  for (const directory of roots) add(directory);
  return files;
}

// The desktop embeds the built renderer. Only the staged, lossless versions
// of the manifest's effects are added back after filtering.
function includeRendererAsset(name) {
  return (
    name !== "live2d" &&
    !name.startsWith("live2d/") &&
    !development.test(name) &&
    !name.endsWith(".map") &&
    !/^audio\/(listen\.html|[^/]+-ost\.mp3|[^/]+\.wav)$/.test(name)
  );
}

module.exports = { runtimeFiles, code, declaration, includeRendererAsset };
