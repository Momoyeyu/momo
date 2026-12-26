import json
from pathlib import Path
import shutil
import pytest
from app.services.channel_processing import process_channel
from app.core import db, mcp
from app.core.plugin_host import HostError
from app.services.coordinator import Coordinator, CoordinationError


@pytest.mark.parametrize("status", ["completed", "delivered"])
def test_lost_response_cannot_downgrade_a_confirmed_receipt(status):
    core = Coordinator()
    core.schema()

    class Host:
        def permit(self, run_id):
            return {"commandId": "known", "activityEpoch": 0}

        def request(self, *args, **kwargs):
            core.record_receipt(
                {"commandId": "known", "runId": "run", "status": status}
            )
            raise HostError("response timed out after receipt")

    core.host = Host()
    with pytest.raises(HostError):
        core.command("plugins.callTool", {"name": "test"}, "run")
    row = db.query("SELECT status,receipt FROM outbox WHERE command_id='known'")[0]
    assert row["status"] == status
    assert json.loads(row["receipt"])["status"] == status


def test_late_receipt_missing_from_restored_snapshot_is_retained_without_replay():
    core = Coordinator()
    core.schema()
    core.mode = "paused"
    core.epoch = 9
    core.record_receipt(
        {
            "commandId": "after-backup",
            "runId": "original-run",
            "activityEpoch": 2,
            "status": "delivered",
            "stale": True,
        }
    )
    row = db.query("SELECT * FROM outbox WHERE command_id='after-backup'")[0]
    assert (
        row["status"] == "delivered"
        and row["run_id"] == "original-run"
        and row["epoch"] == 2
    )
    assert core.active is None and core.queue == [] and core.mode == "paused"
    assert db.query("SELECT COUNT(*) n FROM inbox")[0]["n"] == 0


def test_activity_start_ack_does_not_replace_the_full_started_receipt():
    core = Coordinator()
    core.start(process_channel)
    try:
        core.host.request(
            "plugins.configure", {"plugins": [{"id": "virtual", "type": "virtual"}]}
        )
        core.enter("client-one")
        with core.run("activity-run", source="virtual"):
            ack = core.command("virtual.activityStart", {"tickMs": 100}, "activity-run")
        row = db.query(
            "SELECT status,receipt FROM outbox WHERE command_id=?", (ack["commandId"],)
        )[0]
        receipt = json.loads(row["receipt"])
        assert row["status"] == "started"
        assert receipt["runId"] == "activity-run"
        assert receipt["coreInstance"] == core.core_id
        assert receipt["hostInstance"] == core.host.host_instance
    finally:
        core.close()


def test_unknown_mcp_outcome_survives_restart_until_explicit_reconciliation():
    core = Coordinator()
    core.schema()
    with db.tx() as c:
        c.execute(
            "INSERT INTO outbox VALUES('uncertain','old-run',0,'pending',?,NULL,?)",
            (json.dumps({"method": "plugins.callTool"}), db.now_iso()),
        )
    core.start(process_channel)
    try:
        assert core.mode == "paused"
        with pytest.raises(CoordinationError, match="[Rr]econcil"):
            core.enter("client-one")
        with pytest.raises(CoordinationError, match="outcome"):
            core.reconcile_command("uncertain", "unknown")
        core.reconcile_command("uncertain", "completed")
        assert core.mode == "paused"
        row = db.query("SELECT status,receipt FROM outbox WHERE command_id='uncertain'")[0]
        assert row["status"] == "completed"
        assert json.loads(row["receipt"])["runId"] == "old-run"
        assert core.enter("client-one")["mode"] == "meeting"
    finally:
        core.close()


def test_rejected_mcp_dispatch_does_not_create_an_unknown_effect_barrier():
    core = Coordinator()
    core.start(process_channel)
    try:
        lease = core.enter("client-one")
        with core.run("rejected-run", source="virtual"):
            with pytest.raises(HostError, match="TOOL_UNAVAILABLE"):
                core.command("plugins.callTool", {"name": "missing"}, "rejected-run")
        row = db.query("SELECT status FROM outbox WHERE run_id='rejected-run'")[0]
        assert row["status"] == "failed"
        assert core.mode == "meeting"
        assert core.heartbeat("client-one", lease["leaseId"])["mode"] == "meeting"
    finally:
        core.close()


