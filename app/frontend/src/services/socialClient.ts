import { command } from "../../../contracts/commands";
import { apiJson, jsonBody } from "./http";
import {
  createSocialPreferenceWriter,
  permissionPatch,
  type SocialPreferencePatch,
} from "./socialPreferences";

export type SocialProvider = "qq";
export type SocialPermissions = Record<
  "receive" | "reply" | "proactive" | "contacts" | "history",
  boolean
> &
  Partial<
    Record<
      | "media"
      | "friendRequests"
      | "groups"
      | "groupManagement"
      | "groupProactiveReply",
      boolean
    >
  >;
export interface SocialProactivePolicy {
  recipientIds: string[];
  maxPerHour: number;
  minIntervalSeconds: number;
  quietStart: number;
  quietEnd: number;
}
export const DEFAULT_PROACTIVE_POLICY: SocialProactivePolicy = {
  recipientIds: [],
  maxPerHour: 6,
  minIntervalSeconds: 60,
  quietStart: 22,
  quietEnd: 8,
};
export interface SocialPeer {
  peerId: string;
  label?: string;
}
export interface SocialAccount {
  provider: SocialProvider;
  id: string;
  enabled: boolean;
  accountId: string;
  expectedSelfId: string;
  selfNickname?: string;
  permissions: SocialPermissions;
  ownerOnly?: boolean;
  allowlistEnabled: boolean;
  allowlist: SocialPeer[];
  ownerPeerId?: string | null;
  proactivePolicy?: SocialProactivePolicy;
  groupAllowlist?: SocialPeer[];
  status: string;
  actualSelfId?: string;
  policyRevision: number;
  error?: string;
  transport: "managed";
  capabilities: Partial<
    Record<keyof SocialPermissions | "ownerBinding", boolean>
  >;
}
export interface SocialDraft {
  enabled?: false;
  expectedSelfId: string;
  permissions: SocialPermissions;
  ownerOnly?: boolean;
  allowlistEnabled: boolean;
  allowlist: SocialPeer[];
  proactivePolicy?: SocialProactivePolicy;
  groupAllowlist?: SocialPeer[];
}
export interface SocialRecord {
  commandId: string;
  status: string;
  peerId?: string;
  createdAt?: string;
  error?: string;
  action?: string;
  peerName?: string;
  executorQuiescent?: boolean;
  evidence?: string | Record<string, unknown>;
}
export interface RetiredSocialRecord {
  commandId: string;
  source: "wechat";
  accountId: string | null;
  peerId: string | null;
  status: "unknown";
  createdAt: string;
  deliveryStatus: "unknown";
}
export const SOCIAL_PROVIDERS: readonly SocialProvider[] = ["qq"];
export function accountDraft(account: SocialAccount): SocialDraft {
  // Owner identity is saved separately from permission edits.
  return {
    expectedSelfId: account.expectedSelfId,
    permissions: { ...account.permissions },
    ownerOnly: account.ownerOnly,
    allowlistEnabled: account.allowlistEnabled,
    allowlist: account.allowlist.map((peer) => ({ ...peer })),
    proactivePolicy: account.proactivePolicy
      ? {
          ...account.proactivePolicy,
          recipientIds: [...account.proactivePolicy.recipientIds],
        }
      : undefined,
    groupAllowlist: account.groupAllowlist?.map((peer) => ({ ...peer })),
  };
}
export async function socialAccounts(
  signal?: AbortSignal,
): Promise<{ accounts: SocialAccount[]; providers: unknown[] }> {
  const response = await apiJson<{
    accounts: SocialAccount[];
    providers: unknown[];
  }>(command("social.accounts"), { signal });
  if (!Array.isArray(response?.accounts) || !Array.isArray(response.providers))
    throw new Error("Invalid social accounts response");
  return response;
}
export function saveSocialAccount(
  provider: SocialProvider,
  draft: Partial<SocialDraft>,
): Promise<SocialAccount> {
  const {
    enabled,
    expectedSelfId,
    permissions,
    ownerOnly,
    allowlistEnabled,
    allowlist,
    proactivePolicy,
    groupAllowlist,
  } = draft;
  // Only a successful verified connection can enable an account.
  const body = {
    enabled: enabled === false ? false : undefined,
    expectedSelfId,
    permissions: permissionPatch(permissions),
    ownerOnly,
    allowlistEnabled,
    allowlist,
    proactivePolicy,
    groupAllowlist,
  };
  return apiJson(command("social.configure", provider), jsonBody(body));
}
export function saveSocialPreferences(
  provider: SocialProvider,
  patch: SocialPreferencePatch,
): Promise<SocialAccount> {
  const {
    permissions,
    ownerOnly,
    allowlistEnabled,
    allowlist,
    proactivePolicy,
    groupAllowlist,
  } = patch;
  return apiJson(
    command("social.configure", provider),
    jsonBody({
      permissions: permissionPatch(permissions),
      ownerOnly,
      allowlistEnabled,
      allowlist,
      proactivePolicy,
      groupAllowlist,
    }),
  );
}
// Each provider has one write order even when a modal or settings page unmounts.
const preferenceWriters = new Map<
  SocialProvider,
  ReturnType<typeof createSocialPreferenceWriter<SocialAccount>>
