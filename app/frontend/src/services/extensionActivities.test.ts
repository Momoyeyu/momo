import { afterEach, expect, it, vi } from "vitest";
import { webRequest, type Address } from "../../../contracts/commands";
import { apiJson } from "./http";
import { activitySupported, gameWindowAvailable, refreshActivities, setActivityEnabled } from "./extensionActivities";

vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  apiJson: vi.fn(),
}));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("requires an explicit desktop window capability and drops it on old service responses", async () => {
  const enabled = { computer: false, browser: false, minecraft: false };
  vi.mocked(apiJson).mockResolvedValue({ enabled, gameWindow: true });
  vi.stubGlobal("window", {});
  await refreshActivities();
  expect(gameWindowAvailable()).toBe(false);
  vi.stubGlobal("window", { momoDesktop: {} });
  await refreshActivities();
  expect(gameWindowAvailable()).toBe(true);
  vi.mocked(apiJson).mockResolvedValue({ enabled });
  await refreshActivities();
  expect(gameWindowAvailable()).toBe(false);
});

it.each([true, false])(
  "re-reads activity support after a configuration request (success=%s)",
  async (success) => {
    const request = vi.mocked(apiJson);
    if (success) request.mockResolvedValueOnce({});
    else request.mockRejectedValueOnce(new Error("Denied"));
    request.mockResolvedValueOnce({
      enabled: { computer: false, browser: false, minecraft: success },
      supported: { computer: true, browser: true, minecraft: false },
    });
    const mutation = setActivityEnabled("minecraft", true);
    if (success) await mutation;
    else await expect(mutation).rejects.toThrow("Denied");
    expect(request.mock.calls.map(([target]) => webRequest(target as Address))).toEqual([
      { method: "PATCH", path: "/api/extensions/activities" },
      { method: "GET", path: "/api/extensions/activities" },
    ]);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      id: "minecraft",
      enabled: true,
    });
    expect(activitySupported("minecraft")).toBe(false);
  },
);

it("ignores a late activity snapshot from before a permission change", async () => {
  const enabled = { computer: false, browser: false, minecraft: false };
  vi.stubGlobal("window", { momoDesktop: {} });
  let finish!: () => void;
  vi.mocked(apiJson)
    .mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ enabled, gameWindow: true });
    }))
    .mockResolvedValueOnce({ enabled, gameWindow: false });
  const old = refreshActivities();
  await refreshActivities();
  finish();
  await old;
  expect(gameWindowAvailable()).toBe(false);
});
