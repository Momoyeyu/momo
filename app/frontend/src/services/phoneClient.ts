import { command, withQuery } from "../../../contracts/commands";
import type { ImageRef, StoredMessage } from "../lib/types";
import type { PhoneVersion } from "../../../contracts/phone";
import { apiJson } from "./http";
export interface PhoneMessage {
  id: string;
  displayParts?: StoredMessage["displayParts"];
  text: string;
  voices?: string[];
  images?: ImageRef[];
  direction: "in" | "out";
  speaker: string;
  speakerName?: string;
  status: string;
  at: string;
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
export interface PhoneSnapshot extends PhoneVersion {
  apps: {
    id: string;
    provider: string;
    name: string;
    enabled: boolean;
    pending: number;
  }[];
  accountKey: string;
  selfNickname?: string;
  conversationName?: string;
  pending: number;
  conversations: {
    id: string;
    name?: string;
    kind: "private" | "group";
    pending: number;
    preview: string;
    previewParts?: StoredMessage["displayParts"];
  }[];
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
  app = "momo-qq",
  beforeSend?: string,
): Promise<PhoneSnapshot> {
  const params = new URLSearchParams({ app });
  if (peer) params.set("peer", peer);
  if (before !== undefined) params.set("before", String(before));
  if (beforeSend) params.set("beforeSend", beforeSend);
  return apiJson(withQuery(command("phone.snapshot"), params), { signal });
}
