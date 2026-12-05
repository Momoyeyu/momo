"""Real model-tool/coordinator/Cordis/native-worker stack; only QQNT SDK is synthetic."""
import json
import base64
from pathlib import Path
import shutil
import time
import pytest
from app.core import db
from app.core.plugin_host import PluginHost
from app.services import capability,checkpoint,coordinator,social_media,social_tools
from app.services.coordinator import Coordinator
from app.services.social import social
from conftest import configured_native_social
ROOT=Path(__file__).resolve().parents[2]

@pytest.fixture
def native_qq_environment(tmp_path,monkeypatch):
    node=shutil.which('node')
    if not node:pytest.skip('Node runtime not installed')
    monkeypatch.setenv('MOMO_NODE',node)
    monkeypatch.setenv('MOMO_PLUGIN_HOST',str(ROOT/'plugin-host/test/fixtures/qq-full-host.mjs'))
    monkeypatch.delenv('MOMO_QQ_RUNTIME_CONFIG',raising=False)
    monkeypatch.setenv('QQ_FIXTURE_ROOT',str(tmp_path))
    monkeypatch.setattr('app.services.mods.integration_root', lambda _: tmp_path)


@pytest.fixture
def full_chain(tmp_path,monkeypatch,native_qq_environment):
    configured_native_social(social,permissions={key:True for key in ('receive','reply','proactive','contacts','history','media','friendRequests','groups','groupManagement')},proactivePolicy={'recipientIds':['20002'],'quietStart':0,'quietEnd':0,'maxPerHour':60,'minIntervalSeconds':0},groupAllowlist=[{'peerId':'30003'}])
    core=Coordinator();core.schema();core.started=True;core.mode='meeting';core.epoch=1
    core.owner={'clientId':'fixture-client','leaseId':'fixture-lease','expiresAt':time.monotonic()+120}
    core.host=PluginHost(core.core_id,core.event,lambda:core.epoch)
    monkeypatch.setattr(coordinator,'runtime',core);monkeypatch.setattr(social_tools,'runtime',core)
    try:
        core.host.start()
        core.host.request('qq.runtime.begin',{'ownerAction':True,'expectedSelfId':'10001'})
        for _ in range(100):
            if core.host.request('qq.runtime.status').get('connected'):break
            time.sleep(.02)
        assert core.host.request('qq.runtime.status')['connected'] is True
        core.configure_host_plugins([])
        assert core.host.request('channels.health',{'pluginId':'momo-qq'})['status']=='connected'
        yield core,tmp_path/'native/sdk-calls.ndjson'
    finally:core.close()

def invoke(core,name,args):
    item=core.enqueue('meeting','fixture-local',name+'-'+str(time.monotonic_ns()),'Synthetic local tool request')
    with checkpoint.audience_scope('owner'),core.run(item['run_id'],client='fixture-client',lease='fixture-lease'):
        token=coordinator.current_run.set(item['run_id'])
        try:return json.loads(capability.run_call({'id':'fixture-call','type':'function','function':{'name':name,'arguments':json.dumps(args)}})['content'])
        finally:coordinator.current_run.reset(token)

def success(core,name,args):
    value=invoke(core,name,args);assert 'error' not in value,value
    if name!='qq_media_library':
        assert value['receipt']['status']=='completed',value
        rows=db.query('SELECT * FROM outbox WHERE command_id=?',(value['receipt']['commandId'],))
        assert len(rows)==1 and rows[0]['status']=='completed'
    return value

