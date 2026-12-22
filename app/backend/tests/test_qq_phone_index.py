"""Bound the work of browsing a long-lived account, including unanswered groups."""
import json
import sqlite3

import pytest

from app.core import db
from app.services import delivery_ledger, phone_history, qq_history_index


def insert_reply(c, run_id, seq, visible=1):
    c.execute("""INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible)
                 VALUES('live',?,'assistant',?,?,?,'qq',?)""",
              (seq, "reply-" + str(seq), "message-" + str(seq), run_id, visible))


def insert_incoming(c, run_id, peer, identity="me"):
    c.execute("""INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id)
                 VALUES(?,'qq','account',?,'incoming','completed',?,'t',?,?)""",
              (run_id, run_id, run_id, peer, identity))


def latest():
    return phone_history._latest_replies("account", "me", phone_history._recent("account", "me"))


def test_visible_reply_tracks_late_receipt_retraction_rebind_and_rollback():
    delivery_ledger.ensure_schema()
    with db.tx() as c:
        insert_incoming(c, "r1", "friend")
        insert_reply(c, "r1", 1)
        insert_reply(c, "r2", 2, 0)
        insert_incoming(c, "r2", "friend")
        insert_incoming(c, "r3", "friend", "other")
        insert_reply(c, "r3", 3)
    assert latest() == {"friend": "r1"}
    with db.tx() as c:
        c.execute("UPDATE messages SET visible=1 WHERE seq=2")
    assert latest() == {"friend": "r2"}
    with pytest.raises(ValueError), db.tx() as c:
        c.execute("DELETE FROM messages WHERE seq=2")
        assert latest() == {"friend": "r1"}
        raise ValueError("roll back the projection together with its source")
    assert latest() == {"friend": "r2"}
    with db.tx() as c:
        c.execute("UPDATE messages SET visible=0 WHERE seq=2")
        insert_reply(c, "new", 4)
        c.execute("UPDATE inbox SET run_id='new' WHERE run_id='r2'")
    assert latest() == {"friend": "new"}
    with db.tx() as c:
        c.execute("UPDATE inbox SET run_id='not-sent' WHERE run_id='new'")
        assert latest() == {"friend": "r1"}
        c.execute("UPDATE messages SET role='user' WHERE seq=1")
    assert latest() == {}


def test_pre_index_history_backfills_once_and_can_be_reopened():
    c = sqlite3.connect(':memory:')
    c.row_factory = sqlite3.Row
    try:
        c.execute("CREATE TABLE messages(run_id TEXT, seq INTEGER, role TEXT, visible INTEGER)")
        c.execute("CREATE TABLE inbox(seq INTEGER PRIMARY KEY,account_id TEXT,self_id TEXT,peer_id TEXT,run_id TEXT,source TEXT)")
        c.execute("ALTER TABLE inbox ADD COLUMN sender_id TEXT DEFAULT ''")
        c.execute("ALTER TABLE inbox ADD COLUMN qq_metadata TEXT DEFAULT '{}'")
        c.execute("CREATE TABLE outbox(payload TEXT,at TEXT,status TEXT)")
        c.executemany("INSERT INTO inbox(seq,account_id,self_id,peer_id,run_id,source) VALUES(1+?,'a','me','friend',?,'qq')", [(0,"old"),(1,"empty")])
        c.executemany("INSERT INTO messages VALUES('old',?,'assistant',?)", [(1,1),(2,1),(3,0)])
        c.execute("CREATE INDEX visible_replies ON messages(seq DESC,run_id) WHERE role='assistant' AND visible=1")
        c.execute("CREATE INDEX qq_inbox_lookup ON inbox(source,run_id,account_id,self_id,peer_id) WHERE source='qq'")
        qq_history_index.install(c)
        assert not c.execute("SELECT 1 FROM sqlite_master WHERE name IN ('visible_replies','qq_inbox_lookup')").fetchone()
        count = c.total_changes
        qq_history_index.install(c)
        assert c.total_changes == count
        assert [r[0] for r in c.execute("SELECT qq_reply_seq FROM inbox ORDER BY seq")] == [2,None]
        c.execute("DELETE FROM messages WHERE seq=2")
        assert c.execute("SELECT qq_reply_seq FROM inbox WHERE seq=1").fetchone()[0] == 1
    finally:
        c.close()


