import { describe, expect, it, vi, beforeEach } from "vitest";
import { webRequest } from "../../../contracts/commands";
import { runtimeFetch } from "./runtime";
import {
  accountDraft,
  connectSocialAccount,
  endRetiredSocialWait,
  retiredSocialRecords,
  saveSocialAccount,
  saveSocialPreferences,
  uploadQQMedia,
  removeQQMedia,
  socialAccounts,
  saveQQOwner,
  qqNames,
  socialRecords,
  reconcileSocialRecord,
  resumeSocialAccount,
  qqMedia,
  type SocialAccount,
} from "./socialClient";
vi.mock("./runtime", () => ({ runtimeFetch: vi.fn() }));
const send = vi.mocked(runtimeFetch);
beforeEach(() => {
  send.mockReset().mockImplementation(async () => Response.json({}));
});
function sent(index = 0) {
  const [target, init] = send.mock.calls[index];
  if (typeof target === "string") throw Error("expected a named operation");
  expect(init?.method).toBeUndefined();
  return { ...init, ...webRequest(target) };
}
describe("social configuration boundary", () => {
  it("edits only managed QQ policy, without bridge fields or internal account identity", () => {
    const account = {
      enabled: true,
      accountId: "a",
      expectedSelfId: "123",
      endpoint: "ws://127.0.0.1:3001",
      permissions: {
        receive: true,
        reply: true,
        proactive: false,
        contacts: false,
        history: false,
      },
      allowlistEnabled: true,
      allowlist: [],
      ownerPeerId: "owner",
      hasCredential: true,
    } as unknown as SocialAccount;
    const draft = accountDraft(account);
    for (const key of [
      "ownerPeerId",
      "token",
      "endpoint",
      "transport",
      "accountId",
      "hasCredential",
    ])
      expect(draft).not.toHaveProperty(key);
    expect(draft.allowlistEnabled).toBe(true);
    expect(draft.allowlist).toEqual([]);
  });
  it("never tries to activate an existing connection through a policy edit", async () => {
    const snapshot = {
      enabled: true,
      expectedSelfId: "123",
      permissions: {},
      allowlist: [],
      allowlistEnabled: false,
    } as unknown as SocialAccount;
    await saveSocialAccount("qq", accountDraft(snapshot));
    expect(JSON.parse(String(sent().body))).not.toHaveProperty("enabled");
  });
  it("never sends obsolete bridge fields from a stale runtime draft", async () => {
    const staleDraft = {
      token: "obsolete-secret",
      enabled: false as const,
      accountId: "a",
      expectedSelfId: "123",
      endpoint: "ws://127.0.0.1:3001",
      transport: "external",
      permissions: {
        receive: false,
        reply: false,
        proactive: false,
        contacts: false,
        history: false,
      },
      allowlistEnabled: false,
      allowlist: [],
    };
    await saveSocialAccount("qq", staleDraft);
    expect(sent()).toMatchObject({
      method: "PUT",
      path: "/api/social/accounts/qq",
    });
    const body = JSON.parse(String(sent().body));
    expect(body).toEqual({
      enabled: false,
      expectedSelfId: "123",
      permissions: { proactive: false },
      allowlistEnabled: false,
      allowlist: [],
    });
  });
  it("rejects an incomplete accounts response so Settings can show its retry state", async () => {
    send.mockResolvedValueOnce(Response.json({}));
    await expect(socialAccounts()).rejects.toThrow(
      "Invalid social accounts response",
    );
  });
  it("connects the managed account without a transport choice", async () => {
    await connectSocialAccount("qq", true);
    await connectSocialAccount("qq", false);
    expect(sent()).toMatchObject({
      path: "/api/social/accounts/qq/connect",
      method: "POST",
      body: "{}",
    });
    expect(sent(1)).toMatchObject({
      path: "/api/social/accounts/qq/disconnect",
      method: "POST",
      body: "{}",
    });
  });
  it("can save displayed policy without enabling a first-time managed account before verified connect", async () => {
    await saveSocialAccount("qq", {
      enabled: undefined,
      permissions: {
        receive: false,
        reply: false,
        proactive: false,
        contacts: false,
        history: false,
      },
      allowlistEnabled: true,
      allowlist: [],
    });
    expect(sent()).toMatchObject({
      method: "PUT",
      path: "/api/social/accounts/qq",
    });
    const body = JSON.parse(String(sent().body));
    expect(body).not.toHaveProperty("enabled");
    expect(body.permissions).toEqual({ proactive: false });
    expect(body.allowlist).toEqual([]);
  });
  it("keeps full permission scopes in auto-save", async () => {
    const patch = {
      permissions: { groups: true, groupManagement: true },
      groupAllowlist: [{ peerId: "12345" }],
      proactivePolicy: { recipientIds: ["23456"], maxPerHour: 3 },
    };
    await saveSocialPreferences("qq", patch);
    expect(JSON.parse(String(sent().body))).toEqual(patch);
  });
  it("uploads an explicit File with multipart encoding and deletes only by opaque media ID", async () => {
    const file = new File(["synthetic"], "note.txt", { type: "text/plain" });
    await uploadQQMedia(file);
    const upload = sent();
    expect(upload).toMatchObject({
      method: "POST",
      path: "/api/social/accounts/qq/media",
    });
    expect(upload.body).toBeInstanceOf(FormData);
    expect((upload.body as FormData).get("file")).toBe(file);
    await removeQQMedia("opaque id%");
    expect(sent(1)).toMatchObject({
      method: "DELETE",
      path: "/api/social/accounts/qq/media/opaque%20id%25",
    });
    await removeQQMedia("opaque/id");
    expect(() => sent(2)).toThrow("Invalid operation argument");
  });
  it("reads unresolved retired operations separately from active account configuration", async () => {
    const records = [
      {
        commandId: "old-command",
        source: "wechat",
        accountId: null,
        peerId: null,
        status: "unknown",
        createdAt: "old-time",
        deliveryStatus: "unknown",
      },
    ];
    send.mockResolvedValueOnce(Response.json({ records }));
    await expect(retiredSocialRecords()).resolves.toEqual(records);
    expect(sent()).toMatchObject({
      path: "/api/social/accounts/retired/records",
      method: "GET",
    });
  });
  it("ends a retired wait with only the command and explicit stopped-executor confirmation", async () => {
    send.mockResolvedValueOnce(Response.json({ ok: true, records: [] }));
    await expect(endRetiredSocialWait("old-command")).resolves.toEqual([]);
    expect(sent()).toMatchObject({
      path: "/api/social/accounts/retired/end-wait",
      method: "POST",
      body: JSON.stringify({ commandId: "old-command", executorStopped: true }),
    });
  });
  it("binds owner changes to the selected account and current policy revision", async () => {
    const scope = {
      accountId: "fixture",
      expectedSelfId: "10001",
      policyRevision: 8,
    };
    await saveQQOwner({ ...scope, provider: "qq" } as SocialAccount, "20002");
    expect(sent()).toMatchObject({
      method: "PUT",
      path: "/api/social/accounts/qq/owner",
    });
    expect(JSON.parse(String(sent().body))).toEqual({
      ...scope,
      peerId: "20002",
    });
  });
  it("uses named lookups with the original identity, cancellation and reconciliation scope", async () => {
    const signal = new AbortController().signal;
    await qqNames("10001", ["20002", "group:30003"], signal);
    expect(sent()).toMatchObject({
      method: "POST",
      path: "/api/social/accounts/qq/names",
    });
    expect(sent().signal).toBe(signal);
    expect(JSON.parse(String(sent().body))).toEqual({
      selfId: "10001",
      peerIds: ["20002", "group:30003"],
    });
    send.mockResolvedValueOnce(Response.json({ records: [] }));
    await socialRecords("qq", signal);
    expect(sent(1)).toMatchObject({
      method: "GET",
      path: "/api/social/accounts/qq/records",
    });
    expect(sent(1).signal).toBe(signal);
    await reconcileSocialRecord("qq", "old", "closed_unknown");
    expect(sent(2)).toMatchObject({
      method: "POST",
      path: "/api/social/accounts/qq/reconcile",
      body: JSON.stringify({ commandId: "old", outcome: "closed_unknown" }),
    });
    await resumeSocialAccount("qq");
    expect(sent(3)).toMatchObject({
      method: "POST",
      path: "/api/social/accounts/qq/resume",
      body: "{}",
    });
    await qqMedia(signal);
    expect(sent(4)).toMatchObject({
      method: "GET",
      path: "/api/social/accounts/qq/media",
    });
    expect(sent(4).signal).toBe(signal);
  });
  it.each(["read", "end-wait"] as const)(
    "rejects malformed archived records from %s so existing records remain available",
    async (operation) => {
      send.mockResolvedValueOnce(Response.json({ records: null }));
      const result =
        operation === "read"
          ? retiredSocialRecords()
          : endRetiredSocialWait("old-command");
      await expect(result).rejects.toThrow(
        "Invalid retired operations response",
      );
    },
  );
});
