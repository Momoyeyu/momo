import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, chmod, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WindowReader} from '../src/core/window-reader.mjs';

const test = (label, run) => nodeTest(label, {skip: process.platform === 'win32'}, run);

const stub = `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
appendFileSync(process.argv[1] + '.log', 'start\\n');
const rl = createInterface({input: process.stdin});
rl.on('line', line => {
  const m = JSON.parse(line);
  const frame = {seq: m.sequence, pid: process.pid, flag: process.argv.includes('--window-reads')};
  if (m.action === 'confirm_live') {
    if (Object.keys(m).length !== 2 || m.sequence !== 2) return process.exit(3);
    return process.stdout.write(JSON.stringify({sequence:m.sequence, frame:{current:true}}) + '\\n');
  }
  const lineOut = JSON.stringify({sequence: m.sequence, frame}) + '\\n';
  if (m.mode === 'stop-after-frame') return process.stdout.write(lineOut, () => process.exit(0));
  if (m.mode === 'hang') return;
  if (m.mode === 'tooLarge') return process.stdout.write('x'.repeat(1024 * 1024 + 1));
  if (m.mode === 'second') return process.stdout.write(lineOut + lineOut);
  if (m.mode === 'disconnect') return process.exit(0);
  if (m.mode === 'wrongSeq')
    return process.stdout.write(JSON.stringify({sequence: m.sequence + 1, frame}) + '\\n');
  if (m.mode === 'malformed') return process.stdout.write('{"frame":\\n');
  if (m.mode === 'split') {
    process.stdout.write(lineOut.slice(0, 6));
    setTimeout(() => process.stdout.write(lineOut.slice(6, 17)), 25);
    return setTimeout(() => process.stdout.write(lineOut.slice(17)), 50);
  }
  process.stdout.write(lineOut);
});
`;

async function makeReader(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'window-reader-'));
  const bin = join(dir, 'stub.mjs');
  await writeFile(bin, `#!${process.execPath}\n${stub}`);
  await chmod(bin, 0o755);
  const reader = new WindowReader(bin, {idleMs: 10_000, timeoutMs: 12_000, ...opts});
  t.after(async () => {
    await reader.close();
    await rm(dir, {recursive: true, force: true});
  });
  return {reader, bin};
}

test('sequential reads reuse one short-lived process', async t => {
  const {reader} = await makeReader(t);
  const a = await reader.read({action: 'observe'});
  const b = await reader.read({action: 'observe'});
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(a.pid, b.pid);
  assert.equal(a.flag, true);
  assert.equal(reader.closed, false);
});

test('a live confirmation is ordered and cannot carry a caller-supplied action', async t => {
  let losses = 0;
  const {reader} = await makeReader(t, {onLoss:()=>{losses++;}});
  await reader.read({action:'observe'});
  await assert.rejects(reader.read({action:'confirm_live', output:'injected'}), /ACTION_DENIED/);
  assert.deepEqual(await reader.confirmLive(), {current:true});
  await reader.close();
  assert.equal(losses,0);
});

test('an unexpected stop between replies is delivered once even while idle', async t => {
  const stopped = Promise.withResolvers();
  let losses = 0;
  const {reader} = await makeReader(t, {onLoss:()=>{losses++;stopped.resolve();}});
  await reader.read({action:'observe',mode:'stop-after-frame'});
  await stopped.promise;
  assert.ok(reader.closed);
  await reader.close();
  assert.equal(losses,1);
});

test('a broken pipe or malformed reply while reading is never a clean expiry', async t=>{
  for(const mode of ['disconnect','second']){
    let losses=0;
    const {reader}=await makeReader(t,{onLoss:()=>{losses++;}});
    await assert.rejects(reader.read({action:'observe',mode}),/NATIVE_HELPER_FAILED/);
    await reader.close();
    assert.equal(losses,1);
  }
});

test('a fragmented response is resolved only after its delimiter', async t => {
  const {reader} = await makeReader(t);
  const frame = await reader.read({action: 'observe', mode: 'split'});
  assert.equal(frame.seq, 1);
  assert.equal(frame.flag, true);
});

test('closing the binding rejects a pending read', async t => {
  const {reader} = await makeReader(t);
  const pending = assert.rejects(reader.read({action: 'observe', mode: 'hang'}), {message: 'REVOKED'});
  await assert.rejects(reader.read({action:'observe'}), {message:'NATIVE_UNAVAILABLE'});
  await reader.close();
  await pending;
  assert.equal(reader.closed, true);
});

test('a mismatched sequence retires the reader', async t => {
  const {reader} = await makeReader(t);
  await assert.rejects(reader.read({action: 'observe', mode: 'wrongSeq'}), {message: 'NATIVE_HELPER_FAILED'});
  assert.equal(reader.closed, true);
  await assert.rejects(reader.read({action: 'observe'}), {message: 'NATIVE_UNAVAILABLE'});
});

test('idle readers exit without another read', async t => {
  const {reader} = await makeReader(t, {idleMs: 60});
  await reader.read({action: 'observe'});
  const deadline = Date.now() + 2000;
  while (!reader.closed && Date.now() < deadline)
    await new Promise(r => setTimeout(r, 10));
  assert.equal(reader.closed, true);
});

test('this channel cannot issue input or read a game', async t => {
  const {reader} = await makeReader(t);
  for (const input of [
    {action: 'click'},
    {action: 'game'},
    {action: 'observe', purpose: 'game'},
    {action: 'observe', inputLease: 'lease'},
  ]) await assert.rejects(reader.read(input), {message: 'ACTION_DENIED'});
  assert.equal(reader.closed, false);
  assert.equal((await reader.read({action: 'observe'})).seq, 1);
});

for (const [name, mode] of [['disconnect', 'disconnect'], ['invalid reply', 'malformed'], ['oversized reply','tooLarge'], ['duplicate reply','second']]) {
  test(`${name} retires the child without retrying`, async t => {
    const {reader, bin} = await makeReader(t);
    await assert.rejects(reader.read({action: 'observe', mode}), {message: 'NATIVE_HELPER_FAILED'});
    assert.equal(reader.closed, true);
    await assert.rejects(reader.read({action: 'observe'}), {message: 'NATIVE_UNAVAILABLE'});
    await reader.close();
    const log = await readFile(bin + '.log', 'utf8');
    assert.equal(log.trim().split('\n').length, 1);
  });
}
