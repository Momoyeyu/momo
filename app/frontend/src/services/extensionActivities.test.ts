import { afterEach, expect, it, vi } from "vitest";
import { webRequest, type Address } from "../../../contracts/commands";
import { apiJson } from "./http";
import { activitySupported, setActivityEnabled } from "./extensionActivities";

vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  apiJson: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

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
