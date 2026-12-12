import { command } from "../../../contracts/commands";
import { afterEach, expect, it, vi } from "vitest";
import { apiFetch } from "./http";

afterEach(() => vi.unstubAllGlobals());

it("cancels an unread error response without waiting for the native producer", async () => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024));
      },
      cancel,
    }),
    { status: 422 },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response),
  );
  await expect(apiFetch(command("settings.read"))).rejects.toMatchObject({
    name: "ApiError",
    status: 422,
  });
  expect(cancel).toHaveBeenCalledOnce();
});
