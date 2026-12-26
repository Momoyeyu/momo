const path = require("node:path");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { copyFile } = require("node:fs/promises");
const { packageIgnore } = require("./desktop/packaging/runtime-files.cjs");
const { validatedSigningOptions } = require("./desktop/packaging/signing.cjs");
const {
  copyModels,
  microphoneUsage,
  normalizeResourceLinks,
  resourceNames,
  writeMacPrivacyStrings,
} = require("./desktop/packaging/resources.cjs");
const { FusesPlugin } = require("@electron-forge/plugin-fuses");
const { FuseV1Options, FuseVersion } = require("@electron/fuses");

module.exports = {
  packagerConfig: {
    name: "momo",
    executableName: "momo",
    // The pinned Electron package ships checksums for the exact release.
    // Validate cached archives without fetching a mutable checksum endpoint.
    download: { checksums: require("electron/checksums.json") },
    appBundleId: "dev.momo.electron",
    appCategoryType: "public.app-category.games",
    asar: true,
    // CSC_NAME=- is only for remote staging; sign locally before installation.
    osxSign: validatedSigningOptions(process.env.CSC_NAME),
    icon: path.join(__dirname, "desktop/assets/icon"),
    extraResource: resourceNames
      .filter((name) => name !== "models")
      .map((name) => path.join(__dirname, "resources", name)),
    afterCopy: [
      async ({ buildPath }) => {
        await run(process.execPath, [
          path.join(__dirname, "scripts/python.mjs"),
          "package-audio.py",
          buildPath,
        ]);
      },
    ],
    afterCopyExtraResources: [
      async ({ buildPath, platform, arch }) => {
        const resources = path.join(
          buildPath,
          platform === "darwin" ? "momo.app/Contents/Resources" : "resources",
        );
        await copyModels(path.join(__dirname, "resources"), resources);
        await normalizeResourceLinks(
          path.join(__dirname, "resources"),
          resources,
        );
        if (platform === "darwin") {
          await writeMacPrivacyStrings(resources);
          await run("/usr/bin/clang", [
            "-arch",
            arch === "x64" ? "x86_64" : arch,
            "-mmacosx-version-min=14.0",
            "-fobjc-arc",
            "-Os",
            "-framework",
            "AppKit",
            "-framework",
            "CoreGraphics",
            path.join(__dirname, "desktop/macos/permission-settings-frame.m"),
            "-o",
            path.join(resources, "helpers/momo-permission-settings-frame"),
          ]);
        }
        if (platform === "win32") {
          // The executable needs the validated app-local CRT before it can open
          // anything under resources.
          for (const name of ["vcruntime140.dll", "vcruntime140_1.dll"]) {
            await copyFile(
              path.join(resources, "backend", "_internal", name),
              path.join(buildPath, name),
            );
          }
        }
      },
    ],
    extendInfo: {
      NSMicrophoneUsageDescription: microphoneUsage,
      LSMinimumSystemVersion: "14.0",
    },
    ignore: packageIgnore(__dirname),
  },
  makers: [
    { name: "@electron-forge/maker-zip", platforms: ["darwin"] },
    {
      name: "@electron-forge/maker-dmg",
      config: { format: "ULFO" },
      platforms: ["darwin"],
    },
  ],
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
