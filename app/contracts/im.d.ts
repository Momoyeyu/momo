/** Desktop IM v1. The provider id addresses /social/accounts/:provider.
 * accountId is an opaque, locally assigned slot. appId is a platform identifier.
 * Policy writes are compare-and-swap operations. Never copy a write request into state. */
export type IMStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "paused"
  | "identity_mismatch"
  | "attention_required";
export type IMCode =
  | "CONFIG"
  | "AUTH_FAILED"
  | "IDENTITY_MISMATCH"
  | "PERMISSION_DENIED"
  | "CONNECTION_FAILED"
  | "RATE_LIMITED"
  | "UNSUPPORTED"
  | "NOT_SENT"
  | "CANCELLED"
  | "OUTCOME_UNKNOWN"
  | "INBOX_CAPACITY"
  | "ACK_TIMEOUT"
  | "STALE_CONFIG";

export interface IMProvider {
  version: 1;
  id: string;
  name: string;
  modId: string;
  pluginId: string;
  kind: "bot";
  auth: "appSecret" | "none";
  fields: ("appId" | "tenantId" | "selfId" | "ownerPeerId")[];
  capabilities: Record<string, boolean>;
}
export interface IMSelection {
  accountId: string;
  policyRevision: number;
}
export interface IMGroup {
  peerId: string;
  label?: string;
  /** Explicit grant per group. Membership never enables a direct message. */
  memberIds: string[];
}
/** One-based stable provider slot, independent of which accounts are online. */
export interface IMAccountLabel {
  slotNumber?: number;
  /** Masked registration hint only. Never a raw platform or local id. */
  accountLabel?: string;
}
export interface IMAccount extends IMSelection, IMAccountLabel {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  hasCredential: boolean;
  status: IMStatus;
  code?: IMCode;
  appIdHint?: string;
  tenantIdHint?: string;
  selfIdHint?: string;
  ownerPeerIdHint?: string;
  permissions: { receive: boolean; reply: boolean; groups: boolean };
  groupAllowlist: IMGroup[];
}
/** POST social.credentials. First registration omits accountId and sends revision 0.
 * A successful credential check binds the bot but cannot grant messaging. */
export type IMCredentials =
  | {
      accountId?: string;
      policyRevision: number;
      /** Supply only fields declared in IMProvider.fields. appSecret requires both IDs. */
      appId?: string;
      appSecret?: string;
      tenantId?: string;
      selfId?: string;
    }
  | (IMSelection & { clear: true });
export type IMRegistration = Exclude<IMCredentials, { clear: true }>;
/** PUT social.configure. Omitted fields stay unchanged. null removes the owner grant. */
export interface IMConfigure extends IMSelection {
  ownerPeerId?: string | null;
  permissions?: { groups: boolean };
  groupAllowlist?: IMGroup[];
}

export type IMDeliveryStatus =
  | "pending"
  | "accepted"
  | "failed"
  | "unknown"
  | "cancelled"
  | "unsupported"
  | "closed_unknown";
export interface IMRecord {
  commandId: string;
  accountId: string;
  status: IMDeliveryStatus;
  action: "reply";
  at: string;
  code?: IMCode;
  executorQuiescent: boolean;
}
export interface IMReconcile extends IMSelection {
  commandId: string;
  outcome: "closed_unknown";
}

/** Private host port. These fields must never be accepted from the player webview. */
export interface IMBinding extends IMSelection {
  source: string;
  pluginId: string;
  appId: string;
  tenantId: string;
  selfId: string;
  channelId: string;
}
export interface IMRoute extends IMBinding {
  senderId: string;
  conversationKind: "private" | "group";
  peerId: string;
  threadId?: string;
  externalMessageId: string;
  directMention: boolean;
}
export interface IMIncoming extends IMRoute {
  senderType: "user" | "bot";
  senderName?: string;
  peerName?: string;
  replyMessageId?: string;
  contentType: string;
  text: string;
}
export interface IMReply {
  route: IMRoute;
  deliveryId: string;
  text: string;
}
export type IMReceipt =
  | { status: "accepted"; externalMessageId: string }
  | {
      status: "failed" | "unknown" | "unsupported" | "cancelled";
      code: IMCode;
    };
/** Merge pages only while app, accountKey, policyRevision and conversation all match. */
export interface IMPhoneScope {
  accountKey: string;
  policyRevision: number;
}
export interface IMPhoneApp extends IMSelection, IMAccountLabel {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  status: IMStatus;
  pending: number;
}
export interface IMConversation {
  id: string;
  name: string;
  kind: "private" | "group";
  topic?: string;
  preview: string;
  /** Only for unsupported non-text content. A bracketed string in preview remains literal. */
  previewContentType?: string;
  pending: number;
}
export interface IMPhoneMessage {
  id: string;
  text: string;
  direction: "in" | "out";
  speaker: string;
  speakerName?: string;
  status: IMDeliveryStatus | "received" | "interrupted";
  code?: IMCode;
  contentType?: string;
  at: string;
}
