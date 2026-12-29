import { isDeepStrictEqual } from 'node:util';

import { bindingOf, checkInstance, deliveryResult, safeStatus } from './im-sdk.mjs';
import { fail, opaque } from './host-protocol.mjs';
import { IMInbox } from './im-inbox.mjs';

const slot = ({ pluginId, accountId }) => JSON.stringify([pluginId, accountId]);
const lane = ({ pluginId, accountId, channelId }) => ({ pluginId, accountId, channelId });
const id = value => opaque(value) && value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value) && value.isWellFormed();
const bad = () => fail('CONFIG', 'Invalid IM account');
const stale = () => fail('STALE_CONFIG', 'IM binding changed');
const unavailable = () => fail('CHANNEL_UNAVAILABLE', 'IM channel not active');
const cancelled = () => ({ status: 'cancelled', code: 'CANCELLED' });
const textFields = new Set([
  'pluginId', 'accountId', 'peerId', 'selfId', 'policyRevision', 'route',
  'deliveryId', 'permit', 'text', 'contentType',
]);

function credentials(auth, value) {
  if (auth === 'appSecret') {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) bad();
    return value;
  }
  if (auth !== 'none' || value !== undefined) bad();
}

function policyOf({ permissions, groupAllowlist = [], ownerPeerId } = {}, descriptor, binding) {
  if (permissions?.receive !== true || permissions?.reply !== true ||
      typeof permissions.groups !== 'boolean' ||
      (permissions.groups && !['groups', 'directMention'].every(c => descriptor.capabilities.includes(c))) ||
      (ownerPeerId !== undefined && (!id(ownerPeerId) || ownerPeerId === binding.selfId)) ||
      !Array.isArray(groupAllowlist) || groupAllowlist.length > 100 ||
      !ownerPeerId && !(permissions.groups && groupAllowlist.length)) bad();
  const seen = new Set();
  const groups = groupAllowlist.map(group => {
    const { peerId, memberIds } = group ?? {};
    if (!id(peerId) || seen.has(peerId) || !Array.isArray(memberIds) ||
        !memberIds.length || memberIds.length > 200 || new Set(memberIds).size !== memberIds.length ||
        memberIds.some(member => !id(member) || member === binding.selfId)) bad();
    seen.add(peerId);
    return { peerId, memberIds: [...memberIds] };
  });
  return { permissions: { receive: true, reply: true, groups: permissions.groups }, groupAllowlist: groups, ownerPeerId };
}

