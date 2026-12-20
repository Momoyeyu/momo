"""Channel ownership at ingress acknowledgement and partial reply delivery."""

import json

from app.core import db
from app.services import channel_ingress, channel_reply
from app.services.coordinator import Coordinator


def test_deferred_ingress_ack_is_sent_only_to_the_host_that_received_the_message(monkeypatch):
    core = Coordinator()
    pending = []
    acks = []

    class DeferredThread:
        def __init__(self, *, target, **_options):
            self.target = target

        def start(self):
            pending.append(self.target)

    class Host:
        def __init__(self, name):
            self.name = name

        def request(self, method, args):
            acks.append((self.name, method, args))

    monkeypatch.setattr(channel_ingress.threading, 'Thread', DeferredThread)
    monkeypatch.setattr(channel_ingress.social, 'authorize_event', lambda _data: None)
    facts = {'pluginId':'momo-qq', 'accountId':'account', 'inboxId':'incoming'}
    original = Host('original')
    core.host = Host('replacement')
    core.event('inbox', {'source':'qq', **facts}, origin_request=original.request)
    assert not acks and len(pending) == 1
    pending[0]()
    assert acks == [('original', 'channels.ack', facts)]
    assert not db.query('SELECT 1 FROM inbox')


def test_unrelated_receipt_with_completed_status_cannot_release_next_reply_segment():
    core = Coordinator()
    core.schema()
    row = {'run_id':'admitted','account_id':'account','self_id':'self','peer_id':'peer',
           'policy_revision':'3','audience':'owner'}
    events = [{'t':'sentence','text':'One.'}, {'t':'sentence','text':'Two.', 'startsSegment':True}]
    sent = []
    drafts = []
    with db.tx() as conn:
        payload = {'segment':{'id':'out:admitted:0','presented':True}}
        conn.execute("INSERT INTO outbox VALUES('other-command','another-run',0,'completed',?,NULL,'t')",
                     (json.dumps(payload),))

    def command(method, params, run_id):
        sent.append((method, params['text'], run_id))
        return {'receipt':{'status':'completed','commandId':'other-command'}}

    status = channel_reply.deliver_qq(row, events, 0, command=command, show_draft=lambda *args:drafts.append(args))
    assert status == 'failed'
    assert sent == [('channels.send','One.','admitted')]
    assert drafts == [('admitted',0,'One.','sending')]


def test_qq_pressure_keeps_reader_alive_and_only_acknowledges_durable_rows(monkeypatch):
    import threading
    from app.services import delivery_ledger

    core = Coordinator()
    core.schema()
    monkeypatch.setattr(channel_ingress.social, 'authorize_event', lambda event: {**event,
        'conversationKind':'private','peerId':'20001','senderId':'20001','selfId':'10001',
        'policyRevision':1,'audience':'private','qqMetadata':{},'reviewGroupRelevance':False})
    replies = []
    complete = threading.Event()

    def received(method, data):
        assert method == 'channels.ack'
        replies.extend(data.get('inboxIds') or [data['inboxId']])
        if '128' in replies:
            complete.set()

    def push(index):
        core.event('inbox', dict(source='qq', accountId='qa', pluginId='momo-qq', inboxId=str(index),
                                 externalMessageId=str(index), text='new'), origin_request=received)

    try:
        for i in range(129):
            push(i)
        assert len(db.query("SELECT * FROM inbox")) == 128
        assert "128" not in replies
        # Capacity cannot prevent a duplicate ACK or force the host offline.
        push(1)
        delivery_ledger.set_inbox_status(db.query("SELECT id FROM inbox WHERE seq=1")[0][0], "completed", None)
        push(128)
        assert complete.wait(3)
        assert set(replies) == {str(i) for i in range(129)}
        assert [row[0] for row in db.query('SELECT raw_external_id FROM inbox ORDER BY seq')] == [str(i) for i in range(129)]
    finally:
        core.close()


def test_ack_worker_batches_only_ids_and_cannot_take_over_after_profile_replacement(monkeypatch):
    pending, calls = [], []

    class DeferredThread:
        def __init__(self, *, target, **_options):
            self.start = lambda: pending.append(target)

    monkeypatch.setattr(channel_ingress.threading, 'Thread', DeferredThread)
    sender = channel_ingress.InboxAcks()

    def submit(index):
        sender.submit(dict(pluginId='momo-qq',accountId='qa',inboxId=str(index),text='not published'), request)

    def request(method, data):
        calls.append((method, data))

    submit(-1)
    sender.withdraw()
    for index in range(257):
        submit(index)
        submit(index)
    assert len(pending) == 2
    pending[0]()
    assert not calls
    pending[1]()
    assert [method for method, _ in calls] == ['channels.ack']*3
    assert all('text' not in data for _, data in calls)
    assert [len(data['inboxIds']) for _,data in calls[:2]] == [128,128]
    assert calls[2][1]['inboxId'] == '256'
