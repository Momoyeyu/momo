import copy
import pytest
from app.services.prompt_projection import ContextMessages
from app.services.context_policy import Budget, estimate_request
from app.services.prefix_budget import MeasuredPrefixes


CFG={'model':'fixture','contextWindow':16000,'maxOutputTokens':2000}
TOOLS=[{'type':'function','function':{'name':'look','description':'Read current state'}}]
SCOPE=('isolated-data','owner',7)


def test_identical_headers_reuse_a_whole_measured_request_as_an_upper_bound():
    cache=MeasuredPrefixes()
    header={'role':'system','content':'H'*10000}
    cache.remember([header,{'role':'user','content':'private old input'}],CFG,TOOLS,SCOPE,3500)
    messages=ContextMessages([copy.deepcopy(header),{'role':'user','content':'N'*8000}])
    original=copy.deepcopy(list(messages))
    assert estimate_request(messages,TOOLS)>Budget.from_config(CFG).safe
    assert cache.restore(messages,CFG,TOOLS,SCOPE)
    assert estimate_request(messages,TOOLS)<=Budget.from_config(CFG).safe
    assert messages.usage_anchor[2]==3500, 'Do not subtract the old suffix, images or tools from the measured total'
    assert messages.usage_anchor[0]==[header]
    assert list(messages)==original and 'private old input' not in str(messages)


@pytest.mark.parametrize('change',['header','model','key','tools','audience','generation','data'])
def test_changed_prefix_or_calibration_scope_cannot_borrow_the_old_measurement(change):
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header],CFG,TOOLS,SCOPE,3500)
    messages=ContextMessages([copy.deepcopy(header),{'role':'user','content':'N'*8000}])
    cfg=copy.deepcopy(CFG);tools=copy.deepcopy(TOOLS);scope=SCOPE
    if change=='header':messages[0]['content']+='changed'
    if change=='model':cfg['model']='different'
    if change=='key':cfg['key']='new-credential'
    if change=='tools':tools[0]['function']['description']='A different schema'
    if change=='audience':scope=('isolated-data','contact',7)
    if change=='generation':scope=('isolated-data','owner',8)
    if change=='data':scope=('different-data','owner',7)
    assert not cache.restore(messages,cfg,tools,scope)
    assert not hasattr(messages,'usage_anchor')


@pytest.mark.parametrize('tokens',[None,0,-1,True,'3500',float('inf')])
def test_unusable_usage_is_not_a_calibration(tokens):
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header],CFG,TOOLS,SCOPE,tokens)
    assert not cache.restore(ContextMessages([header]),CFG,TOOLS,SCOPE)


def test_mutating_old_messages_does_not_mutate_the_recorded_prefix():
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header],CFG,TOOLS,SCOPE,3500)
    header['content']='new private text'
    original=ContextMessages([{'role':'system','content':'H'*10000}])
    assert cache.restore(original,CFG,TOOLS,SCOPE)
    assert not cache.restore(ContextMessages([header]),CFG,TOOLS,SCOPE)


def test_expired_calibration_does_not_reduce_the_budget():
    now=[1.0];cache=MeasuredPrefixes(ttl=10,clock=lambda:now[0])
    header={'role':'system','content':'H'*10000};cache.remember([header],CFG,TOOLS,SCOPE,3500)
    now[0]=12
    assert not cache.restore(ContextMessages([header]),CFG,TOOLS,SCOPE)


def test_a_tighter_current_round_anchor_is_preserved():
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header],CFG,TOOLS,SCOPE,7000)
    messages=ContextMessages([header,{'role':'user','content':'N'*1000}])
    messages.usage_anchor=(copy.deepcopy(list(messages)),copy.deepcopy(TOOLS),2000)
    anchor=messages.usage_anchor
    assert not cache.restore(messages,CFG,TOOLS,SCOPE)
    assert messages.usage_anchor is anchor


def test_new_system_messages_and_new_images_remain_fully_charged():
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header,{'role':'system','content':'Old world'}],CFG,TOOLS,SCOPE,3500)
    messages=ContextMessages([header,{'role':'system','content':'New world '*500}])
    assert cache.restore(messages,CFG,TOOLS,SCOPE)
    image=[{'role':'user','content':[{'type':'image_url','image_url':{'url':'pending'},'vision_tokens':8192}]}]
    assert estimate_request(messages,TOOLS,extra_messages=image)>Budget.from_config(CFG).safe


def test_unchanged_text_history_is_covered_by_the_measured_whole_prompt():
    cache=MeasuredPrefixes()
    history=[{'role':'system','content':'same rules'},
             {'role':'user','content':'约定与探索经历。'*1500},
             {'role':'assistant','content':'保留的原始回答。'*1200}]
    old=[*history,{'role':'system','content':'old current world'}]
    cache.remember(old,CFG,TOOLS,SCOPE,3000)
    messages=ContextMessages([*copy.deepcopy(history),{'role':'system','content':'new world facts'}])
    assert estimate_request(messages,TOOLS)>Budget.from_config(CFG).safe
    assert cache.restore(messages,CFG,TOOLS,SCOPE)
    assert messages.usage_anchor[0]==history
    assert estimate_request(messages,TOOLS)<Budget.from_config(CFG).safe
    assert '探索经历' not in str(cache.records), 'Only hashes, counts and timestamps are retained'


def test_changed_history_stops_matching_before_the_changed_message():
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    cache.remember([header,{'role':'user','content':'old'}, {'role':'assistant','content':'same tail'}],CFG,TOOLS,SCOPE,3000)
    messages=ContextMessages([header,{'role':'user','content':'new'}, {'role':'assistant','content':'same tail'}])
    assert cache.restore(messages,CFG,TOOLS,SCOPE)
    assert messages.usage_anchor[0]==[header], 'A later matching message cannot skip a changed prefix'


