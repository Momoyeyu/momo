"""ReAct loop：llm mock（首轮 tool_call → 次轮文本）、error 路径、history 落盘。"""

from __future__ import annotations

import json
import pytest

from app.services import llm
from app.services import checkpoint, turn, prompt_projection


def acknowledge_events(events):
    observed = {}
    for event in events:
        if event.get("t") != "sentence" or not event.get("runId"):
            continue
        rid = event["runId"]
        observed[rid] = observed.get(rid, "") + event["text"]
        checkpoint.acknowledge(rid, observed[rid], event["generation"])


def _tool_call(name: str, args: str = "{}", call_id: str = "call_1"):
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": args},
    }


def test_react_tool_then_text(monkeypatch):
    seen_messages = []

    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        seen_messages.append(list(messages))
        assert tools  # tools 声明已传
        if len(seen_messages) == 1:
            yield {"type": "tool_calls", "calls": [_tool_call("common_time")]}
            return
        yield {
            "type": "text",
            "delta": '你好呀。<|ACT {"expression":{"name":"开心"}}|>今天很开心！',
        }

    monkeypatch.setattr(llm, "chat_stream", fake_chat)

    events = list(
        turn.run_turn(
            "在吗",
            {
                "avatarId": "a",
                "revision": "r",
                "expressions": [{"name": "开心", "desc": ""}],
                "motions": [],
                "expressionState": {"name": None, "intensity": 0},
            },
        )
    )
    acknowledge_events(events)

    # 句事件：唯一口径切句，正文剥离指令，指令随 dirs 下发
    sents = [e for e in events if e["t"] == "sentence"]
    assert [(e["no"], e["text"]) for e in sents] == [
        (0, "你好呀。"),
        (1, "今天很开心！"),
    ]
    assert sents[0]["cues"] == []
    assert sents[1]["cues"] == [
        {"id": "1:0", "offset": 0, "expression": {"name": "开心", "intensity": 1.0}}
    ]

    # 第二轮 messages 带 tool 结果（common_time → utc+tz JSON）
    tool_msgs = [m for m in seen_messages[-1] if m.get("role") == "tool"]
    assert len(tool_msgs) == 1
    assert tool_msgs[0]["tool_call_id"] == "call_1"
    payload = json.loads(tool_msgs[0]["content"])
    assert "utc" in payload and "tz" in payload

    # 句级落账：一回合两句 = 两行 assistant（回合边界由其后的 user 行界定）
    h = checkpoint.live_messages()
    assert [m["role"] for m in h] == ["user", "assistant", "assistant"]
    assert h[0]["text"] == "在吗"
    assert h[1]["text"] == "你好呀。"
    assert h[2]["text"] == "今天很开心！"


def test_llm_error_yields_error_event(monkeypatch):
    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        raise llm.LlmError("llm unreachable")

    monkeypatch.setattr(llm, "chat_stream", fake_chat)
    events = list(turn.run_turn("hi"))
    acknowledge_events(events)
    assert events == [{"t": "error", "message": "llm unreachable", "service": "llm"}]


def test_max_rounds_without_content(monkeypatch):
    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        yield {"type": "tool_calls", "calls": [_tool_call("common_time")]}

    monkeypatch.setattr(llm, "chat_stream", fake_chat)
    events = list(turn.run_turn("hi"))
    acknowledge_events(events)
    assert len(events) == 1
    assert events[0]["t"] == "error"
    assert "5 rounds" in events[0]["message"]


def test_tool_memory_ops_via_react(monkeypatch):
    """tool_call 走真实 memory 层：add 成功、delete 未知 id 返回说明文本。"""
    rounds = []

    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        rounds.append(list(messages))
        n = len(rounds)
        if n == 1:
            yield {
                "type": "tool_calls",
                "calls": [
                    _tool_call("memory_add", '{"content": "用户喜欢草莓"}', "c1")
                ],
            }
            return
        if n == 2:
            yield {
                "type": "tool_calls",
                "calls": [_tool_call("memory_delete", '{"id": "nope"}', "c2")],
            }
            return
        yield {"type": "text", "delta": "记好了！"}

    monkeypatch.setattr(llm, "chat_stream", fake_chat)
    events = list(turn.run_turn("帮我记一下"))
    acknowledge_events(events)
    assert [e["text"] for e in events if e["t"] == "sentence"] == ["记好了！"]

    tool_msgs = [m for m in rounds[-1] if m.get("role") == "tool"]
    assert json.loads(tool_msgs[0]["content"])["ok"] is True
    assert "不存在" in tool_msgs[1]["content"]

    from app.services import memory

    assert memory.list_memories()[0]["content"] == "用户喜欢草莓"


