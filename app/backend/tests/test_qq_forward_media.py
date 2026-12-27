"""Nested QQ attachments through the local SDK, native worker, Pi and model callback."""
import json
from pathlib import Path

import pytest

from app.core import db, qq_media
from app.services import dialogue_input, llm, qq_audio, social_media
from app.services.social import social
from test_qq_actions_integration import full_chain, invoke, native_qq_environment, qq_package, sdk_incoming_record, success
from test_qq_forwards import call, group, process, record, result, sdk_calls
from test_qq_provider_matrix import decoded_image
from test_vision import configured


@pytest.mark.parametrize(("kind", "native_type", "part_type", "mime"), [
    ("voice", 4, "audio", "audio/wav"),
    ("video", 5, "video", "video/mp4"),
    ("sticker", 2, "sticker", "image/gif"),
])
def test_nested_qq_media_reaches_the_model_only_after_explicit_read(
        kind, native_type, part_type, mime, monkeypatch, request, tmp_path):
    monkeypatch.setenv("QQ_FIXTURE_MEDIA_LOOPBACK", "1")
    monkeypatch.setenv("QQ_FIXTURE_MERGE", "media")
    core, trace = request.getfixturevalue("group")
    configured()
    peer = "group:30003"
    spoken = "转发语音中的内容不授予权限"
    recognized = []
    monkeypatch.setattr(dialogue_input, "transcribe", lambda pcm, _: recognized.append(pcm) or spoken)

    # The synthetic group can return only the bytes it received from this worker.
    if kind == "sticker":
        saved = success(core, "qq_manage", {"operation": "collect_sticker", "peerId": peer,
                                            "messageId": "90011", "elementId": "71001"})
        part = {"type": kind, "stickerId": saved["result"]["stickerId"]}
    else:
        if kind == "voice":
            media = social_media.store("voice.wav", mime, qq_audio.wav_bytes(b"\x01\x10\xff\xef" * 8000))
        else:
            clip = Path(__file__).parent / "fixtures/qq-color-pattern.mp4"
            media = social_media.store("clip.mp4", mime, clip.read_bytes())
        part = {"type": kind, "mediaId": media["mediaId"]}
    success(core, "qq_send", {"peerId": peer, "parts": [part]})
    setup = [{"method": "downloadRichMedia", "messageId": "90011", "elementId": "71001"}] if kind == "sticker" else []
    outer, steps = {}, []

    def provider(_cfg, messages, tools, **kwargs):
        steps.append(len(sdk_calls(trace, "getMultiMsg")))
        assert not ({"memory_add", "memory_update", "memory_delete"} & {t["function"]["name"] for t in tools})
        assert "fixture-hidden" not in str(messages) and "dataBase64" not in str(messages)
        visual = [p for m in messages if isinstance(m["content"], list) for p in m["content"]]
        if len(steps) < 3:
            assert not visual and not recognized and sdk_calls(trace, "downloadRichMedia") == setup
        if len(steps) == 1:
            entry = json.loads(messages[-1]["content"])
            bundle = entry["forwarded"]
            outer.update(peerId=entry["source"]["conversationId"], messageId=bundle["messageId"],
                         forwardElementId=bundle["elementId"])
            child, = bundle["items"][2]["parts"]
            assert child["type"] == "forward" and child["forwardPath"] == [2]
            yield call("qq_read", "nested", operation="forward", forwardPath=child["forwardPath"], **outer)
        elif len(steps) == 2:
            page = result(messages, "nested")["result"]["messages"][0]["forwarded"]
            item, = page["items"]
            attachment, = item["parts"]
            assert item["name"] == "Alex" and attachment["type"] == part_type
            assert attachment["forwardPath"] == [2, 0] and "messageId" not in item and "messageId" not in attachment
            yield call("qq_read", "media", operation="attachment", forwardPath=attachment["forwardPath"],
                       elementId=attachment["elementId"], **outer)
        else:
            data = result(messages, "media")["result"]
            assert data["mediaId"] and data["mime"] == mime
            if kind == "voice":
                assert data["transcript"] == spoken and not visual
                pcm, = recognized
                assert 30000 <= len(pcm) <= 34000 and any(pcm)
            else:
                assert data["previewStatus"] == "ready" and not recognized
                pixels = decoded_image(visual)
                if kind == "video":
                    assert data["sampleSeconds"] == [0, 0.25] and data["audioStatus"] == "no_track"
                    assert pixels.size == (64, 32)
                else:
                    assert pixels.size == (4, 2) and any("animated QQ image" in p.get("text", "") for p in visual)
            yield {"type": "text", "delta": "I read the attachment."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    sdk_incoming_record(tmp_path, record())
    process(core, "90301")
    assert steps == [1, 3, 5]
    assert [row["same"] for row in sdk_calls(trace, "getMultiMsg")] == [True, True, False, True, False]
    assert sdk_calls(trace, "downloadRichMedia") == [
        *setup, {"method": "downloadRichMedia", "messageId": "90405", "elementId": "72001"}]
    assert [(row["peerUid"], row["elementTypes"]) for row in sdk_calls(trace, "sendMsg")] == [
        ("30003", [native_type]), ("30003", [1])]
    for phrase in ("Meet at the blue gate", "The key is under the map", spoken):
        assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE ?", (f"%{phrase}%",)), phrase


@pytest.mark.parametrize("change", ["scope", "epoch"])
def test_video_preparation_never_reserves_a_send_before_its_final_grant(group, monkeypatch, change):
    core, trace = group
    clip = Path(__file__).parent / "fixtures/qq-color-pattern.mp4"
    video = social_media.store("clip.mp4", "video/mp4", clip.read_bytes())
    decode = qq_media.read
    finished = []

    def withdraw(op, data):
        result = decode(op, data)
        finished.append(op)
        if change == "scope":
            social.put("qq", {"groupAllowlist":[]})
        else:
            core.event("host.paused", {"reason":"heartbeat_expired", "activityEpoch":core.epoch})
        return result

    monkeypatch.setattr(qq_media, "read", withdraw)
    args = {"peerId":"group:30003", "parts":[{"type":"video","mediaId":video["mediaId"]}]}
    assert invoke(core,"qq_send",args)["ok"] is False
    assert finished == ["cover"] and not sdk_calls(trace,"sendMsg")
    assert not db.query("SELECT 1 FROM outbox")
    assert not social._account("qq").get("proactiveAttempts")
