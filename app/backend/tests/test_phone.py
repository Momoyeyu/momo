import pytest
from app.core import db
from app.services.coordinator import runtime
from app.services import phone


@pytest.fixture(autouse=True)
def active_qq_mod(monkeypatch, tmp_path):
    monkeypatch.setattr(phone.mods, "integration_root", lambda _: tmp_path)


def test_empty_phone_and_account_isolation(monkeypatch):
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':True})
    runtime.enqueue('qq','test','one','pending message',self_id='10001',peer_id='20001')
    runtime.enqueue('qq','test','two','other account secret',self_id='99999',peer_id='20002')
    a=phone.snapshot('20001')
    assert a['pending']==1
    assert [c['id'] for c in a['conversations']]==['20001']
    assert [m['text'] for m in a['messages']]==['pending message']
    phone.snapshot('20001')
    assert phone.snapshot()['pending']==1 # viewing does not consume backlog


def test_phone_and_transcript_batch_reads_preserve_mixed_replies(monkeypatch):
    import json
    from app.services import checkpoint

    monkeypatch.setattr(phone.social, "get", lambda _: {
        "accountId": "test", "expectedSelfId": "10001", "enabled": True,
    })
    runtime.schema()
    with db.tx() as conn:
        for index in range(50):
            peer = str(20000 + index)
            rid = f"run-{index}"
            at = f"{index:03d}"
            conn.execute("""
                INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id,qq_metadata)
                VALUES(?,'qq','test',?,'hello','completed',?,?,?,'10001','{"nickname":"Player"}')
            """, (rid, rid, rid, at, peer))
            for role, text in [("user", "hello"), ("assistant", "first"), ("assistant", "second")]:
                checkpoint._insert(conn, role, text, at, rid, source="qq", visible=True)
            if index % 2:
                for part in [1, 0]:
                    command = f"{rid}-{part}"
                    payload = {"accountId": "test", "selfId": "10001", "peerId": peer,
                               "segment": {"id": command, "presented": True, "index": part, "text": f"part {part}"}}
                    conn.execute("INSERT INTO outbox VALUES(?,?,1,'delivered',?,NULL,?)",
                                 (command, rid, json.dumps(payload), at))
    requests = []
    db.conn().set_trace_callback(requests.append)
    try:
        view = phone.snapshot("20049")
        page = checkpoint.history_page(limit=150)
    finally:
        db.conn().set_trace_callback(None)
    assert len(page["messages"]) == 150
    assert [m["text"] for m in view["messages"]] == ["hello", "part 0", "part 1"]
    assert [c["preview"] for c in view["conversations"][:2]] == ["part 1", "firstsecond"]
    assert len(requests) < 40  # Independent of the number of conversations and user messages.


def test_unanswered_peer_does_not_scan_unrelated_local_transcript():
    from app.services import phone_history

    runtime.schema()
    with db.tx() as conn:
        for peer in ("answered", "unanswered"):
            conn.execute("""
                INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,self_id)
                VALUES(?,'qq','test',?,'hello','completed',?,'t',?,'10001')
            """, (peer, peer, peer, peer))
        conn.execute("""INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible)
                        VALUES('live',0,'assistant','old answer','old','answered','qq',1)""")
        conn.executemany("""
            INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible)
            VALUES('live',?,'assistant','local',?,?,'meeting',1)
        """, ((seq, str(seq), str(seq)) for seq in range(1, 10001)))
    # A full join against all ten thousand local rows exhausts this VM budget.
    db.conn().set_progress_handler(lambda: 1, 50000)
    try:
        latest = phone_history._recent("test", "10001")
        assert phone_history._latest_replies("test", "10001", latest) == {"answered": "answered"}
    finally:
        db.conn().set_progress_handler(None, 0)


