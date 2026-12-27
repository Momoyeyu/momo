import base64
import io
import json
import time

import pytest
from PIL import Image
from app.services import app_permissions, computer as cm, computer_tools as tools, vision
from app.services.coordinator import Coordinator, CoordinationError, current_run


@pytest.fixture
def pet(monkeypatch):
    core = Coordinator()
    core.started, core.mode = True, 'meeting'
    core.owner = {'clientId':'player','leaseId':'visit-lease','expiresAt':time.monotonic()+90}
    core.active, core.activity = 'local-run', {'runId':'local-run','source':'meeting'}
    camera = cm.Computer()
    monkeypatch.setattr(cm, 'computer', camera)
    monkeypatch.setattr(cm, 'runtime', core)
    monkeypatch.setattr(tools, 'runtime', core)
    monkeypatch.setattr(app_permissions, 'native_desktop', lambda:True)
    monkeypatch.setattr(cm, 'native_desktop', lambda:True)
    monkeypatch.setattr(vision, 'require_enabled', lambda *a:None)
    monkeypatch.setattr('app.services.activities.snapshot', lambda:{'enabled':{'computer':False,'browser':False}})
    pixels = []
    class Host:
        def permit(self, rid):
            assert rid == 'local-run'
            return {}
        def request(self, method, params=None):
            if method == 'native.permissions':
                return {'screenPermission':True, 'inputPermission':False}
            assert method == 'native.screen' and 'test.blocked' in params['blocked']
            image = io.BytesIO()
            rgb = (255,0,0) if not pixels else (0,0,255)
            Image.new('RGB',(100,100),rgb).save(image,'PNG')
            pixels.append(rgb)
            return {'data':base64.b64encode(image.getvalue()).decode()}
    core.host = Host()
    cm.permissions.consent(False)
    cm.permissions.block('test.blocked','Blocked fixture',True)
    token = current_run.set('local-run')
    try:
        yield camera,core,pixels
    finally:
        tools.discard_observation()
        current_run.reset(token)


def test_readonly_pet_observes_twice_on_demand_without_starting_a_feed(pet):
    camera, core, pixels = pet
    camera.set_presence('player','visit-lease','pet',1,True)
    names = [t['function']['name'] for t in tools.declarations('meeting')]
    assert names == ['screen_observe']
    from app.services.turn_context import build_turn_context
    assert 'call screen_observe' in build_turn_context('meeting', owner=True)
    assert tools.declarations('qq') == []
    assert not pixels and not camera.observing and not cm.permissions.granted()
    for expected in [(255,0,0),(0,0,255)]:
        reply = json.loads(tools.execute('screen_observe', {}))
        assert reply.get('pixelsFollow'), reply
        msg = tools.project([], {'contextWindow':32768}, materialize=False, require_observation=True)[-1]
        img = msg['content'][-1]['image_url']['url'].split(',',1)[1]
        with Image.open(io.BytesIO(base64.b64decode(img))) as view:
            assert max(abs(x-y) for x,y in zip(view.getpixel((5,5)),expected)) <= 3
        assert not tools.observation_budget() and camera.frame is None and not camera.observing
    assert len(pixels) == 2 and not core.queue


def test_emergency_stop_is_scoped_to_one_confirmed_visit_and_consumes_no_frame(pet, monkeypatch):
    from app.core import runtime_link

    camera, core, pixels = pet
    notices, changes = [], []
    monkeypatch.setattr(runtime_link, 'publish', lambda topic, body: notices.append((topic, body)))
    monkeypatch.setattr(cm.activity_lifecycle, 'desktop_visit_changed', changes.append)
    camera.set_presence('player', 'visit-lease', 'pet', 1, False)
    camera.set_presence('player', 'visit-lease', 'chat', 2, True)
    assert not notices
    camera.set_presence('player', 'visit-lease', 'pet', 3, True)
    camera.set_presence('player', 'visit-lease', 'pet', 2, False)
    assert notices == [('desktop.watch', {'leaseId': 'visit-lease', 'revision': 3, 'active': True})]
    original = camera.visit
    for lease, revision in [('other', 3), ('visit-lease', 1), ('visit-lease', 4), ('visit-lease', 3.0)]:
        camera.hand_back(lease, revision)
        assert camera.visit is original
    assert not pixels
    assert json.loads(tools.execute('screen_observe', {}))['pixelsFollow']
    changes.clear()
    camera.hand_back('visit-lease', 3)
    assert changes == [camera.visit] and not camera.visit.observation
    assert notices[-1] == ('desktop.watch', {'leaseId': 'visit-lease', 'revision': 3, 'active': False})
    assert not tools.declarations('meeting')
    with pytest.raises(ValueError):
        tools.project([], {}, require_observation=True)
    camera.hand_back('visit-lease', 3)
    camera.set_presence('player', 'visit-lease', 'pet', 3, True)
    assert len(changes) == 1 and not camera.visit.observation
    camera.set_presence('player', 'visit-lease', 'pet', 4, True)
    camera.hand_back('visit-lease', 3)
    assert camera.visit.observation and camera.visit.revision == 4
    assert core.active == 'local-run' and len(pixels) == 1


