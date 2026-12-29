"""A shared ledger must never treat another provider's delivery as QQ evidence."""

import json

import pytest

from app.core import db
from app.services import delivery_ledger, phone_history, qq_context, qq_delivery, qq_history_index

CHAT = {"accountId": "shared", "selfId": "10001", "peerId": "20002"}
ACCOUNT = {"accountId": "shared", "expectedSelfId": "10001"}
QQ = {"pluginId": "momo-qq", "source": "qq"}
FEISHU = {"pluginId": "momo-feishu", "source": "feishu", "tenantId": "tenant", "recipient": "20002"}
TOOL = {"method": "channels.action", "action": "message.send"}


def incoming(conn, source, run, status="completed"):
    return conn.execute("""
        INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id)
        VALUES(?,?,'shared',?,?,?,?,'01','20002','10001') RETURNING seq
    """, (run, source, run, source, status, run)).fetchone()[0]


def sent(conn, command, route, *, run="run", receipt=None, at="02"):
    payload = CHAT | {"method": "channels.send", "displayText": command} | route
    proof = {"deliveryStatus": "provider_accepted", "externalMessageId": command,
             "externalMessageSequence": "seq-" + command} | (receipt or {})
    conn.execute("INSERT INTO outbox VALUES(?,?,1,'completed',?,?,?)",
                 (command, run, json.dumps(payload), json.dumps(proof), at))


def read():
    return phone_history.read("shared", "10001", "20002", None)


def test_foreign_traffic_cannot_evict_qq_contacts_or_be_used_as_a_paging_cursor():
    delivery_ledger.ensure_schema()
    with db.tx() as conn:
        incoming(conn, "qq", "run")
        incoming(conn, "feishu", "other", status="queued")
        sent(conn, "legacy", TOOL)
        sent(conn, "current", QQ | TOOL, at="03")
        sent(conn, "foreign-only", FEISHU | {"peerId": "30003"}, at="04")
        for i in range(1000):
            sent(conn, str(i), FEISHU, run="other", at="05")

    # A busy neighbour must not impose a linear scan before the first QQ entry.
    db.conn().set_progress_handler(lambda: 1, 30000)
    try:
        history = read()
    finally:
        db.conn().set_progress_handler(None, 0)
    assert [(row["id"], row["preview"]) for row in history.conversations] == [("20002", "current")]
    assert [row["text"] for row in history.page] == ["qq"]
    assert history.pending == 0 and history.next_outgoing is None
    assert [item["text"] for item in history.outgoing] == ["current", "legacy"]
    assert [item["id"] for item in history.operations] == ["current", "legacy"]
    assert not phone_history.read("shared", "10001", "20002", 0, "999").outgoing


@pytest.mark.parametrize("body,proof", [
    (FEISHU, FEISHU),
    ({"pluginId": "momo-feishu"}, {}),
    ({"source": "feishu"}, {}),
    ({"provider": "feishu"}, {}),
    ({"tenantId": "tenant"}, {}),
    ({"recipient": "20002"}, {}),
    ({"pluginId": "momo-qq", "source": "feishu"}, {}),
    (QQ, {"pluginId": "momo-feishu"}),
    (QQ, {"source": "feishu"}),
    (QQ, {"provider": "feishu"}),
    ({}, {"pluginId": "momo-feishu"}),
])
def test_conflicting_or_partial_routes_are_neither_visible_nor_proof_of_qq_delivery(body, proof):
    delivery_ledger.ensure_schema()
    with db.tx() as conn:
        seq = incoming(conn, "qq", "run")
        sent(conn, "foreign", body | TOOL, receipt=proof)
        sent(conn, "segment", body | {"displayText": "", "segment": {
            "id": "s", "text": "foreign", "index": 0, "presented": True,
        }}, receipt=proof)
    question = {"source": "qq", "role": "user", "seq": 1, "runId": "run"}
    assert not qq_context.accepted_quote(ACCOUNT, "20002", "foreign")
    assert not qq_context.accepted_quote(ACCOUNT, "20002", None, "seq-segment")
    assert qq_delivery.delivery_outcome("run") is None
    assert qq_delivery.with_sent_messages([question], {"run": {"seq": seq}}) == [question]
    view = read()
    assert not view.replies and not view.outgoing and not view.operations
    assert view.conversations[0]["preview"] == "qq"

    with db.tx() as conn:
        sent(conn, "confirmed", QQ | TOOL, receipt=QQ)
        sent(conn, "accepted", {"displayText": "", "segment": {
            "id": "ok", "text": "legacy", "index": 1, "presented": True,
        }})
    assert qq_context.accepted_quote(ACCOUNT, "20002", "confirmed")
    assert not qq_context.accepted_quote(ACCOUNT, "20002", "accepted")
    assert qq_delivery.delivery_outcome("run") == "confirmed"
    assert [m["eventId"] for m in qq_delivery.with_sent_messages([question], {"run": {"seq": seq}})[1:]] == [
        "qq-send:confirmed"
    ]
    assert read().replies == {"run": [{"id": "ok", "text": "legacy", "at": "02"}]}


