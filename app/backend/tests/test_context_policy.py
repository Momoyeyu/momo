import pytest
from app.services import prompt_projection
from app.services.context_policy import Budget, estimate, choose_latest


def _maintenance_request(cfg, text, *, source="meeting"):
    """Build an explicit history-bearing request to exercise legacy summary maintenance."""
    prefix = prompt_projection.build_messages(cfg, '', source=source, for_compact=True)
    current = prompt_projection.build_messages(cfg, text, source=source)
    current_index = next(i for i, m in enumerate(current)
                         if str(m['content']).startswith('# Current interaction'))
    messages = prompt_projection.ContextMessages([*prefix, *current[current_index:]])
    messages.base_count = len(messages)
    messages.rebuild = lambda: _maintenance_request(cfg, text, source=source)
    return messages


def test_window_relative_budget_and_complete_payload():
    small, big = Budget.from_config({'contextWindow': 16000}), Budget.from_config({'contextWindow': 128000})
    assert small.soft < big.soft
    assert estimate([{'role':'user','content':'你好'}], [{'function':{'description':'x'*1000}}]) > 1000
    assert small.safe < small.window


def test_latest_never_splits_runs_and_has_bounds():
    rows=[{'run_id':str(i//3),'text':'a'} for i in range(36)]
    assert choose_latest(rows, 4) == 24
    assert choose_latest(rows, 99) == 0


@pytest.mark.parametrize('hard', [False, True])
def test_background_prefix_publish_preserves_new_suffix(monkeypatch, hard):
    from app.services import compress, checkpoint
    from app.services import llm
    from conftest import add_turn
    for i in range(9):
        add_turn(f'question about shared day {i}', f'answer about shared day {i}', at=str(i))
    before = checkpoint.live_messages()
    def summary(*args, **kwargs):
        assert kwargs.get('tool_choice') == 'none'
        add_turn('new while compacting', 'new answer', at='new')
        return {'content':'shared experiences'}
    monkeypatch.setattr(llm, 'chat_completion', summary)
    assert compress.compress_once(hard=hard)
    assert checkpoint.live_messages()[:len(before)] == before
    assert checkpoint.context_rows(limit=None)[-1]['text'] == 'new answer'
    assert len({r['run_id'] for r in checkpoint.context_rows(limit=None)}) == 5


@pytest.mark.parametrize('hard', [False, True])
def test_configuration_change_discards_candidate(monkeypatch, hard):
    from app.services import compress, checkpoint
    from app.core import state
    from app.services import llm
    from conftest import add_turn
    for i in range(8): add_turn('q', 'a', at=str(i))
    def summary(*args, **kwargs):
        cfg=state.load()
        cfg['settings']['llm']['model']='different'
        monkeypatch.setattr(compress, 'load_state', lambda:cfg)
        return {'content':'stale'}
    monkeypatch.setattr(llm,'chat_completion',summary)
    assert not compress.compress_once(hard=hard)
    assert not checkpoint.live_summary()


def test_guard_rebuilds_after_emergency_compaction(monkeypatch):
    from app.services import compress, turn
    from app.core import state
    from app.services import llm
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg = state.load()
    cfg['settings']['llm']['contextWindow']=32000
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    for i in range(30): add_turn('q'*500, 'a'*500, at=str(i))
    messages=_maintenance_request(cfg,'latest question')
    monkeypatch.setattr(compress,'Thread',_InlineThread)
    monkeypatch.setattr(llm,'chat_completion',lambda *a,**k:{'content':'old experiences'})
    compress.guard_request(cfg['settings']['llm'],messages,[],cancelled=lambda:False)
    assert messages[-1]['content']=='latest question'
    assert any(m['content'].endswith('old experiences') for m in messages)
    assert estimate(messages) <= Budget.from_config(cfg['settings']['llm']).safe


def test_numeric_policy_persists_and_risk_is_immediate():
    from app.services.context_policy import Policy
    p=Policy({'model':'one'},'owner')
    p.start('attempt')
    p.observe(.99,risk=True)
    reloaded=Policy({'model':'one'},'owner')
    assert reloaded.data['risk_alpha']==2
    assert reloaded.latest()==3
    assert Policy({'model':'two'},'owner').data == {}


def test_unobserved_candidate_does_not_borrow_baseline_evidence():
    from app.services.context_policy import Policy
    p=Policy({'model':'risk-test'},'owner')
    p.data={'risk_beta':100,'settled_horizons':99,'candidates':{'4':{'beta':100}}}
    p.save()
    rows=[{'run_id':str(i), 'role':'user','text':'shared conversation'*50} for i in range(20)]
    assert p.select(rows,Budget.from_config({}))==4
    assert p.select(rows,Budget.from_config({}),overhead=100000) is None


def test_output_allowance_is_not_silently_lowered():
    assert Budget.from_config({'contextWindow':32000,'maxOutputTokens':12000}).output==12000


def test_hard_guard_rebuilds_a_prefix_already_compacted_before_entry(monkeypatch):
    from app.services import compress,turn
    from app.services import llm
    common={'role':'system','content':'Shared instructions'}
    messages=prompt_projection.ContextMessages([common,{'role':'system','content':'old summary '*1400}]);messages.base_count=2
    receipt={'role':'tool','tool_call_id':'actual-effect','content':'Verified action; keep it'}
    messages.append(receipt)
    messages.rebuild=lambda:[common,{'role':'system','content':'New summary already published'}]
    # No further publication occurs during this guard. Waiting for a version
    # change can never discover the stale prefix that the caller already holds.
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    cfg={'contextWindow':12000,'maxOutputTokens':1000}
    compress.guard_request(cfg,messages,[],cancelled=lambda:False)
    assert messages[-1]==receipt
    assert 'New summary already published' in str(messages)
    assert estimate(messages,[])<=Budget.from_config(cfg).safe


def test_cancelled_hard_guard_does_not_rebuild_another_generation(monkeypatch):
    from app.services import compress,turn
    from app.services import llm
    rebuilt=[]
    messages=prompt_projection.ContextMessages([{'role':'system','content':'old '*4000}]);messages.base_count=1
    messages.rebuild=lambda:rebuilt.append(True) or []
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    with pytest.raises(llm.LlmError,match='cancelled'):
        compress.guard_request({'contextWindow':12000,'maxOutputTokens':1000},messages,[],cancelled=lambda:True)
    assert rebuilt==[]


def test_screenshot_reservation_triggers_real_guard_refresh_without_summarizing_pixels(monkeypatch):
    import math
    from app.services import compress, turn
    from app.core import state
    from app.services import llm
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg = state.load()
    cfg['settings']['llm']['maxOutputTokens'] = 1000
    for i in range(30): add_turn('q'*300, 'a'*300, at=str(i))
    messages = _maintenance_request(cfg, 'look at the approved window')
    tool_pair = [{'role':'assistant','content':None,'tool_calls':[{'id':'observe-1','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}, {'role':'tool','tool_call_id':'observe-1','content':'{"pixelsFollow":true}'}]
    messages.extend(tool_pair)
    cfg['settings']['llm']['contextWindow'] = math.ceil((estimate(messages)+1500)/.92)
    reservation = [{'role':'user','content':[{'type':'image_url','image_url':{'url':'momo-observation:pending'},'vision_tokens':4096}]}]
    assert estimate(messages) < Budget.from_config(cfg['settings']['llm']).safe
    assert estimate([*messages,*reservation]) > Budget.from_config(cfg['settings']['llm']).safe
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(compress,'Thread',_InlineThread)
    requests = []
    def summarize(*args, **kwargs):
        requests.append(args[1])
        assert 'momo-observation:' not in str(args[1])
        return {'content':'old experiences'}
    monkeypatch.setattr(llm,'chat_completion',summarize)
    compress.guard_request(cfg['settings']['llm'],messages,[],cancelled=lambda:False,extra_messages=reservation)
    assert requests
    assert estimate([*messages,*reservation]) <= Budget.from_config(cfg['settings']['llm']).safe
    assert messages[-3]['content'] == 'look at the approved window'
    assert messages[-2:] == tool_pair


@pytest.mark.parametrize("expired", [False, True])
@pytest.mark.parametrize("soft_worker_finishing", [False, True])
def test_hard_guard_compacts_when_every_candidate_exceeds_soft_but_fits_safe(monkeypatch,request,expired,soft_worker_finishing):
    from app.services import compress, turn, checkpoint, computer_tools, vision
    from app.services.coordinator import current_run
    from test_computer_tools import pixels
    from app.core import state
    from app.services import llm
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg=state.load()
    cfg['settings']['llm'].update(contextWindow=32768,maxOutputTokens=4096)
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'Header '*2200)
    for i in range(18):add_turn('q'*300,'a'*300,at=str(i))
    messages=_maintenance_request(cfg,'current question')
    pair=[{'role':'assistant','content':None,'tool_calls':[{'id':'c1','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}, {'role':'tool','tool_call_id':'c1','content':'{"pixelsFollow":true}'}]
    messages.extend(pair)
    token=current_run.set('hard-budget-fixture')
    request.addfinalizer(lambda:current_run.reset(token))
    monkeypatch.setattr(computer_tools,'require_local',lambda:'hard-budget-fixture')
    monkeypatch.setattr(vision,'require_enabled',lambda *_:None)
    computer_tools.stage(pixels(),lambda:None)
    reservation=computer_tools.observation_budget()
    budget=Budget.from_config(cfg['settings']['llm'])
    assert budget.safe==26050 and budget.soft==18841
    assert estimate([*messages,*reservation])>budget.safe
    summaries=[]
    def summarize(*args,**kwargs):
        summaries.append(args[1]);assert 'momo-observation:' not in str(args[1])
        if expired:
            # Simulate the existing timer expiring while the summary is generated.
            computer_tools._pending.pop('hard-budget-fixture',None)
        return {'content':'old experiences'}
    monkeypatch.setattr(llm,'chat_completion',summarize)
    monkeypatch.setattr(compress,'Thread',_InlineThread)
    if soft_worker_finishing:
        original=compress.maybe_compress
        attempts=[]
        def finish_soft_first(*args,**kwargs):
            attempts.append(kwargs.get('hard'))
            if len(attempts)==1:return False
            return original(*args,**kwargs)
        monkeypatch.setattr(compress,'maybe_compress',finish_soft_first)
    compress.guard_request(cfg['settings']['llm'],messages,[],cancelled=lambda:False,extra_messages=reservation)
    if soft_worker_finishing:assert attempts==[True,True]
    assert summaries
    assert messages[-2:]==pair
    assert messages[-3]['content']=='current question'
    assert estimate([*messages,*reservation])<=budget.safe
    assert checkpoint.summary_state()['cursor']>=0

    if expired:
        with pytest.raises(vision.VisionError,match='computer.observationExpired'):
            computer_tools.project(messages,cfg['settings']['llm'],require_observation=True)
    else:
        assert len(computer_tools.project(messages,cfg['settings']['llm'],require_observation=True))==len(messages)+1


def test_emergency_selection_keeps_soft_policy_and_additional_safe_reserve():
    from app.services.context_policy import Policy
    budget=Budget.from_config({'contextWindow':32768,'maxOutputTokens':4096})
    rows=[{'run_id':str(i),'role':'user','text':'x'*300} for i in range(18)]
    policy=Policy({},'owner')
    assert policy.select(rows,budget,16722) is None
    assert policy.select(rows,budget,16722,hard=True) in range(2,9)
    assert policy.select(rows,budget,budget.safe-655,hard=True) is None

def test_hard_capture_budget_replaces_old_summary_instead_of_counting_both(monkeypatch):
    from app.core import state, db
    from app.services import llm
    from app.services import compress, turn, checkpoint
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg=state.load()
    cfg['settings']['llm'].update(contextWindow=32768,maxOutputTokens=4096)
    for i in range(8):add_turn('q'*180,'a'*180,at=str(i))
    old=('Earlier shared experiences. '*210).strip()
    with db.tx() as c:c.execute('UPDATE sessions SET summary=? WHERE id=?',(old,db.LIVE_ID))
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*15000)
    messages=_maintenance_request(cfg,'Read the test window.')
    pair=[{'role':'assistant','content':None,'tool_calls':[{'id':'capture','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}]
    messages.extend(pair)
    reservation=[{'role':'user','content':[{'type':'image_url','image_url':{'url':'momo-observation:pending'},'vision_tokens':3072}]}]
    assert estimate([*messages,*reservation])>Budget.from_config(cfg['settings']['llm']).safe
    requests=[]
    def summarize(config,prompt,**kwargs):
        requests.append(prompt)
        assert str(prompt).count(old)==1 and 'momo-observation:' not in str(prompt)
        return {'content':'Shared experiences and unfinished topics preserved.'}
    monkeypatch.setattr(llm,'chat_completion',summarize)
    monkeypatch.setattr(compress,'Thread',_InlineThread)
    compress.guard_request(cfg['settings']['llm'],messages,[],cancelled=lambda:False,extra_messages=reservation)
    assert requests and checkpoint.live_summary()!=old
    assert messages[-1:]==pair
    assert estimate([*messages,*reservation])<=Budget.from_config(cfg['settings']['llm']).safe


@pytest.mark.parametrize('recent_count',[1,8])
@pytest.mark.parametrize('header_bytes',[3500,6500])
def test_hard_capture_can_shorten_an_old_summary_without_folding_recent_messages(monkeypatch,recent_count,header_bytes):
    from app.core import state, db
    from app.services import llm
    from app.services import compress, turn, checkpoint
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg=state.load();cfg['settings']['llm'].update(contextWindow=16000,maxOutputTokens=2000)
    old='Shared past experiences and unfinished agreement. '*150
    for index in range(recent_count):
        add_turn('Only recent player request '+str(index),'The current response',at='recent'+str(index))
    with db.tx() as c:c.execute('UPDATE sessions SET summary=?,summary_cursor=-1 WHERE id=?',(old,db.LIVE_ID))
    before=checkpoint.summary_state();original=checkpoint.live_messages()
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*header_bytes)
    messages=_maintenance_request(cfg,'Continue the authorized game.')
    reservation=[{'role':'user','content':[{'type':'image_url','image_url':{'url':'momo-observation:pending'},'vision_tokens':1024}]}]
    assert estimate([*messages,*reservation])>Budget.from_config(cfg['settings']['llm']).safe
    requests=[]
    def summarize(config,prompt,**kwargs):
        requests.append(prompt)
        assert old.strip() in str(prompt) and 'momo-observation:' not in str(prompt)
        assert 'Only recent player request' not in str(prompt), 'Do not silently fold the retained recent conversation'
        assert kwargs.get('tools')==[] and kwargs.get('tool_choice')=='none'
        add_turn('Arrived during maintenance','Preserve this too',at='concurrent')
        return {'content':'The shared experience and unfinished agreement remain.'}
    monkeypatch.setattr(llm,'chat_completion',summarize)
    monkeypatch.setattr(compress,'Thread',_InlineThread)
    compress.guard_request(cfg['settings']['llm'],messages,[],cancelled=lambda:False,extra_messages=reservation)
    after=checkpoint.summary_state()
    assert requests and after['cursor']==before['cursor'] and after['version']==before['version']+1
    assert checkpoint.live_messages()[:len(original)]==original
    assert checkpoint.context_rows(limit=None)[-1]['text']=='Preserve this too'
    assert estimate([*messages,*reservation])<=Budget.from_config(cfg['settings']['llm']).safe


@pytest.mark.parametrize('invalid',['generation','summary_version','config','tool_call','oversize'])
def test_summary_only_recompression_discards_invalid_candidates(monkeypatch,invalid):
    from app.core import state, db
    from app.services import llm
    from app.services import compress, checkpoint, turn
    cfg=state.load();cfg['settings']['llm'].update(contextWindow=16000,maxOutputTokens=2000)
    old='Previous shared experiences. '*230
    with db.tx() as c:c.execute('UPDATE sessions SET summary=? WHERE id=?',(old,db.LIVE_ID))
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*6500)
    messages=_maintenance_request(cfg,'Keep the current agreement.')
    calls=[]
    def summarize(*args,**kwargs):
        calls.append(True)
        if invalid in {'generation','summary_version'}:
            with db.tx() as c:c.execute('UPDATE sessions SET '+invalid+'='+invalid+'+1 WHERE id=?',(db.LIVE_ID,))
        if invalid=='config':
            import copy
            changed=copy.deepcopy(cfg);changed['settings']['llm']['model']='changed'
            monkeypatch.setattr(compress,'load_state',lambda:changed)
        if invalid=='tool_call':return {'content':'Shorter','tool_calls':[{'id':'must-not-run'}]}
        return {'content':old[:5500] if invalid=='oversize' else 'Shorter shared experiences.'}
    monkeypatch.setattr(llm,'chat_completion',summarize)
    assert not compress.compress_once(request=messages,tools=[],hard=True)
    assert calls and checkpoint.live_summary()==old


@pytest.mark.parametrize('stale', [None, 'summary_only', 'complete_turn_fold'])
def test_empty_summary_only_result_falls_back_only_for_unchanged_inputs(monkeypatch, stale):
    from app.core import state, db
    from app.services import llm
    from app.services import compress, checkpoint, turn
    from conftest import add_turn

    cfg = state.load()
    cfg['settings']['llm'].update(contextWindow=16000, maxOutputTokens=2000,
                                  url='https://api.deepseek.com', thinking=True)
    old = 'Previous shared experiences and agreements. ' * 160
    for index in range(8):
        add_turn(f'Player request {index} ' + 'x' * 180, 'Response ' + 'y' * 180, at=str(index))
    with db.tx() as c:
        c.execute('UPDATE sessions SET summary=? WHERE id=?', (old, db.LIVE_ID))
    before = checkpoint.summary_state()
    original = checkpoint.live_messages()
    monkeypatch.setattr(compress, 'load_state', lambda: cfg)
    monkeypatch.setattr(prompt_projection, 'build_system_prompt', lambda *a, **k: 'H' * 4200)
    messages = _maintenance_request(cfg, 'Continue the authorized game.')
    frame = {'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': 'momo-observation:pending'}, 'vision_tokens': 1024}]}
    request = [*messages, frame]
    assert estimate(request) > Budget.from_config(cfg['settings']['llm']).safe
    calls = []

    def change_generation():
        with db.tx() as c:
            c.execute('UPDATE sessions SET generation=generation+1 WHERE id=?', (db.LIVE_ID,))

    def summarize(config, prompt, **kwargs):
        calls.append(prompt)
        assert 'momo-observation:' not in str(prompt) and kwargs['tools'] == []
        assert kwargs['skip_reasoning'] is True and config['thinking'] is True
        if len(calls) == 1:
            assert 'Player request 0' not in str(prompt)
            if stale == 'summary_only':
                change_generation()
            return {'content': '', 'finish_reason': 'length'}
        assert 'Player request 0' in str(prompt) and 'Player request 7' not in str(prompt)
        if len(calls) == 2:
            if stale == 'complete_turn_fold':
                change_generation()
            kwargs['usage_out']['completion_tokens'] = 100
            return {'content': 'Over budget. ' * 500}
        assert 'previous attempt exceeded' in prompt[0]['content']
        assert prompt[1:] == calls[1][1:]
        kwargs['usage_out']['completion_tokens'] = 20
        return {'content': 'The prior agreement and the earliest conversation remain recorded.'}

    monkeypatch.setattr(llm, 'chat_completion', summarize)
    assert compress.compress_once(request=request, tools=[], hard=True) is (stale is None)
    if stale:
        assert len(calls) == (1 if stale == 'summary_only' else 2)
        assert checkpoint.live_summary() == old
        return
    assert len(calls) == 3
    assert checkpoint.summary_state()['cursor'] > before['cursor']
    assert checkpoint.live_messages() == original
    rebuilt = _maintenance_request(cfg, 'Continue the authorized game.')
    assert estimate([*rebuilt, frame]) <= Budget.from_config(cfg['settings']['llm']).safe


def test_summary_only_recompression_keeps_the_contact_audience_separate(monkeypatch):
    from app.core import state, db
    from app.services import llm
    from app.services import compress, checkpoint, turn
    cfg=state.load();cfg['settings']['llm'].update(contextWindow=16000,maxOutputTokens=2000)
    with db.tx() as c:c.execute('UPDATE sessions SET summary=? WHERE id=?',('PRIVATE OWNER HISTORY',db.LIVE_ID))
    monkeypatch.setattr(compress,'load_state',lambda:cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*6500)
    with checkpoint.audience_scope('qq:separate-contact'):
        checkpoint.summary_state()
        with db.tx() as c:c.execute('INSERT INTO audience_summaries(audience,summary,cursor,version) VALUES(?,?,?,?)',
                                   ('qq:separate-contact','Contact shared experiences. '*250,-1,0))
        messages=_maintenance_request(cfg,'Continue.',source='qq')
        def summarize(*args,**kwargs):
            assert 'PRIVATE OWNER HISTORY' not in str(args[1])
            assert 'Contact shared experiences.' in str(args[1])
            return {'content':'Contact shared experiences retained.'}
        monkeypatch.setattr(llm,'chat_completion',summarize)
        assert compress.compress_once(request=messages,tools=[],hard=True)
        assert checkpoint.summary_state()['cursor']==-1
        assert checkpoint.live_summary()=='Contact shared experiences retained.'
    assert checkpoint.live_summary()=='PRIVATE OWNER HISTORY'


@pytest.mark.parametrize('invalid', [None, 'unicode_bytes', 'generation', 'summary_version', 'source_changed', 'tool_call'])
def test_cold_long_game_history_compacts_without_the_live_avatar_or_tools(monkeypatch, invalid):
    """Restart has no usage anchor; a 35% summary guess must not deadlock admission."""
    from app.core import state, db
    from app.services import llm
    from app.services import compress, turn, checkpoint
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread
    cfg = state.load()
    cfg['settings']['llm'].update(contextWindow=32768, maxOutputTokens=4096)
    for i in range(32):
        add_turn('Earlier discussion ' + str(i) + 'q'*150, 'Confirmed game progress ' + str(i) + 'a'*280, at=str(i))
    old = 'Earlier shared experiences and an unfinished agreement. '*90
    with db.tx() as c:
        c.execute('UPDATE sessions SET summary=? WHERE id=?', (old, db.LIVE_ID))
    original = checkpoint.live_messages()
    monkeypatch.setattr(compress, 'load_state', lambda: cfg)
    monkeypatch.setattr(prompt_projection, 'build_system_prompt', lambda *a, **k: 'AVATAR CATALOG ' + 'H'*8400)
    messages = _maintenance_request(cfg, 'Continue the existing authorized goal.')
    goal = {'role':'system','content':'AUTHORITATIVE LIVE GOAL ' + 'g'*4800}
    messages.append(goal)
    tools = [{'type':'function','function':{'name':'minecraft_submit','description':'t'*6400,'parameters':{'type':'object'}}}]
    reservation = [{'role':'user','content':[{'type':'image_url','image_url':{'url':'momo-observation:pending'},'vision_tokens':1024}]}]
    budget = Budget.from_config(cfg['settings']['llm'])
    assert estimate([*messages, *reservation], tools) > budget.safe
    calls = []
    def summarize(config, prompt, **kwargs):
        calls.append(prompt)
        assert kwargs['tools'] == [] and kwargs['tool_choice'] == 'none'
        assert 'AVATAR CATALOG' not in str(prompt) and 'AUTHORITATIVE LIVE GOAL' not in str(prompt)
        assert 'momo-observation:' not in str(prompt)
        assert old.strip() in str(prompt)
        assert 'Earlier discussion 0' in str(prompt)
        assert estimate(prompt, []) <= budget.safe
        if invalid in {'generation', 'summary_version'}:
            with db.tx() as c:
                c.execute('UPDATE sessions SET ' + invalid + '=' + invalid + '+1 WHERE id=?', (db.LIVE_ID,))
        if invalid == 'source_changed':
            with db.tx() as c:
                c.execute('UPDATE messages SET text=? WHERE seq=0 AND session_id=?', ('Changed source', db.LIVE_ID))
        if invalid == 'unicode_bytes':
            return {'content':'界'*5000}  # Under 6000 characters and 90% source bytes, over the foreground byte budget.
        if invalid == 'tool_call':
            return {'content':'Short summary', 'tool_calls':[{'id':'must-not-execute'}]}
        add_turn('Arrived during maintenance', 'Keep the concurrent suffix.', at='concurrent')
        return {'content':'Shared experiences preserved; the authorized resting place remains unfinished.'}
    monkeypatch.setattr(llm, 'chat_completion', summarize)
    monkeypatch.setattr(compress, 'Thread', _InlineThread)
    if invalid:
        with pytest.raises(llm.LlmError, match='Context capacity reached'):
            compress.guard_request(cfg['settings']['llm'], messages, tools, cancelled=lambda:False, extra_messages=reservation)
        assert calls and checkpoint.live_summary() == old
        return
    compress.guard_request(cfg['settings']['llm'], messages, tools, cancelled=lambda:False, extra_messages=reservation)
    assert calls
    assert checkpoint.live_messages()[:len(original)] == original
    assert checkpoint.context_rows(limit=None)[-1]['text'] == 'Keep the concurrent suffix.'
    assert estimate([*messages, *reservation], tools) <= budget.safe
    assert messages[0]['content'].startswith('AVATAR CATALOG')
    assert messages[-1] == goal
    assert messages[-2]['content'] == 'Continue the existing authorized goal.'


@pytest.mark.parametrize('recovery', ['soft_cooldown', 'multiple_prefixes'])
def test_hard_history_maintenance_continues_while_it_can_free_capacity(monkeypatch, recovery):
    import json
    from app.core import state
    from app.services import llm
    from app.services import compress, checkpoint, turn
    from app.services.context_policy import Policy
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread

    config = state.load()
    cfg = config['settings']['llm']
    cfg.update(contextWindow=16000, maxOutputTokens=2000)
    budget = Budget.from_config(cfg)
    monkeypatch.setattr(compress, 'Thread', _InlineThread)
    monkeypatch.setattr(compress, 'load_state', lambda: config)
    monkeypatch.setattr(prompt_projection, 'build_system_prompt', lambda *a, **k: 'Shared instructions')
    total = 12 if recovery == 'soft_cooldown' else 64
    for i in range(total):
        add_turn(f'Question {i} ' + 'q' * 430, f'Answer {i} ' + 'a' * 570, at=str(i))

    policy = Policy(cfg, checkpoint.audience(), [])
    if recovery == 'soft_cooldown':
        policy.start('soft-that-returned-no-summary')
        policy.finish(published=False, duration=.01, usage={})
        assert not compress.maybe_compress(budget.window, tools=[])

    originals = checkpoint.live_messages()
    messages = _maintenance_request(config, 'Current request')
    public_suffix = [{'role':'assistant', 'tool_calls':[{'id':'current','type':'function','function':{'name':'inspect','arguments':'{}'}}]},
                     {'role':'tool','tool_call_id':'current','content':'Current result ' + 'r' * 900}]
    messages.extend(public_suffix)
    folded = []

    def summarize(_cfg, prompt, **kwargs):
        assert kwargs['tools'] == [] and kwargs['tool_choice'] == 'none'
        assert estimate(prompt) <= budget.safe
        data = json.loads(prompt[1]['content'])
        pairs = data['conversation']
        assert pairs and [m['role'] for m in pairs] == ['user','assistant'] * (len(pairs) // 2)
        folded.extend(int(m['text'].split()[1]) for m in pairs if m['role'] == 'user')
        assert 'Current result' not in str(data)
        return {'content': f'Facts retained through exchange {folded[-1]}.'}

    monkeypatch.setattr(llm, 'chat_completion', summarize)
    assert estimate(messages) > budget.safe
    compress.guard_request(cfg, messages, [], cancelled=lambda:False)
    assert estimate(messages) <= budget.safe
    assert messages[-2:] == public_suffix and messages[-3]['content'] == 'Current request'
    after = checkpoint.summary_state()
    assert after['version'] >= (3 if recovery == 'multiple_prefixes' else 1)
    assert folded == list(range(len(folded)))
    assert len(folded) <= total - 2 and checkpoint.live_messages() == originals


def test_hard_failure_preserves_backoff_instead_of_retrying_each_guard(monkeypatch):
    from app.core import state
    from app.services import llm
    from app.services import compress, turn
    from conftest import add_turn
    from tests.test_checkpoint import _InlineThread

    config = state.load()
    cfg = config['settings']['llm']
    cfg.update(contextWindow=16000, maxOutputTokens=2000)
    monkeypatch.setattr(compress, 'Thread', _InlineThread)
    monkeypatch.setattr(compress, 'load_state', lambda: config)
    monkeypatch.setattr(prompt_projection, 'build_system_prompt', lambda *a, **k: 'Shared instructions')
    for i in range(12):
        add_turn('q' * 500, 'a' * 500, at=str(i))
    failures = []

    def unavailable(*args, **kwargs):
        failures.append(True)
        raise llm.LlmError('Simulated provider outage')

    monkeypatch.setattr(llm, 'chat_completion', unavailable)
    for _ in range(2):
        with pytest.raises(llm.LlmError, match='capacity reached'):
            compress.guard_request(cfg, _maintenance_request(config, 'Continue'), [], cancelled=lambda:False)
    assert failures == [True]