def test_dense_and_sparse_phone_history_never_scans_the_conversation_body():
    delivery_ledger.ensure_schema()
    with db.tx() as c:
        for index in range(10000):
            insert_incoming(c, str(index), str(30000+index%100))
            if index < 50 or index % 100 == 1:
                insert_reply(c, str(index), index+1)
        insert_incoming(c, "other", "30007", "other")
        insert_reply(c, "other", 20000)
    # Bound actual SQLite work rather than machine-dependent elapsed time.
    steps = 0
    def count():
        nonlocal steps
        steps += 100
        return int(steps > 50000)
    db.conn().set_progress_handler(count, 100)
    try:
        view = phone_history.read("account", "me", "30001", None)
    finally:
        db.conn().set_progress_handler(None, 0)
    assert len(view.conversations) == 100
    assert len(view.page) == 30
    assert len(view.replies["9901"]) == 1
    assert view.replies["7"][0]["text"] == "reply-8"
    assert "other" not in view.replies


def test_unrelated_accounts_busy_groups_and_reads_do_not_evict_a_private_send():
    delivery_ledger.ensure_schema()
    with db.tx() as c:
        for i in range(300):
            peer = "friend" if i == 0 or i >= 250 else "group:active"
            payload = {"accountId":"account","selfId":"me" if i < 250 else "other","peerId":peer,
                       "action":"private.send","displayText":"out-" + str(i)}
            c.execute("INSERT INTO outbox VALUES(?,?,1,'completed',?,NULL,?)",
                      (str(i),str(i),json.dumps(payload),f"{i:04}"))
    view = phone_history.read("account", "me", "friend", None)
    assert [item["preview"] for item in view.conversations] == ["out-249","out-0"]
    assert [item["text"] for item in view.outgoing] == ["out-0"]
    assert [item["id"] for item in view.operations] == ["0"]
    assert not phone_history.read("account", "me", "friend", 42).outgoing


def test_missing_display_names_seek_past_placeholders_without_scanning_all_history():
    from app.services.qq_names import recorded_names

    delivery_ledger.ensure_schema()
    with db.tx() as c:
        def add(i, peer, sender, metadata, identity='me'):
            c.execute("""
                INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id,sender_id,qq_metadata)
                VALUES(?,'qq','qa',?,'hello','completed',?,'t',?,?,?,?)
            """, (str(i), str(i), str(i), peer, identity, sender, json.dumps(metadata)))
        add(0,'20002','20002',{'nickname':'Rin'})
        add(1,'group:42','20002',{'groupName':'Board games','remark':'Star'})
        add(2,'group:42','20002',{'groupName':'Other','nickname':'Wrong account'},identity='other')
        add(7000,'20003','',{'nickname':'Legacy','parts':[{'type':'text','text':'never show'}]})
        for i in range(3,3003):
            add(i,'20002','20002',{'nickname':'20002','remark':' '})
            add(i+3000,'group:42','20003',{'groupName':'42','nickname':'Someone else'})
    conn = db.conn()
    conn.set_progress_handler(lambda: 1, 8000)
    try:
        rows = recorded_names('qa', 'me', [('20002',''), ('20002','20002'), ('group:42',''),
                                            ('group:42','20002'), ('group:42','20004'), ('20003','')])
    finally:
        conn.set_progress_handler(None, 0)
    assert rows['20002','']['nickname'] == rows['20002','20002']['nickname'] == 'Rin'
    assert rows['group:42','']['groupName'] == 'Board games'
    assert rows['group:42','20002']['remark'] == 'Star'
    assert ('group:42','20004') not in rows
    assert rows['20003',''] == {'nickname':'Legacy'}


