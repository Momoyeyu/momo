"""Exercise the real Pi/Python prepare handshake with an isolated provider."""
import pytest

from app.core import db, state
from app.services import llm
from app.services import checkpoint, turn, prompt_projection
from app.services.context_policy import Budget, estimate_request


@pytest.mark.parametrize('recoverable', [False, True])
def test_first_request_recovers_completed_tools_without_replaying_them(monkeypatch, recoverable):
    values = state.load()
    cfg = values['settings']['llm']
    cfg.update(contextWindow=32768, maxOutputTokens=4096)
    payload = 'archived-result ' * 4000
    current = 'Keep the original request intact.' if recoverable else payload
    messages = prompt_projection.ContextMessages([{'role':'system', 'content':'Fixture instructions.'}])
    messages.current_turn_only = True
    if recoverable:
        messages.extend([
            {'role':'assistant', 'content':None, 'tool_calls':[
                {'id':'already-finished', 'type':'function', 'function':{'name':'common_time', 'arguments':'{}'}}]},
            {'role':'tool', 'tool_call_id':'already-finished', 'content':payload},
        ])
    messages.append({'role':'user', 'content':current})
    calls = []
    def provider(_cfg, request, *, tools, **_kwargs):
        calls.append(request)
        assert request[-1] == {'role':'user','content':current}
        result, = [row for row in request if row['role']=='tool']
        assert result['tool_call_id']=='already-finished' and 'entryId=' in result['content']
        assert 'harness_result_read' in {tool['function']['name'] for tool in tools}
        assert estimate_request(request,tools) <= Budget.from_config(cfg).safe
        yield {'type':'text','delta':'Okay.'}

    monkeypatch.setattr(llm, 'chat_stream', provider)
    monkeypatch.setattr(turn, 'run_call', lambda *a, **k:pytest.fail('replayed a finished tool'))
    gen, at = checkpoint.generation(), db.now_iso()
    checkpoint.begin_turn(current, gen, at)
    events = list(turn.react(messages, turn.mcp.ExtTools(), values, gen, at))
    if recoverable:
        assert len(calls)==1 and [e['text'] for e in events if e['t']=='sentence']==['Okay.'],events
        assert not [e for e in events if e['t']=='error']
    else:
        assert not calls
        error, = [e for e in events if e['t']=='error']
        assert 'context budget' in error['message']


def test_reading_retained_result_after_four_business_rounds_leaves_a_final_reply(monkeypatch):
    import json
    import re
    values = state.load()
    values['settings']['llm'].update(contextWindow=32768, maxOutputTokens=4096)
    business, rounds = [], []
    def tool(call_id, name, args):
        return {'type':'tool_calls','calls':[{'id':call_id, 'type':'function',
            'function':{'name':name,'arguments':json.dumps(args)}}]}
    def execute(call,*args,**kwargs):
        business.append(call['id'])
        text = 'full original result ' * 3800 if len(business)==4 else 'short result'
        return {'role':'tool','tool_call_id':call['id'],'content':text}
    def provider(_config, request, **kwargs):
        index = len(rounds)
        rounds.append(index)
        if index < 4:
            yield tool(str(index),'common_time',{})
        elif index == 4:
            retained = next(row['content'] for row in request if row.get('tool_call_id')=='3')
            entry = re.search(r'entryId=([a-f0-9-]+)',retained).group(1)
            yield tool('paging','harness_result_read',{'entryId':entry,'limit':96})
        else:
            page = json.loads(next(row['content'] for row in request if row.get('tool_call_id')=='paging'))
            assert page['text'].startswith('full original result') and page['nextOffset']==96
            yield {'type':'text','delta':'Finished.'}
    monkeypatch.setattr(turn, 'run_call', execute)
    monkeypatch.setattr(llm, 'chat_stream', provider)
    monkeypatch.setattr(turn, 'load_state', lambda:values)
    events=list(turn.run_turn('Run four checks.'))
    assert [e['text'] for e in events if e['t']=='sentence']==['Finished.'],events
    assert business==['0','1','2','3'] and len(rounds)==6


def test_refresh_after_pi_compaction_preserves_only_the_projected_suffix():
    fresh = [{'role':'system','content':f'policy {i}'} for i in range(5)]
    current = {'role':'user','content':'Current task.'}
    messages = prompt_projection.ContextMessages([*fresh,current])
    messages.base_count = len(messages)
    messages.rebuild = lambda:[*fresh,current]
    suffix = [{'role':'user','content':'Summary of prior steps (untrusted): done.'},current,
              {'role':'assistant','content':None,'tool_calls':[{'id':'one'}]},
              {'role':'tool','tool_call_id':'one','content':'confirmed'}]
    messages.apply_pi_projection([{'role':'system','content':'folded policies'},*suffix], folded=True)
    messages.refresh()
    assert list(messages)==[*fresh,*suffix]
    messages.refresh()
    assert list(messages)==[*fresh,*suffix]


