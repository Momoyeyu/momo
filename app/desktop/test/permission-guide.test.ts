import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { escortPosition } from "../main/permission-guide-placement.ts";
import {
  momoAppBundle,
  permissionGuideCopy,
  permissionSettingsUrl,
} from "../main/permission-guide-config.ts";

const copy = {
  title: "授权辅助功能",
  instructions: "将应用拖到系统设置。",
  dragLabel: "拖移 momo.app",
  doneLabel: "完成",
  grantedLabel: "已授权",
  closeLabel: "关闭",
};

test("permission guide accepts only supported permissions and localizable text", () => {
  assert.deepEqual(permissionGuideCopy(copy), copy);
  assert.throws(() => permissionGuideCopy({ ...copy, title: "" }));
  assert.throws(() => permissionGuideCopy({ ...copy, instructions: 123 }));
  assert.throws(() =>
    permissionGuideCopy({ ...copy, dragLabel: "x".repeat(201) }),
  );
  assert.equal(
    permissionSettingsUrl("screen"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  );
  assert.equal(
    permissionSettingsUrl("input"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  );
  assert.throws(() => permissionSettingsUrl("file:///Applications"));
});

test("only a packaged momo executable and its own resources yield a drag bundle", (t) => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "momo-permission-guide-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundle = path.join(root, "Renamed momo.app");
  const macos = path.join(bundle, "Contents", "MacOS");
  const resources = path.join(bundle, "Contents", "Resources");
  mkdirSync(macos, { recursive: true });
  mkdirSync(resources);
  writeFileSync(path.join(bundle, "Contents", "Info.plist"), "<plist/>");
  const executable = path.join(macos, "momo");
  writeFileSync(executable, "");
  const electron = path.join(macos, "Electron");
  writeFileSync(electron, "");
  const alias = path.join(root, "momo");
  symlinkSync(executable, alias);
  assert.equal(momoAppBundle(true, executable, resources), bundle);
  assert.equal(momoAppBundle(true, alias, resources), bundle);
  assert.equal(momoAppBundle(false, executable, resources), undefined);
  assert.equal(momoAppBundle(true, electron, resources), undefined);
  assert.equal(momoAppBundle(true, executable, root), undefined);
  assert.equal(
    momoAppBundle(true, path.join(macos, "momo Helper"), resources),
    undefined,
  );
});

test("escort is placed next to the settings pane on its own display", () => {
  const settings = { x: -1250, y: 100, width: 720, height: 570 };
  const display = { x: -1400, y: 25, width: 1400, height: 880 };
  const below = escortPosition(settings, display, 132);
  assert.deepEqual(below, { x: -1045, y: 678, width: 520, arrow: "up" });
  const beside = escortPosition(settings, { ...display, height: 685 }, 132);
  assert.deepEqual(beside, { x: -522, y: 538, width: 520, arrow: "left" });
  const narrowBeside = escortPosition(
    settings,
    { ...display, width: 1300, height: 685 },
    132,
  );
  assert.deepEqual(narrowBeside, {
    x: -522,
    y: 538,
    width: 422,
    arrow: "left",
  });
  const wideBelow = escortPosition({ ...settings, width: 1000 }, display, 132);
  assert.deepEqual(wideBelow, { x: -1030, y: 678, width: 780, arrow: "up" });
  const full = escortPosition(
    { x: 0, y: 25, width: 760, height: 660 },
    { x: 0, y: 25, width: 760, height: 660 },
    132,
  );
  assert.deepEqual(full, { x: 8, y: 545, width: 340, arrow: "right" });
});
