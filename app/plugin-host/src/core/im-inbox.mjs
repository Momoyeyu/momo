import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { allowsMessage, bindEvent, messageKey, replyRoute } from './im-sdk.mjs';
import { fail, opaque } from './host-protocol.mjs';

const ACKS = new Set(['committed', 'duplicate', 'ignored']);
const LIMIT = 128;
const ACK_MS = 2000;
const RETRY_MS = 250;

function ackIds({ inboxId, inboxIds, status }) {
  if (!ACKS.has(status) || (inboxIds === undefined) === (inboxId === undefined))
    fail('INPUT', 'Invalid IM acknowledgement');
  const ids = inboxIds ?? [inboxId];
  if (!Array.isArray(ids) || !ids.length || ids.length > LIMIT || !ids.every(opaque))
    fail('INPUT', 'Invalid IM acknowledgement batch');
  return ids;
}

/** One ordered, bounded lane per channel, with no shared timers. Only the
 * coordinator knows whether an event has made it into the durable inbox.
 * Retransmit ingress after a missing ACK, never a provider write. */
export class IMInbox {
  #pending = new Map();
  #routes = new Map();
  #timer;

  constructor(descriptor, binding, policy, emit, active) {
    this.descriptor = descriptor;
    this.binding = binding;
    this.policy = policy;
    this.emit = emit;
    this.active = active;
  }

  async receive(raw) {
    if (!this.active()) fail('CANCELLED', 'Inactive IM channel');
    const event = bindEvent(this.binding, raw);
    if (!allowsMessage(this.descriptor, this.policy, event)) return { status: 'ignored' };
    const key = messageKey(event);
    const inboxId = createHash('sha256').update(this.binding.channelId).update('\0').update(key).digest('hex');
    const prior = this.#pending.get(inboxId);
    if (prior && this.#expired(inboxId, prior)) return this.receive(raw);
    if (prior) {
      const result = await prior.promise;
      return result.status === 'committed' ? { status: 'duplicate' } : result;
    }
    if (this.#pending.size >= LIMIT) fail('INBOX_CAPACITY', 'IM inbox full');
    const entry = { ...Promise.withResolvers(), event: { ...event, inboxId }, deadline: performance.now() + ACK_MS };
    this.#pending.set(inboxId, entry);
    this.#timer ??= setInterval(() => this.#retry(), RETRY_MS);
    this.emit(entry.event);
    return entry.promise;
  }

  #expired(id, item) {
    if (performance.now() < item.deadline) return false;
    this.#pending.delete(id);
    item.reject(Object.assign(new Error('ACK_TIMEOUT'), { code: 'ACK_TIMEOUT' }));
    this.#idle();
    return true;
  }

  #retry() {
    if (!this.active()) return this.clear();
    for (const [id, item] of this.#pending) {
      if (!this.#expired(id, item)) this.emit(item.event);
    }
  }

  #idle() {
    if (this.#pending.size) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  ack(data) {
    const ids = ackIds(data);
    let acknowledged = 0;
    for (const id of ids) {
      const item = this.#pending.get(id);
      if (!item || this.#expired(id, item) || !this.active()) continue;
      this.#pending.delete(id);
      // Only the original committed row can mint a route. A duplicate may
      // carry different sender fields and cannot replace an existing grant.
      if (data.status === 'committed' && item.event.contentType === 'text') this.#admit(item.event);
      item.resolve({ status: data.status });
      acknowledged++;
    }
    this.#idle();
    return { acknowledged: data.inboxIds ? acknowledged : acknowledged === 1 };
  }

  #admit(event) {
    const key = messageKey(event);
    if (this.#routes.has(key)) return;
    if (this.#routes.size >= 1024) this.#routes.delete(this.#routes.keys().next().value);
    this.#routes.set(key, replyRoute(event));
  }

  // The private coordinator can rebind an unstarted, already committed row
  // after a host restart. Revalidate its complete identity and current grants.
  restore(events) {
    if (!this.active() || !Array.isArray(events) || !events.length || events.length > LIMIT)
      fail('STALE_CONFIG', 'IM restore requires a live channel');
    const verified = events.map(raw => {
      const event = bindEvent(this.binding, raw);
      if (event.contentType !== 'text' || !allowsMessage(this.descriptor, this.policy, event) ||
          !Object.keys(this.binding).every(k => raw[k] === this.binding[k]))
        fail('PERMISSION_DENIED', 'Invalid IM restore scope');
      return event;
    });
    for (const event of verified) this.#admit(event);
    return { restored: verified.length };
  }

  async route(request) {
    if (!request || typeof request !== 'object') fail('INPUT', 'Missing IM reply route');
    const key = messageKey(request);
    // SQL commit can wake the consumer a few milliseconds before the ACK
    // arrives on this pipe. Wait only for the same bounded pending item.
    if (!this.#routes.has(key)) {
      const pending = [...this.#pending.values()].find(row => messageKey(row.event) === key);
      if (pending) await pending.promise;
    }
    const granted = this.#routes.get(key);
    if (!granted || !isDeepStrictEqual(granted, request)) fail('PERMISSION_DENIED', 'Unverified IM reply route');
    return granted;
  }

  owns(route) {
    return this.#routes.get(messageKey(route)) === route;
  }

  clear() {
    this.#routes.clear();
    for (const item of this.#pending.values())
      item.reject(Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' }));
    this.#pending.clear();
    this.#idle();
  }
}
