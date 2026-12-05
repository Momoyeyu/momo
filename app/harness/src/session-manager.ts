import { randomUUID } from "node:crypto";
import { getCurrentSystemMessage } from "../vendor/pi/packages/ai/src/utils/transcript.ts";
import { buildSessionProjection } from "../vendor/pi/projection.ts";
import { buildContextEntries, buildSessionContext } from "./pi-session.ts";
import { SqliteSessionStore, type StoredEntry, type StoredHeader } from "./storage.ts";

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
    return buildSessionProjection(this.entries, this.leafId, this.byId);
  }

  buildSessionContext() {
    this.store.assertCurrent();
    return buildSessionContext(this.entries, this.leafId, this.byId);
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
    if (!this.getBranch().some(entry => entry.id === firstKeptEntryId)) throw new Error("Unknown compact boundary");
    const current = getCurrentSystemMessage(this.buildSessionContext().messages);
    const systemMessage = current && {...current, timestamp:Date.now()};
    return this.append("compaction", {summary, firstKeptEntryId, tokensBefore, details, fromHook, usage, ...(systemMessage && {systemMessage})});
  }

  offloadResult(id: string) {
    const entry = this.getEntry(id);
    if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Unknown tool result");
    const note = "Large tool output retained in this run. Read a page with harness_result_read, entryId=" + id;
    return this.append("context_edit", {targetId:id, replacement:{content:[{type:"text",text:note}]}});
  }

  readResult(id: string, offset = 0, limit = 2000) {
    const entry = this.getEntry(id);
    if (!entry || entry.type !== "message" || entry.message.role !== "toolResult" ||
        !this.getBranch().some(node => node.id === id)) throw new Error("Unknown tool result in this run");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4000) {
      throw new Error("Invalid tool result page");
    }
    const text = entry.message.content.map((part: any) => part.type === "text" ? part.text : "[Image content]").join("\n");
    return {text:text.slice(offset, offset+limit), ...(offset+limit < text.length && {nextOffset:offset+limit})};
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
