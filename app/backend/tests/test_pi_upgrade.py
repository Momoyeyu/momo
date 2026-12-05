import sqlite3
from contextlib import closing

from app.core import db, state
from conftest import add_turn


def test_existing_game_is_snapshotted_once_before_pi_writes():
    add_turn('Before the migration', 'This reply was shown.')
    with db.tx() as conn:
        conn.execute("DELETE FROM meta WHERE key='pi_harness_cutover'")
    db.reset()
    live = db.conn()
    assert db.meta_get('pi_harness_cutover') == '1'
    copies = list((state.DATA_DIR/'migrations').glob('pre-pi-*.sqlite3'))
    assert len(copies) == 1
    with closing(sqlite3.connect(copies[0])) as old:
        assert old.execute("PRAGMA quick_check").fetchone()[0] == 'ok'
        assert old.execute("SELECT text FROM messages WHERE role='assistant'").fetchone()[0] == 'This reply was shown.'
        assert old.execute("SELECT 1 FROM meta WHERE key='pi_harness_cutover'").fetchone() is None
    assert live.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 2
    db.reset()
    assert db.meta_get('pi_harness_cutover') == '1'
    assert list((state.DATA_DIR/'migrations').glob('pre-pi-*.sqlite3')) == copies


def test_new_profile_creates_no_rollback_data():
    assert db.meta_get('pi_harness_cutover') == '1'
    assert not list((state.DATA_DIR/'migrations').glob('pre-pi-*.sqlite3'))
