"""Pair the same local HTTP model with two game checkouts.

Run with the game's Python environment, e.g.:
  python benchmark_pi_harness.py /path/to/old/backend --samples 40 > old.json
  python benchmark_pi_harness.py /path/to/new/backend --samples 40 > new.json

Uses temporary game data. Queue batches use Coordinator.enqueue and FIFO delivery
to run_turn, without a renderer. Fixture tokens are UTF-8 bytes/4 (not billing).
"""
import argparse
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import logging
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import threading
import time

cli = argparse.ArgumentParser(description=__doc__)
cli.add_argument("backend", type=Path)
cli.add_argument("--against", type=Path, help="Checkout to measure alongside backend, alternating first runner each batch")
cli.add_argument("--cooperate", action="store_true", help=argparse.SUPPRESS)
cli.add_argument("--samples", type=int, default=40)
cli.add_argument("--summary-ms", type=int, default=20)
args = cli.parse_args()
if args.samples < 1 or args.summary_ms < 0: cli.error("invalid sample count or delay")
sys.path.insert(0, str(args.backend.resolve()))
clock = time.perf_counter_ns
milliseconds = lambda a, b: (b-a)/1_000_000
phase = {}
measure = {}
lock = threading.Lock()


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            self.reply()
        except (BrokenPipeError, ConnectionResetError):
            # Closing the active turn cancels an unfinished maintenance stream.
            return

    def reply(self):
        data = json.loads(self.rfile.read(int(self.headers['content-length'])))
        summary = any(m.get('role') == 'system' and 'ummarize completed tool steps' in str(m.get('content',''))
                      for m in data['messages'])
        tokens = math.ceil(len(json.dumps(data,ensure_ascii=False).encode())/4)
        with lock:
            count = phase.get('current', 0)
            if not summary:
                phase['current'] = count+1
            tool = not summary and count < phase.get('rounds', 0)
            bucket = 'background' if summary else 'foreground'
            measure['tokens'][bucket + '_prompt'] += tokens
            measure['tokens'][bucket + '_output'] += 8
            measure['requests'][bucket] += 1
        if summary:
            time.sleep(args.summary_ms/1000)
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.end_headers()
        delta = ({'tool_calls':[{'index':0,'id':f'read-{count}','type':'function',
                                 'function':{'name':'common_time','arguments':'{}'}}]} if tool
                 else {'content':'The work is done.' if not summary else 'Earlier tool steps were completed.'})
        usage = {'prompt_tokens':tokens,'completion_tokens':8,'total_tokens':tokens+8}
        for choice, extras in [
            ({'index':0,'delta':delta,'finish_reason':None},{}),
            ({'index':0,'delta':{},'finish_reason':'tool_calls' if tool else 'stop'},{'usage':usage}),
        ]:
            item={'id':'fixture','object':'chat.completion.chunk','model':'fixture','created':1,'choices':[choice],**extras}
            self.wfile.write(('data: '+json.dumps(item)+'\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


def quantiles(xs):
    if not xs:
        return None
    xs=sorted(xs)
    return {name:round(xs[math.ceil(len(xs)*q)-1],3) for name,q in [('p50',.5),('p95',.95),('p99',.99),('max',1)]}


def main(directory):
    os.environ['MOMO_DATA_DIR']=directory
    from app.core import state, db
    from app.services import checkpoint, turn
    from app.services.coordinator import runtime
    server=ThreadingHTTPServer(('127.0.0.1',0),Provider)
    thread=threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    cfg=state.load()
    cfg['settings']['llm'].update(model='fixture',key='local-test-key',url=f'http://127.0.0.1:{server.server_port}',
                                  contextWindow=30000,maxOutputTokens=2048,thinking=False)
    state.write_state(cfg)
    try:
        from app.services import pi_transport
    except ImportError:
        pi_transport=None
    if pi_transport:
        class CompactionProbe(logging.Handler):
            def emit(self, record):
                if hasattr(record, "pi_compaction"):
                    measure['compact'].append(record.pi_compaction)
        log = logging.getLogger(turn.__name__)
        log.addHandler(CompactionProbe())
        log.setLevel(logging.DEBUG)
        packets=pi_transport.Run.packets
        def capture(self,*args,**kwargs):
            for packet in packets(self,*args,**kwargs):
                event=packet.get('event',{})
                if (event.get('assistantMessageEvent',{}).get('type')=='text_delta' and not phase.get('first_token')):
                    phase['first_token']=clock()
                yield packet
        pi_transport.Run.packets=capture
    else:
        from app.services import llm
        original_stream = llm.chat_stream
        def observed_stream(*args,**kwargs):
            for piece in original_stream(*args,**kwargs):
                if piece.get('type')=='text' and not phase.get('first_token'):
                    phase['first_token']=clock()
                yield piece
        llm.chat_stream = observed_stream
    original=turn.run_call
    def tool(call,*args,**kwargs):
        measure['tool_ms'].append(milliseconds(phase['start'],clock()))
        if not phase.get('tool_seen'):
            measure['first_tool_ms'].append(milliseconds(phase['start'], clock()))
            phase['tool_seen'] = True
        result=original(call,*args,**kwargs)
        if call['function']['name']=='common_time':
            # A stable payload replaces the changing wall clock in the real handler.
            result['content']=json.dumps({'artifact':'x'*phase['payload']})
        return result
    turn.run_call=tool
    results={}
    try:
        for name,rounds,size,batch in [('ordinary',0,0,1),('followup_fifo',1,128,4),('long_tools',16,1200,1)]:
            # Allow a deliberate long chain beyond the regular 5-round configuration.
            turn.MAX_ROUNDS = max(5,rounds+1)
            phase.update(rounds=rounds,payload=size)
            measure.update(compact=[],tool_ms=[],first_tool_ms=[],requests=Counter(),tokens=Counter())
            front=[]; queued=[]; tokens_at=[]; failures=[]; ids=[]
            load_start=os.getloadavg()
            begin=clock()
            for i in range(0,args.samples,batch):
                if args.cooperate:
                    print(f"ready {name} {i}",flush=True)
                    if sys.stdin.readline().strip() != "go":
                        raise SystemExit("benchmark coordinator disconnected")
                work=[]
                for k in range(i,min(i+batch,args.samples)):
                    rid=f'{name}-{k}'
                    received=clock()
                    item=runtime.enqueue('meeting','bench',rid,'Check the requested item.')
                    if not item['acceptedNew']:
                        failures.append('enqueue rejected')
                        continue
                    work.append((item,received))
                for item,received in work:
                    rid=item['run_id']
                    runtime.inbox_status(item['id'],'processing')
                    phase.update(start=clock(),current=0,first_token=None,tool_seen=False)
                    first=None
                    for event in turn.run_turn(item['text'],run_id=rid):
                        if event['t']=='sentence' and event.get('text'):
                            first = first or clock()
                            checkpoint.acknowledge(rid,event['text'],event['generation'])
                        elif event['t']=='error':
                            failures.append(str(event.get('key') or event.get('detail') or event.get('message','turn error')))
                    runtime.inbox_status(item['id'],'completed' if first else 'failed')
                    ids.append(rid)
                    if phase['first_token']:
                        tokens_at.append(milliseconds(phase['start'],phase['first_token']))
                    if first:
                        front.append(milliseconds(phase['start'],first))
                        queued.append(milliseconds(received,first))
            results[name]={'accepted':len(ids),'visibleReplies':len(front),'errors':dict(Counter(failures)),
                           'firstTokenMs':quantiles(tokens_at),'firstVisibleSentenceMs':quantiles(front),'firstToolDispatchMs':quantiles(measure['first_tool_ms']),'enqueueToVisibleMs':quantiles(queued),
                           'runToToolDispatchMs':quantiles(measure['tool_ms']),
                           'summaryWaitMs':quantiles([m['waitedMs'] for m in measure['compact']]),
                           'hard':sum(m['hard'] for m in measure['compact']),'published':sum(m['published'] for m in measure['compact']),
                           'compactRejected':sum(m['rejected'] for m in measure['compact']),
                           'requests':dict(measure['requests']),'fixtureTokens':dict(measure['tokens']),
                           'loadAvgStart':load_start,'loadAvgEnd':os.getloadavg(),
                           'wallIncludingPairedBatchesMs':milliseconds(begin,clock())}
            print(name,results[name]['visibleReplies'],results[name]['requests'], file=sys.stderr,flush=True)
    finally:
        if pi_transport:
            pi_transport.shutdown()
        db.reset()
        server.shutdown()
        server.server_close()
        thread.join()
    return results

def interleave():
    workers=[]
    try:
        for root in (args.backend,args.against):
            workers.append(subprocess.Popen([
                sys.executable,str(Path(__file__).resolve()),str(root.resolve()),'--cooperate',
                '--samples',str(args.samples),'--summary-ms',str(args.summary_ms)
            ],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True))
        lines=[proc.stdout.readline() for proc in workers]
        batch=0
        while lines[0].startswith('ready ') and lines[0]==lines[1]:
            for index in (batch % 2, 1 - batch % 2):
                proc=workers[index]
                proc.stdin.write('go\n')
                proc.stdin.flush()
                lines[index]=proc.stdout.readline()
            batch+=1
        results=[json.loads(line+proc.stdout.read()) for line,proc in zip(lines,workers)]
        if any(proc.wait() for proc in workers):
            raise RuntimeError('benchmark worker failed')
        return {'baseline':results[0], 'candidate':results[1], 'alternatingBatches':batch,
                'samplesPerWorkload':args.samples, 'simulatedSummaryMs':args.summary_ms}
    finally:
        for proc in workers:
            proc.stdin.close()
            if proc.poll() is None: proc.terminate()
            proc.wait()
            proc.stdout.close()


if args.against:
    print(json.dumps(interleave(),indent=2))
else:
    with tempfile.TemporaryDirectory(prefix='momo-pi-paired-') as profile:
        print(json.dumps(main(profile),indent=2))
