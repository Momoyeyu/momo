import { afterEach, expect, it, vi } from "vitest";
import { command } from "../../../contracts/commands";
import { defaults } from "../lib/settingsSchema";
import { runtimeFetch } from "./runtime";

vi.mock("./runtime", () => ({ runtimeFetch: vi.fn() }));
const fetch = vi.mocked(runtimeFetch);
const setup = {
  phase: "setup",
  languageConfirmed: true,
  configurationValid: false,
};
const voice = { ...setup, phase: "tts", configurationValid: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.unstubAllGlobals();
});

it("only attributes a rejected verification to the model", async () => {
  const { introSnapshot, verifyIntro } = await import("./introClient");
  for (const [status, error] of [
    [409, "model"],
    [503, "serviceBusy"],
    [408, "timeout"],
    [502, "connection"],
    [504, "timeout"],
    [429, "serviceBusy"],
  ] as const) {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    await expect(verifyIntro()).rejects.toMatchObject({ status });
    expect(introSnapshot()).toMatchObject({ busy: false, error });
  }
  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await expect(verifyIntro()).rejects.toThrow("offline");
  expect(introSnapshot().error).toBe("connection");
});

it("keeps a failed save visible until progress changes and never posts on a poll", async () => {
  const { introSnapshot, refreshIntro, confirmIntroMemory } = await import(
    "./introClient"
  );
  const note = { ...voice, phase: "memory", memoryId: "first" };
  fetch.mockResolvedValueOnce(Response.json(note));
  await refreshIntro();
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(confirmIntroMemory()).rejects.toMatchObject({ status: 409 });
  fetch.mockResolvedValueOnce(Response.json(note));
  await refreshIntro();
  expect(introSnapshot().error).toBe("save");
  fetch.mockResolvedValueOnce(
    Response.json({ ...note, phase: "return_title" }),
  );
  await refreshIntro();
  expect(introSnapshot().error).toBeNull();
  expect(fetch.mock.calls.map(([address]) => address)).toEqual([
    command("intro.snapshot"),
    command("intro.memory"),
    command("intro.snapshot"),
    command("intro.snapshot"),
  ]);
});

it("does not advance when the saved connection cannot be read back", async () => {
  const { refreshIntro, introSnapshot } = await import("./introClient");
  const { getSettings } = await import("../lib/store");
  fetch.mockResolvedValueOnce(Response.json(setup));
  await refreshIntro();
  fetch
    .mockResolvedValueOnce(Response.json(voice))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refreshIntro();
  expect(introSnapshot()).toMatchObject({ data: setup, readFailed: true });
  const saved = defaults();
  saved.settings.llm.model = "saved";
  fetch
    .mockResolvedValueOnce(Response.json(voice))
    .mockResolvedValueOnce(Response.json(saved));
  await refreshIntro();
  expect(getSettings().llm.model).toBe("saved");
  expect(introSnapshot()).toMatchObject({
    data: voice,
    readFailed: false,
    error: null,
  });
});

it("discards an old settings read even when the bridge answers after cancellation", async () => {
  const { refreshIntro, introSnapshot, verifyIntro } = await import(
    "./introClient"
  );
  const { getSettings } = await import("../lib/store");
  fetch.mockResolvedValueOnce(Response.json(setup));
  await refreshIntro();
  const started = deferred<void>();
  const delayed = deferred<Response>();
  fetch
    .mockResolvedValueOnce(Response.json(voice))
    .mockImplementationOnce(() => {
      started.resolve();
      return delayed.promise;
    });
  const stale = refreshIntro();
  await started.promise;
  fetch.mockResolvedValueOnce(Response.json(voice));
  await verifyIntro({ ...getSettings().llm, model: "new" });
  const old = defaults();
  old.settings.llm.model = "old";
  old.settings.general.lang = "ja";
  delayed.resolve(Response.json(old));
  await stale;
  expect(getSettings().llm.model).toBe("new");
  expect(getSettings().general.lang).toBe(defaults().settings.general.lang);
  expect(introSnapshot()).toMatchObject({
    data: voice,
    readFailed: false,
    error: null,
  });
});

it("does not start a second transition while a confirmation is in flight", async () => {
  const { refreshIntro, introSnapshot, acknowledgeIntro } = await import(
    "./introClient"
  );
  const pending = deferred<Response>();
  fetch.mockReturnValueOnce(pending.promise);
  const confirm = acknowledgeIntro();
  await refreshIntro();
  await expect(acknowledgeIntro()).rejects.toThrow("already running");
  expect(fetch).toHaveBeenCalledOnce();
  pending.resolve(Response.json({ ...voice, phase: "completed" }));
  await confirm;
  expect(introSnapshot()).toMatchObject({
    data: { phase: "completed" },
    busy: false,
    error: null,
  });
});
