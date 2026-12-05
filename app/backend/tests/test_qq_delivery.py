import json
from app.core import db
from app.services import qq_delivery
from app.services.coordinator import Coordinator


def test_tool_receipt_is_bound_and_unknown_never_authorizes_automatic_reply():
    core = Coordinator()
    core.schema()
    item = core.enqueue('qq','qq-main','fixture', 'Hi', self_id='10001', peer_id='20002', sender_id='20002')
    run = item['run_id']
    payload = {'pluginId':'momo-qq','method':'channels.action','action':'message.send','accountId':'qq-main',
               'selfId':'10001','peerId':'20002'}
    def put(command, bound, receipt):
        with db.tx() as c:
            c.execute('INSERT INTO outbox VALUES(?,?,?,?,?,?,?)', (command,run,0,'completed' if receipt else 'unknown',
                      json.dumps(bound), json.dumps(receipt) if receipt else None,db.now_iso()))
    ok={'status':'completed','deliveryStatus':'provider_accepted','externalMessageId':'90003'}
    for key, value in [('accountId','other'),('selfId','88888'),('peerId','30003'),('action','stickers.collect')]:
        put(key, {**payload,key:value}, ok)
    assert qq_delivery.delivery_outcome(run) is None
    put('sent',payload,ok)
    assert qq_delivery.delivery_outcome(run) == 'confirmed'
    put('pending-send',payload,None)
    assert qq_delivery.finish_without_text(item['id'], run, True, None)
    assert db.query('SELECT status FROM inbox WHERE id=?',(item['id'],))[0]['status']=='unknown'
    receipt={**ok,'commandId':'pending-send','runId':run,'pluginId':'momo-qq','accountId':'qq-main','peerId':'20002','externalMessageId':'90004'}
    core.record_receipt(receipt)
    assert qq_delivery.delivery_outcome(run)=='confirmed'
    assert db.query('SELECT status FROM inbox WHERE id=?',(item['id'],))[0]['status']=='completed'
    assert len(db.query('SELECT command_id FROM outbox'))==6


def test_generation_errors_have_only_local_diagnostics():
    core=Coordinator()
    core.schema()
    for i,(detail,expected) in enumerate([
        ('Current turn exceeds the configured context budget','context_capacity'),
        ('upstream timed out','provider_timeout'),('vision.disabled','vision_unavailable'),
        ('Pi harness disconnected','connection_lost'),('no response within 5 rounds','empty_response'),
        ('Untrusted diagnostic with an arbitrary address','generation_failed')]):
        item=core.enqueue('qq','qq-main',str(i),'received',self_id='10001',peer_id='20002',sender_id='20002')
        assert qq_delivery.finish_without_text(item['id'],item['run_id'], True, {'t':'error','message':detail})
        row=db.query('SELECT status,failure_code FROM inbox WHERE id=?',(item['id'],))[0]
        assert tuple(row)==('failed',expected)
    assert not db.query('SELECT 1 FROM outbox')