def test_six_capabilities_cross_real_coordinator_cordis_and_native_worker(full_chain):
    core,trace=full_chain
    assert success(core,'qq_contacts',{'limit':10})['result']['contacts']==[{'peerId':'20002','name':'Fixture u_peer','remark':''}]
    history=success(core,'qq_history',{'peerId':'20002','limit':10})
    assert history['result']['messages'][0]['body'].startswith('Synthetic history')
    assert 'QQ图片' in history['result']['messages'][0]['body']
    assert history['result']['messages'][0]['attachments'][0]['elementId']=='70001'
    private=success(core,'qq_send_private',{'peerId':'20002','text':'Synthetic proactive hello'})
    assert private['receipt']['deliveryStatus']=='provider_accepted'
    assert private['receipt']['externalMessageId'].startswith('message-')
    upload=social_media.store('note.txt','text/plain',b'synthetic upload')
    assert success(core,'qq_media_library',{})['items']==[upload]
    assert success(core,'qq_send_media',{'peerId':'20002','mediaId':upload['mediaId']})['receipt']['externalMessageId'].startswith('message-')
    picture=social_media.store('dot.png','image/png',base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iXioAAAAASUVORK5CYII='))
    success(core,'qq_send_media',{'peerId':'20002','mediaId':picture['mediaId']})
    fetched=success(core,'qq_fetch_media',{'peerId':'20002','messageId':'90001','elementId':'70001'})
    assert fetched['result']['name']=='fixture.txt'
    assert social_media.payload(fetched['result']['mediaId'])['dataBase64']=='Zml4dHVyZSBieXRlcw=='
    request=success(core,'qq_friend_requests',{'limit':10})['result']['requests'][0]
    assert request['requestId']=='u_request:1700000000'
    success(core,'qq_respond_friend_request',{'peerId':request['peerId'],'requestId':request['requestId'],'approve':True})
    assert success(core,'qq_friend_requests',{'limit':10})['result']['requests']==[]
    assert success(core,'qq_groups',{'limit':10})['result']['groups'][0]['peerId']=='group:30003'
    assert len(success(core,'qq_group_members',{'peerId':'group:30003','limit':10})['result']['members'])==2
    success(core,'qq_send_group',{'peerId':'group:30003','text':'Synthetic group hello'})
    success(core,'qq_manage_group',{'peerId':'group:30003','operation':'setName','name':'Renamed fixture'})
    success(core,'qq_manage_group',{'peerId':'group:30003','operation':'muteMember','memberId':'20002','durationSeconds':60})
    success(core,'qq_manage_group',{'peerId':'group:30003','operation':'muteAll','enabled':True})
    success(core,'qq_manage_group',{'peerId':'group:30003','operation':'muteAll','enabled':False})
    success(core,'qq_manage_group',{'peerId':'group:30003','operation':'kickMember','memberId':'20002'})
    assert len(success(core,'qq_group_members',{'peerId':'group:30003','limit':10})['result']['members'])==1
    calls=[json.loads(line) for line in trace.read_text().splitlines()]
    assert {'getBuddyListV2','getMsgsIncludeSelf','sendMsg','downloadRichMedia','getBuddyReq','approvalFriendRequest','getGroupList','getAllMemberList','modifyGroupName','setMemberShutUp','setGroupShutUp','kickMember'} <= {row['method'] for row in calls}
    assert [row['elementTypes'] for row in calls if row['method']=='sendMsg']==[[1],[3],[2],[1]]
    assert all(json.loads(row['receipt'])['commandId']==row['command_id'] for row in db.query('SELECT * FROM outbox'))

def test_scope_permission_revocation_and_focus_block_the_real_native_path(full_chain):
    core,trace=full_chain
    success(core,'qq_contacts',{});before=trace.read_text()
    assert invoke(core,'qq_send_private',{'peerId':'40004','text':'Not permitted'})['ok'] is False
    assert invoke(core,'qq_manage_group',{'peerId':'group:50005','operation':'setName','name':'Not permitted'})['ok'] is False
    assert trace.read_text()==before
    social.put('qq',{'permissions':{'friendRequests':False}})
    assert invoke(core,'qq_friend_requests',{})['ok'] is False
    assert trace.read_text()==before
    with core.condition:core.focus=True
    try:assert invoke(core,'qq_history',{'peerId':'20002'})['ok'] is False
    finally:
        with core.condition:core.focus=False
    assert trace.read_text()==before
    social.put('qq',{'groupAllowlist':[]})
    assert invoke(core,'qq_send_group',{'peerId':'group:30003','text':'No allowed groups'})['ok'] is False
    assert trace.read_text()==before
    assert len(db.query('SELECT * FROM outbox'))==1


@pytest.mark.parametrize('approve',[True,False])
def test_friend_decisions_require_actual_pending_native_request(full_chain,approve):
    core,_=full_chain
    request=success(core,'qq_friend_requests',{})['result']['requests'][0]
    success(core,'qq_respond_friend_request',{'peerId':request['peerId'],'requestId':request['requestId'],'approve':approve})
    assert success(core,'qq_friend_requests',{})['result']['requests']==[]
    assert invoke(core,'qq_respond_friend_request',{'peerId':request['peerId'],'requestId':request['requestId'],'approve':approve})['ok'] is False


def test_local_chat_interruption_hold_does_not_disable_its_own_authorized_qq_tools(full_chain):
    core,trace=full_chain
    core.prepare_local('fixture-client','fixture-lease')
    assert core.interrupt_hold is True
    assert success(core,'qq_contacts',{})['result']['contacts']


@pytest.mark.parametrize('model_result', ['success', 'error', 'empty'])
def test_group_inbox_uses_separate_audience_and_replies_through_real_worker(full_chain,monkeypatch,model_result):
    import threading
    from app.core import llm
    core,trace=full_chain
    def model(_config,messages,**kwargs):
        content='\n'.join(str(m.get('content','')) for m in messages)
        assert 'QQ group' in content or 'QQ 群' in content
        if model_result == 'error':
            raise llm.LlmError('synthetic upstream failure')
        if model_result == 'success':
            yield {'type':'text','delta':'Synthetic group reply.'}
    monkeypatch.setattr(llm,'chat_stream',model)
    account=social._account('qq')
    core.event('inbox',{'source':'qq','pluginId':'momo-qq','accountId':account['accountId'],'selfId':'10001','peerId':'group:30003','groupId':'30003','senderId':'20002','conversationKind':'group','mentionedSelf':True,'externalMessageId':'group-live-inbox','text':'Synthetic group incoming','policyRevision':account['policyRevision']})
    worker=threading.Thread(target=core._worker,daemon=True);worker.start()
    try:
        deadline=time.monotonic()+4
        while time.monotonic()<deadline:
            rows=db.query("SELECT * FROM inbox WHERE raw_external_id='group-live-inbox'")
            if rows and rows[0]['status'] in {'completed','failed','interrupted','held_scope'}:break
            time.sleep(.02)
        assert rows and rows[0]['audience']!='owner'
        assert rows[0]['status']=='completed',dict(rows[0])
        replies = db.query("SELECT text FROM messages WHERE run_id=? AND role='assistant' AND visible=1", (rows[0]['run_id'],))
        assert len(replies)==1 and replies[0]['text']
        assert 'synthetic upstream failure' not in replies[0]['text']
        assert any(json.loads(row['payload']).get('peerId')=='group:30003' and row['status']=='completed' for row in db.query('SELECT * FROM outbox'))
    finally:
        core.closed.set();worker.join(2)


def test_remote_attachment_reply_does_not_require_proactive_grant(full_chain):
    core,trace=full_chain
    social.put('qq',{'permissions':{'proactive':False}})
    account=social._account('qq');audience=social._audience(account,'20002')
    upload=social_media.store('reply.txt','text/plain',b'scoped reply',audience=audience)
    item=core.enqueue('qq',account['accountId'],'remote-attach','Please return my attachment',peer_id='20002',sender_id='20002',self_id='10001',audience=audience,policy_revision=account['policyRevision'])
    with checkpoint.audience_scope(audience),core.run(item['run_id'],source='qq',account_id=account['accountId']):
        token=coordinator.current_run.set(item['run_id'])
        try:
            projected={tool['function']['name'] for tool in social_tools.declarations(source='qq')}
            assert 'qq_send' in projected and 'qq_send_private' not in projected
            result=json.loads(capability.run_call({'id':'remote-call','function':{'name':'qq_send_media','arguments':json.dumps({'peerId':'20002','mediaId':upload['mediaId']})}})['content'])
            assert result['receipt']['status']=='completed',result
        finally:coordinator.current_run.reset(token)


def test_local_qq_activity_indicator_does_not_change_owner_attention_authority(full_chain):
    core,_=full_chain
    item=core.enqueue('meeting','fixture-local','local-control','Stop phone work')
    with core.run(item['run_id'],client='fixture-client',lease='fixture-lease'):
        core.activity['toolSource']='qq'
        result=core.control('fixture-client','fixture-lease','local-control-stop','stop',item['run_id'],from_run=True)
        assert result['phonePaused'] is True


@pytest.mark.parametrize('vision_on',[True,False])
def test_current_image_crosses_cordis_and_native_with_optional_grants_off(full_chain,monkeypatch,vision_on):
    from app.core import state
    from app.services import dialogue_input, vision
    import base64
    core,trace=full_chain
    social.put('qq',{'permissions':{'groups':False, 'proactive':False}})
    core.configure_host_plugins([])
    cfg=state.load()['settings']['llm'];cfg.update(url='http://vision.test',model='vision',vision=vision_on)
    vision.schema()
    with db.tx() as c:c.execute('INSERT INTO vision_proofs VALUES(?,?)',(vision.fingerprint(cfg),0))
    values=state.load();values['settings']['llm']=cfg;state.write_state(values)
    account=social._account('qq');audience=social._audience(account,'20002')
    item=core.enqueue('qq',account['accountId'],'90001','What color?',self_id='10001',peer_id='20002',sender_id='20002',audience=audience,policy_revision=str(account['policyRevision']),attachments=[{'kind':'image','elementId':'70002','messageId':'90001','name':'fixture.png','size':70},{'kind':'audio','elementId':'voice','messageId':'90001'}])
    with checkpoint.audience_scope(audience),core.run(item['run_id'],'qq',account_id=account['accountId']):
        token=coordinator.current_run.set(item['run_id'])
        try:
            original_action = core.social_action
            pcm = b'\x01\x00' * 1600
            def media_action(name, args):
                if args.get('elementId') == 'voice':
                    return {'result': {'dataBase64': base64.b64encode(pcm), 'mime': 'audio/x-momo-pcm16'}}
                return original_action(name, args)
            monkeypatch.setattr(core, 'social_action', media_action)
            monkeypatch.setattr(dialogue_input, 'transcribe', lambda raw, lang: 'voice fixture' if raw == pcm else '')
            content = dialogue_input.from_inbox(core, item)
            assert content.speech == ['voice fixture']
            ids = [image['id'] for image in vision.for_run(item['run_id'])]
            assert content.images == (ids if vision_on else [])
            assert len(ids)==1
            parts=vision.parts('color?',ids,audience=audience,cfg=cfg)
            if vision_on:
                assert vision.materialize([{'role':'user','content':parts}],cfg,audience)[0]['content'][-1]['image_url']['url'].startswith('data:image/jpeg;')
            else:
                assert all(part['type']!='image_url' for part in parts)
            # Receiving and displaying bytes does not depend on model vision.
            checkpoint.begin_turn('What color?',checkpoint.generation(),db.now_iso(),run_id=item['run_id'],source='qq',external_message_id=json.dumps([account['accountId'],'20002','90001']))
            from app.services import phone
            monkeypatch.setattr(phone,'runtime',core)
            projected=phone.qq_snapshot('20002')['messages'][0]['images']
            assert projected[0]['id']==ids[0]
            stored=db.query("SELECT * FROM messages WHERE run_id=? AND role='user'",(item['run_id'],))[0]
            assert checkpoint._message(stored)['images'][0]['id']==ids[0]
            clip = phone.qq_snapshot('20002')['messages'][0]['voices'][0]
            assert checkpoint._message(stored)['voices'] == [clip]
            assert dialogue_input.voice_wav(clip).endswith(pcm)
            assert 'voice fixture' in checkpoint.context_message(stored)['text']
            assert 'voice fixture' not in checkpoint._message(stored)['text']
            assert vision.body(ids[0])[0][:2]==b'\xff\xd8'
        finally:coordinator.current_run.reset(token)
    assert 'downloadRichMedia' in trace.read_text()
    assert social._account('qq')['permissions']['proactive'] is False


def test_grant_change_during_image_fetch_cannot_reach_model(full_chain,monkeypatch):
    import threading
    from app.core import llm
    from app.services import vision
    core,_=full_chain
    called=[]
    def revoked(*args):
        social.put('qq',{'allowlistEnabled':True, 'allowlist':[]})
        return []
    monkeypatch.setattr(vision,'qq_images',revoked)
    monkeypatch.setattr(llm,'chat_stream',lambda *a,**k:called.append(True) or iter([]))
    account=social._account('qq')
    core.event('inbox',{'source':'qq','accountId':account['accountId'],'selfId':'10001','peerId':'20002','senderId':'20002','conversationKind':'private','externalMessageId':'90001','text':'image','attachments':[{'kind':'image','elementId':'70002','messageId':'90001','size':70}],'policyRevision':account['policyRevision']})
    worker=threading.Thread(target=core._worker,daemon=True);worker.start()
    try:
        deadline=time.monotonic()+3
        while time.monotonic()<deadline:
            rows=db.query("SELECT status FROM inbox WHERE raw_external_id='90001'")
            if rows and rows[0]['status']=='held_scope':break
            time.sleep(.02)
        assert rows[0]['status']=='held_scope'
        assert called==[]
    finally:core.closed.set();worker.join(2)


def test_admitted_group_tools_can_verify_a_member_and_quote_without_crossing_scope(full_chain):
    core, trace = full_chain
    account = social._account('qq')
    audience = social._audience(account, 'group:30003')
    item = core.enqueue('qq', account['accountId'], 'group-quote', '想确认引用', peer_id='group:30003',
                        sender_id='20002', self_id='10001', audience=audience, policy_revision=account['policyRevision'],
                        qq_metadata={'providerMessageId': '90002', 'replyMessageId': '90001', 'mentionedSelf': True})

    def call(name, arguments):
        return json.loads(capability.run_call({'id': name, 'function': {'name': name, 'arguments': json.dumps(arguments)}})['content'])

    with checkpoint.audience_scope(audience), core.run(item['run_id'], source='qq', account_id=account['accountId']):
        token = coordinator.current_run.set(item['run_id'])
        try:
            member = call('qq_group_members', {'peerId': 'group:30003', 'memberId': '20002'})
            assert member['result']['members'][0]['qqId'] == '20002'
            original = call('qq_message', {'peerId': 'group:30003', 'messageId': '90001'})
            message, = original['result']['messages']
            assert message['sender']['qqId'] == '20002'
            assert message['messageId'] == '90001'
            assert message['body'].startswith('Synthetic history')
            before = trace.read_text()
            denied = call('qq_message', {'peerId': '20002', 'messageId': '90001'})
            assert denied['ok'] is False and denied['handlingNotice'] == original['handlingNotice']
            blocked = call('qq_read', {'operation': 'friend', 'peerId': '20002'})
            assert blocked['ok'] is False
            assert trace.read_text() == before
        finally:
            coordinator.current_run.reset(token)


def test_native_friend_remark_uses_exact_friend_without_legacy_profile(full_chain):
    from app.services import phone
    core, _ = full_chain
    original = phone.runtime
    try:
        phone.runtime = core
        friend = phone.qq_friend("20002")
        assert friend["peerId"] == "20002"
        assert friend["nickname"] == "Fixture u_peer"
        with pytest.raises(ValueError):
            phone.qq_friend("40004")
        profile = success(core, "qq_read", {"operation": "friend", "peerId": "20002"})
        assert profile["result"] == friend
        saved = success(core, "qq_manage", {"operation": "friend_remark", "peerId": "20002", "remark": "QQ fixture"})
        assert saved["result"]["remark"] == "QQ fixture"
        assert phone.qq_friend("20002")["remark"] == "QQ fixture"
    finally:
        phone.runtime = original


def test_qq_send_orders_face_and_text_in_one_actual_native_command(full_chain):
    core, trace = full_chain
    result = success(core, "qq_send", {
        "peerId": "20002",
        "parts": [{"type": "text", "text": "Hi"}, {"type": "face", "faceId": 14}, {"type": "text", "text": "momo"}],
    })
    assert result["receipt"]["deliveryStatus"] == "provider_accepted"
    sends = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
    assert [send["elementTypes"] for send in sends] == [[1, 6, 1]]


def test_qq_send_uses_native_quote_mention_and_voice(full_chain):
    import io
    import wave

    core, trace = full_chain
    success(core, "qq_send", {"peerId": "group:30003", "parts": [
        {"type": "quote", "messageId": "90001"},
        {"type": "mention", "qqId": "20002"},
        {"type": "text", "text": "收到"},
    ]})
    wav = io.BytesIO()
    with wave.open(wav, "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(bytes(16000))
    media = social_media.store("voice.wav", "audio/wav", wav.getvalue())
    success(core, "qq_send", {"peerId": "20002", "parts": [{"type": "voice", "mediaId": media["mediaId"]}]})
    sends = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
    assert [send["elementTypes"] for send in sends] == [[7, 1, 1], [4]]


@pytest.fixture
def title_qq_client(native_qq_environment, monkeypatch, request):
    from fastapi.testclient import TestClient
    from app import main
    from app.api import meeting

    login_mode = request.param
    if login_mode != 'interactive':
        # Existing user data survives the restart, but no QQ process or meeting does.
        configured_native_social(social)
    core = Coordinator()
    monkeypatch.setattr(coordinator, 'runtime', core)
    monkeypatch.setattr(main, 'runtime', core)
    monkeypatch.setattr(meeting, 'runtime', core)
    monkeypatch.setenv('QQ_FIXTURE_INCOMING', '1')
    monkeypatch.setenv('QQ_FIXTURE_LOGIN', login_mode)
    with TestClient(main.app) as client:
        assert client.get('/api/meeting').json()['activation'] == 'dormant'
        assert client.get('/api/social/accounts/qq/runtime').json()['connected'] is False
        yield client, login_mode


QQ_ENDPOINT = '/api/social/accounts/qq'
def save_owner(client, peer):
    account = client.get('/api/social/accounts').json()['accounts'][0]
    body = {key: account[key] for key in ('accountId', 'expectedSelfId', 'policyRevision')}
    response = client.put(QQ_ENDPOINT + '/owner', json={**body, 'peerId': peer})
    response.raise_for_status()
    return response.json()


def sdk_private_text(tmp_path, uid, uin, message_id, text):
    record = {
        'chatType': 1, 'peerUid': uid, 'senderUid': uid, 'peerUin': uin, 'senderUin': uin,
        'msgId': message_id, 'msgTime': str(int(time.time())),
        'elements': [{'elementType': 1, 'textElement': {'content': text}}],
    }
    sdk_incoming_record(tmp_path, record)


def sdk_incoming_record(tmp_path, record):
    native = tmp_path / 'native'
    pending = native / 'incoming.tmp'
    pending.write_text(json.dumps(record))
    mailbox = native / 'incoming-message.json'
    pending.replace(mailbox)
    deadline = time.monotonic() + 2
    while mailbox.exists():
        if time.monotonic() >= deadline:
            pytest.fail('The synthetic QQ SDK did not consume its incoming message')
        time.sleep(.01)


def test_group_reply_setting_gates_native_delivery(monkeypatch, request, tmp_path):
    """Exercise native events through the normal worker, including its outbound receipts."""
    import threading
    from app.core import llm
    from app.services import qq_group_relevance

    monkeypatch.setenv('QQ_FIXTURE_INCOMING', '1')
    core, trace = request.getfixturevalue('full_chain')
    monkeypatch.setattr(llm, 'chat_stream', lambda *args, **kwargs: iter([{'type': 'text', 'delta': '收到。'}]))
    decisions = []

    def relevant(row, **kwargs):
        decisions.append(row['text'])
        return row['text'] == 'momo，你觉得呢？'

    monkeypatch.setattr(qq_group_relevance, 'relevant', relevant)
    worker = threading.Thread(target=core._worker, daemon=True)
    worker.start()

    def receive(message_id, text, expected, **native_mention):
        sdk_incoming_record(tmp_path, {
            'chatType': 2, 'peerUid': '30003', 'senderUid': 'u_peer', 'senderUin': '20002',
            'msgId': message_id, 'msgTime': str(int(time.time())),
            'elements': [{'elementType': 1, 'textElement': {'content': text, **native_mention}}],
        })
        until = time.monotonic() + 6
        while time.monotonic() < until:
            rows = db.query("SELECT status FROM inbox WHERE json_extract(qq_metadata,'$.providerMessageId')=?", (message_id,))
            if rows and rows[0]['status'] == expected:
                return
            time.sleep(.02)
        pytest.fail(f"SDK group event {message_id} did not reach {expected}: {[row['status'] for row in rows]}")

    try:
        receive('90101', '@momo 只是输入的文字', 'observed')
        receive('90102', '@全体成员', 'observed', atType=1)
        receive('90103', '@momo', 'completed', atType=2, atNtUid='u_self', atUid='10001')
        assert not decisions
        social.put('qq', {'permissions': {'groupProactiveReply': True, 'proactive': False}})
        core.configure_host_plugins([])
        receive('90104', '@小明', 'observed', atType=2, atNtUid='u_request', atUid='40004')
        receive('90105', 'momo，你觉得呢？', 'completed')
        assert decisions == ['momo，你觉得呢？']
        sends = [row for line in trace.read_text().splitlines() if (row := json.loads(line))['method'] == 'sendMsg']
        assert [(row['chatType'], row['peerUid']) for row in sends] == [(2, '30003'), (2, '30003')]
    finally:
        core.closed.set()
        worker.join(2)


def await_http_state(client, endpoint, predicate):
    deadline = time.monotonic() + 5
    while True:
        response = client.get(endpoint)
        response.raise_for_status()
        view = response.json()
        if predicate(view):
            return view
        if time.monotonic() >= deadline:
            pytest.fail(f"Expected state did not arrive at {endpoint}")
        time.sleep(.02)


@pytest.mark.parametrize('title_qq_client', ['interactive', 'cached', 'qr_required'], indirect=True)
def test_title_owner_setting_saves_without_starting_qq_or_chat(title_qq_client):
    client, login_mode = title_qq_client
    assert save_owner(client, '20002')['ownerPeerId'] == '20002'
    assert save_owner(client, None)['ownerPeerId'] is None
    assert save_owner(client, '40004')['ownerPeerId'] == '40004'
    assert client.get(QQ_ENDPOINT + '/runtime').json()['running'] is False
    assert client.get('/api/meeting').json()['activation'] == 'dormant'
    assert not db.query("SELECT 1 FROM inbox WHERE source='qq'")
    assert not db.query("SELECT 1 FROM outbox")
    if login_mode == 'interactive':
        client.post(QQ_ENDPOINT + '/runtime/begin', json={}).raise_for_status()
        state = await_http_state(client, '/api/social/accounts', lambda data: data['accounts'][0]['enabled'])
        assert state['accounts'][0]['ownerPeerId'] == '40004'


@pytest.mark.parametrize('title_qq_client', ['cached'], indirect=True)
def test_booted_chat_uses_local_owner_setting_and_ignores_replayed_codes(title_qq_client, tmp_path, monkeypatch):
    from app.core import llm

    client, _ = title_qq_client
    with db.tx() as conn:
        conn.execute("UPDATE meta SET value=? WHERE key='intro_v1'",
                     (json.dumps({'version': 1, 'phase': 'completed', 'languageConfirmed': True}),))
    prompts = []
    def model(_config, messages, **kwargs):
        prompts.append(messages)
        yield {'type': 'text', 'delta': 'Synthetic normal reply.'}
    monkeypatch.setattr(llm, 'chat_stream', model)

    entered = client.post('/api/meeting/enter', json={'clientId':'qa-chat-window'})
    entered.raise_for_status()
    assert entered.json()['activation'] == 'active'
    await_http_state(client, '/api/social/accounts', lambda data: data['accounts'][0]['status'] == 'connected')

    assert save_owner(client, '20002')['ownerPeerId'] == '20002'
    code = 'momo-link-' + 'x' * 24
    sdk_private_text(tmp_path, 'u_request', '40004', 'retired-proof', code)
    sdk_private_text(tmp_path, 'u_peer', '20002', 'normal-chat', 'Ordinary private message')
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if db.query("SELECT 1 FROM inbox WHERE text='Ordinary private message' AND status='completed'"):
            break
        time.sleep(.02)
    assert [tuple(row) for row in db.query("SELECT text,status FROM inbox WHERE source='qq'")] == [
        ('Ordinary private message','completed')
    ]
    assert client.get('/api/social/accounts').json()['accounts'][0]['ownerPeerId'] == '20002'
    assert db.query("SELECT audience FROM inbox WHERE source='qq'")[0]['audience'] == 'owner'
    assert len(prompts) == 1 and code not in json.dumps(prompts)
    assert client.get('/api/meeting').json()['activation'] == 'active'


def test_native_names_for_phone_history_and_settings_share_authenticated_batch_cache(full_chain, monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import phone

    core, _ = full_chain
    monkeypatch.setattr(phone, 'runtime', core)
    account = social._account('qq')
    query = {'accountId':account['accountId'], 'selfId':account['expectedSelfId']}
    # An old group message supplied a member card but no group name or nickname.
    incoming = core.enqueue('qq', account['accountId'], 'early-group', 'Hello group', self_id='10001',
                            peer_id='group:30003', sender_id='20002', qq_metadata={'groupCard':'Old group card'})
    at = db.now_iso()
    generation = checkpoint.generation()
    assert checkpoint.begin_turn('Hello group', generation, at, run_id=incoming['run_id'], source='qq')
    checkpoint.append_sentence('Hi', generation, at, run_id=incoming['run_id'])
    checkpoint.acknowledge(incoming['run_id'], 'Hi', generation)
    # An outgoing-only private conversation carries IDs and no embedded display name.
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES(?,?,?,?,?,?,?)", ('outgoing-only','old',0,'delivered',json.dumps({
            **query, 'pluginId':'momo-qq', 'peerId':'20002', 'displayText':'Hi there', 'action':'private.send',
        }),None,at))
    native_calls = []
    request = core.host.request
    def track(method, params=None, **kwargs):
        if method == 'channels.conversationNames':
            native_calls.append(params['peerIds'])
        return request(method, params, **kwargs)
    monkeypatch.setattr(core.host, 'request', track)

    success(core, 'qq_manage', {'operation':'friend_remark', 'peerId':'20002', 'remark':'Sky'})
    view = phone.qq_snapshot('group:30003')
    deadline = time.monotonic() + 2
    while not view.get('selfNickname') and time.monotonic() < deadline:
        time.sleep(.01)
        view = phone.qq_snapshot('group:30003')
    assert view['selfNickname'] == 'Fixture u_self'
    assert view['conversationName'] == 'Fixture group'
    assert {c['id']:c['name'] for c in view['conversations']} == {'20002':'Sky', 'group:30003':'Fixture group'}
    assert [(m['speaker'],m['speakerName']) for m in view['messages']] == [('20002','Sky'), ('momo','Fixture u_self')]
    private = phone.qq_snapshot('20002')
    assert private['conversationName'] == 'Sky'
    assert private['messages'][0]['speakerName'] == 'Fixture u_self'
    client = TestClient(app)
    lookup = client.post('/api/social/accounts/qq/names',json={'selfId':'10001','peerIds':['20002','group:30003']})
    assert lookup.is_success, lookup.text
    assert lookup.json()['selfNickname'] == 'Fixture u_self'
    fetched = {row['peerId']:row for row in lookup.json()['conversations']}
    assert fetched['20002']['remark'] == 'Sky' and fetched['group:30003']['groupName'] == 'Fixture group'
    assert client.get('/api/social/accounts').json()['accounts'][0]['selfNickname'] == 'Fixture u_self'
    assert next(r for r in social.records('qq')['records'] if r['commandId'] == 'outgoing-only')['peerName'] == 'Sky'
    history = [msg for msg in checkpoint.history_page()['messages'] if msg['runId'] == incoming['run_id']]
    assert [(msg['senderId'],msg['speakerName'],msg['conversationName']) for msg in history] == [
        ('20002','Sky','Fixture group'), ('10001','Fixture u_self','Fixture group')]
    assert len(native_calls) == 1 and set(native_calls[0]) == {'group:30003','20002'}

    success(core, 'qq_manage', {'operation':'friend_remark', 'peerId':'20002', 'remark':''})
    history = client.get('/api/life/history').json()['messages']
    assert next(m for m in history if m['runId'] == incoming['run_id'] and m['role'] == 'user')['speakerName'] == 'Fixture u_peer'
    refreshed = client.post('/api/social/accounts/qq/names', json={'selfId':'10001','peerIds':['20002']})
    assert refreshed.json()['conversations'] == [{'peerId':'20002', 'nickname':'Fixture u_peer'}]
    assert phone.qq_snapshot('20002')['conversationName'] == 'Fixture u_peer'
    assert native_calls[-1] == ['20002']
    assert client.post('/api/social/accounts/qq/names',json={'selfId':'99999','peerIds':['20002']}).status_code == 409