def test_phone_does_not_show_unacknowledged_reply(monkeypatch):
    from app.services import checkpoint
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':True})
    row=runtime.enqueue('qq','test','one','question',self_id='10001',peer_id='20001')
    gen=checkpoint.generation()
    checkpoint.begin_turn('question',gen,'t',run_id=row['run_id'],source='qq')
    checkpoint.append_sentence('not sent',gen,'t')
    assert len(phone.snapshot('20001')['messages'])==1
    import json,hashlib
    with db.tx() as c:
        c.execute('INSERT INTO outbox(command_id,run_id,epoch,status,payload,at) VALUES(?,?,?,?,?,?)',('test-receipt',row['run_id'],1,'delivered',json.dumps({'method':'channels.send','textHash':hashlib.sha256(b'not sent').hexdigest()}),'t'))
    assert checkpoint.acknowledge_external(row['run_id'],'not sent','test-receipt')
    assert phone.snapshot()['conversations'][0]['preview']=='not sent'


def test_second_plugin_projection_and_disposal(monkeypatch):
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'','enabled':False})
    def view(peer,before):
        return {'apps':[{'id':'test-notes','provider':'notes','name':'Notes','enabled':True,'pending':0}], 'pending':0,'accountKey':'notes','messages':[],'conversations':[],'operations':[],'hasMore':False,'nextBefore':None,'activity':None}
    dispose=phone.register_app('test-notes',view)
    try:
        result=phone.snapshot(app='test-notes')
        assert {a['id'] for a in result['apps']}=={'test-notes'}
        assert result['accountKey']=='notes'
    finally:dispose()
    assert {a['id'] for a in phone.snapshot()['apps']}==set()


def test_old_account_operation_does_not_leak(monkeypatch):
    import json
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':True})
    with db.tx() as c:
        c.execute('INSERT INTO outbox(command_id,run_id,epoch,status,payload,at) VALUES(?,?,?,?,?,?)',('old','r',1,'unknown',json.dumps({'accountId':'test','peerId':'20001','selfId':'99999'}),'t'))
    assert phone.snapshot('20001')['operations']==[]


def test_proactive_text_requires_real_receipt(monkeypatch):
    import json
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':True})
    payload={'accountId':'test','selfId':'10001','peerId':'20001','displayText':'Actual submitted text','action':'private.send'}
    with db.tx() as c:
        c.execute('INSERT INTO outbox(command_id,run_id,epoch,status,payload,at) VALUES(?,?,?,?,?,?)',('sent','r',1,'pending',json.dumps(payload),'t'))
    assert phone.snapshot('20001')['messages']==[]
    with db.tx() as c:c.execute("UPDATE outbox SET status='completed' WHERE command_id='sent'")
    result=phone.snapshot('20001')
    assert result['conversations'][0]['id']=='20001'
    assert result['messages'][0]['text']=='Actual submitted text'


def test_disabled_plugin_has_no_tile_or_private_projection(monkeypatch):
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':False})
    runtime.enqueue('qq','test','one','private text',self_id='10001',peer_id='20001')
    result=phone.snapshot('20001')
    assert result['apps']==[]
    assert result['messages']==[]
    assert result['pending']==0


def test_short_phone_work_hint_is_scoped_to_boot(monkeypatch):
    from app.services.coordinator import Coordinator
    from app.services import intro
    monkeypatch.setattr(intro,'restricted',lambda:False)
    core=Coordinator()
    core.owner={'leaseId':'boot-one','expiresAt':float('inf')}
    with core.run('short-run',source='qq',account_id='test'):
        assert core.phone_activity()['runId']=='short-run'
    assert core.activity is None
    assert core.phone_activity()['runId']=='short-run'
    core.owner={'leaseId':'boot-two','expiresAt':float('inf')}
    assert core.phone_activity() is None


def test_phone_draft_is_private_and_only_current_remote_run(monkeypatch):
    from app.services.coordinator import Coordinator
    core=Coordinator()
    core.active='one';core.activity={'runId':'one','source':'qq'}
    core.set_phone_draft('other',0,'secret','typing')
    assert core.phone_draft is None
    core.set_phone_draft('one',0,'hello','typing');core.set_phone_draft('one',1,'hello world','sending')
    assert core.phone_draft['text']=='hello world'
    core.activity={'runId':'one','source':'meeting'}
    core.set_phone_draft('one',0,'not a phone message','typing')
    assert core.phone_draft['text']=='hello world'