def test_tool_memory_update_dispatch():
    """memory_update 走 edit_memory：更新成功 / pinned 行 → 拒绝文本。"""
    from app.services import memory
    from app.services.capability import run_call

    mem = memory.add_memory("旧事实")
    msg = run_call(
        _tool_call(
            "memory_update",
            json.dumps({"id": mem["id"], "content": "新事实"}),
            "c1",
        ),
    )
    assert json.loads(msg["content"])["ok"] is True
    assert memory.list_memories()[0]["content"] == "新事实"

    pin = memory.add_memory("用户叫夜羽", pinned=True)
    msg = run_call(
        _tool_call(
            "memory_update",
            json.dumps({"id": pin["id"], "content": "x"}),
            "c2",
        ),
    )
    assert "pin" in msg["content"]


def test_merge_assistant_groups_sentences_per_turn():
    """回放给 LLM 前，同回合的多句 assistant 必须合并成一条。"""
    merged = prompt_projection.merge_assistant(
        [
            {"role": "user", "text": "问1", "at": "t", "runId": "run1"},
            {"role": "assistant", "text": "答1。", "at": "t", "runId": "run1"},
            {"role": "assistant", "text": "答2。", "at": "t", "runId": "run1"},
            {"role": "user", "text": "问2", "at": "t", "runId": "run2"},
            {"role": "assistant", "text": "答3。", "at": "t", "runId": "run2"},
        ]
    )
    assert merged == [
        {"role": "user", "content": "问1"},
        {"role": "assistant", "content": "答1。答2。"},
        {"role": "user", "content": "问2"},
        {"role": "assistant", "content": "答3。"},
    ]


def test_turn_speaks_before_and_after_tool_call(monkeypatch):
    """正文不再是回合的终点：工具调用前后都能说话，两段都成句落账。"""
    rounds = []

    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        rounds.append(list(messages))
        if len(rounds) == 1:
            yield {"type": "text", "delta": "我查一下。"}
            yield {"type": "tool_calls", "calls": [_tool_call("common_time")]}
            return
        yield {"type": "text", "delta": "现在是三点。"}

    monkeypatch.setattr(llm, "chat_stream", fake_chat)
    events = list(turn.run_turn("几点了"))
    acknowledge_events(events)
    sents = [e for e in events if e["t"] == "sentence"]
    assert [e["no"] for e in sents] == [0, 1]
    assert [e["text"] for e in sents] == ["我查一下。", "现在是三点。"]
    # 两段同属一个回合，都落账
    assert [m["text"] for m in checkpoint.live_messages()] == [
        "几点了",
        "我查一下。",
        "现在是三点。",
    ]
    # 工具轮回传的 assistant 消息保留前言正文（不是只有 tool_calls）
    assistant_msgs = [m for m in rounds[-1] if m.get("role") == "assistant"]
    assert assistant_msgs[0]["content"] == "我查一下。"
    assert assistant_msgs[0]["tool_calls"]


def test_sentence_is_persisted_before_round_finishes(monkeypatch):
    """阶段二的核心：第一句在**整轮结束之前**就已落账 —— 生成期间就能看到。"""
    snapshots = []

    def fake_chat(llm_cfg, messages, tools=None, usage_out=None, **kwargs):
        yield {"type": "text", "delta": "第一句。第二句。"}
        # 流还没结束，此刻查 DB：第一句已经落账（第二句因「等下一个字符」还在缓冲）
        snapshots.append([m["text"] for m in checkpoint.live_messages()])
        yield {"type": "text", "delta": "第三句。"}

    monkeypatch.setattr(llm, "chat_stream", fake_chat)
    for event in turn.run_turn("在吗"):
        acknowledge_events([event])
    assert snapshots == [["在吗", "第一句。"]]


def test_unanswered_failure_is_not_in_backlog_or_next_prompt(monkeypatch):
    gen = checkpoint.generation()
    checkpoint.begin_turn("previous question", gen, "previous")
    checkpoint.append_sentence("previous answer", gen, "previous")
    checkpoint.acknowledge(
        checkpoint.current_run(gen, "previous"), "previous answer", gen
    )
    before = checkpoint.live_messages()

    def unavailable(*args, **kwargs):
        raise llm.LlmError("connection refused")

    monkeypatch.setattr(llm, "chat_stream", unavailable)
    assert list(turn.run_turn("failed message"))[0]["t"] == "error"
    assert checkpoint.live_messages() == before
    assert all(
        m.get("content") != "failed message"
        for m in prompt_projection.build_messages(turn.load_state(), "retry")
    )