@pytest.mark.parametrize("code", ["PLUGIN_UNAVAILABLE", "CAPABILITY_UNAVAILABLE", "FORBIDDEN", "INPUT"])
def test_rejected_channel_gate_is_known_unsent_not_an_unknown_outcome(monkeypatch, code):
    from app.services.social import social
    core = Coordinator()
    core.schema()
    core.started = True
    core.mode = "meeting"
    core.owner = {"clientId": "client-one", "leaseId": "lease", "expiresAt": float("inf")}
    core.active = "run"
    monkeypatch.setattr(social, "authorize_send", lambda *a, **k: {"expectedSelfId": "10001"})

    class Host:
        def permit(self, run_id):
            return {"commandId": "rejected", "activityEpoch": 0}

        def request(self, method, params, **kwargs):
            raise HostError(code)

    core.host = Host()
    with pytest.raises(HostError, match=code):
        core.command("channels.send", {
            "pluginId": "momo-qq", "accountId": "account", "peerId": "peer",
            "policyRevision": 1, "audience": "owner", "text": "hello",
        }, "run")
    assert db.query("SELECT status FROM outbox WHERE command_id='rejected'")[0]["status"] == "failed"
    import json
    assert json.loads(db.query("SELECT payload FROM outbox WHERE command_id='rejected'")[0]["payload"])["selfId"] == "10001"
    assert core._unresolved_commands() == []
    assert core.mode == "meeting"


def test_late_unsent_error_code_cannot_downgrade_an_unknown_channel_receipt(monkeypatch):
    from app.services.social import social
    core = Coordinator()
    core.schema()
    core.started = True
    core.mode = "meeting"
    core.owner = {"clientId": "client-one", "leaseId": "lease", "expiresAt": float("inf")}
    core.active = "run"
    monkeypatch.setattr(social, "authorize_send", lambda *a, **k: {"expectedSelfId": "10001"})

    class Host:
        def permit(self, run_id):
            return {"commandId": "uncertain", "activityEpoch": 0}

        def request(self, method, params, **kwargs):
            core.record_receipt({"commandId": "uncertain", "runId": "run", "status": "unknown", "requiresReconciliation": True})
            raise HostError("PLUGIN_UNAVAILABLE")

    core.host = Host()
    with pytest.raises(HostError, match="PLUGIN_UNAVAILABLE"):
        core.command("channels.send", {
            "pluginId": "momo-qq", "accountId": "account", "peerId": "peer",
            "policyRevision": 1, "audience": "owner", "text": "hello",
        }, "run")
    assert db.query("SELECT status FROM outbox WHERE command_id='uncertain'")[0]["status"] == "unknown"
    assert len(core._unresolved_commands()) == 1
    assert core.mode == "paused"


def test_real_mcp_timeout_requires_observed_outcome_before_a_new_meeting():
    core = Coordinator()
    core.start(process_channel)
    try:
        core.host.request("plugins.configure", {"plugins": [{
            "id": "echo", "type": "mcp", "transport": "stdio",
            "command": shutil.which("node"),
            "args": [str(Path(__file__).resolve().parents[2] / "plugin-host/test/fixtures/mcp-server.mjs")],
            # Only the tool response is intentionally short. Exercise the
            # production handshake before checking the unknown outcome.
            "timeoutMs": 30, "connectTimeoutMs": int(mcp.CONNECT_TIMEOUT * 1000),
        }]})
        core.enter("client-one")
        with core.run("unknown-run", source="virtual"):
            with pytest.raises(HostError, match="MCP_CALL"):
                core.command("plugins.callTool", {"name": "echo__slow"}, "unknown-run")
        row = db.query("SELECT * FROM outbox WHERE run_id='unknown-run'")[0]
        assert row["status"] == "unknown"
        assert json.loads(row["receipt"])["requiresReconciliation"] is True
        assert core.mode == "paused"
        with pytest.raises(CoordinationError, match="[Rr]econcil"):
            core.enter("client-one")
        core.reconcile_command(row["command_id"], "completed")
        assert core.mode == "paused"
        assert core.host.request("status")["unresolvedCommands"] == []
        assert core.enter("client-one")["mode"] == "meeting"
    finally:
        core.close()


def test_delivery_visibility_and_receipt_history_commit_together(monkeypatch):
    import hashlib
    from app.services import checkpoint

    core = Coordinator()
    core.schema()
    generation = checkpoint.generation()
    run = 'original-qq-turn'
    checkpoint.begin_turn('Hello', generation, 'first', run_id=run, source='qq')
    checkpoint.append_sentence('Reply.', generation, 'first', run_id=run)
    payload = {'method':'channels.send', 'textHash':hashlib.sha256(b'Reply.').hexdigest()}
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES('command',?,0,'pending',?,NULL,?)",
                     (run, json.dumps(payload), db.now_iso()))
    receipt = {'commandId':'command', 'runId':run, 'status':'delivered'}
    project = checkpoint.record_external_reply

    def interrupt_projection(conn, command, saved_payload):
        assert project(conn, command, saved_payload)
        assert conn.execute("SELECT visible FROM messages WHERE role='assistant'").fetchone()[0]
        assert conn.execute("SELECT status FROM outbox").fetchone()[0] == 'delivered'
        assert conn.execute("SELECT COUNT(*) FROM command_receipts").fetchone()[0] == 1
        raise RuntimeError('interrupted during delivery projection')

    with monkeypatch.context() as patch:
        patch.setattr(checkpoint, 'record_external_reply', interrupt_projection)
        with pytest.raises(RuntimeError, match='interrupted during delivery projection'):
            core.record_receipt(receipt)
    assert tuple(db.query('SELECT status,receipt FROM outbox')[0]) == ('pending', None)
    assert not db.query('SELECT 1 FROM command_receipts')
    assert not db.query("SELECT 1 FROM messages WHERE role='assistant' AND visible=1")

    core.record_receipt(receipt)
    assert [row['text'] for row in checkpoint.live_messages() if row['role'] == 'assistant'] == ['Reply.']
    assert db.query('SELECT COUNT(*) FROM command_receipts')[0][0] == 1


