"""Run the packaged Pi transport against a loopback-only Realtime endpoint."""
import json

import pytest

from app.core import db, state
from app.services import pi_transport, turn
from app.services.run_context import current_run
from app.services.social import social
from test_qq_actions_integration import full_chain, native_qq_environment, qq_package, sdk_incoming_record
from test_qq_forwards import group, record, wait_for_status
from test_realtime_provider import realtime


@pytest.mark.parametrize("change", ["none", "revoke", "rebind", "account", "scope", "sender"])
def test_local_realtime_cannot_replay_cached_forward_after_withdrawal(
        realtime, monkeypatch, request, tmp_path, change):
    monkeypatch.setenv("QQ_FIXTURE_MERGE", "pages-private")
    core, _ = request.getfixturevalue("group")
    cfg = state.load()
    cfg["settings"]["llm"].update({**realtime.config, "contextWindow": 32768})
    state.write_state(cfg)
    monkeypatch.setattr(pi_transport, "callback_model", lambda:False)
    sdk_incoming_record(tmp_path, record(mentioned=False))
    row = wait_for_status("90301", "observed")
    ref = json.loads(row["qq_metadata"])["parts"][0]["elementId"]
    handles = []

    def reply(request):
        outputs = [r for r in request["input"] if r["type"] == "function_call_output"]
        if not outputs:
            name = "qq_read"
            args = dict(operation="forward", peerId="group:30003", messageId="90301", forwardElementId=ref, limit=1)
        elif len(outputs)==1:
            page = json.loads(outputs[0]["output"])
            handles.append(page)
            if "entryId" not in page:
                return "No handle."
            name = "harness_result_read"
            args = dict(entryId=page["entryId"],offset=0,limit=1200)
            # Same-revision replacement exercises independent checks, not
            # just the increment performed by an ordinary settings change.
            if change != "none":
                with social.lock:
                    settings = social._read()
                    settings["qq"].update({"revoke":{"policyRevision":settings["qq"]["policyRevision"]+1},
                        "rebind":{"expectedSelfId":"11001"}, "account":{"accountId":"new-account"},
                        "scope":{"groupAllowlist":[]},
                        "sender":{"ownerOnly":False,"allowlistEnabled":True,"allowlist":[]}}[change])
                    social._write(settings)
        else:
            return "Done."
        return {"type":"function_call","call_id":"read"+str(len(outputs)), "name":name,
                "status":"completed","arguments":json.dumps(args)}

    realtime.reply = reply
    item = core.enqueue("meeting","fixture-local","read-paged","Read the shared record")
    with core.run(item["run_id"], client="fixture-client",lease="fixture-lease"):
        token = current_run.set(item["run_id"])
        try:
            events = list(turn.run_turn(item["text"],run_id=item["run_id"]))
        finally:
            current_run.reset(token)
    assert not [e for e in events if e["t"]=="error"]
    assert len(handles)==1 and handles[0].get("quoted") is True and handles[0].get("entryId")
    session, = realtime.sessions
    assert all(r["conversation"]=="none" for r in session.rounds)
    assert "private-start-" not in str(session.rounds[:2])
    if change=="none":
        assert len(session.rounds)==3 and "private-start-" in str(session.rounds[-1])
    else:
        assert len(session.rounds)==2
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE '%private-start-%'")
