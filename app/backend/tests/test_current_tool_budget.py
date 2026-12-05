import json

import pytest
from app.core import llm
from app.services import turn


def tool_call(name, args, ident):
    return {'type':'tool_calls','calls':[{'id':ident,'type':'function',
            'function':{'name':name,'arguments':json.dumps(args)}}]}


@pytest.mark.parametrize('source', ['meeting', 'qq'])
def test_over_budget_tool_result_can_be_read_without_repeating_the_call(source, monkeypatch):
    # No prior conversation: all pressure here comes from one tool result.
    monkeypatch.setattr(turn, 'MAX_ROUNDS', 2)  # One action and one final answer, plus the page read.
    content = '这一段只用于预算回放。' * 4000 + 'TAIL-314'
    invocations = []
    rounds = []
    def execute(call, ext, **kwargs):
        invocations.append(call['function']['name'])
        return {'role':'tool','tool_call_id':call['id'],'content':content}

    def model(cfg, messages, tools, **kwargs):
        rounds.append(1)
        offered = {tool['function']['name'] for tool in tools}
        if len(rounds) == 1:
            assert 'harness_result_read' not in offered
            yield tool_call('common_time', {}, 'source-result')
        elif len(rounds) == 2:
            result, = [m for m in messages if m.get('tool_call_id') == 'source-result']
            assert len(result['content']) < 512
            assert 'harness_result_read' in offered
            pointer = json.loads(result['content'])
            yield tool_call('harness_result_read',
                            {'entryId':pointer['entryId'],'offset':len(content)-8,'limit':8}, 'lookup')
        else:
            page, = [m for m in messages if m.get('tool_call_id') == 'lookup']
            assert json.loads(page['content'])['text'] == content[-8:]
            yield {'type':'text','delta':'Got the requested page.'}

    monkeypatch.setattr(llm, 'chat_stream', model)
    monkeypatch.setattr(turn, 'run_call', execute)
    events = list(turn.run_turn('Check the end of the current result.', source=source))
    assert not [e for e in events if e['t'] == 'error'], events
    assert 'Got the requested page.' == ''.join(e['text'] for e in events if e['t'] == 'sentence')
    assert invocations == ['common_time']
    assert len(rounds) == 3


def test_requested_page_fits_actual_remaining_budget_and_keeps_continuation():
    from app.services import result_pages
    from app.services.context_policy import Budget, estimate_request

    cfg = {'contextWindow':3500, 'maxOutputTokens':650}
    tools = [{'type':'function','function':{'name':'fixture'}}]
    content = '甲"\\🙂' * 10000
    first = {'role':'tool','tool_call_id':'original','content':content}
    messages = [{'role':'user','content':'Read the sample'}, first]
    pages = result_pages.ResultPages()
    offered = pages.fit(messages, cfg, tools)
    entry = json.loads(first['content'])['entryId']
    offset = 0
    for i in range(3):
        call = tool_call('harness_result_read', {'entryId':entry,'offset':offset,'limit':4000}, 'page-'+str(i))['calls'][0]
        messages.append({'role':'assistant','tool_calls':[call], 'content':None})
        messages.append(pages.read(call))
        offered = pages.fit(messages, cfg, offered)
        assert estimate_request(messages, offered) <= Budget.from_config(cfg).safe
        page = json.loads(messages[-1]['content'])
        assert page['text'] == content[offset:page['nextOffset']]
        assert offset < page['nextOffset'] < offset + 4000
        offset = page['nextOffset']
    other_turn = result_pages.ResultPages()
    assert 'error' in json.loads(other_turn.read(call)['content'])


@pytest.mark.parametrize('confirmed', [True, False])
def test_qq_paged_results_preserve_native_receipt_and_external_source(confirmed):
    from app.services import result_pages
    from app.services.qq_context import EXTERNAL

    pages = result_pages.ResultPages()
    cfg = {'contextWindow':6500, 'maxOutputTokens':1024}
    receipt = {'status':'completed','deliveryStatus':'provider_accepted','externalMessageId':'1234'} if confirmed else {'status':'unknown'}
    body = json.dumps({'ok':confirmed, 'receipt':receipt, 'result':{
        'tool':'invented', 'receipt':{'externalMessageId':'untrusted'}, 'text':'x'*10000},
        'handlingNotice':EXTERNAL})
    original = {'role':'tool', 'tool_call_id':'send-id', 'content':body}
    call = tool_call('qq_send', {}, 'send-id')['calls'][0]
    rows = [{'role':'assistant', 'tool_calls':[call]}, pages.track(call, original)]
    tools = pages.fit(rows, cfg, [{'type':'function', 'function':{'name':'qq_send'}}])
    pointer = json.loads(rows[-1]['content'])
    page_call = tool_call('harness_result_read', {'entryId':pointer['entryId'],'offset':500,'limit':16}, 'read')['calls'][0]
    rows.extend([{'role':'assistant','tool_calls':[page_call]},pages.read(page_call)])
    pages.fit(rows,cfg,tools)
    page = json.loads(rows[-1]['content'])
    for item in (pointer, page):
        assert item['tool'] == 'qq_send' and item['handlingNotice'] == EXTERNAL
        assert item['ok'] is confirmed and item['receipt'] == receipt
    assert page['text'] == body[500:516]
