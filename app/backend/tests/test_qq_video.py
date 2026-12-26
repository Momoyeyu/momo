import io

import pytest


def test_reads_real_mp4_frame_and_duration_from_bytes():
    import av
    from PIL import Image
    from app.services.qq_video import inspect_mp4

    buf = io.BytesIO()
    with av.open(buf, 'w', format='mp4') as container:
        stream = container.add_stream('mpeg4', rate=5)
        stream.width, stream.height, stream.pix_fmt = 48, 32, 'yuv420p'
        for _ in range(5):
            frame = av.VideoFrame.from_image(Image.new('RGB', (48, 32), 'red'))
            container.mux(stream.encode(frame))
        container.mux(stream.encode())
    info = inspect_mp4(buf.getvalue())
    assert (info['width'], info['height']) == (48, 32)
    assert info['duration'] == pytest.approx(1)
    with Image.open(io.BytesIO(info['thumbnail'])) as cover:
        assert cover.format == 'JPEG'
        red, green, _ = cover.getpixel((10, 10))
        assert red > 200 and green < 40


def test_rejects_non_video_and_truncated_container():
    from app.services.qq_video import inspect_mp4
    for sample in (b'not a movie', b'\x00\x00\x00\x18ftypisom' + bytes(16)):
        with pytest.raises(ValueError):
            inspect_mp4(sample)


def test_native_video_uses_png_cover_and_preserves_fractional_duration():
    import base64
    from pathlib import Path
    from app.services.qq_video import pack_video
    data = (Path(__file__).parent / 'fixtures/qq-color-pattern.mp4').read_bytes()
    packed = pack_video({'mime':'video/mp4','name':'clip.mp4','dataBase64':base64.b64encode(data).decode()})
    assert base64.b64decode(packed['thumbBase64']).startswith(b'\x89PNG\r\n\x1a\n')
    assert packed['duration'] == 0.5



def make_clip(colors=("red","blue","yellow")):
    import av
    from PIL import Image
    buf = io.BytesIO()
    with av.open(buf, "w", format="mp4") as container:
        stream = container.add_stream("mpeg4", rate=5)
        stream.width, stream.height, stream.pix_fmt = 80, 48, "yuv420p"
        for color in colors:
            for _ in range(5):
                frame = av.VideoFrame.from_image(Image.new("RGB", (80, 48), color))
                container.mux(stream.encode(frame))
        container.mux(stream.encode())
    return buf.getvalue()


def test_preview_preserves_temporal_order_and_reports_actual_samples():
    from PIL import Image
    from app.services.qq_video import sample_mp4
    result = sample_mp4(make_clip())
    assert result["duration"] == 3
    assert result["sampleSeconds"] == [0, 1.6, 2.8]
    with Image.open(io.BytesIO(result["thumbnail"])) as strip:
        assert strip.size == (240, 48)
        for i, expected in enumerate(((255,0,0),(0,0,255),(255,255,0))):
            pixel = strip.getpixel((i*80+40, 24))
            assert max(abs(a-b) for a,b in zip(pixel,expected)) <= 12
    with pytest.raises(ValueError):
        sample_mp4(b'not a clip')


def test_short_video_has_no_repeated_frames_or_fake_timestamps():
    from pathlib import Path
    from app.services.qq_video import sample_mp4
    sample = sample_mp4((Path(__file__).parent/"fixtures/qq-color-pattern.mp4").read_bytes())
    assert sample["duration"] == 0.5
    assert sample["sampleSeconds"] == [0, 0.25]