def test_qq_reply_projection_rejects_foreign_transcript_collisions_on_insert_and_rebinding():
    delivery_ledger.ensure_schema()
    with db.tx() as conn:
        incoming(conn, "qq", "run")
        conn.executemany("""
            INSERT INTO messages(session_id,seq,role,text,at,event_id,run_id,source,visible)
            VALUES('live',?,'assistant',?,'03',?,?,?,1)
        """, [(1, "answer", "a", "run", "qq"), (2, "foreign", "b", "run", "feishu"),
              (3, "other", "c", "second", "feishu")])
        incoming(conn, "qq", "second")
        assert read().replies == {"run": [{"id": "out:run", "text": "answer", "at": "03"}]}
        assert read().conversations[0]["preview"] == "answer"
        conn.execute("UPDATE messages SET source='qq' WHERE seq=3")
        assert read().conversations[0]["preview"] == "other"
        conn.execute("UPDATE messages SET source='feishu' WHERE seq=3")
        assert read().conversations[0]["preview"] == "answer"
        conn.execute("UPDATE inbox SET run_id='second' WHERE id='run'")
        assert all(row[0] is None for row in conn.execute("SELECT qq_reply_seq FROM inbox"))


def test_pre_im_trigger_is_replaced_and_stale_reply_positions_are_corrected_once():
    delivery_ledger.ensure_schema()
    with db.tx() as conn:
        # Simulate the old projection, which picked the highest seq in a run
        # even if the visible reply was from a different provider.
        conn.execute("DROP TRIGGER qq_reply_insert_scoped")
        conn.execute("""
            CREATE TRIGGER qq_reply_insert AFTER INSERT ON messages
            WHEN NEW.role='assistant' AND NEW.visible=1
            BEGIN UPDATE inbox SET qq_reply_seq=NEW.seq WHERE run_id=NEW.run_id AND source='qq'; END
        """)
        incoming(conn, "qq", "run")
        conn.executemany("""
            INSERT INTO messages(session_id,seq,role,text,at,event_id,run_id,source,visible)
            VALUES('live',?,'assistant','answer','03',?,'run',?,1)
        """, [(1, "a", "qq"), (2, "b", "feishu")])

        def position():
            return conn.execute("SELECT qq_reply_seq FROM inbox WHERE id='run'").fetchone()[0]

        assert position() == 2
        qq_history_index.install(conn)
        assert position() == 1
        count = conn.total_changes
        qq_history_index.install(conn)
        assert count == conn.total_changes
        conn.execute("""
            INSERT INTO messages(session_id,seq,role,text,at,event_id,run_id,source,visible)
            VALUES('live',3,'assistant','foreign','04','c','run','feishu',1)
        """)
        assert position() == 1


def test_late_non_qq_evidence_cannot_resolve_a_qq_uncertainty_or_fail_a_foreign_turn():
    delivery_ledger.ensure_schema()
    with db.tx() as conn:
        incoming(conn, "qq", "run", status="unknown")
        incoming(conn, "feishu", "elsewhere", status="processing")
        conn.execute("UPDATE inbox SET failure_code='send_unconfirmed' WHERE id='run'")
        sent(conn, "foreign", FEISHU | TOOL)
        qq_delivery.reconcile_late(conn, "run")
        assert conn.execute("SELECT status FROM inbox WHERE id='run'").fetchone()[0] == "unknown"
        sent(conn, "rejected", QQ | TOOL)
        conn.execute("UPDATE outbox SET status='failed' WHERE command_id='rejected'")
        qq_delivery.reconcile_late(conn, "run")
        assert conn.execute("SELECT failure_code FROM inbox WHERE id='run'").fetchone()[0] == "send_rejected"
    assert not qq_delivery.finish_without_text("elsewhere", "elsewhere", False, {"message": "timeout"})
    assert db.query("SELECT status FROM inbox WHERE id='elsewhere'")[0][0] == "processing"
