"""ACT stream: chunk boundaries, invalid controls and independent channels."""

import pytest

from app.services import prompt_projection
from app.core.performance import ActStream
from app.core.sentences import SentenceStream


def parse(text, size=1):
    stream = ActStream()
    out = []
    for i in range(0, len(text), size):
        out.extend(stream.push(text[i : i + size]))
    out.extend(stream.flush())
    plain = "".join(token for token in out if isinstance(token, str))
    return plain, [token for token in out if isinstance(token, dict)]


def test_act_is_removed_from_text_for_any_chunk_size():
    source = '前😊<|ACT {"expression":{"name":"happy","intensity":0.8},"motion":"show-letter"}|>后。'
    for size in (1, 2, 7, len(source)):
        plain, acts = parse(source, size)
        assert plain == "前😊后。"
        assert acts == [
            {"expression": {"name": "happy", "intensity": 0.8}, "motion": "show-letter"}
        ]


def test_invalid_channel_does_not_discard_valid_expression():
    assert parse('<|ACT {"expression":null,"motion":42}|>')[1] == [{"expression": None}]
    assert parse('<|ACT {"expression":{"name":"x","intensity":9}}|>')[1] == [
        {"expression": {"name": "x", "intensity": 1.0}}
    ]


def test_malformed_truncated_and_oversize_controls_do_not_leak():
    assert parse("甲<|ACT bad|>乙")[0] == "甲乙"
    assert parse("甲<|ACT {")[0] == "甲"
    assert parse("甲<|ACT " + "x" * 3000 + "|>乙")[0] == "甲乙"
    assert parse('甲<|ACT {"x":"bad<|ACT {"expression":null}|>乙') == (
        "甲乙",
        [{"expression": None}],
    )
    assert parse("a < b")[0] == "a < b"


def test_act_json_string_can_contain_delimiter():
    assert parse('<|ACT {"expression":{"name":"a|>b"}}|>')[1] == [
        {"expression": {"name": "a|>b", "intensity": 1.0}}
    ]


def test_sentence_cues_keep_codepoint_offsets_and_control_only_tail():
    text = '前😊<|ACT {"expression":{"name":"happy"}}|>后。<|ACT {"expression":null}|>'
    whole = None
    for size in (1, 2, 13, len(text)):
        stream = SentenceStream()
        out = []
        for i in range(0, len(text), size):
            out.extend(stream.push(text[i : i + size]))
        out.extend(stream.flush())
        result = [(s.text, [(c.offset, c.payload) for c in s.cues]) for s in out]
        assert result == [
            ("前😊后。", [(2, {"expression": {"name": "happy", "intensity": 1.0}})]),
            ("", [(0, {"expression": None})]),
        ]
        assert result == (whole or result)
        whole = result


def _presentation():
    return {
        "avatarId": "momo-k1", "revision": "r1",
        "expressionState": {"name": None, "intensity": 0},
    }


def test_stage_example_plays_two_expressions_in_one_utterance_across_stream_boundaries():
    from app.core.state import normalize_state

    messages = prompt_projection.build_messages(normalize_state({}), "hello", _presentation())
    line = next(line for line in messages[0]["content"].splitlines() if line.startswith("<|ACT happy|>Welcome back,"))
    for size in (1, 2, 7, len(line)):
        stream = SentenceStream(model_boundaries=True)
        parts = []
        for i in range(0, len(line), size):
            parts.extend(stream.push(line[i : i + size]))
        parts.extend(stream.flush())
        assert len(parts) == 1
        sentence = parts[0]
        assert sentence.text == "Welcome back, how was your day?"
        assert [(cue.offset, cue.payload["expression"]["name"]) for cue in sentence.cues] == [
            (0, "happy"), (sentence.text.index("how"), "curious")
        ]
        assert not sentence.starts_segment


def test_single_sentence_direction_stays_local_and_does_not_survive_compaction():
    from app.core.state import normalize_state
    from app.services.prompt import SINGLE_SENTENCE

    state = normalize_state({})

    def directions(**options):
        messages = prompt_projection.build_messages(state, "hello", _presentation(), **options)
        return "\n".join(m["content"] for m in messages if m["role"] == "system")

    assert directions().count(SINGLE_SENTENCE) == 1
    assert SINGLE_SENTENCE not in directions(compact_performance=True)
    assert SINGLE_SENTENCE not in directions(observation={"kind": "screen"})
    assert "<|ACT " not in directions(source="qq")
    assert "<|ACT " not in directions(source="virtual")


