import { randomUUID } from "node:crypto";
import { markWindowResult } from "./desktop-retention.ts";
import { getCurrentSystemMessage } from "../vendor/pi/packages/ai/src/utils/transcript.ts";
import { buildContextEntries, buildSessionProjection } from "../vendor/pi/projection.ts";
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

  private branchEntries(fromId?: string): StoredEntry[] {
    this.store.assertCurrent();
    const path: StoredEntry[] = [];
    let id = fromId ?? this.leafId;
    while (id !== null) {
      const entry = this.byId.get(id);
      if (!entry) throw new Error("Broken Pi session branch");
      path.push(entry);
      id = entry.parentId;
    }
    return path.reverse();
  }

  getBranch(fromId?: string) { return structuredClone(this.branchEntries(fromId)); }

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

  private append(type: string, records: Record<string, unknown>[]) {
    let parentId = this.leafId;
    const entries: StoredEntry[] = [];
    for (const fields of records) {
      const entry = {type, id:randomUUID(), parentId, timestamp:new Date().toISOString(), ...structuredClone(fields)};
      entries.push(entry);
      parentId = entry.id;
    }
    this.store.append(entries);
    for (const entry of entries) {
      this.entries.push(entry);
      this.byId.set(entry.id,entry);
    }
    this.leafId = parentId;
    return parentId;
  }

  appendMessage(message: any) {
    if (message.role === "assistant" && message.content.some(part => part.name === "harness_result_read")) {
      message = {...message, content:message.content.map(part =>
        part.type === "toolCall" && part.name === "harness_result_read" &&
        this.byId.get(part.arguments?.entryId)?.message?.momoRunLocal
          ? {...part, momoRunLocal:true} : part)};
    }
    // Propagate the source's retention boundary to excerpts. Only trust
    // the original call on the current branch, never a flag in page text.
    if (message.role === "toolResult" && message.toolName === "harness_result_read" &&
        this.originalPage({parentId:this.leafId, message})?.runLocal) {
      message = {...message, momoRunLocal:true};
    }
    return this.appendMessages([message]);
  }

  appendMessages(messages: any[]) {
    if (messages.some(({role}) => role === "compactionSummary" || role === "branchSummary"))
      throw new Error("Use a summary entry");
    return this.append("message", messages.map(message => ({message:markWindowResult(message)})));
  }

  appendCompaction(summary: string, firstKeptEntryId: string, tokensBefore: number, details?: unknown, fromHook?: boolean, usage?: unknown) {
    const branch = this.branchEntries();
    const cut = branch.findIndex(entry => entry.id === firstKeptEntryId);
    if (cut < 0) throw new Error("Unknown compact boundary");
    // A summary can stand in for completed tool steps, but the live instruction
    // and authorized media references must remain verbatim. Store only its ID.
    const user = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
    const userEntryId = user >= 0 && user < cut ? branch[user].id : undefined;
    const current = getCurrentSystemMessage(this.buildSessionContext().messages);
    const systemMessage = current && {...current, timestamp:Date.now()};
    return this.append("compaction", [{summary, firstKeptEntryId, tokensBefore, details, fromHook, usage, ...(userEntryId && {userEntryId}), ...(systemMessage && {systemMessage})}]);
  }

  private originalPage(entry: Pick<StoredEntry, "parentId" | "message">) {
    if (entry.message.toolName !== "harness_result_read" || entry.message.isError) return;
    // Pair the read with its own call on this branch. Neither external text
    // nor a page of a page supplies the original handle or receipt.
    const messages = this.branchEntries(entry.parentId).reverse();
    const call = messages.flatMap(row => row.message?.role === "assistant" ? row.message.content : [])
      .find(part => part.type === "toolCall" && part.name === "harness_result_read" && part.id === entry.message.toolCallId);
    const source = this.byId.get(call?.arguments?.entryId);
    if (source?.message?.role !== "toolResult" || source.message.toolName === "harness_result_read"
        || !messages.some(row => row.id === source.id)) return;
    let page;
    try { page = JSON.parse(entry.message.content[0].text); } catch { return; }
    if (typeof page?.text !== "string") return;
    return {
      entryId:source.id, context:source.message.momoResultContext, runLocal:source.message.momoRunLocal,
      offset:call.arguments.offset ?? 0, text:page.text, nextOffset:page.nextOffset,
    };
  }

  resultReference(entry: StoredEntry): string | undefined {
    if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Unknown tool result");
    if (entry.message.toolName === "harness_result_read") {
      const page = this.originalPage(entry);
      if (!page) return;
      return JSON.stringify({entryId:page.entryId, ...page.context, offset:page.offset});
    }
    if (entry.message.momoResultContext) {
      return JSON.stringify({entryId:entry.id, reader:"harness_result_read", ...entry.message.momoResultContext});
    }
    // The offered reader already documents this run-local handle.
    return "entryId=" + entry.id;
  }

  offloadResult(id: string) {
    return this.offloadResults([id]);
  }

  offloadResults(ids: string[]) {
    this.store.assertCurrent();
    return this.replaceResults(ids.map(id => {
      const entry = this.byId.get(id);
      if (!entry) throw new Error("Unknown tool result");
      const text = this.resultReference(entry);
      if (text === undefined) throw new Error("Unknown original result page");
      return {id, text};
    }));
  }

  private replaceResults(changes: {id: string; text: string}[]) {
    return this.append("context_edit", changes.map(({id, text}) => ({
      targetId: id, replacement: {content: [{type: "text", text}],
        ...(this.byId.get(id)?.message?.momoRunLocal && {momoRunLocal:true})},
    })));
  }

  fitResultPage(entry: StoredEntry, visibleText: string, availableBytes: number) {
    const page = this.originalPage(entry);
    if (!page?.text) return false;
    // Budget the tool's JSON string as it appears inside the outer request.
    // Search whole Unicode scalars while keeping the existing UTF-16 offsets.
    const ends: number[] = [];
    let units = 0;
    for (const character of page.text) {
      units += character.length;
      ends.push(units);
    }
    const excerpt = (index: number) => {
      const end = ends[index];
      const nextOffset = end < page.text.length ? page.offset + end : page.nextOffset;
      return JSON.stringify({entryId:page.entryId, ...page.context, text:page.text.slice(0,end), nextOffset});
    };
    const wireBytes = (value: string) => Buffer.byteLength(JSON.stringify(value));
    let low = 0, high = ends.length-1;
    while (low < high) {
      const mid = Math.ceil((low + high)/2);
      if (wireBytes(excerpt(mid)) <= availableBytes) low = mid;
      else high = mid-1;
    }
    const text = excerpt(low);
    if (wireBytes(text) >= wireBytes(visibleText)) return false;
    this.replaceResults([{id: entry.id, text}]);
    return true;
  }

  readResult(id: string, offset = 0, limit = 2000) {
    const entry = this.branchEntries().find(node => node.id === id);
    if (!entry || entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName === "harness_result_read")
      throw new Error("Unknown tool result in this run");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4000) {
      throw new Error("Invalid tool result page");
    }
    const text = entry.message.content.map((part: any) => part.type === "text" ? part.text : "[Image content]").join("\n");
    // Only export this page and a detached copy of its trusted provenance.
    return {...structuredClone(entry.message.momoResultContext), ...textPage(text, offset, limit)};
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
