import { beforeEach, describe, expect, it, vi } from "vitest";
import { webRequest } from "../../../contracts/commands";
import {
  activeResource,
  applyModChange,
  changeMod,
  officialMods,
  refreshMods,
  type InstalledMod,
} from "./mods";
import { runtimeFetch } from "./runtime";

vi.mock("./runtime", () => ({ runtimeFetch: vi.fn() }));
const send = vi.mocked(runtimeFetch);
const record: InstalledMod = {
  id: "custom.room",
  name: "Room",
  version: "1.0.0",
  source: "local",
  kind: "content",
  enabled: true,
  platforms: ["*"],
  resources: [
    {
      type: "background",
      path: "scene.png",
      url: "/api/mods/custom.room/assets/scene.png?v=pinned",
    },
  ],
};

function sent(index = 0) {
  const [target, init] = send.mock.calls[index];
  if (typeof target === "string") throw Error("expected a named operation");
  expect(init?.method).toBeUndefined();
  return { ...init, ...webRequest(target) };
}

beforeEach(async () => {
  send.mockReset().mockResolvedValueOnce(Response.json({ mods: [] }));
  await refreshMods();
  send.mockReset();
});

describe("Mod service operations", () => {
  it("resolves each portrait slot independently, with stable precedence across refreshes", async () => {
    const first: InstalledMod = {
      ...record, id: "paper.a", resources: [
        { type: "portrait", path: "portraits/k1/listen.png", url: "first" },
        { type: "portrait", path: "portraits/k2/ear.webp", url: "k2" },
      ],
    };
    const last: InstalledMod = {
      ...record, id: "paper.z", resources: [
        { type: "portrait", path: "portraits/k1/listen.webp", url: "last" },
      ],
    };
    send.mockResolvedValueOnce(Response.json({mods: [last, first]}));
    await refreshMods();
    expect(activeResource("portrait", "portraits/k1/listen")).toBe("last");
    expect(activeResource("portrait", "portraits/k2/ear")).toBe("k2");
    expect(activeResource("portrait", "portraits/k2/listen")).toBeNull();
    applyModChange(last.id, {...last, enabled: false});
    expect(activeResource("portrait", "portraits/k1/listen")).toBe("first");
    applyModChange(first.id, null);
    expect(activeResource("portrait", "portraits/k1/listen")).toBeNull();
  });

  it("loads the official catalog under the caller cancellation signal", async () => {
    const signal = new AbortController().signal;
    send.mockResolvedValueOnce(Response.json({ mods: [{ id: "momo.qq" }] }));
    expect(await officialMods(signal)).toEqual([{ id: "momo.qq" }]);
    expect(sent()).toMatchObject({ method: "GET", path: "/api/mods/official" });
    expect(sent().signal).toBe(signal);
  });

  it("preserves file upload form data and scopes official installs to one mod", async () => {
    const file = new File(["synthetic"], "room.momomod");
    send.mockResolvedValueOnce(Response.json(record));
    expect(await changeMod({ action: "install", file })).toBeNull();
    expect(sent()).toMatchObject({ method: "POST", path: "/api/mods" });
    expect((sent().body as FormData).get("file")).toBe(file);
    send.mockResolvedValueOnce(Response.json({ ...record, id: "momo.qq" }));
    expect(
      await changeMod({ action: "installOfficial", id: "momo.qq" }),
    ).toBeNull();
    expect(sent(1)).toEqual({
      method: "POST",
      path: "/api/mods/official/momo.qq",
    });
  });

  const bot = { id: "momo.feishu", name: "Feishu", version: "1.1.0" };
  const warning = { code: "IM_REPLACE", ...bot, revision: "0a".repeat(32) };
  const conflict = (detail: unknown, status = 409) =>
    Response.json({ detail }, { status });

  it("never replays either install before confirmation, even when a new revision arrives", async () => {
    const file = new File(["replacement"], "bot.momomod");
    for (const request of [
      { action: "install", file },
      { action: "installOfficial", id: bot.id },
    ] as const) {
      send.mockReset();
      const changed = { ...warning, revision: "b".repeat(64) };
      send
        .mockResolvedValueOnce(conflict({ ...warning, extra: "do not show" }))
        .mockResolvedValueOnce(conflict(changed))
        .mockResolvedValueOnce(Response.json({ ...record, ...bot }));
      const path =
        request.action === "install"
          ? "/api/mods"
          : "/api/mods/official/" + bot.id;
      const first = await changeMod(request);
      expect(first).toEqual({
        ...bot,
        revision: warning.revision,
        change: request,
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(sent().path).toBe(path);
      if (!first || typeof first !== "object")
        throw Error("expected replacement");
      const second = await changeMod({
        ...first.change,
        replaceRevision: first.revision,
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(sent(1).path).toBe(path + "?replaceRevision=" + warning.revision);
      if (!second || typeof second !== "object")
        throw Error("expected a new decision");
      expect(second.revision).toBe(changed.revision);
      expect(
        await changeMod({ ...second.change, replaceRevision: second.revision }),
      ).toBeNull();
      expect(sent(2).path).toBe(path + "?replaceRevision=" + changed.revision);
      for (const index of [0, 1, 2]) {
        const { body } = sent(index);
        if (request.action === "install")
          expect((body as FormData).get("file")).toBe(file);
        else expect(body).toBeUndefined();
      }
    }
  });

  it("does not treat an unrelated, mismatched or malformed response as an install decision", async () => {
    for (const response of [
      conflict(warning, 400),
      conflict("ordinary conflict"),
      conflict({ ...warning, code: "OTHER" }),
      conflict({ ...warning, id: "momo.qq" }),
      conflict({ ...warning, name: "" }),
      conflict({ ...warning, revision: "A".repeat(64) }),
      conflict({ ...warning, revision: "a".repeat(63) }),
      conflict({ ...warning, revision: warning.revision + "&extra=1" }),
      conflict({ ...warning, version: "1.0.3?" }),
    ]) {
      send.mockResolvedValueOnce(response);
      expect(await changeMod({ action: "installOfficial", id: bot.id })).toBe(
        "actionError",
      );
    }
    send.mockResolvedValueOnce(conflict(warning));
    expect(await changeMod({ action: "remove", id: bot.id })).toBe(
      "actionError",
    );
    send.mockResolvedValueOnce(conflict(warning));
    expect(
      await changeMod({ action: "configure", id: bot.id, enabled: false }),
    ).toBe("actionError");
  });

  it("rejects malformed approvals before making another request", async () => {
    await expect(
      changeMod({ action: "installOfficial", id: bot.id, replaceRevision: "" }),
    ).rejects.toThrow("Invalid mod revision");
    expect(send).not.toHaveBeenCalled();
  });

  it("a slow list never overwrites an acknowledged change or removal", async () => {
    let complete!: (response: Response) => void;
    send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const pending = refreshMods();
    expect(sent()).toEqual({ method: "GET", path: "/api/mods" });
    send.mockResolvedValueOnce(Response.json(record));
    await changeMod({ action: "configure", id: record.id, enabled: true });
    expect(sent(1)).toMatchObject({
      method: "PATCH",
      path: "/api/mods/custom.room",
      body: '{"enabled":true}',
    });
    expect(activeResource("background")).toBe(record.resources[0].url);
    complete(Response.json({ mods: [{ ...record, enabled: false }] }));
    await pending;
    expect(activeResource("background")).toBe(record.resources[0].url);
    send.mockResolvedValueOnce(Response.json({ ok: true }));
    await changeMod({ action: "remove", id: record.id });
    expect(sent(2)).toEqual({
      method: "DELETE",
      path: "/api/mods/custom.room",
    });
    expect(activeResource("background")).toBeNull();
  });

  it.each([
    [400, "incompatible momo api", "incompatible"],
    [400, "invalid signature", "integrity"],
    [400, "download failed", "download"],
    [413, "", "size"],
    [400, "Mod upload exceeds size limit", "size"],
    [400, "Package exceeds size limit", "size"],
    [400, "Official release exceeds size limit", "size"],
    [500, "confidential details", "actionError"],
  ] as const)(
    "preserves the safe UI failure for %s %s",
    async (status, detail, expected) => {
      send.mockResolvedValueOnce(Response.json({ detail }, { status }));
      expect(
        await changeMod({ action: "installOfficial", id: "momo.qq" }),
      ).toBe(expected);
      expect(activeResource("background")).toBeNull();
    },
  );
});