def test_phone_and_log_show_original_text_not_generated_image_notes(monkeypatch):
    from app.services import checkpoint
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda p:{'accountId':'test','expectedSelfId':'10001','enabled':True})
    note='[QQ图片: photo.png; 内容以实际读取结果为准]'
    row=runtime.enqueue('qq','test','image','Look!'+note,self_id='10001',peer_id='20001',attachments=[{'kind':'image','elementId':'img','name':'photo.png'}])
    checkpoint.begin_turn('Look!'+note,checkpoint.generation(),'t',run_id=row['run_id'],source='qq')
    assert phone.snapshot('20001')['messages'][0]['text']=='Look!'
    msg=db.query("SELECT * FROM messages WHERE run_id=? AND role='user'",(row['run_id'],))[0]
    assert checkpoint._message(msg)['text']=='Look!'
    assert db.query('SELECT text FROM inbox WHERE id=?',(row['id'],))[0]['text']=='Look!'+note


def test_explicit_original_text_is_preserved_verbatim(monkeypatch):
    from app.services import message_display
    runtime.schema()
    literal='[QQ图片: photo.png; 内容以实际读取结果为准]'
    row=runtime.enqueue('qq','test','literal',literal,self_id='10001',peer_id='20001',display_text=literal,attachments=[{'kind':'image','elementId':'img','name':'photo.png'}])
    assert message_display.incoming(row)==literal


def test_segment_receipt_cannot_change_a_phone_bubble_id_between_reads(monkeypatch):
    import hashlib
    import json

    from app.services import checkpoint

    incoming = runtime.enqueue('qq', 'test', 'one', 'question', peer_id='20001', self_id='10001')
    rid = incoming['run_id']
    gen = checkpoint.generation()
    text = 'One reply'
    assert checkpoint.begin_turn('question', gen, 't', run_id=rid, source='qq')
    assert checkpoint.append_sentence(text, gen, 't', run_id=rid)
    checkpoint.finish_turn(gen, 't', run_id=rid)
    segment_id = f'out:{rid}:0'
    payload = {
        'method': 'channels.send', 'accountId': 'test', 'peerId': '20001', 'selfId': '10001',
        'textHash': hashlib.sha256(text.encode()).hexdigest(),
        'segment': {'id': segment_id, 'index': 0, 'start': 0, 'end': len(text), 'text': text},
    }
    with db.tx() as conn:
        conn.execute('INSERT INTO outbox VALUES(?,?,?,?,?,?,?)',
                     ('receipt', rid, 1, 'pending', json.dumps(payload), None, 't'))
    query = db.query
    committed = False

    def receipt_after_read(sql, params=()):
        nonlocal committed
        rows = query(sql, params)
        if 'segment.presented' in sql and not committed:
            committed = True
            runtime.record_receipt({'commandId': 'receipt', 'runId': rid, 'status': 'completed'})
        return rows

    monkeypatch.setattr(db, 'query', receipt_after_read)
    assert phone._replies(rid, 'test', '10001', '20001') == []
    assert committed
    assert phone._replies(rid, 'test', '10001', '20001') == [{'id': segment_id, 'text': text, 'at': 't'}]


@pytest.mark.parametrize('replace_draft', [False, True])
def test_phone_draft_checks_binding_without_holding_the_runtime_condition(monkeypatch, replace_draft):
    from app.services.coordinator import Coordinator

    core = Coordinator()
    row = core.enqueue('qq', 'test', 'one', 'question', peer_id='20001', self_id='10001')
    rid = row['run_id']
    core.active = rid
    core.activity = {'source': 'qq', 'runId': rid}
    core.set_phone_draft(rid, 0, 'a reply', 'typing')
    account = {'accountId': 'test', 'expectedSelfId': '10001', 'enabled': True}

    def get_account(_provider):
        assert not core.condition._is_owned()
        return account

    def read_binding():
        assert not core.condition._is_owned()
        if replace_draft:
            core.set_phone_draft(rid, 1, 'a newer reply', 'sending')
        return account

    monkeypatch.setattr(phone, 'runtime', core)
    monkeypatch.setattr(phone.social, 'get', get_account)
    monkeypatch.setattr(phone.social, 'native_restore_binding', read_binding)
    draft = phone.snapshot('20001')['draft']
    assert draft == (None if replace_draft else {
        'runId': rid, 'segmentId': f'out:{rid}:0', 'text': 'a reply', 'phase': 'typing',
    })