def test_empty_response_does_not_leave_user_message(monkeypatch):
    monkeypatch.setattr(llm, "chat_stream", lambda *a, **kw: iter(()))
    assert list(turn.run_turn("empty reply"))[-1]["t"] == "error"
    assert checkpoint.live_messages() == []


def test_partial_reply_is_retained_on_later_failure(monkeypatch):
    def broken_stream(*args, **kwargs):
        yield {"type": "text", "delta": "First sentence. Next"}
        raise llm.LlmError("stream disconnected")

    monkeypatch.setattr(llm, "chat_stream", broken_stream)
    events = list(turn.run_turn("partial response"))
    acknowledge_events(events)
    assert events[-1]["t"] == "error"
    assert [m["text"] for m in checkpoint.live_messages()] == [
        "partial response",
        "First sentence.",
    ]


def test_unanswered_cleanup_does_not_remove_newer_exchange(monkeypatch):
    def unavailable(*args, **kwargs):
        gen = checkpoint.generation()
        checkpoint.begin_turn("newer question", gen, "newer")
        checkpoint.append_sentence("newer answer", gen, "newer")
        checkpoint.acknowledge(
            checkpoint.current_run(gen, "newer"), "newer answer", gen
        )
        raise llm.LlmError("older request failed")

    monkeypatch.setattr(llm, "chat_stream", unavailable)
    list(turn.run_turn("failed message"))
    assert [m["text"] for m in checkpoint.live_messages()] == [
        "newer question",
        "newer answer",
    ]


def test_unanswered_cleanup_respects_interrupt_generation(monkeypatch):
    def unavailable(*args, **kwargs):
        checkpoint.interrupt_turn("interrupted question", "")
        raise llm.LlmError("cancelled")

    monkeypatch.setattr(llm, "chat_stream", unavailable)
    list(turn.run_turn("interrupted question"))
    assert [
        m["text"] for m in checkpoint.live_messages()
    ] == []  # no response was displayed