@pytest.mark.parametrize('field', ['runId', 'accountId', 'peerId', 'pluginId'])
def test_receipt_for_another_command_scope_cannot_schedule_recovery(monkeypatch, field):
    core = Coordinator()
    core.schema()
    payload = {'method':'channels.send', 'accountId':'account', 'peerId':'peer', 'pluginId':'momo-qq'}
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES('command','run',0,'pending',?,NULL,?)",
                     (json.dumps(payload), db.now_iso()))
    monkeypatch.setattr(core.qq, 'schedule_recovery', lambda:pytest.fail('foreign receipt was accepted'))
    receipt = {**payload, 'commandId':'command', 'runId':'run', 'status':'unknown', field:'another'}
    core.record_receipt(receipt)
    assert tuple(db.query('SELECT status,receipt FROM outbox')[0]) == ('pending', None)
    assert not db.query('SELECT 1 FROM command_receipts')


def test_same_qq_reply_segment_has_only_one_durable_submission(monkeypatch):
    from app.services import checkpoint
    from app.services.social import social

    core = Coordinator()
    core.schema()
    monkeypatch.setattr(social, 'authorize_send', lambda *a, **k:{'expectedSelfId':'self'})
    sent = []
    permits = iter(('first-command', 'duplicate-command', 'other-command'))

    class Host:
        def permit(self, run):
            return {'commandId':next(permits), 'activityEpoch':7}

        def request(self, method, params, **_kwargs):
            command = params['permit']['commandId']
            row = db.query('SELECT * FROM outbox WHERE command_id=?', (command,))[0]
            assert row['status'] == 'pending' and row['epoch'] == 7
            assert '_segment' not in params
            assert json.loads(row['payload'])['segment']['id'] == 'out:0'
            sent.append(command)
            return {'receipt':{'commandId':command, 'status':'failed'}}

    core.host = Host()
    params = {'pluginId':'momo-qq','accountId':'account','selfId':'self','peerId':'peer',
              'policyRevision':4,'text':'One.','_segment':{'id':'out:0','generation':checkpoint.generation()}}
    core.command('channels.send', params, 'first-run')
    with pytest.raises(CoordinationError, match='already submitted'):
        core.command('channels.send', params, 'first-run')
    core.command('channels.send', params, 'other-run')
    assert sent == ['first-command','other-command']
    assert [r['command_id'] for r in db.query('SELECT * FROM outbox ORDER BY rowid')] == sent


def test_native_message_payload_is_projected_before_dispatch(monkeypatch):
    from app.services.social import social

    core = Coordinator()
    core.schema()
    monkeypatch.setattr(social, 'authorize_action', lambda *a, **k:None)
    method = 'channels.action'
    private_data = 'synthetic-attachment-bytes'
    parts = [{'type':'text','text':'Hello '},{'type':'face','faceId':14},{'type':'attachment','mediaId':'native-file'}]
    authorization = {'parts':parts}

    class Host:
        def permit(self, run):
            return {'commandId':'media-command', 'activityEpoch':9}

        def request(self, _method, command, **_kwargs):
            assert command['arguments']['dataBase64'] == private_data
            row = db.query("SELECT payload FROM outbox WHERE command_id='media-command'")[0]
            assert json.loads(row['payload']) == {
                'method':method,'accountId':'account','pluginId':'momo-qq','selfId':'self','peerId':'peer',
                'policyRevision':2,'action':'message.send','proactive':True,'displayText':'Hello [QQ表情 #14][QQ附件]',
                'displayParts':['Hello ', {'type':'face','id':'14'}, {'type':'attachment'}],
            }
            return {'receipt':{'commandId':'media-command','status':'failed'}}

    core.host = Host()
    core.command(method, {'action':'message.send','accountId':'account','pluginId':'momo-qq','selfId':'self',
                          'peerId':'peer','policyRevision':2,'arguments':{'dataBase64':private_data},
                          'audience':'owner','localOwner':True,'authorizationArguments':authorization}, 'run')