def test_offline_legacy_message_uses_a_recorded_name_from_the_same_account(monkeypatch):
    runtime.schema()
    monkeypatch.setattr(phone.social,'get',lambda _: {
        'accountId':'test','expectedSelfId':'10001','enabled':True,
        'status':'disconnected', 'actualSelfId':None,
    })
    runtime.enqueue('qq','test','named','First',self_id='10001',peer_id='20001',sender_id='20001',
                    qq_metadata={'remark':'Sky','nickname':'Cloud'})
    runtime.enqueue('qq','test','legacy','Second',self_id='10001',peer_id='20001',sender_id='20001')
    runtime.enqueue('qq','test','unrelated','Secret',self_id='99999',peer_id='20001',sender_id='20001',
                    qq_metadata={'remark':'Other account'})
    view=phone.qq_snapshot('20001')
    assert view['conversations'][0]['name']==view['conversationName']=='Sky'
    assert [m['speakerName'] for m in view['messages']]==['Sky','Sky']


def test_directory_lookup_from_an_old_scope_cannot_refill_the_cache(monkeypatch):
    from threading import Event
    from app.services.qq_names import NameCache
    from app.services.social import social
    from conftest import configured_native_social

    account=configured_native_social(social)
    live={**account,'status':'connected','actualSelfId':account['expectedSelfId']}
    started, release, finished = Event(), Event(), Event()
    class Host:
        def request(self, method, params, timeout):
            started.set()
            assert release.wait(2)
            finished.set()
            return {'selfId':'10001','selfNickname':'Old self','conversations':[{'peerId':'20001','remark':'Old label'}]}
    monkeypatch.setattr(runtime,'host',Host())
    monkeypatch.setattr(runtime,'started',True)
    cache=NameCache()
    assert cache.resolve(live,['20001'])==(None,{})
    assert started.wait(1)
    # A second poll returns while the native request is still running.
    assert cache.resolve(live,['20001'])==(None,{})
    with social.lock:
        data=social._read()
        data['qq'].update(allowlistEnabled=True,allowlist=[],policyRevision=live['policyRevision']+1)
        social._write(data)
        updated=data['qq']
    release.set()
    assert finished.wait(1)
    assert cache.resolve(live,['20001'])==(None,{})
    assert cache.resolve({**updated,'status':'disconnected','actualSelfId':None},['20001'])[1]=={}


def test_provider_id_placeholders_and_empty_names_do_not_mask_useful_original_names(monkeypatch):
    from app.services import qq_names

    monkeypatch.setattr(phone.social, 'get', lambda _: {
        'accountId':'test','expectedSelfId':'10001','enabled':True,
        'status':'disconnected','actualSelfId':None,
    })
    def incoming(peer, sequence, metadata):
        runtime.enqueue('qq','test',sequence,'hello',self_id='10001',peer_id=peer,sender_id='20001',qq_metadata=metadata)
    incoming('20001','named-private',{'nickname':'Friend'})
    incoming('20001','placeholder-private',{'nickname':'20001','remark':' '})
    incoming('group:30003','named-group',{'groupName':'Group','nickname':'Friend'})
    incoming('group:30003','placeholder-group',{'groupName':'30003','groupCard':'20001'})
    assert phone.qq_snapshot('20001')['conversationName'] == 'Friend'
    group = phone.qq_snapshot('group:30003')
    assert group['conversationName'] == 'Group'
    assert [m['speakerName'] for m in group['messages']] == ['Friend','Friend']
    cache = qq_names.NameCache()
    cache._store({'selfId':'10001','selfNickname':'10001','conversations':[
        {'peerId':'20001','nickname':'Friend','remark':'20001'},
        {'peerId':'group:30003','groupName':'group:30003'},
    ]}, '10001', ['20001','group:30003'])
    assert cache.self_name is None
    assert cache.entries['20001'][1] == {'nickname':'Friend'}
    assert cache.entries['group:30003'][1] == {}
    cache._store({'selfId':'10001','selfNickname':'007','conversations':[
        {'peerId':'20001','nickname':'20001'}]}, '10001', ['20001'])
    assert cache.self_name == '007'
    assert cache.entries['20001'][1] == {'nickname':'Friend'}
    now = qq_names.time.monotonic()
    cache._store({'selfId':'10001','conversations':[]}, '10001', ['20001'])
    assert cache.entries['20001'][1] == {'nickname':'Friend'}
    assert cache.entries['20001'][0] < now + qq_names.TTL