@pytest.mark.parametrize('title_qq_client', ['cached'], indirect=True)
def test_title_settings_resolve_only_persisted_names_without_boot(title_qq_client):
    client, _ = title_qq_client
    chosen = client.put(QQ_ENDPOINT, json={
        'allowlistEnabled':True,'allowlist':[{'peerId':'20002'}],
        'permissions':{'groups':True},'groupAllowlist':[{'peerId':'30003'}],
    })
    assert chosen.is_success, chosen.text
    client.post(QQ_ENDPOINT+'/runtime/begin', json={}).raise_for_status()
    await_http_state(client, '/api/social/accounts', lambda data: data['accounts'][0]['status'] == 'connected')
    assert save_owner(client, '20002')['ownerPeerId'] == '20002'
    body = {'selfId':'10001','peerIds':['20002','group:30003','40004','group:50005']}
    named = client.post(QQ_ENDPOINT+'/names',json=body)
    assert named.is_success, named.text
    assert named.json()['selfNickname'] == 'Fixture u_self'
    assert named.json()['conversations'] == [
        {'peerId':'20002','nickname':'Fixture u_peer'},
        {'peerId':'group:30003','groupName':'Fixture group'},
    ]
    client.post(QQ_ENDPOINT+'/disconnect').raise_for_status()
    assert coordinator.runtime.host.request('channels.health', {'pluginId':'momo-qq'})['status'] != 'connected'
    assert client.post(QQ_ENDPOINT+'/names', json=body).json() == named.json()
    assert client.get('/api/meeting').json()['activation'] == 'dormant'


