import { DatabaseSync, type StatementSync } from "node:sqlite";
import { statSync } from "node:fs";
import { durableWindowEntry } from "./desktop-retention.ts";

export interface SessionScope {
  runId: string;
  generation: number;
  audience: string;
  accountId?: string;
  peerId?: string;
  configId?: string;
}
export interface StoredEntry {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: string;
  [field: string]: any;
}
export interface StoredHeader {
  type: "session";
  id: string;
  version: number;
  cwd: string;
  timestamp: string;
}

// Provider replay fields are useful only inside the current request. The original
// in-memory object remains intact; SQLite and background summarization share
// the same restricted representation. User-supplied dialogue text is preserved.
const privateFields = new Set(["thinking","reasoning","reasoningcontent","reasoningdetails","encryptedcontent",
  "thinkingsignature","textsignature","thoughtsignature","signature","providermetadata","responsemetadata",
  "apikey","apisecret","authorization","accesstoken","refreshtoken","password","cookie","setcookie",
  "database64","thumbbase64","headers","details"]);
const isThinking = (part:any) => ["thinking", "redacted_thinking", "reasoning", "reasoning_text"].includes(part?.type);

export function durableValue(value: any, embedded = true): any {
  if (typeof value === "string") {
    if (/^data:[^,]*;base64,/i.test(value)) return "[inline media omitted]";
    if (embedded && /^\s*[[{]/.test(value) && /api.?key|signature|(?:base64)|password|authorization|cookie|access.?token|thinking|reasoning/i.test(value)) {
      try { return JSON.stringify(durableValue(JSON.parse(value),false)); } catch { /* ordinary text */ }
    }
    return value;
  }
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.filter(part=>!isThinking(part)).map(part=>durableValue(part,embedded));
  if (embedded && (value.type === "toolCall" || value.role === "toolResult")) {
    const window = durableWindowEntry(value);
    if (window) return window;
  }
  if (embedded && value.momoRunLocal === true && value.type === "toolCall") {
    // Keep the call/result pair, never its temporary addresses.
    return {type:value.type, id:value.id, name:value.name, arguments:{}};
  }
  if (embedded && value.momoRunLocal === true && "content" in value) {
    // Only the live branch may page a scoped read. Neither SQLite nor
    // background summaries may retain a quote, a transcript or a page edit.
    const {momoRunLocal, content, ...rest} = value;
    const note = "[Content available only in the original turn]";
    return {...durableValue(rest), content:typeof content === "string" ? note : [{type:"text", text:note}]};
  }
  if (value.type === "image" || value.type === "image_url" || value.type === "input_audio" || ArrayBuffer.isView(value)) {
    const ref = value.image_url?.url;
    return {type:"text",text:typeof ref === "string" && /^momo-image:[a-z0-9_-]{1,128}$/i.test(ref)
      ? "[Image reference: " + ref.slice(11) + "]" : "[Inline media omitted from journal]"};
  }
  return Object.fromEntries(Object.entries(value).filter(([k]) => !privateFields.has(k.toLowerCase().replace(/[-_]/g,"")))
    .map(([key, child]) => [key, durableValue(child,embedded)]));
}

const schema = `
CREATE TABLE IF NOT EXISTS pi_harness_sessions (
  run_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  audience TEXT NOT NULL,
  account_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  header TEXT NOT NULL,
  leaf_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  branch_revision INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pi_harness_entries (
  ordinal INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES pi_harness_sessions(run_id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  parent_id TEXT,
  body TEXT NOT NULL,
  UNIQUE(run_id,entry_id),
  FOREIGN KEY(run_id,parent_id) REFERENCES pi_harness_entries(run_id,entry_id)
);
CREATE INDEX IF NOT EXISTS pi_harness_entries_order ON pi_harness_entries(run_id, ordinal);
CREATE INDEX IF NOT EXISTS pi_harness_audience ON pi_harness_sessions(audience);
`;

export class SqliteSessionStore {
  readonly scope: Readonly<SessionScope>;
  private readonly db: DatabaseSync;
  private readonly filename: string;
  private readonly inode?: bigint;
  private readonly live: boolean;
  private readonly statements = new Map<string, StatementSync>();
  private revision = 0;
  private treeVersion = 0;
  private closed = false;

  constructor(filename: string, scope: SessionScope) {
    if (!scope.runId || !scope.audience || !Number.isSafeInteger(scope.generation) || scope.generation < 0) {
      throw new Error("Invalid Pi session identity");
    }
    this.filename = filename;
    this.scope = Object.freeze({...scope});
    this.db = new DatabaseSync(filename);
    try {
      if (filename !== ":memory:") this.inode = statSync(filename, {bigint:true}).ino;
      this.db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
      if (filename !== ":memory:" && this.query("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
        this.db.exec("PRAGMA journal_mode=WAL");
      }
      // The index is the last statement of the atomic migration. Ordinary
      // session opens should never take a schema-writing lock.
      if (!this.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='pi_harness_audience'").get()) {
        this.db.exec("BEGIN IMMEDIATE;" + schema + "COMMIT;");
      }
      this.live = Boolean(this.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get());
      this.checkGeneration();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private query(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql,statement);
    }
    return statement;
  }

  private checkGeneration() {
    if (this.closed || (this.inode !== undefined && this.inode !== statSync(this.filename, {bigint:true}).ino)) {
      throw new Error("Pi session storage was replaced or closed");
    }
    if (this.live && this.query("SELECT generation FROM sessions WHERE id='live'").get()?.generation !== this.scope.generation) {
      throw new Error("Pi session generation changed");
    }
  }

  private row() {
    this.checkGeneration();
    const row = this.query("SELECT * FROM pi_harness_sessions WHERE run_id=?").get(this.scope.runId);
    if (row && (row.revoked || row.generation !== this.scope.generation || row.audience !== this.scope.audience ||
        row.account_id !== (this.scope.accountId ?? "") || row.peer_id !== (this.scope.peerId ?? "") ||
        row.config_id !== (this.scope.configId ?? ""))) throw new Error("Pi session scope changed");
    return row;
  }

  assertCurrent() {
    const row = this.row();
    if (!row || row.revision !== this.revision) throw new Error("Pi session changed concurrently");
  }

  private transaction<T>(write: boolean, operation: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  load(): {header: StoredHeader, entries: StoredEntry[], leafId: string | null} | null {
    return this.transaction(false, () => {
      const row = this.row();
      if (!row) return null;
      const entries = this.query("SELECT body FROM pi_harness_entries WHERE run_id=? ORDER BY ordinal").all(this.scope.runId);
      this.revision = Number(row.revision);
      this.treeVersion = Number(row.branch_revision);
      return {header:JSON.parse(String(row.header)), entries:entries.map(entry => JSON.parse(String(entry.body))), leafId:row.leaf_id as string | null};
    });
  }

  initialize(header: StoredHeader) {
    this.transaction(true, () => {
      if (this.row()) throw new Error("Pi session was already initialized");
      const {runId,generation,audience,accountId,peerId,configId} = this.scope;
      this.query(`INSERT INTO pi_harness_sessions
        (run_id,generation,audience,account_id,peer_id,config_id,header) VALUES(?,?,?,?,?,?,?)`)
        .run(runId, generation, audience, accountId ?? "", peerId ?? "", configId ?? "", JSON.stringify(header));
    });
  }

  append(value: StoredEntry | StoredEntry[]) {
    const entries = Array.isArray(value) ? value : [value];
    if (!entries.length) return;
    this.transaction(true, () => {
      this.assertCurrent();
      const {runId} = this.scope;
      const insert = this.query("INSERT INTO pi_harness_entries(run_id,entry_id,parent_id,body) VALUES(?,?,?,?)");
      let parentId = entries[0].parentId;
      for (const entry of entries) {
        if (entry.parentId !== parentId) throw new Error("Pi session parent changed");
        insert.run(runId, entry.id, parentId, JSON.stringify(durableValue(entry)));
        parentId = entry.id;
      }
      const changes = this.query("UPDATE pi_harness_sessions SET leaf_id=?,revision=revision+? WHERE run_id=? AND leaf_id IS ?")
        .run(parentId, entries.length, runId, entries[0].parentId).changes;
      if (!changes) throw new Error("Pi session parent changed");
    });
    this.revision += entries.length;
  }

  moveLeaf(previous: string | null, next: string | null) {
    this.transaction(true, () => {
      this.assertCurrent();
      if (next !== null && !this.query("SELECT 1 FROM pi_harness_entries WHERE run_id=? AND entry_id=?").get(this.scope.runId,next)) {
        throw new Error("Unknown Pi session entry");
      }
      const changes = this.query(`UPDATE pi_harness_sessions SET leaf_id=?,revision=revision+1,branch_revision=branch_revision+1
        WHERE run_id=? AND leaf_id IS ?`).run(next, this.scope.runId, previous).changes;
      if (!changes) throw new Error("Pi session leaf changed");
    });
    this.revision++;
    this.treeVersion++;
  }

  get branchRevision() { return this.treeVersion; }

  close() {
    if (!this.closed) this.db.close();
    this.statements.clear();
    this.closed = true;
  }
}