>();
export function socialPreferenceWriter(provider: SocialProvider) {
  let writer = preferenceWriters.get(provider);
  if (!writer) {
    writer = createSocialPreferenceWriter({
      save: (patch) => saveSocialPreferences(provider, patch),
      read: async () => {
        const next = (await socialAccounts()).accounts.find(
          (account) => account.provider === provider,
        );
        if (!next) throw new Error("Missing account");
        return next;
      },
    });
    preferenceWriters.set(provider, writer);
  }
  return writer;
}
export function connectSocialAccount(
  provider: SocialProvider,
  connect: boolean,
): Promise<SocialAccount> {
  return apiJson(
    command(connect ? "social.connect" : "social.disconnect", provider),
    jsonBody({}),
  );
}
export function resumeSocialAccount(
  provider: SocialProvider,
): Promise<SocialAccount> {
  return apiJson(command("social.resume", provider), jsonBody({}));
}
export async function socialRecords(
  provider: SocialProvider,
  signal?: AbortSignal,
): Promise<SocialRecord[]> {
  const result = await apiJson<{ records: SocialRecord[] }>(
    command("social.records", provider),
    { signal },
  );
  return result.records;
}
export function reconcileSocialRecord(
  provider: SocialProvider,
  commandId: string,
  outcome: "completed" | "failed" | "closed_unknown",
): Promise<unknown> {
  return apiJson(
    command("social.reconcile", provider),
    jsonBody({ commandId, outcome }),
  );
}
export function saveQQOwner(
  account: SocialAccount,
  peerId: string | null,
): Promise<SocialAccount> {
  const { accountId, expectedSelfId, policyRevision } = account;
  return apiJson(
    command("social.owner", "qq"),
    jsonBody({ peerId, accountId, expectedSelfId, policyRevision }),
  );
}
export async function retiredSocialRecords(
  signal?: AbortSignal,
): Promise<RetiredSocialRecord[]> {
  const result = await apiJson<{ records: RetiredSocialRecord[] }>(
    command("social.retired"),
    { signal },
  );
  if (!Array.isArray(result?.records))
    throw new Error("Invalid retired operations response");
  return result.records;
}
export async function endRetiredSocialWait(
  commandId: string,
): Promise<RetiredSocialRecord[]> {
  const result = await apiJson<{ records: RetiredSocialRecord[] }>(
    command("social.endWait"),
    jsonBody({ commandId, executorStopped: true }),
  );
  if (!Array.isArray(result?.records))
    throw new Error("Invalid retired operations response");
  return result.records;
}

export interface QQMedia {
  mediaId: string;
  name: string;
  mime: string;
  size: number;
}
export function qqMedia(signal?: AbortSignal): Promise<{ items: QQMedia[] }> {
  return apiJson(command("qq.media"), { signal });
}
export function uploadQQMedia(
  file: File,
  signal?: AbortSignal,
): Promise<QQMedia> {
  const body = new FormData();
  body.append("file", file);
  return apiJson(command("qq.addMedia"), { body, signal });
}
export function removeQQMedia(
  mediaId: string,
  signal?: AbortSignal,
): Promise<unknown> {
  return apiJson(command("qq.removeMedia", mediaId), { signal });
}

interface QQNames {
  selfId: string;
  selfNickname?: string;
  conversations: Array<{
    peerId: string;
    nickname?: string;
    remark?: string;
    groupName?: string;
  }>;
}
export function qqNames(
  selfId: string,
  peerIds: string[],
  signal: AbortSignal,
  ownerPreview = false,
): Promise<QQNames> {
  return apiJson(command("social.names", "qq"), {
    ...jsonBody({ selfId, peerIds, ...(ownerPreview && {ownerPreview:true}) }),
    signal,
  });
}
