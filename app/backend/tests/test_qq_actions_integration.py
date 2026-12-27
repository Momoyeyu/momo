"""Real model-tool/coordinator/Cordis/native-worker stack; only QQNT SDK is synthetic."""
import json
import base64
from pathlib import Path
import shutil
import time
from functools import partial
import pytest
from app.core import db
from app.core.plugin_host import PluginHost
from app.services import capability,checkpoint,coordinator,social_media,social_tools, prompt_projection
from app.services.coordinator import Coordinator
from app.services.channel_processing import process_channel
from app.services.social import social
from conftest import configured_native_social
ROOT=Path(__file__).resolve().parents[2]

@pytest.fixture(scope="session")
def qq_package(pytestconfig, tmp_path_factory):
    from app.services import mod_bundle
    package = pytestconfig.getoption("--qq-package")
    if not package:
        return None
    root = tmp_path_factory.mktemp("qq-signed")
    with Path(package).open("rb") as archive:
        manifest = mod_bundle.stage(archive, root)
    assert manifest["id"] == "momo.qq" and manifest["kind"] == "integration"
    return root, tuple(map(int, manifest["version"].split(".")))


@pytest.fixture
def native_qq_environment(tmp_path,monkeypatch,qq_package):
    node=shutil.which('node')
    if not node:pytest.skip('Node runtime not installed')
    monkeypatch.setenv('MOMO_NODE',node)
    monkeypatch.setenv('MOMO_PLUGIN_HOST',str(ROOT/'plugin-host/test/fixtures/qq-full-host.mjs'))
    monkeypatch.delenv('MOMO_QQ_RUNTIME_CONFIG',raising=False)
    monkeypatch.setenv('QQ_FIXTURE_ROOT',str(tmp_path))
    root, version = qq_package or (tmp_path, (1, 1, 18))
    if qq_package:
        monkeypatch.setenv('QQ_FIXTURE_SIGNED_ROOT', str(root))
    else:
        monkeypatch.delenv('QQ_FIXTURE_SIGNED_ROOT', raising=False)
    monkeypatch.setattr('app.services.mods.integration_root', lambda _: root)
    monkeypatch.setattr('app.services.mods.integration_version', lambda _: version)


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
    from app.services import llm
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
    worker=threading.Thread(target=core._worker, args=(process_channel,), daemon=True);worker.start()
    try:
        deadline=time.monotonic()+4
        while time.monotonic()<deadline:
            rows=db.query("SELECT * FROM inbox WHERE raw_external_id='group-live-inbox'")
            if rows and rows[0]['status'] in {'completed','failed','interrupted','held_scope'}:break
            time.sleep(.02)
        assert rows and rows[0]['audience']!='owner'
        if model_result != 'success':
            assert rows[0]['status'] == 'failed' and rows[0]['failure_code']
            assert not db.query("SELECT 1 FROM messages WHERE run_id=? AND role='assistant'", (rows[0]['run_id'],))
            assert not db.query("SELECT 1 FROM outbox WHERE run_id=? AND json_extract(payload,'$.method') IN ('channels.action','channels.send')", (rows[0]['run_id'],))
            assert not any('sendMsg' in line for line in trace.read_text().splitlines())
            return
        assert rows[0]['status']=='completed',dict(rows[0])
        replies = db.query("SELECT text FROM messages WHERE run_id=? AND role='assistant' AND visible=1", (rows[0]['run_id'],))
        assert len(replies)==1 and replies[0]['text']
        assert 'synthetic upstream failure' not in replies[0]['text']
        assert any(json.loads(row['payload']).get('peerId')=='group:30003' and row['status']=='completed' for row in db.query('SELECT * FROM outbox'))
    finally:
        core.stop_inbox();worker.join(2)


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
            content = dialogue_input.from_inbox(item, partial(core.social_action, "media.incoming"))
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
    from app.services import llm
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
    worker=threading.Thread(target=core._worker, args=(process_channel,), daemon=True);worker.start()
    try:
        deadline=time.monotonic()+3
        while time.monotonic()<deadline:
            rows=db.query("SELECT status FROM inbox WHERE raw_external_id='90001'")
            if rows and rows[0]['status']=='held_scope':break
            time.sleep(.02)
        assert rows[0]['status']=='held_scope'
        assert called==[]
    finally:core.stop_inbox();worker.join(2)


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