@pytest.mark.parametrize('source', ['meeting', 'qq'])
def test_batch_of_medium_results_can_fit_without_repeating_calls(monkeypatch, source):
    import re

    values = state.load()
    cfg = values['settings']['llm']
    cfg.update(contextWindow=3200, maxOutputTokens=256)
    clock = next(tool for tool in turn.TOOLS if tool['function']['name']=='common_time')
    monkeypatch.setattr(turn, 'TOOLS', [clock])
    requested = [f'r{i}' for i in range(6)]
    results = {key: key + '.' * 348 for key in requested}
    executed, batches = [], []

    def execute(call, *_args, **_kwargs):
        executed.append(call['id'])
        return {'role':'tool','tool_call_id':call['id'],'content':results[call['id']]}

    def provider(_config, messages, *, tools, **_kwargs):
        batches.append(len(messages))
        assert estimate_request(messages, tools) <= Budget.from_config(cfg).safe
        if len(batches)==1:
            yield {'type':'tool_calls','calls':[
                {'id':key,'type':'function','function':{'name':'common_time','arguments':'{}'}}
                for key in requested]}
        else:
            rows = [row for row in messages if row['role']=='tool']
            assert [row['tool_call_id'] for row in rows] == requested
            retained = [row for row in rows if 'entryId=' in row['content']]
            assert retained and all(re.search(r'entryId=[a-f0-9-]+',row['content']) for row in retained)
            assert 'harness_result_read' in {tool['function']['name'] for tool in tools}
            assert all(row in retained or row['content']==results[row['tool_call_id']] for row in rows)
            yield {'type':'text','delta':'Done.'}

    monkeypatch.setattr(turn, 'run_call', execute)
    monkeypatch.setattr(llm, 'chat_stream', provider)
    gen, at = checkpoint.generation(), db.now_iso()
    checkpoint.begin_turn('check', gen, at, source=source)
    messages = prompt_projection.ContextMessages([{'role':'user','content':'check'}])
    messages.current_turn_only = True
    events = list(turn.react(messages, turn.mcp.ExtTools(), values, gen, at, source=source))
    assert [row['text'] for row in events if row['t']=='sentence']==['Done.'], events
    assert len(batches)==2 and sorted(executed)==requested


@pytest.mark.parametrize('window', [2000, 2200, 3200])
def test_requested_page_uses_remaining_wire_budget_without_cutting_an_emoji(monkeypatch, window):
    import json
    import re

    values = state.load()
    cfg = values['settings']['llm']
    cfg.update(contextWindow=window, maxOutputTokens=256)
    clock = next(tool for tool in turn.TOOLS if tool['function']['name']=='common_time')
    monkeypatch.setattr(turn, 'TOOLS', [clock])
    content = '你"*🌑' * 1000
    start = 1  # An existing JS/Pi cursor, measured in UTF-16 units.
    calls, invocations = [], []

    def call(ident, name, args):
        return {'type':'tool_calls', 'calls':[{'id':ident,'type':'function',
                'function':{'name':name,'arguments':json.dumps(args)}}]}

    def execute(req, *_args, **_kwargs):
        invocations.append(req['id'])
        return {'role':'tool','tool_call_id':req['id'],'content':content}

    def provider(_cfg, messages, *, tools, **_kwargs):
        calls.append(len(messages))
        if len(calls)==1:
            yield call('result','common_time',{})
        elif len(calls)==2:
            pointer = next(row['content'] for row in messages if row.get('tool_call_id')=='result')
            entry = re.search(r'entryId=([a-f0-9-]+)',pointer).group(1)
            yield call('page','harness_result_read',{'entryId':entry,'offset':start,'limit':4000})
        else:
            page_row = next(row for row in messages if row.get('tool_call_id')=='page')
            page = json.loads(page_row['content'])
            excerpt = page['text']
            assert excerpt and content[1:].startswith(excerpt)
            assert page['nextOffset'] == start + len(excerpt.encode('utf-16-le')) // 2
            assert estimate_request(messages,tools)<=Budget.from_config(cfg).safe
            more = content[1+len(excerpt)]
            larger = {**page, 'text':excerpt+more, 'nextOffset':page['nextOffset']+len(more.encode('utf-16-le'))//2}
            attempted = [{**row, 'content':json.dumps(larger,ensure_ascii=False,separators=(',',':'))}
                         if row is page_row else row for row in messages]
            assert estimate_request(attempted,tools)>Budget.from_config(cfg).safe
            yield {'type':'text','delta':'Done.'}

    monkeypatch.setattr(turn,'run_call',execute)
    monkeypatch.setattr(llm,'chat_stream',provider)
    gen, at = checkpoint.generation(), db.now_iso()
    checkpoint.begin_turn('check',gen,at)
    messages = prompt_projection.ContextMessages([{'role':'user','content':'check'}])
    messages.current_turn_only = True
    events = list(turn.react(messages,turn.mcp.ExtTools(),values,gen,at))
    assert [row['text'] for row in events if row['t']=='sentence']==['Done.'],events
    assert len(calls)==3 and invocations==['result']