def test_failed_request_backlog_stays_clean_when_reloaded(monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app

    def unavailable(*args, **kwargs):
        raise llm.LlmError("connection refused")

    monkeypatch.setattr(llm, "chat_stream", unavailable)
    client = TestClient(app)
    response = client.post("/api/chat", json={"text": "failed request"})
    assert '"t": "error"' in response.text
    assert client.get("/api/checkpoints/live").json()["messages"] == []

def test_game_submission_yields_to_body_then_only_acknowledges(monkeypatch, advertised_game_tools):
    seen=[]
    def fake_chat(cfg,messages,tools=None,**kwargs):
        seen.append(tools)
        if len(seen)==1:
            yield {'type':'tool_calls','calls':[_tool_call('minecraft_action','{"action":"submit","taskId":"walk","skill":"navigate","args":{"x":1,"y":64,"z":2}}')]}
        else:
            assert tools==[], 'accepted local body must not enter a model polling loop'
            yield {'type':'text','delta':'我去那边看看。'}
    monkeypatch.setattr(llm,'chat_stream',fake_chat)
    monkeypatch.setattr(turn,'run_call',lambda call,ext:{'role':'tool','tool_call_id':call['id'],'content':json.dumps({'accepted':True,'task':{'taskId':'walk','state':'queued','evidence':{}}})})
    events=list(turn.run_turn('你自己玩一会儿'))
    assert not [e for e in events if e['t']=='error']
    assert len(seen)==2
    assert [e['text'] for e in events if e['t']=='sentence']==['我去那边看看。']


@pytest.mark.parametrize('ack',['poll','stop','silent'])
def test_accepted_game_task_acknowledgement_cannot_dispatch_or_retry(monkeypatch, advertised_game_tools,ack):
    seen=[];dispatched=[]
    def provider(cfg,messages,tools=None,**kwargs):
        seen.append(tools)
        if len(seen)==1:
            yield {'type':'tool_calls','calls':[_tool_call('minecraft_action','{"action":"submit","taskId":"walk","skill":"navigate","args":{"x":1,"y":64,"z":2}}')]}
        else:
            assert tools==[]
            if ack!='silent':
                # Some providers return historical tool syntax even when tools are disabled.
                yield {'type':'tool_calls','calls':[_tool_call('minecraft_action',json.dumps({'action':'task' if ack=='poll' else 'stop','taskId':'walk'}),'unexpected')]}
    def dispatch(call,ext):
        action=json.loads(call['function']['arguments'])['action'];dispatched.append(action)
        result={'accepted':True,'task':{'taskId':'walk','state':'queued','evidence':{}}} if action=='submit' else {'task':{'taskId':'walk','state':'running'}}
        return {'role':'tool','tool_call_id':call['id'],'content':json.dumps(result)}
    monkeypatch.setattr(llm,'chat_stream',provider)
    monkeypatch.setattr(turn,'run_call',dispatch)
    events=list(turn.run_turn('去那边看看'))
    assert dispatched==['submit'], 'An acknowledgement must never poll, cancel or stop a body that is already working'
    assert len(seen)==2, 'Empty acknowledgements must not become another inference loop'
    assert not [e for e in events if e['t']=='error']


@pytest.mark.parametrize('chunks,expected',[
    (['<｜','｜DSML｜｜ calls>\n','<｜｜DSML｜｜ invoke name="minecraft_action">','private parameters','</｜｜DSML｜｜ calls>'],[]),
    (['我去那边看看。','<｜DSML｜tool_calls>','do not execute or store this'],['我去那边看看。']),
    (['</||DSML|| invoke>'],[]),
    (['<｜DS'],[]),
    (['我不把 DSML 当作对话。'],['我不把 DSML 当作对话。']),
])
def test_game_acknowledgement_quarantines_internal_tool_markup_before_speech_and_history(monkeypatch, advertised_game_tools,chunks,expected):
    rounds=[];dispatched=[]
    def provider(cfg,messages,tools=None,**kwargs):
        rounds.append(tools)
        if len(rounds)==1:
            yield {'type':'tool_calls','calls':[_tool_call('minecraft_action','{"action":"submit","taskId":"walk","skill":"navigate","args":{"x":1,"y":64,"z":2}}')]}
        else:
            assert tools==[]
            for chunk in chunks:yield {'type':'text','delta':chunk}
    def dispatch(call,ext):
        dispatched.append(call['id'])
        return {'role':'tool','tool_call_id':call['id'],'content':json.dumps({'accepted':True,'task':{'taskId':'walk','state':'running','evidence':{}}})}
    monkeypatch.setattr(llm,'chat_stream',provider)
    monkeypatch.setattr(turn,'run_call',dispatch)
    events=list(turn.run_turn('去那边看看'))
    assert [e['text'] for e in events if e['t']=='sentence']==expected
    assert len(dispatched)==1 and len(rounds)==2, 'Malformed acknowledgement text cannot become an action or retry loop'
    acknowledge_events(events)
    history=checkpoint.live_messages()
    assert not any('private parameters' in m.get('content','') or '<｜' in m.get('content','') or '<||' in m.get('content','') for m in history)


def test_meeting_uses_model_boundaries_without_leaking_into_tool_history(monkeypatch):
    from app.core.reply_boundaries import MARKER
    requests = []

    def provider(config, messages, **kwargs):
        requests.append([dict(message) for message in messages])
        if len(requests) == 1:
            yield {"type": "text", "delta": "先查一下<momo-"}
            yield {"type": "text", "delta": "break/>马上回来。"}
            yield {"type": "tool_calls", "calls": [_tool_call("common_time")]}
        else:
            yield {"type": "text", "delta": "查到了。"}

    monkeypatch.setattr(llm, "chat_stream", provider)
    events = list(turn.run_turn("帮我看看时间"))
    acknowledge_events(events)
    spoken = [event for event in events if event["t"] == "sentence"]
    assert [event["text"] for event in spoken] == ["先查一下", "马上回来。", "查到了。"]
    assert spoken[1]["startsSegment"]
    assert any(MARKER in message["content"] for message in requests[0] if message["role"] == "system")
    suffix = next(message["content"] for message in requests[1] if message.get("tool_calls"))
    assert suffix == "先查一下\n\n马上回来。"
    assert not any(MARKER in entry["text"] for entry in checkpoint.live_messages())



def test_empty_provider_round_can_recover_without_duplicate_input(monkeypatch):
    requests = []
    def provider(_cfg, messages, **kwargs):
        requests.append(messages)
        if len(requests) == 2:
            yield {"type":"text", "delta":"Here I am."}
    monkeypatch.setattr(llm,"chat_stream",provider)
    events = list(turn.run_turn("Are you there?"))
    assert [e["text"] for e in events if e["t"]=="sentence"] == ["Here I am."]
    assert len(requests)==2
    assert [r["content"] for r in requests[1] if r["role"]=="user"] == ["Are you there?"]