@pytest.mark.parametrize("with_vision", [False, True])
def test_current_qq_video_checks_identity_turn_and_revocation(with_vision, enabled_qq_mod):
    import base64
    from app.services import dialogue_input, vision
    from app.services.coordinator import Coordinator
    from app.services.social import social, SocialError
    from app.services.run_context import current_run
    from conftest import configured_native_social
    from test_vision import configured

    if with_vision:
        cfg = configured()
    account = configured_native_social(social, permissions={"groups":True},groupAllowlist=[{"peerId":"30003"}])
    core = Coordinator()
    peer = "group:30003"
    audience = social._audience(social._account("qq"),peer)
    refs = [{"kind":"video","elementId":str(i),"messageId":"40"} for i in range(3)]
    row = core.enqueue("qq",account["accountId"],"test-video","watch",self_id="10001",sender_id="20002",peer_id=peer,
                       policy_revision=str(account["policyRevision"]), audience=audience, attachments=refs)
    calls = []
    def fetch(args):
        calls.append(args["elementId"])
        social.authorize_action("media.incoming",args,audience=audience)
        raw = make_clip() if args["elementId"]=="1" else b"invalid"
        return {"result":{"kind":"video","mime":"video/mp4","dataBase64":base64.b64encode(raw).decode()}}

    token = current_run.set(row["run_id"])
    try:
        content = dialogue_input.from_inbox(row,fetch)
        assert any("video attachment" in n for n in content.notes)
        if not with_vision:
            assert not calls and not content.images
            return
        assert len(content.images)==1 and calls == ["0","1"]
        assert any("unavailable" in n for n in content.notes)
        with pytest.raises(SocialError):
            social.authorize_action("media.incoming",{"messageId":"40","elementId":"99","peerId":peer},audience=audience)
        msg = {"role":"user","content":vision.parts("watch",content.images,audience=audience,cfg=cfg)}
        decoded = vision.materialize([msg],cfg,audience)[0]["content"]
        assert any("Sampled frames" in p.get("text","") for p in decoded)
        assert sum(p["type"]=="image_url" for p in decoded)==1
        social.put("qq",{"allowlistEnabled":True,"allowlist":[]})
        with pytest.raises(vision.VisionError):
            vision.materialize([msg],cfg,audience)
    finally:
        current_run.reset(token)


def test_video_audio_is_only_transcribed_on_demand_and_never_replaces_the_original(monkeypatch):
    import av
    import base64
    from PIL import Image
    from app.services import dialogue_input, social_media
    from app.services.social import social
    from conftest import configured_native_social

    configured_native_social(social)
    clip = io.BytesIO()
    with av.open(clip, "w", format="mp4") as container:
        video = container.add_stream("mpeg4", rate=5)
        video.width, video.height, video.pix_fmt = 48, 32, "yuv420p"
        audio = container.add_stream("aac", rate=48000)
        audio.layout = "mono"
        for _ in range(5):
            container.mux(video.encode(av.VideoFrame.from_image(Image.new("RGB", (48, 32), "green"))))
            frame = av.AudioFrame(format="s16", layout="mono", samples=9600)
            frame.sample_rate = 48000
            frame.planes[0].update(b"\x16\x01" * 9600)
            container.mux(audio.encode(frame))
        container.mux(video.encode())
        container.mux(audio.encode())
    calls = []
    def recognize(pcm, _lang):
        calls.append(len(pcm))
        return 'Test recording.'
    monkeypatch.setattr(dialogue_input, "transcribe", recognize)

    def inspect(data, message):
        result = dict(name="clip.mp4", mime="video/mp4", kind="video", dataBase64=base64.b64encode(data).decode())
        scope = dict(social_media.binding(), peerId="20002", params={"messageId": message, "elementId": "7"})
        row = social_media.store_result(result, audience="test", expected=scope)
        assert base64.b64decode(social_media.payload(row["mediaId"], audience="test")["dataBase64"]) == data
        return row

    assert inspect(make_clip(), "1")["audioStatus"] == "no_track"
    assert not calls
    row = inspect(clip.getvalue(), "2")
    assert row["transcript"] == "Test recording." and row["audioStatus"] == "transcribed"
    assert len(calls) == 1 and 31000 < calls[0] < 34000
    monkeypatch.setattr(dialogue_input, "transcribe", lambda *args: (_ for _ in ()).throw(ValueError()))
    row = inspect(clip.getvalue(), "3")
    assert row["audioStatus"] == "unavailable" and row["sampleSeconds"]
    assert "transcript" not in row


def test_a_new_read_recognizes_video_in_a_legacy_generic_attachment_without_duplication():
    from app.services import qq_video, social_media
    from app.services.social import social
    from conftest import configured_native_social
    import base64

    configured_native_social(social)
    video = make_clip()
    raw = base64.b64encode(video).decode()
    source = ["20002", "17", "2"]
    grant = dict(social_media.binding(), peerId=source[0], params={"messageId": source[1], "elementId": source[2]})
    cached = social_media.store("海边.mp4", "application/octet-stream", video, audience="friend", source_ref=source)
    update = social_media.store_result({"name": "海边.mp4", "mime": "application/octet-stream", "dataBase64": raw},
                                       audience="friend", expected=grant)
    assert update["mediaId"] == cached["mediaId"] and update["mime"] == "video/mp4"
    assert update["sampleSeconds"] and update["audioStatus"] == "no_track"
    payload = social_media.payload(cached["mediaId"], audience="friend", expected=grant)
    assert payload["mime"] == "video/mp4" and payload["dataBase64"] == raw
    assert qq_video.pack_video(payload)["type"] == "video"
    assert len(list(social_media._root().glob("*.bin"))) == 1
    assert not social_media.listing()