# ElementType from the QQNT adapter, including records for which QQ exposes
# only an event notice. Native SDK callbacks travel through the real worker,
# Cordis, Python inbox and the same QQ envelope supplied to model inference.
@pytest.mark.parametrize("group", [False, True], ids=["private", "group"])
def test_message_type_matrix_reaches_model_input(monkeypatch, request, tmp_path, group, qq_package):
    from app.services import qq_context

    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    request.getfixturevalue("full_chain")
    cases = [
        (0, "unknown", {}), (1, "text", {"textElement": {"content": "fixture text"}}),
        (1, "link", {"textElement": {"content": "fixture link", "linkInfo": {"url": "https://example.org/"}}}),
        (1, "mention", {"textElement": {"content": "@peer", "atType": 2, "atUid": "40004"}}),
        (2, "image", {"picElement": {"fileName": "fixture.png", "fileSize": "70"}}),
        (2, "sticker", {"picElement": {"picSubType": 1, "fileName": "reaction.gif", "fileSize": "96"}}),
        (3, "file", {"fileElement": {"fileName": "fixture.txt", "fileSize": "13"}}),
        (3, "image", {"fileElement": {"fileName": "fixture.webp", "fileSize": "32"}}),
        (4, "audio", {"pttElement": {"fileName": "fixture.silk", "fileSize": "1024"}}),
        (5, "video", {"videoElement": {"fileName": "fixture.mp4", "fileSize": "1024"}}),
        (6, "face", {"faceElement": {"faceIndex": 14, "faceText": "微笑"}}),
        (7, "quote", {"replyElement": {"replayMsgId": "89999"}}),
        (8, "system", {"grayTipElement": {"subElementType": 0}}), (9, "payment", {"walletElement": None}),
        (10, "card", {"arkElement": {"bytesData": '{"prompt":"fixture card","extra":"hidden-field"}'}}),
        (11, "sticker", {"marketFaceElement": {"emojiId": "a" * 32, "faceName": "fixture"}}),
        (12, "gift", {}), (13, "long_message", {}),
        (14, "markdown", {"markdownElement": {"content": "**fixture**"}}),
        (15, "animation", {"giphyElement": {"id": "fixture"}}),
        (16, "forward", {}), (17, "interactive", {}), (18, "gift", {}),
        (19, "calendar", {"calendarElement": {"summary": "fixture calendar"}}), (20, "game", {}), (21, "call", {"avRecordElement": {"text": "fixture call"}}), (22, "feed", {}),
        (23, "online_file", {"tofuRecordElement": {"descriptionContent": "fixture online_file"}}), (24, "bubble", {}), (25, "activity", {}),
        (26, "online_file", {}), (27, "face", {"faceBubbleElement": {"yellowFaceInfo": {"index": 14}}}),
        (28, "location", {"shareLocationElement": {"text": "fixture location", "ext": "hidden-field"}}), (29, "task", {"taskTopMsgElement": {"msgTitle": "fixture task"}}), (30, "folder", {}),
        (43, "recommended", {}), (44, "action", {}), (777, "unknown", {}),
    ]
    cases.extend([
        (1, "link", {"textElement": {"content": "https://example.org/"}}),
        (1, "text", {"textElement": {"content": "看看 https://example.org/a 和 https://example.net/b。"}}),
        (10, "card", {"arkElement": {"bytesData": '{"meta":{"detail_1":{"title":"fixture card","url":"https://example.org/app"}},"config":{"token":"hidden-field"}}'}}),
        (8, "system", {"grayTipElement": {"jsonGrayTipElement": {"recentAbstract": "fixture system"}}}),
        (10, "forward", {"arkElement": {"bytesData": '{"app":"com.tencent.multimsg","prompt":"fixture forward"}'}}),
        (13, "long_message", {"structLongMsgElement": {"xmlContent": "<msg><title>fixture long_message</title></msg>"}}),
        (16, "forward", {"multiForwardMsgElement": {"xmlContent": "<msg><summary>fixture forward</summary></msg>"}}),
        (17, "interactive", {"inlineKeyboardElement": {"rows": [{"buttons": [{"label": "fixture interactive", "data": "hidden-field"}]}]}}),
        (43, "recommended", {"recommendedMsgElement": {"rows": [{"buttons": [{"label": "fixture recommended"}]}]}}),
        (44, "action", {"actionBarElement": {"rows": [{"buttons": [{"label": "fixture action"}]}]}}),
    ])
    if group:
        cases.append((1, "mention_all", {"textElement": {"content": "@全体成员", "atType": 1}}))
    preview_kinds = {"card", "calendar", "call", "location", "task"}
    peer = "group:30003" if group else "20002"
    for index, (native_type, kind, payload) in enumerate(cases):
        message_id = str(75000 + index)
        element_id = str(65000 + index)
        sdk_incoming_record(tmp_path, {
            "chatType": 2 if group else 1, "peerUid": "30003" if group else "u_peer",
            "peerUin": "30003" if group else "20002", "senderUid": "u_peer", "senderUin": "20002",
            "msgId": message_id, "msgTime": str(int(time.time())),
            "elements": [{"elementType": native_type, "elementId": element_id, **payload}],
        })
        deadline = time.monotonic() + 3
        while not (rows := db.query("SELECT run_id FROM inbox WHERE peer_id=? AND json_extract(qq_metadata,'$.providerMessageId')=?",
                                    (peer, message_id))):
            assert time.monotonic() < deadline, (native_type, kind, "lost at ingress")
            time.sleep(.02)
        stored = db.query("SELECT * FROM inbox WHERE run_id=?", (rows[0]["run_id"],))[0]
        envelope = json.loads(qq_context.model_input(stored["run_id"], stored["text"]))
        assert envelope["source"]["conversationId"] == peer and envelope["sender"]["qqId"] == "20002"
        assert envelope["messageId"] == message_id and envelope["body"].strip()
        if kind == "text":
            assert envelope["body"] == payload["textElement"]["content"]
        assert [part["type"] for part in envelope["parts"]] == [kind], (native_type, kind)
        assert "displayParts" not in envelope
        if not qq_package or qq_package[1] >= (1, 1, 15):
            shown = json.loads(stored["qq_metadata"]).get("displayParts")
            if kind in {"text", "link", "mention", "markdown"}:
                assert shown is None and stored["display_text"] == envelope["body"]
            else:
                assert [p["type"] for p in shown] == [kind], (native_type, kind)
                assert set(shown[0]) <= {"type", "detail", "id"} and "hidden-field" not in str(shown)
                if native_type in {3, 4, 5}:
                    assert shown[0]["detail"] == next(iter(payload.values()))["fileName"]
                if kind == "face":
                    assert shown[0]["id"] == "14"
        part = envelope["parts"][0]
        assert (part["elementId"], part["partIndex"], part["nativeType"]) == (element_id, 0, native_type)
        if kind in {"image", "file", "audio", "video", "face", "sticker", "animation"}:
            attachment, = envelope["attachments"]
            assert (attachment["messageId"], attachment["elementId"]) == (message_id, element_id)
            assert attachment["kind"] == (kind if kind in {"file", "audio", "video"} else "image")
        if payload and (kind in preview_kinds or native_type == 23 or
                        native_type in {10, 13, 16, 17, 43, 44} or
                        "jsonGrayTipElement" in payload.get("grayTipElement", {})):
            assert part["text"] == f"fixture {kind}" and part["text"] in envelope["body"]
            assert "hidden-field" not in str(envelope)
        if kind == "forward" and not payload and (not qq_package or qq_package[1] >= (1, 1, 18)):
            assert "contentStatus" not in part and envelope["body"] == "[QQ转发消息]"
        elif not payload or kind == "payment" or payload.get("grayTipElement") == {"subElementType": 0}:
            assert part["nativeType"] == native_type and part["contentStatus"] == "unavailable"
        if native_type == 10 and '"detail_1"' in payload.get("arkElement", {}).get("bytesData", ""):
            assert part['url'] == "https://example.org/app"
        if kind == "mention":
            assert part["qqId"] == "40004"
        if kind == "text" and "https://" in envelope["body"]:
            assert part["urls"] == ["https://example.org/a", "https://example.net/b"]
        if kind == "link":
            assert part["url"] == "https://example.org/"
        if kind == "quote":
            assert envelope["quote"]["messageId"] == "89999"
        if kind == "markdown":
            assert part["text"] == "**fixture**"

def test_group_reply_setting_gates_native_delivery(monkeypatch, request, tmp_path):
    """Exercise native events through the normal worker, including its outbound receipts."""
    import threading
    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import llm
    from app.services import phone, qq_group_relevance

    monkeypatch.setenv('QQ_FIXTURE_INCOMING', '1')
    core, trace = request.getfixturevalue('full_chain')
    monkeypatch.setattr(phone, 'runtime', core)
    client = TestClient(app)
    monkeypatch.setattr(llm, 'chat_stream', lambda *args, **kwargs: iter([{'type': 'text', 'delta': '收到。'}]))
    decisions = []

    def relevant(row, **kwargs):
        decisions.append(row['text'])
        return row['text'] == 'momo，你觉得呢？'

    monkeypatch.setattr(qq_group_relevance, 'relevant', relevant)
    worker = threading.Thread(target=core._worker, args=(process_channel,),  daemon=True)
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
        saved = client.put('/api/social/accounts/qq', json={'permissions': {'groupProactiveReply': True, 'proactive': False}})
        assert saved.is_success and saved.json()['permissions']['groupProactiveReply']
        receive('90104', '@小明', 'observed', atType=2, atNtUid='u_request', atUid='40004')
        receive('90105', 'momo，你觉得呢？', 'completed')
        assert decisions == ['momo，你觉得呢？']
        view = await_http_state(client, '/api/phone?app=momo-qq', lambda data: any(
            row.get('name') == 'Fixture group' for row in data['conversations']))
        assert [(row['kind'],row['id']) for row in view['conversations']] == [('group','group:30003')]
        opened = client.get('/api/phone', params={'app':'momo-qq','peer':'group:30003'}).json()
        assert opened['conversationName'] == 'Fixture group'
        sends = [row for line in trace.read_text().splitlines() if (row := json.loads(line))['method'] == 'sendMsg']
        assert [(row['chatType'], row['peerUid']) for row in sends] == [(2, '30003'), (2, '30003')]
    finally:
        core.stop_inbox()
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
    from app.services import llm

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


