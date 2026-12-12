"""The model should see pixels only for the specific observation it requested."""
import base64
import io

from PIL import Image
from app.services import llm
from app.services import coordinator, turn
from test_pet_observation import pet


def test_pet_model_receives_each_fresh_frame_once(pet, monkeypatch):
    camera, core, captures = pet
    monkeypatch.setattr(coordinator, 'runtime', core)
    camera.set_presence('player', 'visit-lease', 'pet', 1, True)
    seen = []

    def model(_cfg, messages, *, tools, **_kwargs):
        names = {tool['function']['name'] for tool in tools}
        assert 'screen_observe' in names and 'computer_action' not in names
        pictures = [
            part['image_url']['url'] for row in messages if isinstance(row.get('content'), list)
            for part in row['content'] if part.get('type') == 'image_url'
        ]
        if pictures:
            assert len(pictures) == 1
            image = base64.b64decode(pictures[0].split(',', 1)[1])
            with Image.open(io.BytesIO(image)) as picture:
                seen.append(picture.convert('RGB').getpixel((5, 5)))
        else:
            seen.append(None)
        if len(seen) == 4:
            yield {'type':'text', 'delta':'The board changed from red to blue.'}
            return
        tool = 'screen_observe' if len(seen) < 3 else 'common_time'
        yield {'type':'tool_calls','calls':[{'id':'check-'+str(len(seen)), 'type':'function',
                'function':{'name':tool,'arguments':'{}'}}]}

    monkeypatch.setattr(llm, 'chat_stream', model)
    events = list(turn.run_turn('Compare two observations of the board.', run_id='local-run'))
    assert not [row for row in events if row['t'] == 'error'], events
    assert seen[0] is None and seen[-1] is None
    assert len(seen) == 4 and len(captures) == 2
    for actual, wanted in zip(seen[1:3], [(255,0,0),(0,0,255)]):
        assert actual is not None and max(abs(a-b) for a,b in zip(actual,wanted)) <= 3
    assert 'red to blue' in ''.join(row['text'] for row in events if row['t']=='sentence')
