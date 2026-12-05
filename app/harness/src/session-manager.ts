import { randomUUID } from "node:crypto";
import { getCurrentSystemMessage } from "../vendor/pi/packages/ai/src/utils/transcript.ts";
import { buildSessionProjection } from "../vendor/pi/projection.ts";
import { buildContextEntries } from "./pi-session.ts";
import { SqliteSessionStore, type StoredEntry, type StoredHeader } from "./storage.ts";

// Offsets remain UTF-16 indices for existing callers. Each page ends at a full
// Unicode scalar, including when a one-character request encounters an emoji.
function textPage(text: string, offset: number, limit: number) {
  if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? "") && /[\uD800-\uDBFF]/.test(text[offset-1])) {
    throw new Error("Page offset splits a character");
  }
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]) && /[\uD800-\uDBFF]/.test(text[end-1])) {
    end += end === offset + 1 ? 1 : -1;
  }
  return {text:text.slice(offset,end), ...(end < text.length && {nextOffset:end})};
}

// SQLite implements Pi's persistence boundary. Entry selection (including old
// compactions and branch navigation) belongs to the pinned upstream projection.
export class SqliteSessionManager {
  readonly store: SqliteSessionStore;
  private readonly header: StoredHeader;
  private readonly entries: StoredEntry[];
  private readonly byId: Map<string, StoredEntry>;
  private leafId: string | null;

  constructor(store: SqliteSessionStore) {
    this.store = store;
    const loaded = store.load();
    this.header = loaded?.header ?? {type:"session",id:randomUUID(),cwd:".",timestamp:new Date().toISOString(),version:3};
    if (!loaded) store.initialize(this.header);
    this.entries = loaded?.entries ?? [];
    this.byId = new Map(this.entries.map(entry => [entry.id, entry]));
    this.leafId = loaded?.leafId ?? null;
  }

  getHeader() { return {...this.header}; }
  getSessionId() { return this.header.id; }
  getLeafId() { return this.leafId; }
  getEntries() { this.store.assertCurrent(); return structuredClone(this.entries); }
  getEntry(id: string) { this.store.assertCurrent(); return structuredClone(this.byId.get(id)); }

  getBranch(fromId?: string): StoredEntry[] {
    this.store.assertCurrent();
    const path: StoredEntry[] = [];
    let id = fromId ?? this.leafId;
    while (id !== null) {
      const entry = this.byId.get(id);
      if (!entry) throw new Error("Broken Pi session branch");
      path.push(entry);
      id = entry.parentId;
    }
    return structuredClone(path.reverse());
  }

  buildContextEntries(): StoredEntry[] {
    this.store.assertCurrent();
    return buildContextEntries(this.entries, this.leafId, this.byId);
  }

  buildSessionProjection() {
    this.store.assertCurrent();
    const projection = buildSessionProjection(this.entries, this.leafId, this.byId);
    const folded = projection.entries[0];
    const pinned = folded?.sourceEntry.type === "compaction" ? this.byId.get(folded.sourceEntry.userEntryId) : undefined;
    if (pinned?.message?.role === "user") {
      folded.messages = [...folded.messages, pinned.message];
      projection.messages = projection.entries.flatMap(entry => entry.messages);
    }
    return projection;
  }

  buildSessionContext() {
    const {messages, thinkingLevel, model} = this.buildSessionProjection();
    return {messages, thinkingLevel, model};
  }

  private append(type: string, fields: Record<string,unknown>) {
    const entry = {type, id:randomUUID(), parentId:this.leafId, timestamp:new Date().toISOString(), ...structuredClone(fields)};
    this.store.append(entry);
    this.entries.push(entry);
    this.byId.set(entry.id,entry);
    this.leafId = entry.id;
    return entry.id;
  }

  appendMessage(message: any) {
    if (message.role === "compactionSummary" || message.role === "branchSummary") throw new Error("Use a summary entry");
    return this.append("message", {message});
  }

  appendCompaction(summary: string, firstKeptEntryId: string, tokensBefore: number, details?: unknown, fromHook?: boolean, usage?: unknown) {
    const branch = this.getBranch();
    const cut = branch.findIndex(entry => entry.id === firstKeptEntryId);
    if (cut < 0) throw new Error("Unknown compact boundary");
    // A summary can stand in for completed tool steps, but the live instruction
    // and authorized media references must remain verbatim. Store only its ID.
    const user = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
    const userEntryId = user >= 0 && user < cut ? branch[user].id : undefined;
    const current = getCurrentSystemMessage(this.buildSessionContext().messages);
    const systemMessage = current && {...current, timestamp:Date.now()};
    return this.append("compaction", {summary, firstKeptEntryId, tokensBefore, details, fromHook, usage, ...(userEntryId && {userEntryId}), ...(systemMessage && {systemMessage})});
  }

  offloadResult(id: string) {
    const entry = this.getEntry(id);
    if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Unknown tool result");
    let note = "Large tool output retained in this run. Read a page with harness_result_read, entryId=" + id;
    if (entry.message.momoResultContext) {
      note = JSON.stringify({entryId:id, reader:"harness_result_read", ...entry.message.momoResultContext});
    }
    if (entry.message.toolName === "harness_result_read") {
      // Shorten a requested page in place. A reference to the page itself would
      // create an endless chain of handles instead of advancing the original.
      const args = this.getBranch(entry.parentId).reverse().flatMap(e => e.message?.role === "assistant"
        ? e.message.content.filter(p => p.type === "toolCall" && p.id === entry.message.toolCallId) : [])[0]?.arguments;
      const page = JSON.parse(entry.message.content[0].text);
      if (entry.message.isError || typeof args?.entryId !== "string" || typeof page?.text !== "string") {
        throw new Error("Invalid original result page");
      }
      const preview = textPage(page.text, 0, 64);
      const nextOffset = preview.nextOffset === undefined ? page.nextOffset : (args.offset ?? 0) + preview.nextOffset;
      const source = this.byId.get(args.entryId);
      note = JSON.stringify({entryId:args.entryId, ...source?.message?.momoResultContext, text:preview.text, nextOffset});
    }
    return this.append("context_edit", {targetId:id, replacement:{content:[{type:"text",text:note}]}});
  }

  readResult(id: string, offset = 0, limit = 2000) {
    const entry = this.getEntry(id);
    if (!entry || entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName === "harness_result_read" ||
        !this.getBranch().some(node => node.id === id)) throw new Error("Unknown tool result in this run");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4000) {
      throw new Error("Invalid tool result page");
    }
    const text = entry.message.content.map((part: any) => part.type === "text" ? part.text : "[Image content]").join("\n");
    return {...entry.message.momoResultContext, ...textPage(text, offset, limit)};
  }

  branch(id: string) {
    this.store.moveLeaf(this.leafId,id);
    this.leafId = id;
  }

  resetLeaf() {
    this.store.moveLeaf(this.leafId,null);
    this.leafId = null;
  }

  close() { this.store.close(); }
}