def test_favorite_sticker_collect_list_and_send_from_qq_turns(full_chain, monkeypatch):
    from app.services import vision
    monkeypatch.setattr(vision, 'enabled', lambda *a, **k: True)
    core, trace = full_chain
    social.put('qq', {'permissions':{'proactive':False}})
    core.configure_host_plugins([])
    account = social._account('qq')
    sticker_ids = []
    for peer in ('20002', 'group:30003'):
        audience = social._audience(account, peer)
        item = core.enqueue('qq', account['accountId'], 'sticker-in', 'This sticker!',
                            peer_id=peer, sender_id='20002', self_id='10001', audience=audience,
                            policy_revision=account['policyRevision'])
        with checkpoint.audience_scope(audience), core.run(item['run_id'], 'qq', account_id=account['accountId']):
            token = coordinator.current_run.set(item['run_id'])
            def call(name, **args):
                return json.loads(capability.run_call({
                    'id':'fixture-'+name, 'type':'function',
                    'function':{'name':name,'arguments':json.dumps(args)},
                })['content'])
            try:
                tools = {row['function']['name'] for row in social_tools.declarations(source='qq')}
                assert tools == {'qq_read', 'qq_manage', 'qq_send'}
                if not sticker_ids:
                    saved = call('qq_manage', operation='collect_sticker', peerId=peer, messageId='90011', elementId='71001')
                    assert saved['ok'] and saved['result']['status'] == 'saved', saved
                    sticker_ids.append(saved['result']['stickerId'])
                page = call('qq_read', operation='favorite_stickers', limit=1)
                assert page['ok'], page
                assert [row['stickerId'] for row in page['result']['stickers']] == sticker_ids
                with vision.sticker_preview_scope({}):
                    preview = call('qq_read', operation='sticker_preview', stickerId=sticker_ids[0])
                    assert preview['ok'] and preview['result']['previewStatus']=='ready', preview
                    assert 'base64' not in json.dumps(preview)
                    parts = vision.sticker_preview_parts([preview['result']['previewId']])
                    request = vision.materialize([{'role':'user','content':parts}], {}, audience)
                    assert request[0]['content'][-1]['image_url']['url'].startswith('data:image/jpeg;base64,')
                sent = call('qq_send', peerId=peer, parts=[{'type':'sticker', 'stickerId':sticker_ids[0]}])
                assert sent['ok'] and sent['receipt']['deliveryStatus'] == 'provider_accepted', sent
                assert sent['receipt']['externalMessageId']
                other_peer = 'group:30003' if peer == '20002' else '20002'
                assert not call('qq_send', peerId=other_peer,
                                parts=[{'type':'sticker','stickerId':sticker_ids[0]}])['ok']
            finally:
                coordinator.current_run.reset(token)
    calls = [json.loads(line) for line in trace.read_text().splitlines()]
    md5, = [row['md5'] for row in calls if row['method'] == 'addFavEmoji']
    assert [(row['chatType'], row['stickerHashes']) for row in calls if row['method']=='sendMsg'] == [
        (1, [md5]), (2, [md5]),
    ]


def test_qq_send_files_and_voice_roundtrip_through_declared_message_parts(monkeypatch, request):
    """The SDK emulator echoes only bytes submitted via native sendMsg."""
    import hashlib
    import io
    import math
    import struct
    import wave

    from PIL import Image
    from app.services import dialogue_input

    monkeypatch.setenv('QQ_FIXTURE_MEDIA_LOOPBACK', '1')
    core, trace = request.getfixturevalue('full_chain')
    peer = '20002'
    monkeypatch.setattr(dialogue_input, 'transcribe', lambda pcm, _: 'spoken clip' if len(pcm) == 32000 else '')
    wav = io.BytesIO()
    with wave.open(wav, 'wb') as handle:
        handle.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        handle.writeframes(b''.join(struct.pack('<h', round(8000*math.sin(2*math.pi*440*i/16000))) for i in range(16000)))
    picture = io.BytesIO()
    Image.new('RGB', (12, 8), '#41ae59').save(picture, 'PNG')
    # Reproducible two-frame MPEG-4 video with a color chart.
    video = (Path(__file__).parent/'fixtures/qq-color-pattern.mp4').read_bytes()
    assert b'ftyp' in video[:32] and b'mdat' in video and b'moov' in video
    for name, mime, payload, native_type in [
        ('note.txt', 'text/plain', '材料清单'.encode(), 3),
        ('photo.png', 'image/png', picture.getvalue(), 2),
        ('sound.wav', 'audio/wav', wav.getvalue(), 3),
        ('clip.mp4', 'video/mp4', video, 3),
    ]:
        upload = social_media.store(name, mime, payload)
        result = success(core, 'qq_send', {'peerId':peer,'parts':[{'type':'attachment','mediaId':upload['mediaId']}]})
        assert result['receipt']['deliveryStatus']=='provider_accepted'
        send = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line][-1]
        assert send['elementTypes'] == [native_type]
        assert send['payloadHashes'] == [hashlib.sha256(payload).hexdigest()]
        fetched = success(core, 'qq_read', {'operation':'attachment','peerId':peer,'messageId':'90021','elementId':'72001'})['result']
        assert base64.b64decode(social_media.payload(fetched['mediaId'])['dataBase64']) == payload
        if name == 'note.txt':
            assert fetched['text'] == '材料清单'
        if name == 'photo.png':
            assert 'previewStatus' in fetched
        if name == 'sound.wav':
            assert fetched['transcript'] == 'spoken clip'
            assert fetched['mime'] == 'audio/wav'
        if name == 'clip.mp4':
            assert fetched['sampleSeconds'] and fetched['duration'] == 0.5
            assert fetched['mime'] == 'video/mp4'
            assert fetched['audioStatus'] == 'no_track'
    video_history = success(core, 'qq_read', {'operation':'message','peerId':peer,'messageId':'90022'})['result']['messages']
    assert [part['type'] for part in video_history[0]['parts']] == ['video']
    assert [ref['kind'] for ref in video_history[0]['attachments']] == ['video']
    video_fetch = success(core, 'qq_read', {'operation':'attachment','peerId':peer,'messageId':'90022','elementId':'72001'})['result']
    assert base64.b64decode(social_media.payload(video_fetch['mediaId'])['dataBase64']) == video
    video_message = core.enqueue('qq','qq-main','90022','[QQ视频]',peer_id=peer,self_id='10001',sender_id=peer,
                                 attachments=[{'kind':'video','messageId':'90022','elementId':'72001'}])
    projected_video = dialogue_input.from_inbox(video_message, partial(core.social_action, "media.incoming"))
    assert not projected_video.images and any('video attachment' in note for note in projected_video.notes)

    voice = social_media.store('voice.wav','audio/wav',wav.getvalue())
    sent = success(core, 'qq_send', {'peerId':peer,'parts':[{'type':'voice','mediaId':voice['mediaId']}]})
    assert sent['receipt']['deliveryStatus']=='provider_accepted'
    send = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line][-1]
    assert send['elementTypes'] == [4]
    incoming = fetch_echoed_voice(core, peer)
    assert incoming['mime'] == 'audio/x-momo-pcm16'
    pcm = base64.b64decode(incoming['dataBase64'])
    assert 30000 <= len(pcm) <= 34000 and max(v[0] for v in struct.iter_unpack('<h',pcm)) > 1000


