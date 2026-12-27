import {spawn} from 'node:child_process';

const maxBytes = 1024 * 1024;
const failure = 'NATIVE_HELPER_FAILED';

/** Serial window reads and read-only lease checks. Never dispatch input. */
export class WindowReader {
  #child;
  #pending;
  #sequence = 0;
  #idle;
  #closed = false;
  #exit;

  constructor(binary, {idleMs = 10_000, timeoutMs = 12_000, onLoss} = {}) {
    this.idleMs = idleMs;
    this.timeoutMs = timeoutMs;
    this.onLoss = onLoss;
    const child = this.#child = spawn(binary, ['--window-reads'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    this.#exit = new Promise(resolve => child.once('close', () => {
      this.#retire(failure);
      resolve();
    }));
    child.on('error', () => this.#retire(failure));
    child.stdin.on('error', () => this.#retire(failure));
    child.stdout.on('error', () => this.#retire(failure));
    child.stdout.on('data', data => this.#receive(data));
  }

  get closed() { return this.#closed; }

  async read(input) {
    if (input.action !== 'observe' || input.purpose !== undefined || input.inputLease !== undefined)
      throw Error('ACTION_DENIED');
    return this.#send(input);
  }

  async confirmLive() {
    return this.#send({action:'confirm_live'});
  }

  #send(input) {
    if (this.#closed || this.#pending) throw Error('NATIVE_UNAVAILABLE');
    const sequence = this.#sequence + 1;
    const wire = JSON.stringify({...input, sequence}) + '\n';
    if (Buffer.byteLength(wire) > maxBytes) throw Error('CAPTURE_FAILED');
    clearTimeout(this.#idle);
    this.#sequence = sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#retire(failure), this.timeoutMs);
      this.#pending = {timer, resolve, reject, chunks: [], bytes: 0};
      try { this.#child.stdin.write(wire); }
      catch { this.#retire(failure); }
    });
  }

  #receive(chunk) {
    const pending = this.#pending;
    if (!pending || (pending.bytes += chunk.length) > maxBytes) return this.#retire(failure);
    pending.chunks.push(chunk);
    const end = chunk.indexOf(10);
    if (end < 0) return;
    if (end !== chunk.length - 1) return this.#retire(failure);
    let reply;
    try { reply = JSON.parse(Buffer.concat(pending.chunks, pending.bytes).toString('utf8')); }
    catch { return this.#retire(failure); }
    if (typeof reply?.error === 'string' && /^[A-Z_]{1,48}$/.test(reply.error))
      return this.#retire(reply.error);
    const frame = reply?.frame;
    if (reply?.sequence !== this.#sequence || !frame || typeof frame !== 'object' ||
        Array.isArray(frame) || 'data' in frame || 'error' in frame) return this.#retire(failure);
    this.#pending = undefined;
    clearTimeout(pending.timer);
    this.#idle = setTimeout(() => this.#retire(failure, true), this.idleMs);
    this.#idle.unref();
    pending.resolve(frame);
  }

  #retire(reason, planned = false) {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#idle);
    const waiting = !!this.#pending;
    if (waiting) {
      clearTimeout(this.#pending.timer);
      this.#pending.reject(Error(reason));
      this.#pending = undefined;
    }
    this.#child.stdin.destroy();
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill('SIGKILL');
    // A structured refusal reaches a pending caller. A broken pipe, a stop
    // between reads, or a coalesced frame and stop must also retire the grant.
    if (!planned && (!waiting || reason === failure)) this.onLoss?.();
  }

  async close() {
    this.#retire('REVOKED', true);
    let timer;
    try {
      await Promise.race([this.#exit, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('NATIVE_STOP_UNCONFIRMED')), 3000);
      })]);
    } finally { clearTimeout(timer); }
  }
}