// Ownership ends at abort even when an SDK resolves its promise late.
async function interruptible(task, signal) {
  signal.throwIfAborted();
  let onAbort;
  try {
    const stopped = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([task(), stopped]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

class Connection {
  #session = new AbortController();
  #grant;
  #adapter;
  #inbox;
  #reports = false;
  #state = { status: 'paused' };
  #dispatches = new Set();

  constructor(provider, binding, policy, host) {
    this.provider = provider;
    this.binding = binding;
    this.policy = policy;
    this.host = host;
    this.#inbox = new IMInbox(provider.im, binding, policy, data => host.event('inbox', data), () => this.active());
  }

  get health() { return { ...this.#state }; }
  active() {
    return this.#reports && this.#grant && !this.#grant.signal.aborted && this.host.active() &&
      this.#state.status === 'connected' && !this.#session.signal.aborted;
  }

  #report(raw) {
    if (!this.#grant || this.#session.signal.aborted || !this.host.active()) return;
    const next = raw?.actualSelfId !== undefined && raw.actualSelfId !== this.binding.selfId
      ? { status: 'identity_mismatch', code: 'IDENTITY_MISMATCH' } : safeStatus(raw);
    // A transport may report ready from connect() before grant() completes.
    if (next.status === 'connected' && !this.#reports) return;
    if (isDeepStrictEqual(this.#state, next)) return;
    if (this.#state.status === 'connected' && next.status !== 'connected') this.#inbox.clear();
    this.#state = next;
    if (['identity_mismatch', 'attention_required'].includes(next.status)) {
      this.withdraw();
      this.#session.abort();
    }
    this.host.event('channel.status', { ...lane(this.binding), ...next });
  }

  async create(credential) {
    const { signal } = this.#session;
    const context = Object.freeze({
      binding: this.binding, config: this.binding, signal, credential,
      receive: event => this.#inbox.receive(event),
      report: value => this.#report(value),
    });
    const creating = Promise.resolve(this.provider.implementation.imAdapter.create(context)).then(async value => {
      const adapter = checkInstance(value);
      if (signal.aborted) return adapter.close();
      this.#adapter = adapter;
    });
    await interruptible(() => creating, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  }

  // No provider operation holds the shared lifecycle queue or heartbeat lane.
  async start() {
    if (!this.#adapter || this.#grant || this.#session.signal.aborted || !this.host.active()) return;
    const grant = this.#grant = new AbortController();
    this.#report({ status: 'connecting' });
    try {
      const signal = AbortSignal.any([grant.signal, AbortSignal.timeout(22000)]);
      await interruptible(() => this.#adapter.connect(), signal);
      if (grant !== this.#grant || !this.host.active()) return;
      await interruptible(() => this.#adapter.grant(), signal);
      if (grant !== this.#grant || !this.host.active()) return;
      this.#reports = true;
      this.#report(this.#adapter.health());
    } catch {
      if (grant === this.#grant) this.#report({ status: 'attention_required', code: 'CONNECTION_FAILED' });
    }
  }

  withdraw() {
    this.#reports = false;
    this.#grant?.abort();
    this.#grant = undefined;
    this.#inbox.clear();
  }

  async stop(close = false) {
    this.withdraw();
    if (close) this.#session.abort();
    const status = close ? 'disconnected' : 'paused';
    if (this.#state.status !== status) {
      this.#state = { status };
      this.host.event('channel.status', { ...lane(this.binding), status });
    }
    const waits = [...this.#dispatches];
    if (this.#adapter) waits.push(close ? this.#adapter.close() : this.#adapter.stop());
    const results = await Promise.all(waits);
    if (results.some(value => value?.executorQuiescent === false)) fail('PLUGIN_STOP', 'IM stop unconfirmed');
  }

  ack(data) { return this.#inbox.ack(data); }
  restore(events) { return this.#inbox.restore(events); }

  async send(request, command) {
    const { text, deliveryId, permit } = request;
    let dispatched = false;
    const grant = this.#grant;
    const executing = (async () => {
      const route = await this.#inbox.route(request.route);
      const verify = () => {
        this.host.checkPermit(permit);
        if (!this.active() || this.#grant !== grant || !this.#inbox.owns(route)) stale();
      };
      verify();
      const signal = AbortSignal.any([grant.signal, AbortSignal.timeout(25000)]);
      const beforeDispatch = () => {
        verify();
        signal.throwIfAborted();
        if (dispatched) fail('DUPLICATE_COMMAND', 'IM delivery already submitted');
        dispatched = true;
      };
      return interruptible(() => this.#adapter.send(Object.freeze({ route, text, deliveryId, signal, beforeDispatch })), signal);
    })();
    const result = executing.then(
      value => deliveryResult(value, dispatched),
      () => !dispatched && (grant?.signal.aborted || !this.active()) ? cancelled() : deliveryResult(null, dispatched),
    ).then(outcome => {
      const { status, ...facts } = outcome;
      return { receipt: this.host.receipt(command, status, facts) };
    });
    this.#dispatches.add(result);
    try { return await result; }
    finally { this.#dispatches.delete(result); }
  }
}

/** Authenticated command multiplexer for reviewed text integrations. */
export class IMChannels {
  #providers = new Map();
  #accounts = new Map();
  #probes = new Map();
  #history = new Map();
  #deliveries = new Set();

  constructor(host) { this.host = host; }

  install(provider) {
    const { im } = provider;
    if (this.#providers.has(im.pluginId)) bad();
    this.#providers.set(im.pluginId, provider);
  }

  has(pluginId) { return this.#providers.has(pluginId); }

  #provider(pluginId) {
    const provider = this.#providers.get(pluginId);
    if (!provider) unavailable();
    return provider;
  }

  #generations(key) {
    let history = this.#history.get(key);
    if (!history) {
      if (this.#history.size >= 1024) fail('CAPACITY', 'IM account capacity exceeded');
      history = { revision: -1, ids: new Set() };
      this.#history.set(key, history);
    }
    return history;
  }

  #remember(history, channelId) {
    if (history.ids.has(channelId)) return;
    if (history.ids.size >= 10000) fail('CAPACITY', 'IM generation capacity exceeded');
    history.ids.add(channelId);
  }

  async probe({ pluginId, appId, tenantId, credential }) {
    const provider = this.#provider(pluginId);
    if (provider.im.settings.auth !== 'appSecret' || !id(appId) || !id(tenantId)) bad();
    credentials('appSecret', credential);
    if (this.#probes.size >= 64) fail('CAPACITY', 'Too many pending probes');
    const controller = new AbortController();
    this.#probes.set(controller, pluginId);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    try {
      const result = await interruptible(() => provider.implementation.probeIdentity(
        Object.freeze({ appId, tenantId, credential, signal })), signal);
      if (!id(result?.actualSelfId) || signal.aborted || this.#providers.get(pluginId) !== provider)
        return { code: 'AUTH_FAILED' };
      return { actualSelfId: result.actualSelfId };
    } catch (error) {
      const code = safeStatus({ status: 'attention_required', code: error?.code }).code;
      return { code: controller.signal.aborted ? 'CANCELLED' : code ?? 'CONNECTION_FAILED' };
    } finally { this.#probes.delete(controller); }
  }

  async connect({ binding: input, policy: grants, credential }) {
    const provider = this.#provider(input?.pluginId);
    let binding, policy;
    try {
      binding = bindingOf(provider.im, input);
      policy = policyOf(grants, provider.im, binding);
      credentials(provider.im.settings.auth, credential);
    } catch { bad(); }
    const key = slot(binding);
    const history = this.#generations(key);
    const old = this.#accounts.get(key);
    if (old?.binding.channelId === binding.channelId) {
      if (old.closing || !isDeepStrictEqual(binding, old.binding) || !isDeepStrictEqual(policy, old.policy)) stale();
      return old.health;
    }
    if (history.revision > binding.policyRevision || history.ids.has(binding.channelId)) stale();
    if (old && old.binding.policyRevision >= binding.policyRevision && !old.closing) stale();
    history.revision = binding.policyRevision;
    if (old) await this.#close(key, old);
    if (this.#providers.get(binding.pluginId) !== provider || this.#accounts.has(key) ||
        history.revision !== binding.policyRevision || history.ids.has(binding.channelId)) stale();
    if (this.#accounts.size >= 64) fail('CAPACITY', 'IM account capacity exceeded');
    this.#remember(history, binding.channelId);
    const conn = new Connection(provider, binding, policy, this.host);
    this.#accounts.set(key, conn);
    try { await conn.create(credential); }
    catch {
      if (this.#accounts.get(key) === conn) await this.#close(key, conn);
      fail('CHANNEL_UNAVAILABLE', 'IM channel could not be created');
    }
    if (conn.closing || this.#accounts.get(key) !== conn) stale();
    void conn.start();
    return conn.health;
  }

  #connection({ pluginId, accountId, channelId }) {
    const current = this.#accounts.get(slot({ pluginId, accountId }));
    if (!current || current.closing || current.binding.channelId !== channelId) stale();
    return current;
  }

  async #close(key, conn) {
    if (!conn.closing) {
      conn.closing = conn.stop(true);
      conn.closing.catch(() => { conn.closing = undefined; });
    }
    try { await conn.closing; }
    catch { fail('PLUGIN_STOP', 'IM stop unconfirmed'); }
    if (this.#accounts.get(key) === conn) this.#accounts.delete(key);
  }

  async disconnect(request) {
    if (![request.pluginId, request.accountId, request.channelId].every(id)) bad();
    const key = slot(request);
    const conn = this.#accounts.get(key);
    // The coordinator can withdraw a generation before its connect reaches
    // the pipe or while connect awaits a previous close. Never start it later.
    if (conn || this.has(request.pluginId)) this.#remember(this.#generations(key), request.channelId);
    if (conn && conn.binding.channelId === request.channelId) await this.#close(key, conn);
    return { stopped: true };
  }

  ack(request) { return this.#connection(request).ack(request); }
  restore(request) { return this.#connection(request).restore(request.events); }
  health(request) { return this.#connection(request).health; }

  async send(request) {
    const { route, permit, deliveryId, text } = request;
    this.host.checkPermit(permit);
    if (!route || !['pluginId', 'accountId', 'peerId', 'selfId', 'policyRevision'].every(k => request[k] === route[k])) stale();
    const connection = this.#connection(route);
    if (!connection.active()) unavailable();
    const unsupported = Object.keys(request).some(key => !textFields.has(key)) ||
      (Object.hasOwn(request, 'contentType') && request.contentType !== 'text');
    if (!id(deliveryId) || !id(request.peerId) || (!unsupported &&
        (typeof text !== 'string' || !text.trim() || text.length > 32000 || !text.isWellFormed())))
      fail('INPUT', 'Invalid IM text or delivery ID');
    const key = JSON.stringify([slot(connection.binding), deliveryId]);
    if (this.#deliveries.has(key)) fail('DUPLICATE_COMMAND', 'IM delivery already submitted');
    const command = { ...this.host.beginCommand(permit, 'channel.send'), ...lane(connection.binding),
      deliveryId, peerId: request.peerId, policyRevision: request.policyRevision };
    this.#deliveries.add(key);
    if (unsupported)
      return { receipt: this.host.receipt(command, 'unsupported', { code: 'UNSUPPORTED' }) };
    return connection.send(request, command);
  }

  grant() {
    for (const connection of this.#accounts.values()) if (!connection.closing) void connection.start();
  }

  async stop({ pluginId, close = false } = {}) {
    if (pluginId) this.#providers.delete(pluginId);
    else if (close) this.#providers.clear();
    for (const [probe, provider] of this.#probes)
      if (!pluginId || pluginId === provider) probe.abort();
    const waits = [];
    for (const [key, conn] of this.#accounts) {
      if (pluginId && conn.binding.pluginId !== pluginId) continue;
      waits.push(close ? this.#close(key, conn) : conn.closing ?? conn.stop());
    }
    const results = await Promise.allSettled(waits);
    if (results.some(result => result.status === 'rejected')) fail('PLUGIN_STOP', 'IM stop unconfirmed');
  }
}