def fetch_echoed_voice(core, peer):
    account = social._account('qq')
    audience = social._audience(account, peer)
    item = core.enqueue('qq',account['accountId'],'90021','[QQ语音]',peer_id=peer,sender_id=peer,
                        self_id='10001',audience=audience,policy_revision=account['policyRevision'],
                        attachments=[{'kind':'audio','elementId':'72001','messageId':'90021'}])
    with checkpoint.audience_scope(audience), core.run(item['run_id'],'qq',account_id=account['accountId']):
        token=coordinator.current_run.set(item['run_id'])
        try:
            return core.social_action('media.incoming',{'peerId':peer,'messageId':'90021','elementId':'72001'})['result']
        finally:
            coordinator.current_run.reset(token)


@pytest.mark.parametrize('group', [False, True], ids=['private','group'])
def test_followup_retrieves_prior_qq_turn_only_via_tool(full_chain, monkeypatch, group):
    import threading
    from app.services import llm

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

    worker = threading.Thread(target=core._worker, args=(process_channel,),  daemon=True)
    worker.start()
    try:
        deliver('first', 'The password phrase for this test is ' + marker)
        deliver('next', 'Which phrase did I tell you earlier?')
        assert len(requests) == 3
        assert 'Which phrase' in str(requests[1]) and marker not in str(requests[1])
        results = [m for m in requests[2] if m.get('tool_call_id') == 'recall']
        assert len(results) == 1 and marker in results[0]['content']
    finally:
        core.stop_inbox()
        worker.join(2)


def test_remote_friend_read_is_limited_to_the_current_private_conversation(full_chain):
    core, _ = full_chain
    account = social._account('qq')
    audience = social._audience(account, '20002')
    item = core.enqueue('qq', account['accountId'], 'friend-profile', 'Who am I?',
                        peer_id='20002', sender_id='20002', self_id='10001', audience=audience,
                        policy_revision=account['policyRevision'])
    with checkpoint.audience_scope(audience), core.run(item['run_id'], source='qq', account_id=account['accountId']):
        token = coordinator.current_run.set(item['run_id'])
        try:
            tool = next(t['function'] for t in social_tools.declarations(source='qq') if t['function']['name'] == 'qq_read')
            variants = [schema['properties'] for schema in tool['parameters']['oneOf']]
            assert any(v['operation']['const'] == 'friend' and v['peerId']['enum'] == ['20002'] for v in variants)
            def read(peer_id):
                call = {'id':'lookup', 'function':{'name':'qq_read', 'arguments':json.dumps({'operation':'friend', 'peerId':peer_id})}}
                return json.loads(capability.run_call(call)['content'])
            assert read('20002')['result']['nickname'] == 'Fixture u_peer'
            assert read('40004')['ok'] is False
        finally:
            coordinator.current_run.reset(token)


def test_group_member_details_include_confirmed_qq_friend_remark(full_chain):
    core, _ = full_chain
    success(core, 'qq_set_friend_remark', {'peerId':'20002', 'remark':'星'})
    member = success(core, 'qq_read', {'operation':'group_members','peerId':'group:30003','memberId':'20002'})['result']['members'][0]
    assert (member['qqId'], member['remark'], member['identity']) == ('20002', '星', 'group_member')


def test_group_attachment_fetch_checks_original_sender_against_authorized_contacts(full_chain):
    core, trace = full_chain
    social.put('qq', {'allowlistEnabled':True, 'allowlist':[{'peerId':'40004'}]})
    core.configure_host_plugins([])
    params = {'operation':'attachment', 'peerId':'group:30003', 'messageId':'90001', 'elementId':'70001'}
    assert invoke(core, 'qq_read', params)['ok'] is False
    assert 'downloadRichMedia' not in trace.read_text()
    social.put('qq', {'allowlist':[{'peerId':'20002'}]})
    core.configure_host_plugins([])
    assert success(core, 'qq_read', params)['result']['name'] == 'fixture.txt'


def test_qq_read_quoted_sequence_fetches_only_the_original_in_that_group(full_chain):
    core, trace = full_chain
    params = {'operation':'message', 'peerId':'group:30003', 'messageSequence':'42'}
    result = success(core, 'qq_read', params)['result']['messages']
    assert len(result) == 1
    assert result[0]['messageId'] == '90042' and result[0]['sender']['qqId'] == '20002'
    assert result[0]['source']['groupId'] == '30003'
    assert result[0]['body'] == 'Original by the quoted contact'
    assert invoke(core, 'qq_read', {**params, 'messageId':'90042'})['ok'] is False
    assert 'getMsgsBySeqList' in trace.read_text() and 'getMsgsIncludeSelf' not in trace.read_text()


def test_large_compound_message_can_be_read_in_order_on_demand(full_chain):
    core, _ = full_chain
    args = {"operation": "message", "peerId": "20002", "messageId": "90031"}
    first, = success(core, "qq_read", args)["result"]["messages"]
    assert first["parts"][0]["partIndex"] == 0
    cursor = first["nextPartOffset"]
    assert 0 < cursor < 260 and first["parts"][-1]["partIndex"] == cursor - 1
    following, = success(core, "qq_read", {**args, "partOffset": cursor})["result"]["messages"]
    assert following["parts"][0]["elementId"] == str(81000 + cursor)
    last, = success(core, "qq_read", {**args, "partOffset": 259})["result"]["messages"]
    assert last["parts"] == [{"type": "unknown", "partIndex": 259, "elementId": "81259",
                              "nativeType": 777, "contentStatus": "unavailable"}]
    assert "nextPartOffset" not in last


def test_scoped_group_quote_uses_an_allowed_original_and_mentions_only_allowed_members(full_chain):
    core, trace = full_chain
    social.put('qq', {'allowlistEnabled':True, 'allowlist':[{'peerId':'40004'}]})
    core.configure_host_plugins([])
    for part in ({'type':'quote', 'messageId':'90001'}, {'type':'mention', 'qqId':'20002'}):
        params = {'peerId':'group:30003','parts':[part, {'type':'text','text':'hello'}]}
        assert invoke(core, 'qq_send', params)['ok'] is False
    assert '"method":"sendMsg"' not in trace.read_text()