@pytest.mark.parametrize("inbound", [0, 11, 120])
def test_explicit_sends_page_with_incoming_history_and_keep_original_labels(inbound):
    delivery_ledger.ensure_schema()
    with db.tx() as c:
        for i in range(inbound):
            insert_incoming(c, "r" + str(i), "friend")
            c.execute("UPDATE inbox SET at=? WHERE run_id=?", (f"{2*i:06}", "r" + str(i)))
        for i in range(136):
            body = {"accountId":"account", "selfId":"me", "peerId":"friend", "action":"message.send",
                    "displayText":"[QQ表情包]", "displayParts":[{"type":"sticker"}]}
            c.execute("INSERT INTO outbox VALUES(?,?,1,'completed',?,NULL,?)",
                      ("sent-"+str(i), str(i), json.dumps(body), f"{2*i+1:06}"))
        for other in ({"peerId":"other"}, {"accountId":"other"}, {"selfId":"other"}):
            c.execute("INSERT INTO outbox VALUES(?,?,1,'completed',?,NULL,?)",
                      (db.new_id(),"other",json.dumps(body | other),"000100"))
    page = phone_history.read("account","me","friend",None)
    times = []
    for _ in range(16):
        chunk = [item["at"] for item in page.page + page.outgoing]
        assert all(item["displayParts"] == [{"type":"sticker"}] for item in page.outgoing)
        assert 0 < len(chunk) <= phone_history.PAGE_SIZE
        times.extend(sorted(chunk, reverse=True))
        if page.next_before is None:
            break
        page = phone_history.read("account","me","friend",page.next_before,page.next_outgoing)
    expected = [f"{2*i:06}" for i in range(inbound)] + [f"{2*i+1:06}" for i in range(136)]
    assert times == sorted(expected,reverse=True)


def test_deep_sent_cursor_seeks_instead_of_sorting_or_skipping_a_whole_batch():
    delivery_ledger.ensure_schema()
    payload = json.dumps({"accountId":"account", "selfId":"me", "peerId":"friend", "displayText":"ok"})
    with db.tx() as c:
        c.executemany("INSERT INTO outbox VALUES(?,?,1,'completed',?,NULL,'tick')",
                      ((str(i), str(i), payload) for i in range(4000)))
    steps = 0
    def count():
        nonlocal steps
        steps += 100
        return int(steps > 10000)
    db.conn().set_progress_handler(count, 100)
    try:
        page = phone_history._sent_page("account", "me", "friend", "42")
    finally:
        db.conn().set_progress_handler(None, 0)
    assert [item["command_id"] for item in page] == [str(i) for i in range(42, 11, -1)]


def test_main_history_page_reads_only_visible_turns_and_their_receipts():
    from app.services import checkpoint

    delivery_ledger.ensure_schema()
    payload = json.dumps({"method":"channels.action", "action":"message.send","pluginId":"momo-qq",
                          "accountId":"account","selfId":"me","peerId":"friend",
                          "displayText":"[QQ表情包]","displayParts":[{"type":"sticker"}]})
    receipt = json.dumps({"deliveryStatus":"provider_accepted","externalMessageId":"ok"})
    with db.tx() as conn:
        conn.executemany("""INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id)
            VALUES(?,'qq','account',?,'hi','completed',?,'t','friend','me')""", ((str(i),)*3 for i in range(6000)))
        conn.executemany("INSERT INTO outbox VALUES(?,?,1,'completed',?,?,'t')",
                         ((str(i),str(i),payload,receipt) for i in range(6000)))
        conn.executemany("""INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible)
            VALUES('live',?,'user','hi',?,?,'qq',1)""", ((i+1,"msg-"+str(i),str(i)) for i in range(6000)))
    checkpoint.history_page(limit=1)
    steps = 0
    def count():
        nonlocal steps
        steps += 100
        return int(steps > 50000)
    db.conn().set_progress_handler(count, 100)
    try:
        history = checkpoint.history_page(before_seq=1000,limit=100)
    finally:
        db.conn().set_progress_handler(None, 0)
    assert len(history["messages"]) == 200 and history["nextBefore"] == 900
    assert [m["role"] for m in history["messages"]] == ["user","assistant"] * 100
    assert [m["seq"] for m in history["messages"][1::2]] == list(range(900,1000))
