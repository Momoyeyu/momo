"""Exercise the real Pi/Python prepare handshake with an isolated provider."""
import pytest

from app.core import db, llm, state
from app.services import checkpoint, turn
from app.services.context_policy import Budget, estimate_request


@pytest.mark.parametrize('recoverable', [False, True])
def test_first_request_recovers_completed_tools_without_replaying_them(monkeypatch, recoverable):
    values = state.load()
    cfg = values['settings']['llm']
    cfg.update(contextWindow=32768, maxOutputTokens=4096)
    payload = 'archived-result ' * 4000
    current = 'Keep the original request intact.' if recoverable else payload
    messages = turn.ContextMessages([{'role':'system', 'content':'Fixture instructions.'}])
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
    messages = turn.ContextMessages([*fresh,current])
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