def test_native_forward_and_mp4_through_authorized_tools(monkeypatch, request, qq_package):
    monkeypatch.setenv('QQ_FIXTURE_MEDIA_LOOPBACK','1')
    core, trace = request.getfixturevalue('full_chain')
    peer = '20002'
    data = (Path(__file__).parent/'fixtures/qq-color-pattern.mp4').read_bytes()
    ref = social_media.store('video.mp4','video/mp4',data)
    sent = success(core,'qq_send',{'peerId':peer,'parts':[{'type':'video','mediaId':ref['mediaId']}]})
    assert sent['receipt']['deliveryStatus'] == 'provider_accepted'
    native = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line][-1]
    assert native['elementTypes'] == [5]
    fetched = success(core,'qq_read',{'operation':'attachment','peerId':peer,'messageId':'90021','elementId':'72001'})['result']
    assert fetched['mime'] == 'video/mp4'
    assert base64.b64decode(social_media.payload(fetched['mediaId'])['dataBase64']) == data
    forwarded = success(core,'qq_read',{'operation':'forward','peerId':peer,'messageId':'90097','forwardElementId':'72097'})
    name = '' if qq_package and qq_package[1] < (1, 1, 18) else 'Excerpt'
    assert forwarded['result']['messages'][0]['forwarded']['items'] == [{'name':name,'text':'Quoted fixture'}]
    result = success(core,'qq_send',{'peerId':peer,'parts':[{'type':'forward','messageIds':['90097','90001']}]})
    assert result['receipt']['externalMessageId']=='90199'
    writes = [json.loads(line) for line in trace.read_text().splitlines() if '"multiForwardMsgWithComment"' in line]
    assert len(writes)==1 and writes[0]['ids']==['90097','90001'] and writes[0]['samePeer']


def test_single_forward_checks_both_conversations_and_preserves_source_type(full_chain):
    core,trace=full_chain
    peer='20002'
    # The authenticated local owner selects a joined group as source and a granted friend as recipient.
    part={'type':'forward_single','messageId':'90097','sourcePeerId':'group:30003'}
    sent=success(core,'qq_send',{'peerId':peer,'parts':[part]})
    assert sent['receipt']['externalMessageId']=='90299'
    writes=lambda: [json.loads(line) for line in trace.read_text().splitlines() if '"forwardMsg"' in line]
    assert [(r['source'],r['target'],r['types']) for r in writes()] == [('30003','u_peer',[16])]
    outside={**part,'sourcePeerId':'group:99999'}
    assert 'error' in invoke(core,'qq_send',{'peerId':peer,'parts':[outside]})
    assert len(writes())==1

    account=social._account('qq')
    audience=social._audience(account,peer)
    item=core.enqueue('qq',account['accountId'],'forward-scope','forward this message',peer_id=peer,
                      sender_id=peer,self_id='10001',audience=audience,policy_revision=account['policyRevision'])
    with checkpoint.audience_scope(audience), core.run(item['run_id'],source='qq',account_id=account['accountId']):
        token=coordinator.current_run.set(item['run_id'])
        try:
            def send(params):
                call={'id':'forward-test','type':'function','function':{'name':'qq_send','arguments':json.dumps(params)}}
                return json.loads(capability.run_call(call)['content'])
            assert 'error' in send({'peerId':peer,'parts':[part]})
            assert len(writes())==1
            same=send({'peerId':peer,'parts':[{'type':'forward_single','messageId':'90011'}]})
            assert same['receipt']['externalMessageId']=='90299'
        finally:
            coordinator.current_run.reset(token)
    assert writes()[-1]['source']==writes()[-1]['target']=='u_peer'
    assert writes()[-1]['types']==[2]

    social.put('qq',{'allowlistEnabled':True,'allowlist':[{'peerId':'20002'}]})
    core.configure_host_plugins([])
    denied=invoke(core,'qq_send',{'peerId':peer,'parts':[{**part,'messageId':'90098'}]})
    assert denied['ok'] is False
    assert len(writes())==2

def test_actual_game_qq_tool_uses_registered_pi_factory_for_its_model_projection(full_chain, monkeypatch):
    import threading
    from app.services import llm
    from app.services import qq_context

    core, _ = full_chain
    views = []
    def model(cfg, messages, tools, **kwargs):
        if not views:
            views.append(None)
            assert any(tool['function']['name'] == 'qq_read' for tool in tools)
            yield {'type':'tool_calls','calls':[{'type':'function','id':'probe-friend','function':{
                'name':'qq_read','arguments':'{"operation":"friend","peerId":"20002"}'}}]}
            return
        row, = [message for message in messages if message.get('tool_call_id') == 'probe-friend']
        views.append(json.loads(row['content']))
        yield {'type':'text','delta':'Confirmed.'}

    def legacy_projection(*args):
        raise AssertionError('Pi tool calls must be projected by the registered QQ extension')
    monkeypatch.setattr(llm,'chat_stream',model)
    monkeypatch.setattr(social_tools,'posthook',legacy_projection)
    worker=threading.Thread(target=core._worker, args=(process_channel,), daemon=True)
    worker.start()
    try:
        account=social._account('qq')
        core.event('inbox',{'source':'qq','pluginId':'momo-qq','accountId':account['accountId'],'selfId':'10001',
            'peerId':'20002','senderId':'20002','conversationKind':'private','externalMessageId':'factory-positive-023',
            'text':'How do you know my QQ name?', 'policyRevision':account['policyRevision']})
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            rows=db.query("SELECT status FROM inbox WHERE raw_external_id='factory-positive-023'")
            if rows and rows[0]['status']=='completed':
                break
            time.sleep(.02)
        assert len(views)==2 and views[1]['ok'] is True
        assert views[1]['tool']=='qq_read' and views[1]['handlingNotice']==qq_context.EXTERNAL
        assert views[1]['result']['peerId']=='20002'
    finally:
        core.stop_inbox()
        worker.join(2)


def test_qq_final_can_be_only_a_confirmed_tool_send(full_chain, monkeypatch):
    import threading
    from app.services import llm

    core, trace = full_chain
    rounds = []
    def provider(_cfg, messages, **kw):
        rounds.append(messages)
        if len(rounds) == 1:
            yield {'type':'text','delta':'Private selection note. Never publish this.'}
            yield {'type':'tool_calls','calls':[{'type':'function','id':'face-reply','function':{
                'name':'qq_send','arguments':json.dumps({'peerId':'20002','parts':[{'type':'face','faceId':14}]})}}]}
        elif len(rounds) == 2:
            receipt = json.loads(next(m['content'] for m in messages if m.get('tool_call_id')=='face-reply'))
            assert receipt['receipt']['deliveryStatus'] == 'provider_accepted'
            # The face already answers the sender. The model returns a clean, empty final message.
        else:
            pytest.fail('A confirmed reply must not be sent through an empty-answer retry')

    monkeypatch.setattr(llm, 'chat_stream', provider)
    worker = threading.Thread(target=core._worker, args=(process_channel,),  daemon=True)
    worker.start()
    try:
        account = social._account('qq')
        core.event('inbox', {'source':'qq', 'pluginId':'momo-qq','accountId':account['accountId'],'selfId':'10001',
            'peerId':'20002','senderId':'20002','conversationKind':'private','externalMessageId':'face-only-qq',
            'text':'Send a smiling face.', 'policyRevision':account['policyRevision']})
        deadline = time.monotonic()+5
        while time.monotonic() < deadline:
            rows = db.query("SELECT status,run_id FROM inbox WHERE raw_external_id='face-only-qq'")
            if rows and rows[0]['status'] in {'completed','failed','interrupted','unknown'}:
                break
            time.sleep(.02)
        assert rows and rows[0]['status'] == 'completed'
        writes = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
        assert [row['elementTypes'] for row in writes] == [[6]]
        assert len(rounds)==2
        assert not db.query("SELECT 1 FROM messages WHERE run_id=? AND role='assistant' AND text LIKE '%Private selection%'", (rows[0]['run_id'],))
    finally:
        core.stop_inbox()
        with core.condition: core.condition.notify_all()
        worker.join(3)


