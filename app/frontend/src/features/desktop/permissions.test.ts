import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webRequest, type Address } from "../../../../contracts/commands";
import { apiJson } from "../../services/http";
import {
  allowObservationForCurrentPet,
  desktopObservationAvailable,
  syncDesktopPresence,
} from "../../services/desktopPresence";
import { refreshActivities } from "../../services/extensionActivities";
import { readComputer, recordDesktopConsent } from "../../services/computerClient";
import {
  desktopAccessChanged,
  readDesktopAccess,
  readSystemAccess,
  requestSystemAccess,
  setDesktopConsent,
} from "./permissions";
import { checkDesktopPermissions } from "../../services/desktopPermissionGate";

vi.mock("../../services/http", async (original) => ({
  ...(await original<typeof import("../../services/http")>()),
  apiJson: vi.fn(),
}));
vi.mock("../../services/desktopPresence", () => ({
  allowObservationForCurrentPet: vi.fn(),
  desktopObservationAvailable: vi.fn(),
  syncDesktopPresence: vi.fn(async () => {}),
}));
vi.mock("../../services/computerClient", () => ({
  readComputer: vi.fn(async () => {}),
  recordDesktopConsent: vi.fn(),
}));
vi.mock("../../services/extensionActivities", () => ({ refreshActivities: vi.fn(async () => {}) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => vi.unstubAllGlobals());

it("discards a late desktop availability result after its caller leaves", async () => {
  let finish!: () => void;
  vi.mocked(apiJson).mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ available: true, granted: false });
    }),
  );
  const controller = new AbortController();
  const read = readDesktopAccess(controller.signal);
  controller.abort();
  finish();
  await read;
  expect(desktopObservationAvailable).not.toHaveBeenCalled();
});

it.each(["computer", "browser"] as const)("withdraws only the selected %s permission", async (plugin) => {
  vi.mocked(apiJson).mockResolvedValue({ available: true, granted: false });
  const changed = vi.fn();
  window.addEventListener(desktopAccessChanged, changed);
  await setDesktopConsent(false, plugin);
  const [target, init] = vi.mocked(apiJson).mock.calls[0];
  expect(webRequest(target as Address)).toEqual({ method: "PUT", path: "/api/computer/access/consent" });
  expect(JSON.parse(String(init?.body))).toEqual(
    plugin === "computer" ? { granted: false } : { granted: false, plugin },
  );
  expect(changed).toHaveBeenCalledTimes(1);
  if (plugin === "computer") {
    expect(recordDesktopConsent).toHaveBeenCalledWith(false);
    expect(allowObservationForCurrentPet).toHaveBeenCalledWith(false);
    expect(syncDesktopPresence).toHaveBeenCalledTimes(1);
  } else {
    expect(recordDesktopConsent).not.toHaveBeenCalled();
    expect(allowObservationForCurrentPet).not.toHaveBeenCalled();
    expect(syncDesktopPresence).not.toHaveBeenCalled();
  }
});

it("maps system inspection, OS prompts and consent prechecks to separate requests", async () => {
  const request = vi.mocked(apiJson);
  const { signal } = new AbortController();
  request.mockResolvedValue({ screenPermission: true, inputPermission: false });
  await readSystemAccess(signal);
  await requestSystemAccess("screen");
  await requestSystemAccess("input");
  request.mockResolvedValueOnce({ missing: ["screen"] });
  expect(await checkDesktopPermissions("control", signal, true)).toEqual(["screen"]);
  request
    .mockResolvedValueOnce({ missing: ["input"] })
    .mockResolvedValueOnce({ available: true, granted: false });
  expect(await checkDesktopPermissions("control", signal)).toEqual(["access", "input"]);
  expect(request.mock.calls.map(([target]) => webRequest(target as Address))).toEqual([
    { method: "GET", path: "/api/computer/access/system" },
    { method: "POST", path: "/api/computer/access/system/screen" },
    { method: "POST", path: "/api/computer/access/system/input" },
    { method: "POST", path: "/api/computer/access/precheck" },
    { method: "POST", path: "/api/computer/access/precheck" },
    { method: "GET", path: "/api/computer/access" },
  ]);
  for (const index of [0, 3, 4, 5]) expect(request.mock.calls[index][1]?.signal).toBe(signal);
  expect(request.mock.calls[3][1]?.body).toBe(JSON.stringify({ operation: "observe" }));
  expect(request.mock.calls[4][1]?.body).toBe(JSON.stringify({ operation: "control" }));
});

it("returns a saved choice even while optional status reads are waiting", async () => {
  vi.mocked(apiJson).mockResolvedValueOnce({ granted: false });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(readComputer).mockReturnValueOnce(held);
  vi.mocked(refreshActivities).mockReturnValueOnce(held);
  const result = vi.fn();
  const pending = setDesktopConsent(false).then(result);
  try {
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith({ granted: false }));
    expect(readComputer).toHaveBeenCalledOnce();
    expect(refreshActivities).toHaveBeenCalledOnce();
  } finally {
    release();
    await pending;
  }
});

it("keeps the existing permission when the write fails", async () => {
  vi.mocked(apiJson).mockRejectedValueOnce(new Error("Cannot save"));
  const changed = vi.fn();
  window.addEventListener(desktopAccessChanged, changed);
  await expect(setDesktopConsent(true)).rejects.toThrow("Cannot save");
  expect(recordDesktopConsent).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect(readComputer).not.toHaveBeenCalled();
  expect(refreshActivities).not.toHaveBeenCalled();
});