@pytest.mark.parametrize('group', [False, True], ids=['private','group'])
def test_followup_retrieves_prior_qq_turn_only_via_tool(full_chain, monkeypatch, group):
    import threading
    from app.core import llm

    core, _ = full_chain
    marker = 'Cobalt-Sparrow-73'
    requests = []

    def model(_cfg, messages, tools, **kwargs):
        requests.append(json.loads(json.dumps(messages)))
        assert 'history_read' in [tool['function']['name'] for tool in tools]
        if len(requests) == 1:
            yield {'type':'text', 'delta':'Got it.'}
        elif len(requests) == 2:
            yield {'type':'tool_calls', 'calls':[{'id':'recall','type':'function','function':{
                'name':'history_read','arguments':'{"query":"password phrase","limit":2}'}}]}
        else:
            yield {'type':'text','delta':'I found the earlier phrase.'}

    monkeypatch.setattr(llm, 'chat_stream', model)
    account = social._account('qq')
    peer = 'group:30003' if group else '20002'
    def deliver(message_id, text):
        core.event('inbox', {
            'source':'qq', 'pluginId':'momo-qq', 'accountId':account['accountId'], 'selfId':'10001',
            'peerId':peer, 'senderId':'20002', 'conversationKind':'group' if group else 'private',
            'groupId':'30003' if group else None, 'mentionedSelf':group,
            'externalMessageId':message_id, 'text':text, 'policyRevision':account['policyRevision'],
        })
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            rows = db.query('SELECT status FROM inbox WHERE raw_external_id=?', (message_id,))
            if rows and rows[0]['status'] == 'completed':
                return
            time.sleep(.02)
        pytest.fail(f'The isolated QQ message {message_id} was not delivered')

    worker = threading.Thread(target=core._worker, daemon=True)
    worker.start()
    try:
        deliver('first', 'The password phrase for this test is ' + marker)
        deliver('next', 'Which phrase did I tell you earlier?')
        assert len(requests) == 3
        assert 'Which phrase' in str(requests[1]) and marker not in str(requests[1])
        results = [m for m in requests[2] if m.get('tool_call_id') == 'recall']
        assert len(results) == 1 and marker in results[0]['content']
    finally:
        core.closed.set()
        worker.join(2)