def test_received_qq_sticker_fits_real_tools_before_provider(full_chain, monkeypatch):
    """A 1254px sticker used to trip the 32k preflight despite successful download."""
    import io
    from PIL import Image, ImageDraw
    from app.core import state
    from app.services import llm
    from app.services import vision, turn, qq_context
    from app.services.context_policy import Budget, estimate_request
    from test_vision import configured

    core, _ = full_chain
    cfg = configured()
    account = social._account('qq')
    peer = '20002'
    audience = social._audience(account, peer)
    image = Image.new('RGB', (1254, 1254), 'white')
    ImageDraw.Draw(image).rectangle((300, 340, 900, 940), fill='blue')
    encoded = io.BytesIO()
    image.save(encoded, 'PNG')
    scope = dict(source='qq', accountId=account['accountId'], selfId='10001', peerId=peer, elementId='35000')
    stored = vision.store(encoded.getvalue(), scope=scope, audience=audience)
    ref = dict(elementId='35000',messageId='91001',kind='image',name='fixture sticker',size=694050)
    row = core.enqueue('qq', account['accountId'], '91001', '[QQ sticker]', peer_id=peer,
                       sender_id=peer, self_id='10001', audience=audience, policy_revision=account['policyRevision'],
                       attachments=[ref], qq_metadata={'parts':[{'type':'sticker',**ref}]})
    config = state.load()
    context = core.host.request('plugins.promptContext', {'pluginId':'momo-qq', 'source':'qq',
        'accountId':account['accountId'], 'peerId':peer, 'policyRevision':account['policyRevision']})
    actual = []
    def provider(_cfg, messages, tools, **kwargs):
        assert {'qq_read', 'qq_send', 'qq_manage'} <= {t['function']['name'] for t in tools}
        pixels = [p for msg in messages if isinstance(msg.get('content'),list)
                  for p in msg['content'] if p['type']=='image_url']
        part, = pixels
        assert 'vision_max_edge' not in part
        raw = base64.b64decode(part['image_url']['url'].split(',',1)[1])
        with Image.open(io.BytesIO(raw)) as delivered:
            assert max(delivered.size) <= 1024
            assert delivered.getpixel((delivered.width//2,delivered.height//2))[2] > 230
            actual.append(delivered.size)
        yield {'type':'text','delta':'图片里有蓝色方块。'}
    monkeypatch.setattr(llm, 'chat_stream', provider)
    token = coordinator.current_run.set(row['run_id'])
    try:
        with checkpoint.audience_scope(audience):
            before = prompt_projection.build_messages(config, qq_context.model_input(row['run_id'], row['text']),
                presentation=None, source='qq', image_ids=[stored['id']], plugin_context=context)
            decls = [tool for tool in turn.TOOLS if tool['function']['name'] != 'attention_control'] + social_tools.declarations(source='qq')
            assert estimate_request(before,decls) > Budget.from_config(cfg).safe
            events = list(turn.run_turn(row['text'], source='qq', run_id=row['run_id'], audience=audience,
                                        image_ids=[stored['id']], plugin_context=context))
            assert actual and not [e for e in events if e['t']=='error'], events
            assert ''.join(e['text'] for e in events if e['t']=='sentence') == '图片里有蓝色方块。'
            assert vision.metadata(stored['id'],audience)['width'] == 1254
    finally:
        coordinator.current_run.reset(token)


def test_sticker_reply_orders_preview_send_and_final_bubbles(full_chain, monkeypatch):
    """Replay the complete phone conversation with the native SDK and model isolated."""
    import hashlib
    import threading
    from app.services import llm
    from app.core.reply_boundaries import MARKER
    from app.services import vision

    core, trace = full_chain
    monkeypatch.setattr(vision, 'enabled', lambda *args, **kwargs: True)
    sticker = None
    phases = []
    bubbles = ['发给你啦。', '你喜欢这张吗？']

    def provider(_config, messages, **kwargs):
        def tool_result(call_id):
            msg, = [m for m in messages if m.get('tool_call_id') == call_id]
            return json.loads(msg['content'])

        def call(call_id, name, **args):
            return {'type':'tool_calls','calls':[{'type':'function','id':call_id,
                    'function':{'name':name,'arguments':json.dumps(args)}}]}

        nonlocal sticker
        phase = len(phases)
        phases.append(phase)
        if phase == 0:
            yield {'type':'text', 'delta':'我先看看你引用的是哪个表情。'}
            yield call('collecting', 'qq_manage', operation='collect_sticker', peerId='20002',
                       messageId='90011', elementId='71001')
        elif phase == 1:
            sticker = tool_result('collecting')['result']['stickerId']
            yield {'type':'text', 'delta':'我先看看收藏里有什么。'}
            yield call('listing', 'qq_read', operation='favorite_stickers', limit=1)
        elif phase == 2:
            assert tool_result('listing')['result']['stickers'][0]['stickerId'] == sticker
            yield {'type':'text', 'delta':'我先看看它长什么样。'}
            yield call('previewing', 'qq_read', operation='sticker_preview', stickerId=sticker)
        elif phase == 3:
            # Pi may page the preview metadata. The selection depends on the actual pixels.
            assert any(part.get('type') == 'image_url' for m in messages if isinstance(m.get('content'), list)
                       for part in m['content'])
            yield {'type':'text', 'delta':'我打算选这张。'}
            yield call('sending', 'qq_send', peerId='20002', parts=[{'type':'sticker','stickerId':sticker}])
        elif phase == 4:
            assert tool_result('sending')['receipt']['externalMessageId']
            yield {'type':'text','delta':'<think>内部想法。</think>' + MARKER.join(bubbles)}
        else:
            pytest.fail('An acknowledged sticker and final text must not be retried.')

    monkeypatch.setattr(llm, 'chat_stream', provider)
    account = social._account('qq')
    core.event('inbox', {'source':'qq', 'pluginId':'momo-qq', 'accountId':account['accountId'],
        'selfId':'10001', 'peerId':'20002', 'senderId':'20002', 'conversationKind':'private',
        'externalMessageId':'sticker-sequence', 'text':'收藏这张表情，再从收藏里发给我。', 'policyRevision':account['policyRevision']})
    worker = threading.Thread(target=core._worker, args=(process_channel,),  daemon=True)
    worker.start()
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            rows = db.query("SELECT status,run_id FROM inbox WHERE raw_external_id='sticker-sequence'")
            if rows and rows[0]['status'] in {'completed','failed','interrupted','unknown'}:
                break
            time.sleep(.02)
        assert rows and rows[0]['status'] == 'completed', (phases, [dict(row) for row in rows])
        native_sends = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
        assert [row['elementTypes'] for row in native_sends] == [[2], [1], [1]]
        assert len(native_sends[0]['stickerHashes']) == 1
        visible = [m for m in checkpoint.history_page()["messages"] if m.get("runId") == rows[0]["run_id"]]
        assert visible[0]["role"] == "user"
        assert visible[1]["displayParts"] == [{"type":"sticker"}]
        assert "".join(m["text"] for m in visible[2:]) == "".join(bubbles)
        assert all("我先看看" not in m["text"] and "内部想法" not in m["text"] for m in visible)
        payloads = [json.loads(row['payload']) for row in db.query(
            'SELECT payload FROM outbox WHERE run_id=? ORDER BY rowid', (rows[0]['run_id'],))]
        assert [p['textHash'] for p in payloads if p.get('method') == 'channels.send'] == [
            hashlib.sha256(text.encode()).hexdigest() for text in bubbles]
        assert phases == [0, 1, 2, 3, 4]
    finally:
        core.stop_inbox()
        with core.condition:
            core.condition.notify_all()
        worker.join(3)



def test_cross_process_pressure_recovers_in_order_without_losing_the_host(monkeypatch, request, tmp_path):
    """Exceed the durable pending limit, then release space. No login, model or external side effects."""
    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    core, trace = request.getfixturevalue("full_chain")
    clock = str(int(time.time()))
    records = [
        {"chatType":1,"peerUid":"u_peer","senderUid":"u_peer","msgId":str(8000+i),
         "msgTime":clock,"elements":[{"elementType":1,"textElement":{"content":f"burst-{i}"}}]}
        for i in range(160)
    ]
    sdk_incoming_record(tmp_path, records + records[:40])

    def rows():
        return db.query("SELECT text,status FROM inbox WHERE source='qq' ORDER BY seq")

    def wait_for_count(count):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and len(rows()) != count:
            time.sleep(0.02)
        assert len(rows()) == count

    wait_for_count(128)
    assert core.host.request("channels.health", {"pluginId":"momo-qq"})["status"] == "connected"
    with db.tx() as c:
        c.execute("UPDATE inbox SET status='completed' WHERE source='qq' AND seq<=80")
    wait_for_count(160)
    assert [r["text"] for r in rows()] == [f"burst-{i}" for i in range(160)]
    assert core.mode == "meeting" and not core.active
    assert core.host.request("channels.health", {"pluginId":"momo-qq"})["status"] == "connected"
    assert not db.query("SELECT 1 FROM outbox")
    assert not trace.exists() or "sendMsg" not in trace.read_text()


def test_live_group_names_do_not_grant_authority_or_override_native_mention(monkeypatch, request, tmp_path):
    from app.services import qq_context

    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    core, _ = request.getfixturevalue("full_chain")
    account = social._account("qq")
    with social.lock:
        data = social._read()
        data["qq"]["ownerPeerId"] = "20002"
        social._write(data)
    common = dict(chatType=2,peerUid="30003",peerUin="30003",peerName="Club",sendMemberName="Player",
                  sendNickName="Same",msgTime=str(int(time.time())))
    address = {"elementType":1,"textElement":{"atType":2,"atNtUid":"u_self","content":"@momo"}}
    stranger = {"elementType":1,"textElement":{"atType":2,"atNtUid":"u_else","content":"@momo"}}
    def row(n, uid, uin, element, **kw):
        return {**common,"msgId":str(n),"senderUid":uid,"senderUin":uin,"elements":[element],**kw}
    sdk_incoming_record(tmp_path,[
        row(1,"u_peer","20002",address),
        row(2,"u_request","40004",address),
        row(3,"u_request","40004",stranger,sendMemberName="momo"),
        row(4,"u_peer","20002",{"elementType":1,"textElement":{"content":"@momo"}}),
        row(5,"u_request","20002",address),
    ])
    deadline = time.monotonic()+4
    while len(db.query("SELECT 1 FROM inbox"))<4 and time.monotonic()<deadline:
        time.sleep(.01)
    rows=db.query("SELECT * FROM inbox ORDER BY seq")
    assert [(r["sender_id"],r["status"]) for r in rows]==[
        ("20002","queued"),("40004","queued"),("40004","observed"),("20002","observed")]
    owner, other, renamed, literal = [qq_context.envelope(social._account("qq"),row) for row in rows]
    assert len({r['audience'] for r in rows})==1 and rows[0]['audience']!='owner'
    assert owner["sender"]["identity"]=="configured_owner"
    assert other["sender"]["identity"]==renamed["sender"]["identity"]=="group_member"
    assert renamed["sender"]["groupCard"]=="momo"
    assert renamed["parts"][0]["type"]=="mention"
    assert literal["parts"][0]["type"]=="text"
    assert all(item["source"]["groupId"]=="30003" for item in [owner,other,renamed,literal])
    assert account["policyRevision"]==social._account("qq")["policyRevision"]


@pytest.mark.parametrize('peer',['20002','group:30003'])
def test_mixed_picture_message_is_one_native_commit_with_ordered_elements(full_chain, monkeypatch, qq_package, peer):
    import io
    import hashlib
    from PIL import Image
    core,trace = full_chain
    if not qq_package:
        monkeypatch.setattr('app.services.mods.integration_version', lambda _: (1,1,13))
    picture = io.BytesIO()
    Image.new('RGB',(24,16),'salmon').save(picture,format='PNG')
    raw=picture.getvalue()
    photo=social_media.store("photo.png","image/png",raw)
    image={'type':'attachment','mediaId':photo['mediaId']}
    caption={'type':'text','text':'留一张照片'}
    parts=[{'type':'quote','messageId':'90001'},caption,image,{'type':'face','faceId':14},image]
    if peer.startswith('group:'):
        parts.insert(1,{'type':'mention','qqId':'20002'})
    if qq_package and qq_package[1] < (1,1,13):
        assert invoke(core,'qq_send',{'peerId':peer,'parts':parts})['code']=='QQ_PLUGIN_UPDATE_REQUIRED'
        return
    receipt=success(core,'qq_send',{'peerId':peer,'parts':parts})['receipt']
    sends=[json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
    assert len(sends)==1 and receipt['deliveryStatus']=='provider_accepted'
    assert sends[0]['elementTypes']==([7,1,1,2,6,2] if peer.startswith('group:') else [7,1,2,6,2])
    assert sends[0]['payloadHashes']==[hashlib.sha256(raw).hexdigest()]*2
    ledger=db.query("SELECT payload FROM outbox WHERE command_id=?",(receipt["commandId"],))[0][0]
    assert "dataBase64" not in ledger and photo['mediaId'] not in ledger
    assert json.loads(ledger)["displayParts"] == [
        {"type":"quote"}, *([{"type":"mention"}] if peer.startswith('group:') else []),
        caption["text"], {"type":"image"}, {"type":"face","id":"14"}, {"type":"image"},
    ]
    assert not list((trace.parent/'outbox').glob('momo-media-*'))
    document=social_media.store('note.txt','text/plain',b'not a picture')
    rejected=invoke(core,'qq_send',{'peerId':peer,'parts':[caption,{'type':'attachment','mediaId':document['mediaId']}]})
    assert rejected['ok'] is False
    assert len([line for line in trace.read_text().splitlines() if '"sendMsg"' in line])==1


@pytest.mark.parametrize("title_qq_client", ["interactive"], indirect=True)
def test_title_owner_preview_has_no_effect_on_chat_grants(title_qq_client):
    client, _ = title_qq_client
    client.put(QQ_ENDPOINT, json={"ownerOnly":True}).raise_for_status()
    client.post(QQ_ENDPOINT+'/runtime/begin',json={}).raise_for_status()
    await_http_state(client, '/api/social/accounts',lambda data:data['accounts'][0]['status']=='connected')
    account=social._account('qq')
    body={"selfId":"10001","peerIds":["20002"]}
    assert not client.post(QQ_ENDPOINT+'/names', json=body).json()["conversations"]
    preview=client.post(QQ_ENDPOINT+'/names',json={**body,"ownerPreview":True})
    assert preview.json()['conversations']==[{'peerId':'20002','nickname':'Fixture u_peer'}]
    for invalid in (["20002","30003"],["group:30003"],["10001"],[]):
        assert client.post(QQ_ENDPOINT+'/names',json={**body,"ownerPreview":True,"peerIds":invalid}).status_code==400
    assert not client.post(QQ_ENDPOINT+'/names',json=body).json()["conversations"]
    assert social._account("qq")==account
    assert social.host_configs()[0]['allowlist']==[]


def test_slow_qq_write_does_not_block_the_host_reader(monkeypatch, request, tmp_path):
    """A real pipe RPC must complete while inbox persistence is still waiting."""
    import threading

    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    core, _ = request.getfixturevalue("full_chain")
    started, release = threading.Event(), threading.Event()
    enqueue = core.enqueue

    def waiting(*args, **kwargs):
        started.set()
        assert release.wait(8)
        return enqueue(*args, **kwargs)

    monkeypatch.setattr(core, "enqueue", waiting)
    sdk_incoming_record(tmp_path, [{
        "chatType": 1, "peerUid": "u_peer", "senderUid": "u_peer", "msgId": "60231",
        "msgTime": str(int(time.time())), "elements": [{"elementType": 1, "textElement": {"content": "wait"}}],
    }])
    try:
        assert started.wait(5)
        health = core.host.request("channels.health", {"pluginId": "momo-qq"}, timeout=1)
        assert health["status"] == "connected" and not db.query("SELECT 1 FROM inbox")
    finally:
        release.set()
    deadline = time.monotonic() + 5
    while not db.query("SELECT 1 FROM inbox") and time.monotonic() < deadline:
        time.sleep(.01)
    assert [r[0] for r in db.query("SELECT text FROM inbox")] == ["wait"]


def test_compressed_and_stereo_attachments_send_as_native_voice(monkeypatch, request):
    from test_qq_voice import RECORDINGS, clip
    from app.services import dialogue_input

    monkeypatch.setenv("QQ_FIXTURE_MEDIA_LOOPBACK", "1")
    monkeypatch.setattr(dialogue_input, "transcribe", lambda pcm, _: "recording" if any(pcm) else "")
    core, trace = request.getfixturevalue("full_chain")
    peer = "20002"
    for fmt, codec, mime in RECORDINGS:
        data = clip(fmt, codec)
        upload = social_media.store("speech." + fmt, mime, data)
        success(core, "qq_send", {"peerId": peer, "parts": [{"type": "attachment", "mediaId": upload["mediaId"]}]})
        # QQNT returns generic files with opaque metadata. Reuse the ID
        # returned by the tool, not the local upload, for the voice reply.
        read = success(core, "qq_read", {"operation": "attachment", "peerId": peer,
                                        "messageId": "90021", "elementId": "72001"})["result"]
        assert read["transcript"] == "recording" and read["mime"] == mime
        assert read["mediaId"] != upload["mediaId"]
        success(core, "qq_send", {"peerId": peer, "parts": [{"type": "voice", "mediaId": read["mediaId"]}]})
        for media in (upload, read):
            assert base64.b64decode(social_media.payload(media["mediaId"])["dataBase64"]) == data
    sends = [json.loads(line) for line in trace.read_text().splitlines() if '"sendMsg"' in line]
    assert [send["elementTypes"] for send in sends] == [[3], [4]] * len(RECORDINGS)


def test_oversized_qq_text_retains_its_native_reference_and_an_explicit_cut(monkeypatch, request, tmp_path, qq_package):
    from app.services import qq_context

    if qq_package and qq_package[1] < (1, 1, 14):
        pytest.skip("Bounded plain text projection requires QQ 1.1.14")
    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    request.getfixturevalue("full_chain")
    sdk_incoming_record(tmp_path, [{
        "chatType": 1, "peerUid": "u_peer", "senderUid": "u_peer", "msgId": "80808",
        "msgTime": str(int(time.time())), "elements": [
            {"elementType": 1, "elementId": "404", "textElement": {"content": "大" * 33000}},
        ],
    }])
    deadline = time.monotonic() + 4
    while not (rows := db.query("SELECT * FROM inbox WHERE peer_id='20002'")):
        assert time.monotonic() < deadline
        time.sleep(.02)
    envelope = json.loads(qq_context.model_input(rows[0]["run_id"], rows[0]["text"]))
    assert envelope["messageId"] == "80808"
    assert envelope["parts"][0]["elementId"] == "404" and envelope["parts"][-1]["type"] == "truncated"
    assert len(envelope["body"]) <= 16000 and '部分内容未展开' in envelope["body"]
    if not qq_package or qq_package[1] >= (1, 1, 15):
        assert json.loads(rows[0]["qq_metadata"])["displayParts"] == ["大" * 15000, {"type":"truncated"}]


def test_private_blocks_cannot_reach_qq_through_a_tool_caption_or_split_parts(full_chain):
    core, trace = full_chain
    for texts in (["Hi<think>private</think>"], ["<ana", "lysis>private</analysis>"], ["</think>leak"]):
        result = invoke(core, "qq_send", {"peerId":"20002","parts":[{"type":"text","text":s} for s in texts]})
        assert result.get("ok") is False
    assert not trace.exists() or '"sendMsg"' not in trace.read_text()
    success(core, "qq_send", {"peerId":"20002","parts":[{"type":"text","text":"用 `<think>` 表示标签。"}]})
    assert sum('"sendMsg"' in line for line in trace.read_text().splitlines()) == 1
