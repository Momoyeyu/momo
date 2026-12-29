import { command, withQuery } from "../../../contracts/commands";
import type { ImageRef, StoredMessage } from "../lib/types";
import type { IMAccountLabel, IMConversation, IMPhoneApp, IMPhoneMessage, IMPhoneScope } from "../../../contracts/im";
import type { PhoneVersion } from "../../../contracts/phone";
import { apiJson } from "./http";
export interface PhoneMessage extends Omit<IMPhoneMessage,"status"> {
  displayParts?: StoredMessage["displayParts"];
  voices?: string[];
  images?: ImageRef[];
  status: string;
}
export interface PhoneDraft {
  runId: string;
  segmentId: string;
  text: string;
  phase: "typing" | "sending";
}
export interface PhoneActivity {
  eventId?: string;
  runId?: string;
  peerId?: string;
  source: string;
  toolSource?: string;
  accountId?: string;
}
// Legacy native tiles expose neither a bot account slot nor a grant revision.
export type PhoneTile = IMAccountLabel & Pick<IMPhoneApp,"id"|"name"|"provider"|"enabled"|"pending">
  & Partial<Pick<IMPhoneApp,"accountId"|"policyRevision"|"status">>;

export interface PhoneSnapshot extends PhoneVersion {
  apps: PhoneTile[];
  accountKey: string;
  policyRevision?: IMPhoneScope["policyRevision"];
  selfNickname?: string;
  conversationName?: string;
  pending: number;
  conversations: (Omit<IMConversation, "name"> & {
    name?: string;
    previewParts?: StoredMessage["displayParts"];
  })[];
  messages: PhoneMessage[];
  operations: {
    id: string;
    status: string;
    action: string;
    segmentId?: string;
    runId?: string;
  }[];
  hasMore: boolean;
  nextBefore: number | null;
  nextOutgoing?: string;
  activity: PhoneActivity | null;
  lastActivity?: PhoneActivity | null;
  draft?: PhoneDraft | null;
}
export function phoneSnapshot(
  peer?: string,
  before?: number,
  signal?: AbortSignal,
  app = "",
  beforeSend?: string,
  policyRevision?: number,
): Promise<PhoneSnapshot> {
  const params = new URLSearchParams({ app });
  if (peer) params.set("peer", peer);
  if (before !== undefined) params.set("before", String(before));
  if (beforeSend) params.set("beforeSend", beforeSend);
  if (policyRevision !== undefined) params.set("policyRevision", String(policyRevision));
  return apiJson(withQuery(command("phone.snapshot"), params), { signal });
}
