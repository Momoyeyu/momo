"""A command cannot outlive the attention or account that admitted it."""
import base64
from unittest.mock import Mock

import pytest

from app.core import db
from app.services import checkpoint, social_media, vision
from app.services.coordinator import Coordinator
from app.services.run_context import CoordinationError, current_run
from app.services.social import social
from conftest import configured_native_social


@pytest.fixture
def player(enabled_qq_mod):
    configured_native_social(
        social, permissions={"media": True, "proactive": True},
        proactivePolicy={"recipientIds": ["20002"], "quietStart": 0, "quietEnd": 0},
    )
    owner = Coordinator()
    owner.schema()
    owner.started, owner.mode = True, "meeting"
    owner.active = owner.enqueue("meeting", "local", "test", "test")["run_id"]
    owner.host = Mock()
    owner.host.permit.return_value = {"commandId": "request", "activityEpoch": owner.epoch}
    token = current_run.set(owner.active)
    try:
        yield owner
    finally:
        current_run.reset(token)


@pytest.mark.parametrize("transition", ["generation", "epoch", "host"])
def test_revocation_during_media_resolution_spends_no_grant_and_submits_nothing(player, monkeypatch, transition):
    original = player.host

    def payload(*args, **kwargs):
        if transition == "generation":
            with db.tx() as conn:
                conn.execute("UPDATE sessions SET generation=generation+1 WHERE id='live'")
        elif transition == "epoch":
            player.epoch += 1
        else:
            player.host = Mock()
        return {"dataBase64": "eA=="}

    monkeypatch.setattr(social_media, "payload", payload)
    with pytest.raises(CoordinationError, match="Stale execution"):
        player.social_action("media.send", {"peerId": "20002", "mediaId": "file"})
    assert not social._account("qq").get("proactiveAttempts")
    assert not db.query("SELECT * FROM outbox")
    original.request.assert_not_called()
    player.host.request.assert_not_called()


def test_readback_after_preview_processing_drops_private_data_from_a_withdrawn_turn(player, monkeypatch):
    def preview(*args):
        player.focus = True
        return {"content": "private"}

    monkeypatch.setattr(vision, "prepare_sticker_preview", preview)
    player.host.request.return_value = {
        "result": {"mime": "image/png", "dataBase64": base64.b64encode(b"sample").decode()},
        "receipt": {"status": "completed", "commandId": "request"},
    }
    with pytest.raises(CoordinationError, match="withdrawn attention"):
        player.social_action("stickers.preview", {"stickerId": "a" * 64})
    assert db.query("SELECT status FROM outbox")[0]["status"] == "completed"


def test_recorded_mutation_is_not_downgraded_when_attention_changes_during_execution(player):
    def completed(method, packet, *, timeout):
        assert method == "channels.action"
        assert packet["permit"]["activityEpoch"] == player.epoch
        player.epoch += 1
        return {
            "result": {"status": "saved", "stickerId": "b" * 64},
            "receipt": {"status": "completed", "commandId": "request", "private": "discard"},
        }

    player.host.request.side_effect = completed
    result = player.social_action("stickers.collect", {"peerId": "20002", "messageId": "msg", "elementId": "item"})
    assert result["result"]["status"] == "saved"
    assert result["receipt"] == {"status": "completed", "commandId": "request"}
    assert db.query("SELECT status FROM outbox")[0]["status"] == "completed"