def test_character_cues_use_only_fixed_names_and_keep_valid_channels():
    from app.core.performance import allowed_act
    from app.contracts.portraits import FACES, GESTURES, PORTRAITS

    for avatar_id in PORTRAITS:
        view = {**_presentation(), "avatarId": avatar_id}
        for name in FACES:
            for motion in GESTURES:
                act = {"expression": {"name": name, "intensity": 0.5}, "motion": motion}
                assert allowed_act(act, view) == act
        mixed = {"expression": {"name": "unknown"}, "motion": "unknown", "mood": "quiet", "extra": "untrusted"}
        assert allowed_act(mixed, view) == {"mood": "quiet"}
        assert allowed_act({"expression": None, "motion": "unknown"}, view) == {"expression": None}
    assert allowed_act({"music": "next"}, {"avatarId": "untrusted"}) == {}


def test_control_only_round_is_not_written_as_empty_history(monkeypatch):
    from app.services import llm
    from app.services import turn, checkpoint

    def fake(*args, **kwargs):
        yield {"type": "text", "delta": '<|ACT {"expression":null}|>'}

    monkeypatch.setattr(llm, "chat_stream", fake)
    events = list(turn.run_turn("你好", _presentation()))
    assert events[0]["text"] == "" and events[0]["cues"][0]["expression"] is None
    # Controls alone do not constitute a spoken reply or keep an unanswered input.
    assert checkpoint.live_messages() == []


def test_surrounding_whitespace_does_not_erase_control_only_output():
    from app.core.sentences import split_sentences

    out = split_sentences('\n<|ACT {"expression":null}|>\n')
    assert len(out) == 1 and out[0].text == ""
    assert out[0].cues[0].payload == {"expression": None}


def test_performance_reminder_precedes_input_without_replaying_stored_history():
    from app.core.state import normalize_state
    from app.services import checkpoint

    checkpoint.begin_turn("before", checkpoint.generation(), "")
    checkpoint.append_sentence("previous plain reply", checkpoint.generation(), "")
    checkpoint.acknowledge(
        checkpoint.current_run(checkpoint.generation(), ""),
        "previous plain reply",
        checkpoint.generation(),
    )
    messages = prompt_projection.build_messages(normalize_state({}), "now", _presentation())
    assert all(message["role"] != "assistant" for message in messages)
    reminder = next(i for i, message in enumerate(messages) if message["role"] == "system" and "Live performance mode remains active" in message["content"])
    assert reminder < len(messages) - 1
    assert "<|ACT " in messages[reminder]["content"]
    assert "Current reply channel: chat" in messages[-2]["content"]
    assert messages[-1] == {"role": "user", "content": "now"}
    assert checkpoint.live_messages()[-1]["text"] == "previous plain reply"


@pytest.mark.parametrize("overrides", [
    {"avatarId": "imported"}, {"revision": ""},
    {"motions": [{"name": "show-letter", "desc": "untrusted"}]},
    {"expressions": []},
    {"expressionState": {"name": "unknown"}},
    {"expressionState": {"name": "happy", "intensity": True}},
    {"expressionState": {"intensity": 1.1}},
    {"expressionState": {"intensity": -1}},
    {"expressionState": {"desc": "untrusted"}},
])
def test_all_entrypoints_reject_untrusted_presentation(overrides):
    from app.api.chat import ChatIn, PresentationIn, ScreenReactionIn
    from app.api.onboarding import OpeningIn
    from pydantic import ValidationError

    view = _presentation()
    assert PresentationIn.model_validate(view).model_dump() == view
    client = {"clientId": "fixture", "leaseId": "fixture"}
    for request, fields in [(ChatIn, client), (OpeningIn, client), (ScreenReactionIn, {**client, "generation": 1})]:
        request.model_validate({**fields, "presentation": view})
        with pytest.raises(ValidationError):
            request.model_validate({**fields, "presentation": {**view, **overrides}})


def test_music_mood_is_bounded_and_not_spoken():
    from app.core.performance import allowed_act
    presentation = _presentation()
    for mood in ('neutral','bright','quiet','comfort'):
        plain, acts=parse('<|ACT {"mood":"'+mood+'"}|>I am here.')
        assert plain=='I am here.' and acts==[{'mood':mood}]
        assert allowed_act(acts[0],presentation)=={'mood':mood}
        assert allowed_act(acts[0],None)=={}
    assert parse('<|ACT {"mood":"https://example.com/audio"}|>Hello')==('Hello',[])
    assert parse('<|ACT {"mood":[],"expression":null}|>')[1]==[{'expression':None}]