def test_visual_content_is_never_part_of_the_reused_text_prefix():
    from app.services.context_policy import estimate
    cache=MeasuredPrefixes();header={'role':'system','content':'H'*10000}
    image={'role':'user','content':[{'type':'image_url','image_url':{'url':'pending'},'vision_tokens':8192}]}
    cache.remember([header,image,{'role':'assistant','content':'same text'}],CFG,TOOLS,SCOPE,3000)
    messages=ContextMessages([header,copy.deepcopy(image),{'role':'assistant','content':'same text'}])
    assert cache.restore(messages,CFG,TOOLS,SCOPE)
    assert messages.usage_anchor[0]==[header]
    assert estimate_request(messages,TOOLS)>=3000+estimate(messages[1:])



@pytest.mark.parametrize("source", ["meeting", "qq"])
def test_foreground_uses_measured_system_tokens_without_caching_dialogue(monkeypatch, source):
    from app.services import llm
    from app.services import turn, checkpoint
    from app.services.coordinator import Coordinator
    from app.services.prefix_budget import measured_prefixes

    core = Coordinator()
    core.schema()
    requests = []
    estimates = []
    original_restore = measured_prefixes.restore
    def observe(messages, cfg, tools, scope):
        old = estimate_request(messages, tools)
        restored = original_restore(messages, cfg, tools, scope)
        estimates.append((restored, old, estimate_request(messages, tools), scope))
        return restored
    monkeypatch.setattr(measured_prefixes, "restore", observe)
    def provider(_cfg, messages, tools=None, usage_out=None, **kwargs):
        requests.append(messages)
        usage_out.update(prompt_tokens=2100, completion_tokens=4)
        yield {"type": "text", "delta": "收到。"}
    monkeypatch.setattr(llm, "chat_stream", provider)
    audience = "owner" if source == "meeting" else "social:test:20002"
    for k, text in enumerate(("previous-unique-text", "现在只发这一句")):
        row=core.enqueue(source, "fixture", f"message{k}", text, peer_id="20002", self_id="10001",
                         sender_id="20002", audience=audience, policy_revision="1")
        with checkpoint.audience_scope(audience):
            events = list(turn.run_turn(text, source=source, run_id=row["run_id"], audience=audience))
        assert not [e for e in events if e["t"] == "error"], events
    assert len(requests) == 2 and "previous-unique-text" not in str(requests[1])
    assert len(estimates) >= 2 and estimates[0][0] is False and estimates[-1][0]
    assert estimates[-1][2] < estimates[-1][1]
    records = [row for key, rows in measured_prefixes.records.items() if key[0] == estimates[-1][3] for row in rows]
    system_count = sum(m["role"] == "system" for m in requests[-1])
    assert records and all(len(hashes) == system_count for _, hashes, _ in records)


def test_fresh_scope_tracks_verified_qq_identity_revision_and_audience():
    from app.services.coordinator import Coordinator
    from app.services.prefix_budget import foreground_scope
    core = Coordinator()
    core.schema()
    audience = "owner"
    def incoming(account="fixture", peer="20002", own="10001", revision="1"):
        import uuid
        row = core.enqueue("qq", account, str(uuid.uuid4()), "hello", peer_id=peer, self_id=own,
                           sender_id=peer, audience=audience, policy_revision=revision)
        return foreground_scope("qq", audience, 7, row["run_id"])
    baseline = incoming()
    assert baseline and incoming() == baseline and baseline != foreground_scope("meeting", audience, 7, None)
    for changed in (incoming(account="other"), incoming(peer="group:30003"), incoming(own="10002"), incoming(revision="2")):
        assert changed and changed != baseline
    assert foreground_scope("qq", audience, 7, "unverified") is None


def test_cold_budget_uses_compact_utf8_wire_format_and_charges_pixels():
    import httpx
    from app.services.context_policy import estimate
    messages = [{"role": "user", "content": [{"type": "text", "text": "Hi，你好。"}]}]
    wire = httpx.Request("POST", "https://fixture.invalid", json={"messages": messages, "tools": TOOLS}).content
    assert estimate(messages, TOOLS) == len(wire) + 64
    pixels = [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "base64-data"}, "vision_tokens": 3072}]}]
    assert estimate(messages + pixels, TOOLS) >= estimate(messages, TOOLS) + 3072


def test_valid_provider_measurement_takes_precedence_over_a_lower_cold_estimate():
    from app.services.context_policy import estimate
    header = {"role": "system", "content": "hello"}
    messages = ContextMessages([header])
    # A model can charge more than the neutral fallback, especially for vision
    # and tools. Its count includes all of this exact prefix and tool schema.
    messages.usage_anchor = ([header], TOOLS, 1800)
    messages.append({"role": "user", "content": "下一步"})
    assert estimate_request(messages, TOOLS) >= 1800 + estimate(messages[1:])



def test_removed_suffix_cannot_turn_a_small_rebuilt_request_into_an_overflow():
    from app.services.context_policy import estimate
    header = {"role": "system", "content": "hello"}
    messages = ContextMessages([header, {"role": "user", "content": "stale" * 40000}])
    messages.base_count = len(messages)
    messages.rebuild = lambda: [header, {"role": "user", "content": "new"}]
    messages.usage_anchor = (copy.deepcopy(list(messages)), TOOLS, 18000)
    messages.refresh()
    assert estimate_request(messages, TOOLS) == estimate(messages, TOOLS)
