"""QQ audience projection must also apply to the Pi working archive."""
import json

from app.core import db
from app.services import llm
from app.services import archive, turn


def test_qq_working_round_stays_live_but_not_in_sqlite_or_export(monkeypatch):
    working = 'WORK_IN_PROGRESS_ONLY: choose a tool.'
    thought = 'TAGGED_THOUGHT_ONLY'
    structured = 'STRUCTURED_THOUGHT_ONLY'
    answer = 'Example: `<think>` and 「<analysis>」 are literal.'
    requests = []

    def model(cfg, messages, **kwargs):
        requests.append(messages)
        if len(requests) == 1:
            yield {'type':'text', 'delta':working}
            yield {'type':'tool_calls','calls':[{'id':'clock','type':'function','function':{
                'name':'common_time','arguments':'{}'}}]}
        else:
            kwargs['reasoning_out']['reasoning_content'] = structured
            yield {'type':'text','delta':' \n<THINK><analysis>' + thought}
            yield {'type':'text','delta':'</analysis></THINK>\n' + answer}

    monkeypatch.setattr(llm, 'chat_stream', model)
    events = list(turn.run_turn('Synthetic QQ question.', source='qq', run_id='qq-journal'))
    assert len(requests) == 2
    assert any(m.get('content') == working and m.get('tool_calls') for m in requests[1])
    assert ''.join(e['text'] for e in events if e['t']=='sentence') == answer
    rows = db.query("SELECT body FROM pi_harness_entries WHERE run_id=? ORDER BY ordinal", ('qq-journal',))
    assistant = [entry['message'] for row in rows if (entry := json.loads(row['body'])).get('message', {}).get('role') == 'assistant']
    first, final = assistant
    assert [(p['type'],p.get('id'),p.get('name')) for p in first['content']] == [('toolCall','clock','common_time')]
    assert ''.join(p['text'] for p in final['content'] if p['type']=='text') == answer
    database = archive.validate(archive.export_data())['momo.db']
    for private in (working, thought, structured):
        assert private.encode() not in database
