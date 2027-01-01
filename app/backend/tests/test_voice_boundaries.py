"""Exercise the local ASR delivery boundary without a model or microphone."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from app.services import dictation, speech_turn
from app.services.asr import Recognition, SpeechSegment
from app.services.microphone_stream import TranscriptDelivery


def recognize(parts, *, desktop, event="<|Speech|>", gap=0.64):
    async def exercise():
        now = 0.0
        result = []
        visit = SimpleNamespace(revision=9) if desktop else None

        async def send(message):
            result.append(message)

        decoder = SimpleNamespace(_decode=lambda data: Recognition(data.decode(), event))
        channel = TranscriptDelivery(send, True, desktop_visit=lambda: visit, audio_time=lambda: now)
        try:
            for text in parts:
                await channel.events([{"type": "speech_started"}])
                now += 0.6
                await channel.events([SpeechSegment(decoder, text.encode())])
                await asyncio.wait_for(channel.pending, timeout=2)
                await channel.events([])
                now += gap
                await channel.events([])
            await channel.drain()
            return [e for e in result if e["type"] != "speech_started"]
        finally:
            await channel.close()

    return asyncio.run(exercise())


@pytest.fixture
def spelling(monkeypatch):
    correct = AsyncMock(side_effect=lambda text: text)
    monkeypatch.setattr(dictation, "correct", correct)
    monkeypatch.setattr(dictation, "prewarm", lambda: None)
    return correct


@pytest.mark.parametrize("desktop", [False, True])
@pytest.mark.parametrize(
    "parts",
    [
        ("Hey, Alex, click the red button.",),
        ("K, Alex, open the window.",),
        ("Hey Alex: send the file.",),
        ("Hi, Dr. Smith, please check this.",),
        ("Hey, Dad, bring a towel.",),
        ("Siri: open the blinds.",),
        ("Alexa play music.",),
        ("Hey Google turn on the lights.",),
        ("小爱同学打开音乐。",),
        ("妈妈：帮我点一下。",),
        ("ミナさん：ここを押して。",),
        ("Hey Alex", "Click the red button."),
        ("Hey, Alex.", "Go to settings."),
        ("妈妈", "你能关一下窗户吗？"),
        ("お母さん", "閉じて。"),
        ("ねえ、ミナさん。", "こっちに来て。"),
        ("喂，妈妈。", "请帮我关灯。"),
        ("不是在跟你说话。",),
        ("我不是在跟你说话，去拿快递。",),
        ("Sorry, I wasn't talking to you.",),
        ("ごめん、君に言ってないよ。",),
    ],
)
def test_explicit_asides_only_offer_a_local_draft(parts, desktop, spelling):
    messages = recognize(parts, desktop=desktop)
    assert [m["type"] for m in messages] == ["speech_draft", "speech_discarded"]
    assert all(part in messages[0]["text"] for part in parts)
    assert messages[0]["utterance"] == messages[1]["utterance"] == len(parts)
    assert all(m.get("revision") == (9 if desktop else None) for m in messages)
    spelling.assert_not_called()


@pytest.mark.parametrize(
    "text",
    [
        "Hey, listen, can we talk?",
        "Hey, thanks, that worked!",
        "Hey again, what did you mean?",
        "Hey Alex is a great song.",
        "Hey, momo, let's talk.",
        "I told Alex to come in.",
        "Alexa is a name.",
        "Please translate “I wasn't talking to you.”",
        "I wasn't talking to you about it.",
        "我想问「不是在跟你说话」这句怎么翻译？",
        "妈妈说她回来啦。",
        "妈妈",
        "你认识小爱同学吗？",
        "小爱同学是什么？",
        "モモさん、ここを押して。",
        "お母さんの誕生日はいつ？",
        "把窗户关一下。",
        "Come and get your food.",
        "もうご飯だよ。",
        "Click the next button.",
    ],
)
def test_direct_discussion_and_indistinguishable_speech_still_finish_once(text, spelling):
    messages = recognize((text,), desktop=False)
    assert [m["type"] for m in messages] == ["transcript"]
    assert messages[0]["text"] == text
    assert spelling.await_count <= 1


@pytest.mark.parametrize("tag", ["<|BGM|>", "<|Sing|>", "<|nospeech|>", "<|Cough|>"])
def test_background_label_outweighs_command_text(tag, spelling):
    events = recognize(("Open the menu.",), desktop=True, event=tag)
    assert [e["type"] for e in events] == ["speech_draft", "speech_discarded"]
    spelling.assert_not_called()


@pytest.mark.parametrize("tag", ["<|Speech_Noise|>", "<|Speech|>", "", "<|Unknown|>"])
def test_missing_or_ambiguous_sound_tag_does_not_hide_speech(tag, spelling):
    text = "Could you open the menu?"
    events = recognize((text,), desktop=False, event=tag)
    assert [(e["type"], e["text"]) for e in events] == [("transcript", text)]
    spelling.assert_awaited_once_with(text)


@pytest.mark.parametrize(
    "parts",
    [
        ("お 母さん、窓 を 閉め て。",),
        ("ねえ、ミ ナ さん、窓を閉めて。",),
        ("Okay, Dad, can you help me?",),
        ("妈妈帮我把灯关上。",),
        ("ごめん、君 に 言 って な いよ。",),
        ("Close the window. Sorry, I wasn't talking to you.",),
        ("Hey,", "Alex,", "please open the door."),
    ],
)
def test_spoken_spacing_and_attached_addresses(parts, spelling):
    result = recognize(parts, desktop=True)
    assert [e["type"] for e in result] == ["speech_draft", "speech_discarded"]
    spelling.assert_not_called()


@pytest.mark.parametrize(
    "phrase",
    [
        "妈妈请假了吗？",
        "妈妈请客是不是很贵？",
        "妈妈请我吃饭。",
        "妈妈帮我把窗户关上了！",
        "妈妈帮我买了个蛋糕。",
        "我不是在跟你说话吗？",
        "妈妈帮我关灯了。",
        "你刚才说的是「妈妈，帮我把门关上」吗？",
        "小爱同学打开音乐的功能怎么做？",
        "He said, I wasn't talking to you.",
        "I'm not talking to you about the weather.",
        "Alexa, Siri and Google are wake words.",
        "Alexa plays music well.",
        "Mom, Dad and I went out.",
        "お 母 さん の こと、知ってる？",
        "みんなで行こう。",
        "ねえ、モ モ さん、続けて。",
        "「ごめん、君に言ってないよ。」と書いて。",
    ],
)
def test_aside_detection_does_not_rewrite_reports_lists_or_questions(phrase, spelling):
    result = recognize((phrase,), desktop=True)
    assert [e["type"] for e in result] == ["transcript"]
    assert result[0]["text"] == phrase


@pytest.mark.parametrize(
    "phrase",
    [
        "Tell them “go. I was not talking to you.”",
        "你是不是在跟我说话？",
        "Hey Alex was the phrase.",
        "Can you tell Mom to open the window?",
        "Hey, Alex is the name of my friend.",
        "妈妈说你能帮我吗？",
        "お母さんはどこ？",
    ],
)
def test_mentions_do_not_establish_a_new_addressee(phrase, spelling):
    messages = recognize((phrase,), desktop=False)
    assert [msg["type"] for msg in messages] == ["transcript"]
    assert messages[0]["text"] == phrase


def test_other_address_does_not_poison_the_next_independent_request(spelling):
    async def exercise():
        seen = []

        async def send(item):
            seen.append(item)

        voice = SimpleNamespace(_decode=lambda b: Recognition(b.decode()))
        channel = TranscriptDelivery(send, True)
        try:
            for text in ("Hey, Alex, open this.", "What is this?"):
                await channel.events([{"type": "speech_started"}, SpeechSegment(voice, text.encode())])
                await channel.drain()
            assert [item["type"] for item in seen] == [
                "speech_started",
                "speech_draft",
                "speech_discarded",
                "speech_started",
                "transcript",
            ]
            assert seen[-1] == {"type": "transcript", "text": "What is this?", "sequence": 2, "utterance": 2}
            spelling.assert_awaited_once_with("What is this?")
        finally:
            await channel.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("desktop", [False, True])
@pytest.mark.parametrize(
    "parts",
    [
        ("Hey, Alex,", "please", "click the red button."),
        ("Hey", "Alex, please", "send this."),
        ("妈妈，", "麻烦你", "帮我点一下。"),
        ("Hey Alex, I want you to", "click the red button."),
        ("妈妈，帮我把", "这张照片发给他。"),
        ("お母さん、これを", "クリックして。"),
        ("Hey", "Alex, please send this."),
        ("妈妈，", "帮我点确认。"),
    ],
)
def test_cut_does_not_strip_the_addressee_from_a_following_command(parts, desktop, spelling):
    messages = recognize(parts, desktop=desktop)
    assert [e["type"] for e in messages] == ["speech_draft", "speech_discarded"]
    assert all(part in messages[0]["text"] for part in parts)
    spelling.assert_not_called()


@pytest.mark.parametrize(
    "parts",
    [
        ("Translate “", "Hey Alex, can we talk?", "” into Chinese."),
        ("「この言葉を言って、", "お母さん、窓を閉めて。", "」と書いて。"),
        ("请翻译“", "妈妈，开一下灯。", "”这句话。"),
        ("He said,", "Hey Alex, send the file."),
        ("他刚刚说，", "我不是在跟你说话。"),
    ],
)
def test_quoted_asides_stay_with_the_speakers_actual_request(parts, spelling):
    messages = recognize(parts, desktop=False, gap=0.2)
    assert len(messages) == 1 and messages[0]["type"] == "transcript"
    assert all(part in messages[0]["text"] for part in parts)


@pytest.mark.parametrize("desktop", [True, False])
@pytest.mark.parametrize(
    "phrase",
    [
        "现在几点了？",
        "请问现在几点？",
        "今天几点钟？",
        "你知道现在是几点吗？",
        "现在 几 点 了?",
    ],
)
def test_pure_clock_question_does_not_use_the_click_delay(phrase, desktop):
    assert speech_turn.patience(phrase, desktop=desktop) == speech_turn.QUESTION


@pytest.mark.parametrize(
    "text",
    [
        "点这里吗？",
        "现在几点按确定？",
        "几点打开文件？",
        "几点钟取消闹钟？",
        "现在几点？帮我打开设置。",
        "现在几点发给他们？",
        "几点帮我点外卖？",
        "先点“几点了？”",
        "现在几点。",
        "几点",
        "打开时钟，",
        "Do not.",
        "不要。",
        "絶対に。",
    ],
)
def test_clock_shortcut_never_shortens_an_action_or_incomplete_phrase(text):
    assert speech_turn.patience(text, desktop=True) == speech_turn.CONTINUATION


@pytest.mark.parametrize(
    "text,interval", [("请打开设置。", 0.800), ("很高兴认识你。", 0.320), ("What time is it?", 0.080)]
)
def test_exact_audio_frame_deadline_never_rounds_to_a_later_packet(text, interval):
    async def exercise():
        # Times are derived from the receiver's 16 kHz sample counter.
        now = 0
        out = []
        voice = SimpleNamespace(_decode=lambda b: Recognition(b.decode()))

        async def send(event):
            out.append(event)

        def audio_time():
            return now / 16000

        for frame in (1, 7, 53, 107, 200, 5201):
            delivery = TranscriptDelivery(send, False, audio_time=audio_time)
            try:
                out.clear()
                now = frame * 512
                await delivery.events([{"type": "speech_started"}, SpeechSegment(voice, text.encode())])
                await delivery.pending
                await delivery.events([])
                now += round(interval * 16000) - 1
                await delivery.events([])
                assert [e["type"] for e in out] == ["speech_started"]
                now += 1
                await delivery.events([])
                assert [e["type"] for e in out] == ["speech_started", "transcript"]
                assert out[-1]["text"] == text
            finally:
                await delivery.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("phrase", ["好的。", "Yeah.", "はい。", "可以。", "No.", "好"])
def test_confirmation_while_desktop_is_armed_keeps_the_retraction_window(phrase):
    assert speech_turn.patience(phrase, desktop=True) == speech_turn.CONTINUATION


@pytest.mark.parametrize("same_audio", [True, False])
def test_action_preview_is_never_a_stable_instruction(spelling, same_audio):
    """A preview can be usable for ASR and still be wrong for the whole turn."""

    async def exercise():
        decoded, sent = [], []

        async def send(message):
            sent.append(message)

        def decode(samples):
            decoded.append(samples)
            return Recognition(samples.decode())

        visit = SimpleNamespace(revision=12)
        channel = TranscriptDelivery(send, True, desktop_visit=lambda: visit, audio_time=lambda: 0.0)
        voice = SimpleNamespace(_decode=decode)
        first = "点一下删除按钮。".encode()
        second = "不对，先别点删除。".encode()
        onset = {"type": "speech_started"}
        try:
            await channel.events([onset, SpeechSegment(voice, first, preview=True)])
            await asyncio.wait_for(channel._preview[1], 2)
            assert sent == [onset] and decoded == [first]
            spelling.assert_not_called()
            if same_audio:
                # Exact PCM reuse saves a decode. It must not publish the
                # complete first clause during the reversal window.
                await channel.events([SpeechSegment(voice, first)])
                await channel.pending
                await channel.events([])
                assert decoded == [first] and sent == [onset]
                spelling.assert_not_called()
                await channel.events([onset, SpeechSegment(voice, second)])
            else:
                # If VAD joined a short pause the authoritative slice supersedes it.
                await channel.events([SpeechSegment(voice, first + second)])
            await channel.drain()
            assert decoded == [first, second if same_audio else first + second]
            (final,) = [e["text"] for e in sent if e["type"] == "transcript"]
            assert final.endswith(second.decode()) and speech_turn.urgent(final)
            assert [e["text"] for e in sent if e["type"] == "speech_draft"] == (
                [first.decode()] if same_audio else []
            )
            spelling.assert_not_called()
        finally:
            await channel.close()

    asyncio.run(exercise())
