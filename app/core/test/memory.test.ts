import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryLibrary } from "../memory/index.ts";

test("native memory snapshots track committed writers, isolate contacts and release the old profile on restore", (t) => {
  const root = mkdtempSync(join(tmpdir(), "momo-memory-"));
  const file = join(root, "momo.db");
  const memory = new MemoryLibrary(root);
  const open = () => {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE visible_memories (ordinal INTEGER PRIMARY KEY,id TEXT,content TEXT,created_at TEXT,pinned INTEGER,audience TEXT);
      INSERT INTO visible_memories VALUES (10,'b','second','now',1,'owner'),(2,'a','first','then',0,'owner'),(3,'x','private','never',1,'other');`);
    return db;
  };
  let db = open();
  const view = () =>
    JSON.parse(new TextDecoder().decode(memory.ownerView()!.body));
  t.after(() => {
    memory.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(view(), [
    { id: "a", content: "first", createdAt: "then", pinned: false },
    { id: "b", content: "second", createdAt: "now", pinned: true },
  ]);
  const original = memory.ownerView()!.body;
  db.exec("BEGIN IMMEDIATE; DELETE FROM visible_memories WHERE ordinal=2");
  assert.equal(memory.ownerView()!.body, original);
  db.exec("COMMIT");
  assert.equal(view().length, 1);
  memory.suspend();
  db.close();
  renameSync(file, join(root, "old.sqlite"));
  db = open();
  assert.equal(memory.ownerView()?.status, 409);
  memory.resume();
  assert.equal(view().length, 2);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(20) UNION ALL SELECT i+1 FROM n WHERE i<2090)
           INSERT INTO visible_memories SELECT i,'m'||i,'a','now',0,'owner' FROM n`);
  assert.equal(memory.ownerView(), undefined);
  assert.equal(memory.ownerView(), undefined);
  db.exec("DELETE FROM visible_memories WHERE ordinal>=20");
  assert.equal(view().length, 2);
});