def test_confirmed_names_survive_restart_but_stay_scoped_and_follow_native_clears(monkeypatch):
    from app.services import qq_names
    from app.services.social import social
    from app.core.plugin_host import HostError
    from conftest import configured_native_social

    account = configured_native_social(social)
    identity = account['expectedSelfId']
    online = {**account, 'status':'connected', 'actualSelfId':identity}
    class Host:
        offline = False

        def request(self, method, params, timeout):
            if self.offline:
                raise HostError("QQ unavailable")
            return {'selfId':identity,'selfNickname':'momo',
                    'conversations':[{'peerId':'20002','remark':'Sky','nickname':'Cloud'}]}
    host = Host()
    monkeypatch.setattr(runtime, 'host', host)
    monkeypatch.setattr(runtime, 'started', True)
    cache = qq_names.NameCache()
    assert cache.resolve(online, ['20002'], wait=True) == ('momo', {'20002': {'remark':'Sky','nickname':'Cloud'}})
    host.offline = True
    offline = {**account, 'status':'disconnected', 'actualSelfId':None}
    restarted = qq_names.NameCache()
    assert restarted.resolve(offline, ['20002'])[1]['20002']['remark'] == 'Sky'
    runtime.enqueue('qq',account['accountId'],'old','Original text',self_id=identity,peer_id='20002',sender_id='20002')
    monkeypatch.setattr(qq_names,'cache',restarted)
    monkeypatch.setattr(social,'get',lambda _:offline)
    view=phone.qq_snapshot('20002')
    assert view['selfNickname'] == 'momo'
    assert view['conversationName'] == view['conversations'][0]['name'] == view['messages'][0]['speakerName'] == 'Sky'
    restarted.update_remark(account['accountId'], identity, '20002', '')
    cleared = qq_names.NameCache().resolve(offline, ['20002'])[1]['20002']
    assert qq_names.private_name('20002', cleared, {'remark':'Sky'}) == 'Cloud'
    runtime.enqueue('qq',account['accountId'],'old-only-remark','Text', self_id=identity,peer_id='20003',sender_id='20003',
                    qq_metadata={'remark':'Retired remark'})
    restarted.update_remark(account['accountId'], identity, '20003', '')
    monkeypatch.setattr(qq_names,'cache',qq_names.NameCache())
    after_clear=phone.qq_snapshot('20003')
    assert 'conversationName' not in after_clear
    assert all(row.get('name')!='Retired remark' for row in after_clear['conversations'])
    assert 'speakerName' not in after_clear['messages'][0]
    with social.lock:
        data = social._read()
        data['qq'].update(allowlistEnabled=True,allowlist=[],policyRevision=account['policyRevision']+1)
        social._write(data)
    restricted = {**offline, **data['qq']}
    assert qq_names.NameCache().resolve(restricted, ['20002'])[1] == {}
    with social.lock:
        data['qq'].update(expectedSelfId='99999',allowlistEnabled=False,policyRevision=account['policyRevision']+2)
        social._write(data)
    assert qq_names.NameCache().resolve({**offline, **data['qq']}, ['20002']) == (None,{})
