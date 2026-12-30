"""The local Pi loop must never export a reusable desktop action into its journal."""
import json

import pytest

from app.core import db
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401


@pytest.mark.parametrize("action,arguments", [
    ("type", {"text": "SYNTHETIC-DRAFT-PRIVATE"}),
    ("click", {"x": 87, "y": 93}),
    ("key", {"key": "shiftTab"}),
])
def test_pi_keeps_the_action_and_minimal_effect_without_the_payload(window, monkeypatch, action, arguments):
    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "write" not in results:
            return [_window_call("write", "computer_action", version=results["first"]["version"],
                                 action=action, after="overview", **arguments)]

    turns = _window_turn(monkeypatch, script)
    live = turns[-1][0]["write"]
    assert live["executed"] and not live["verified"] and live["version"] == 3 and turns[-1][1]
    rows = db.query("SELECT body FROM pi_harness_entries WHERE run_id=? ORDER BY ordinal", ("window-run",))
    entries = [json.loads(row["body"]) for row in rows]
    messages = [row["message"] for row in entries if "message" in row]
    calls = [part for m in messages if m["role"] == "assistant" for part in m["content"]
             if part["type"] == "toolCall" and part["name"] == "computer_action"]
    assert [part["arguments"] for part in calls] == [{"action": action}]
    receipts = [m for m in messages if m["role"] == "toolResult" and m["toolName"] == "computer_action"]
    assert len(receipts) == 1 and receipts[0]["toolCallId"] == calls[0]["id"]
    result = json.loads(receipts[0]["content"][0]["text"])
    assert result["executed"] and not result["verified"]
    for key in ("version", "bounds", "sourceRect", "windowId", "observedAt", "imageWidth", "coordinateSpace"):
        assert key not in result
    assert "SYNTHETIC-DRAFT-PRIVATE" not in str(entries) and "base64," not in str(entries)
