/** Architecture checks and the installer must agree on which sources can ship. */
const { readdirSync } = require("node:fs");
const { join, posix } = require("node:path");

const shellRoots = ["core", "contracts", "desktop/main", "desktop/preload"];
const code = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const declaration = /\.d\.[cm]?ts$/i;
const development =
  /(^|\/)(?:__tests__|tests?|__fixtures__|fixtures|node_modules)(?:\/|$)|\.(?:test|spec)\./i;

function runtimeFiles(root, extra = []) {
  const files = new Set(["desktop/contracts.ts"]);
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
  for (const directory of [...shellRoots, ...extra]) add(directory);
  return files;
}

function packageIgnore(root) {
  // tsc does not remove output left by renamed or deleted modules. Only
  // include emitted files with a matching production source and their ancestors.
  const shipped = new Set([""]);
  function include(file) {
    while (file !== "/" && !shipped.has(file)) {
      shipped.add(file);
      file = posix.dirname(file);
    }
  }
  for (const file of [
    "/package.json",
    "/desktop/assets/icon.png",
    "/desktop/permission-guide/index.html",
    "/frontend/dist",
  ])
    include(file);
  for (const source of runtimeFiles(root)) {
    if (declaration.test(source)) continue;
    const output = source.replace(/\.([cm]?)tsx?$/, ".$1js");
    include("/.desktop/" + output);
  }

  return (file) => {
    const name = file.replaceAll("\\", "/").replace(/\/+$/, "");
    if (shipped.has(name)) return false;
    if (!name.startsWith("/frontend/dist/")) return true;
    // A checkout may still contain obsolete, untracked static assets.
    if (
      name.startsWith("/frontend/dist/live2d/") ||
      name === "/frontend/dist/live2d"
    )
      return true;
    // Effects are encoded by afterCopy. Music is already FLAC. OST mixes and the listening
    // page are distributed only through the web build.
    return /^\/frontend\/dist\/audio\/(listen\.html|[^/]+-ost\.mp3|[^/]+\.wav)$/.test(
      name,
    );
  };
}

module.exports = { runtimeFiles, packageIgnore, code, declaration };