@pytest.mark.parametrize('reason', ['chat', 'consent', 'expired', 'replaced', 'epoch', 'leave'])
def test_emergency_stop_cannot_affect_another_meeting_or_cross_a_revocation(pet, monkeypatch, reason):
    from app.core import runtime_link

    camera, core, _ = pet
    notices = []
    monkeypatch.setattr(runtime_link, 'publish', lambda topic, body: notices.append(body))
    camera.set_presence('player', 'visit-lease', 'pet', 1, True)
    if reason == 'chat':
        camera.set_presence('player', 'visit-lease', 'chat', 2, False)
    elif reason == 'consent':
        camera.revoke_pet_observation()
    elif reason == 'expired':
        core.owner['expiresAt'] = 0
    elif reason == 'replaced':
        core.owner['leaseId'] = 'new-lease'
        camera.set_presence('player', 'new-lease', 'pet', 1, True)
    elif reason == 'epoch':
        core.epoch += 1
    else:
        camera.revoke('leave_chat')
    if reason in {'chat', 'consent', 'leave'}:
        assert not notices[-1]['active']
    current = camera.visit
    camera.hand_back('visit-lease', 1)
    assert camera.visit is current


def test_leaving_revoking_or_losing_lease_invalidates_staged_pixels(pet):
    camera, core, pixels = pet
    camera.set_presence('player','visit-lease','pet',10,True)
    assert json.loads(tools.execute('screen_observe',{}))['pixelsFollow']
    camera.set_presence('player','visit-lease','chat',12,False)
    camera.set_presence('player','visit-lease','pet',11,True)
    assert not tools.declarations('meeting')
    with pytest.raises(ValueError): tools.project([],{},require_observation=True)
    camera.set_presence('player','visit-lease','pet',13,False)
    assert not tools.declarations('meeting') and len(pixels)==1
    camera.set_presence('player','visit-lease','pet',14,True)
    core.owner['expiresAt'] = 0
    assert camera.pet_visit() is None
    with pytest.raises(CoordinationError):
        camera.set_presence('other','old-lease','pet',15,True)


def test_screen_permission_denial_and_policy_changes_discard_pixels(pet, monkeypatch):
    camera, core, pixels = pet
    camera.set_presence('player','visit-lease','pet',1,True)
    with monkeypatch.context() as denied:
        denied.setattr(cm,'read_system_permissions',lambda host:{'screenPermission':False,'inputPermission':False})
        assert json.loads(tools.execute('screen_observe',{}))['code'] == 'SCREEN_PERMISSION_REQUIRED'
    assert not pixels and not tools.observation_budget()
    assert json.loads(tools.execute('screen_observe',{}))['pixelsFollow']
    cm.permissions.block('test.new','Blocked during the call',True)
    with pytest.raises(ValueError):
        tools.project([],{},require_observation=True)
    assert not tools.observation_budget()
    camera.revoke_pet_observation()
    camera.set_presence('player','visit-lease','pet',1,True)
    assert not tools.declarations('meeting')
    assert not cm.permissions.granted('browser') and not cm.permissions.granted()