def test_explicit_music_commands_are_bounded_local_and_hidden():
    from typing import get_args
    from app.contracts.music import Track
    from app.core.performance import allowed_act, MUSIC_COMMANDS
    from app.services.prompt import build_system_prompt
    from app.core.state import normalize_state
    presentation = _presentation()
    for command in MUSIC_COMMANDS:
        plain, acts = parse('<|ACT {"music":"'+command+'"}|>Okay.')
        assert plain == 'Okay.' and acts == [{'music': command}]
        assert allowed_act(acts[0], presentation) == acts[0]
        assert allowed_act(acts[0], None) == {}
    for value in ('[]', '"https://example.com/music"', '123'):
        assert parse('<|ACT {"music":'+value+'}|>Hi') == ('Hi', [])
    prompt = build_system_prompt(normalize_state({}), [], presentation)
    assert 'You CAN control' in prompt and '"music":"next"' in prompt
    for track in get_args(Track):
        assert f"{track} (" in prompt
    assert 'You CAN control' not in build_system_prompt(normalize_state({}), [], None)


def test_act_does_not_lose_dialogue_after_bad_numeric_channels():
    huge = "9" * 500
    text = 'A<|ACT {"expression":{"name":"concern","duration":' + huge + '},"motion":"open-journal"}|>B'
    assert parse(text) == ("AB", [{"motion": "open-journal"}])


@pytest.mark.parametrize("avatar_id", ["momo-k1", "momo-k2"])
def test_scripted_opening_uses_builtin_cues_without_a_catalog(avatar_id):
    from app.core import state
    from app.services import onboarding

    profile = state.load()
    profile["settings"]["llm"] = {"url": "https://example.test", "model": "test", "key": ""}
    state.write_state(profile)
    opening = onboarding.opening({**_presentation(), "avatarId": avatar_id})
    assert [row["cues"][0]["expression"]["name"] for row in opening] == ["happy", "curious"]


def test_prompt_refresh_replaces_the_current_face_without_replaying_client_fields():
    from app.core.state import normalize_state
    view = _presentation()
    view["expressionState"] = {"name": "concern", "intensity": 0.75, "desc": "untrusted face"}
    conversation = prompt_projection.build_messages(normalize_state({}), "go on", view)
    for compact in (False, True):
        conversation.compact_performance = compact
        conversation.refresh()
        system = "\n".join(message["content"] for message in conversation if message["role"] == "system")
        assert system.count("Current face: concern, intensity 0.75") == 1
        assert system.count("# Performance direction") == 1
        assert "untrusted face" not in system


@pytest.mark.parametrize('width', [1, 2, 5, 64])
def test_closing_bracket_without_pipe_keeps_the_following_spoken_words(width):
    # Observed from a local provider. The whole line used to disappear.
    face = '{"expression":{"name":"happy"}}'
    raw = '<|ACT ' + face + '>你回来啦！<|ACT {"motion":"show-letter"}|>有你的信。'
    assert parse(raw, width) == (
        "你回来啦！有你的信。",
        [{"expression": {"name": "happy", "intensity": 1.0}}, {"motion": "show-letter"}],
    )
    assert parse('甲<|ACT {"x":"}>","expression":null}|>乙', width) == (
        "甲乙", [{"expression": None}],
    )


@pytest.mark.parametrize("width", [1, 2, 7, 80])
def test_short_direction_has_a_closed_vocabulary_and_never_becomes_speech(width):
    from app.contracts.portraits import FACES, GESTURES

    for face in FACES:
        for prop in GESTURES:
            source = f"<|ACT {face}|>嗨，<|ACT {prop}|>你看。<|ACT neutral|>"
            assert parse(source, width) == (
                "嗨，你看。",
                [{"expression": {"name": face, "intensity": 1}}, {"motion": prop}, {"expression": None}],
            )
    assert parse("<|ACT shy>谢谢！", width) == ("谢谢！", [{"expression":{"name":"shy", "intensity":1.0}}])
    assert parse("A<|ACT unrecognized|>B<|ACT music|>C", width) == ("ABC", [])
