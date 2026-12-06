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