def test_pet_presence_requires_authenticated_local_ui_and_the_owning_window(pet, monkeypatch):
    from fastapi.testclient import TestClient
    from app.api import app_permissions as access_api, computer as computer_api
    from app.main import app
    camera, core, pixels = pet
    monkeypatch.setattr(computer_api,'computer',camera)
    monkeypatch.setattr(access_api,'native_desktop',lambda:True)
    monkeypatch.setenv('MOMO_DESKTOP_TOKEN', 'test-visit-token')
    client = TestClient(app)
    url = '/api/computer/desktop/presence'
    body = {'clientId':'player','leaseId':'visit-lease','mode':'pet','revision':1,'observation':True}
    headers = {'origin':'momo://app','x-momo-token':'test-visit-token'}
    assert client.post(url,json=body).status_code in {401,403}
    assert client.post(url,json={**body,'clientId':'wrong'},headers=headers).status_code == 409
    assert client.post(url,json=body,headers=headers).json()['observation'] is True
    assert client.post(url,json={**body,'mode':'chat','revision':2},headers=headers).json()['observation'] is False
    assert not pixels and not tools.declarations('meeting')


def test_companion_only_cannot_fall_back_to_a_persistent_desktop_grant(pet, monkeypatch):
    camera, core, pixels = pet
    cm.permissions.consent(True)
    monkeypatch.setattr('app.services.activities.snapshot', lambda:{'enabled':{'computer':True,'browser':True}})
    camera.set_presence('player','visit-lease','pet',1,False)
    assert tools.declarations('meeting') == []
    for name in ('screen_observe','computer_targets','computer_request','computer_observe','computer_action'):
        assert json.loads(tools.execute(name, {}))['code'] == 'OBSERVATION_PAUSED'
    assert not pixels
    camera.set_presence('player','visit-lease','chat',2,False)
    assert 'screen_observe' in {t['function']['name'] for t in tools.declarations('meeting')}


def test_queued_normal_screen_capture_cannot_cross_into_companion_only(pet, monkeypatch):
    import threading
    camera, core, pixels = pet
    cm.permissions.consent(True)
    waiting, release = threading.Event(), threading.Event()

    class BusyCamera:
        def __enter__(self):
            waiting.set()
            assert release.wait(3)
        def __exit__(self, *args):
            return False

    monkeypatch.setattr(camera, 'capture_lock', BusyCamera())
    errors = []
    def queued_capture():
        try:
            camera.desktop_frame()
        except cm.ComputerError as error:
            errors.append(str(error))
    worker = threading.Thread(target=queued_capture)
    worker.start()
    try:
        assert waiting.wait(3)
        camera.set_presence('player','visit-lease','pet',1,False)
    finally:
        release.set()
        worker.join(3)
    assert errors == ['computer.revoked'] and not pixels and camera.frame is None


@pytest.mark.parametrize("change", ["none", "permission", "visit", "filter", "expiry"])
def test_pet_checks_os_at_capture_and_publication_only(pet, monkeypatch, change):
    camera, core, pixels = pet
    camera.set_presence("player", "visit-lease", "pet", 4, True)
    checks = []
    now = time.monotonic()

    def preflight(host):
        checks.append(len(pixels))
        allowed = True
        if len(checks) == 2:
            if change == "permission":
                allowed = False
            if change == "visit":
                camera.revoke_pet_observation()
            if change == "filter":
                cm.permissions.block("late.block", "Changed while checking", True)
            if change == "expiry":
                monkeypatch.setattr(time, "monotonic", lambda: now + 20)
        return {"screenPermission": allowed, "inputPermission": False}

    monkeypatch.setattr(cm, "read_system_permissions", preflight)
    assert json.loads(tools.execute("screen_observe", {}))["pixelsFollow"]
    cfg = {"contextWindow": 32768}
    tools.fit_observation([], cfg)
    assert checks == [0]
    if change == "none":
        output = tools.project([], cfg, require_observation=True)
        assert output[-1]["content"][-1]["image_url"]["url"].startswith("data:image/")
    else:
        error = "observationExpired" if change == "expiry" else "revoked"
        with pytest.raises(vision.VisionError, match=error):
            tools.project([], cfg, require_observation=True)
    assert checks == [0, 1]
    assert not tools.observation_budget() and not camera.observing and len(pixels) == 1
