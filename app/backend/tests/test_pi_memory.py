"""Check the Pi store against the game's real SQLite migration, forget and import."""
import shutil
import subprocess
from pathlib import Path

import pytest

from app.core import db, state
from app.services import archive, checkpoint, memory


def write_run(run_id, audience):
    node = shutil.which("node")
    if not node:
        pytest.skip("The Node harness runtime is required")
    source = Path(__file__).resolve().parents[2] / "harness/src"
    subprocess.run(
        [node, "--input-type=module", "-", str(source), str(state.DATA_DIR / "momo.db"),
         run_id, audience, str(checkpoint.generation())],
        input="""
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const [root,file,runId,audience,generation] = process.argv.slice(2);
const {SqliteSessionStore} = await import(pathToFileURL(join(root,'storage.ts')));
const {SqliteSessionManager} = await import(pathToFileURL(join(root,'session-manager.ts')));
const store = new SqliteSessionStore(file,{runId,audience,generation:Number(generation)});
const manager = new SqliteSessionManager(store);
try {
  manager.appendMessage({role:'user',content:'Recall a fact'});
  manager.appendMessage({role:'assistant',content:[
    {type:'thinking',thinking:'private-provider-chain-NOT-DURABLE'},
    {type:'toolCall',name:'memory_search',id:'read',arguments:{query:'city'}}]});
  manager.appendMessage({role:'toolResult',toolCallId:'read',toolName:'memory_search',
    content:[{type:'text',text:audience==='owner'?'Lyra':'Cygnus'}]});
} finally {manager.close();}
""", check=True, text=True, capture_output=True, timeout=10,
    )


def test_forget_cancels_only_affected_pi_sessions_and_filters_existing_archive():
    mem = memory.add_memory("Once lived in Lyra")
    write_run("old", "owner")
    write_run("qq", "qq:other")
    before = archive.export_data()
    assert b"private-provider-chain-NOT-DURABLE" not in archive.validate(before)["momo.db"]

    memory.delete_memory(mem["id"])
    assert [r["run_id"] for r in db.query("SELECT DISTINCT run_id FROM pi_harness_entries")] == ["qq"]
    assert [(r["run_id"],r["revoked"]) for r in db.query(
        "SELECT run_id,revoked FROM pi_harness_sessions ORDER BY run_id"
    )] == [("old",1),("qq",0)]
    saved = archive.export_data()
    previous = checkpoint.generation()
    archive.import_data(saved)
    assert checkpoint.generation() > previous
    assert memory.list_memories() == []
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE run_id='old'")
    write_run("fresh", "owner")
    # restored preexisting canonical memory data is still owned by the game's
    # regular ACK/forget layer; a Pi working transcript cannot create a memory.
    assert memory.list_memories() == []
