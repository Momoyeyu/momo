import { CAPTURE_TIMEOUT_MS, NativeControl } from './native-control.mjs';
import { loadIntegration, registeredChannel, registration } from './integrations.mjs';
import { IMChannels } from './im-channels.mjs';
import { bindingOf, checkInstance } from './im-sdk.mjs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fail, HostError, HOST_PROTOCOL_VERSION, opaque, validateRequest } from './host-protocol.mjs';

export { HostError } from './host-protocol.mjs';

const qqMessageActions = new Set(['message.send', 'media.send', 'private.send', 'group.send']);

function confirmedQQMessage(facts) {
  return facts?.deliveryStatus === 'provider_accepted'
    && opaque(facts.externalMessageId) && facts.externalMessageId.trim().length > 0;
}

/** Owns the reviewed adapters and MCP connections for one Python coordinator. */
export class PluginHost {
  constructor({ emit = () => {}, now = Date.now, stopTimeoutMs = 5000, qqRuntime, qqModule, minecraftModule } = {}) {
    this.qqModule = qqModule;
    this.minecraftModule = minecraftModule;
    this.minecraft = minecraftModule?.createMinecraftAdapter();
    this.retiringMods = new Set();
    this.configuringMods = new Set();
    this.modSettings = new Map();
    this.computer = { observing: false, source: null, generation: 0 };
    this.hostInstance = randomUUID();
    this.emit = emit;
    this.now = now;
    this.stopTimeoutMs = stopTimeoutMs;
    this.coreInstance = null;
    this.token = null;
    this.epoch = 0;
    this.paused = true;
    this.closed = false;
    this.heartbeatMs = 5000;
    this.lastHeartbeat = 0;
    this.plugins = new Map();
    this.im = new IMChannels({
      event: (name, data) => this.event(name, data),
      active: () => !this.closed && !this.paused && this.now() - this.lastHeartbeat <= this.heartbeatMs,
      checkPermit: permit => this.checkPermit(permit),
      beginCommand: (permit, kind) => this.beginCommand(permit, kind),
      receipt: (command, status, facts) => this.receipt(command, status, facts),
    });
    this.commands = new Map();
    this.channelQuarantines = new Map();
    this.inflight = new Map();
    this.unresolved = new Map();
    this.receipts = [];
    this.receiptSeq = 0;
    this.toolVersion = 0;
    this.activity = null;
    this.mutations = Promise.resolve();
    this.configRevision = 0;
    this.callerConfigRevision = -1;
    // Authentication owns an engine independently of the business adapters.
    // Only trusted host startup code supplies this facade; plugin settings and
    // model tool arguments cannot replace a process factory or its resources.
    this.qqRuntime = qqRuntime ?? (qqModule && new qqModule.QQRuntimeManager({ now }));
    this.watchdog = setInterval(() => this.expireHeartbeat(), 100);
    this.watchdog.unref();
  }

  expireHeartbeat() {
    if (!this.coreInstance || this.paused || this.now() - this.lastHeartbeat <= this.heartbeatMs) return;
    const activityEpoch = this.epoch;
    this.paused = true;
    this.awaitingGrant = false;
    this.epoch++;
    // Start stopping immediately, even if an unrelated mutation is pending.
    // A later explicit revoke must await this stop before it can grant again.
    const stopping = this.stopAll('heartbeat_expired');
    this.expiredStop = stopping;
    void stopping.then(result => this.event('host.paused', { ...result, reason:'heartbeat_expired', activityEpoch }));
  }

  event(event, data) { this.emit({ v: HOST_PROTOCOL_VERSION, event, data }); }

  authenticate(token) {
    if (!this.token || typeof token !== 'string') fail('UNAUTHORIZED', 'Host authentication required');
    const left = Buffer.from(token), right = Buffer.from(this.token);
    if (left.length !== right.length || !timingSafeEqual(left, right)) fail('UNAUTHORIZED', 'Host authentication failed');
  }

  async request(message) {
    if (this.closed) fail('CLOSED', 'Host is closed');
    validateRequest(message);
    const params = message.params ?? {};
    if (message.method === 'hello') {
      if (this.coreInstance) fail('ALREADY_BOUND', 'Host already belongs to a coordinator');
      if (!opaque(params.coreInstance) || typeof params.token !== 'string' || params.token.length < 32 || params.token.length > 512) fail('PROTOCOL', 'Invalid coordinator binding');
      if (params.qqRuntime !== undefined) {
        try { this.qqRuntime = this.qqModule.createManagedQQRuntime(params.qqRuntime); }
        catch { fail('RESOURCE_INVALID', 'Managed QQ resources are not qualified'); }
      }
      this.coreInstance = params.coreInstance;
      this.token = params.token;
      this.heartbeatMs = Math.max(300, Math.min(Number(params.heartbeatMs) || 5000, 30000));
      this.lastHeartbeat = this.now();
      return { hostInstance: this.hostInstance, protocolVersion: HOST_PROTOCOL_VERSION, heartbeatMs: this.heartbeatMs };
    }
    this.authenticate(message.token);
    this.nativeControl ??= new NativeControl(
      permit => this.checkPermit(permit), null, permit => this.beginCapture(permit)
    );
    if (message.method === 'mods.configure') {
      const spec = registration(params.id);
      if (this.configuringMods.has(params.id)) fail('BUSY', 'Mod lifecycle change in progress');
      this.configuringMods.add(params.id);
      this.retiringMods.add(params.id);
      if (spec.family === 'im') {
        // A slow MCP handshake or native QQ login must not delay a revocation.
        return this.configureIM(params, spec).finally(() => this.configuringMods.delete(params.id));
      }
      if (params.id === 'momo.qq' && this.plugins.has('momo-qq'))
        this.plugins.get('momo-qq').enabled = false;
      return this.mutate(() => this.configureMod(params)).finally(() => this.configuringMods.delete(params.id));
    }
    if (message.method.startsWith('minecraft.') && (!this.minecraft || this.retiringMods.has('momo.minecraft')))
      fail('MOD_DISABLED', 'Enable the Minecraft Mod first');
    if (message.method.startsWith('qq.runtime.') && (!this.qqRuntime || this.retiringMods.has('momo.qq')))
      fail('MOD_DISABLED', 'Enable the QQ Mod first');
    switch (message.method) {
      case 'native.screen': return this.nativeControl.screen(params.permit,params.blocked);
      case 'native.permissions': return this.nativeControl.permissionStatus(params.kind);
      case 'native.targets': return this.nativeControl.targets(params);
      case 'native.start': this.checkPermit(params.permit); return this.nativeControl.start(params);
      case 'native.observe': return this.nativeControl.observe(params.permit, params.bindingId, params.command, params.liveReadId);
      case 'native.finishReads': return this.nativeControl.finishReads(params.bindingId, params.liveReadId);
      case 'native.action': return this.nativeControl.action(params.command, params.permit, params.version, params.bindingId);
      case 'native.stop': return this.nativeControl.stop();
      case 'browser.status': return { active: false, retired: true };
      case 'browser.stop': return { stopped: true };
      case 'browser.start':
      case 'browser.action': fail('RETIRED', 'Select an existing browser window through native control');
      case 'minecraft.configure': {
        const current = this.minecraft;
        await current.stop();
        if (this.minecraft !== current || this.retiringMods.has('momo.minecraft') || this.closed)
          fail('MOD_DISABLED', 'Minecraft binding changed');
        this.minecraft = this.minecraftModule.createMinecraftAdapter({ now: this.now,
          transport: this.minecraftModule.createMinecraftTransport({ port: params.port, token: params.token, pid: params.pid ?? null }),
          authorize: ({ permission }) => !this.paused && !this.closed && permission?.activityEpoch === this.epoch,
        });
        return this.minecraft.status();
      }
      case 'minecraft.status': return this.minecraft.status();
      case 'minecraft.stop': return this.minecraft.stop();
      case 'minecraft.recipes': return this.minecraft.recipes(params.query,params.permission);
      case 'minecraft.capabilities': return this.minecraft.capabilities(params.permission);
      case 'minecraft.submit': return this.minecraft.submit(params, params.permission);
      case 'minecraft.task': return this.minecraft.task(params.taskId ?? null, params.permission);
      case 'minecraft.events': return this.minecraft.events(params.after, params.permission);
      case 'minecraft.heartbeat': return this.minecraft.heartbeat(params.permission);
      case 'minecraft.pause': return this.minecraft.pause(params.permission);
      case 'minecraft.resume': return this.minecraft.resume(params.permission, params.issuedAt ?? 0);
      case 'minecraft.cancel': return this.minecraft.cancel(params.taskId, params.permission);
      case 'minecraft.observe': return this.minecraft.observe(params.permission, params.frame, params.centerMaxEdge,
        {focus:params.focus, sceneMaxEdge:params.sceneMaxEdge});
      case 'minecraft.chat': return this.minecraft.chat(params.text, params.permission);
      case 'minecraft.play': return this.minecraft.play(params, params.permission);
      case 'minecraft.follow': return this.minecraft.follow(params.player, params.durationMs, params.permission);
      case 'computer.start': {
        if (this.paused) fail('PAUSED', 'Momo is not activated');
        if (!opaque(params.source)) fail('INPUT', 'Selected source required');
        this.computer = { observing: true, source: params.source, generation: this.computer.generation + 1 };
        return { ...this.computer, executionAvailable: false };
      }
      case 'computer.stop':
        this.computer.observing = false; this.computer.generation++;
        return { stopped: true, ...this.computer };
      case 'computer.status': return { ...this.computer, executionAvailable: false };
      case 'heartbeat': {
        // A utility waking after suspension can receive an old ping before
        // the interval callback. Check the old deadline before renewing it.
        this.expireHeartbeat();
        if (!Number.isSafeInteger(params.activityEpoch) || params.activityEpoch < this.epoch) fail('STALE_EPOCH', 'Activity epoch is stale');
        // Heartbeats extend an existing grant, never unpause after failure/revocation.
        const initial = !this.boundEpoch;
        if (initial) { this.epoch = params.activityEpoch; this.boundEpoch = true; this.paused = false; }
        else if (params.activityEpoch !== this.epoch) fail('EPOCH_MISMATCH', 'Revoke before changing activity epoch');
        this.lastHeartbeat = this.now();
        if (initial) this.im.grant();
        return { hostInstance: this.hostInstance, activityEpoch: this.epoch, paused: this.paused };
      }
      case 'revoke': {
        if (!Number.isSafeInteger(params.activityEpoch) || params.activityEpoch <= this.epoch) fail('STALE_EPOCH', 'Revocation must advance activity epoch');
        this.paused = true;
        this.awaitingGrant = false;
        this.boundEpoch = true;
        this.epoch = params.activityEpoch;
        const stoppedIM = this.im.stop().then(() => true, () => false);
        return this.mutate(async () => {
          if (this.expiredStop) {
            await this.expiredStop;
            this.expiredStop = undefined;
          }
          const result = await this.stopAll('revoked', stoppedIM);
          // A stopped host may receive a new explicit grant; heartbeat alone cannot do so.
          this.awaitingGrant = result.stopped;
          return { ...result, activityEpoch: this.epoch };
        });
      }
      case 'grant': {
        if (this.unresolved.size || !this.awaitingGrant || params.activityEpoch !== this.epoch) fail('PAUSED', 'A successful revoke and reconciled command outcomes are required before grant');
        await Promise.all([...this.plugins.values()].filter(plugin => plugin.enabled && plugin.channel?.grant).map(plugin => plugin.channel.grant()));
        if (this.closed || !this.awaitingGrant || params.activityEpoch !== this.epoch) fail('PAUSED', 'Grant superseded');
        this.awaitingGrant = false;
        this.lastHeartbeat = this.now();
        this.paused = false;
        this.im.grant();
        return { activityEpoch: this.epoch, paused: false };
      }
      case 'plugins.configure': {
        if (params.configurationRevision !== undefined) {
          if (!Number.isSafeInteger(params.configurationRevision) || params.configurationRevision < 0) fail('CONFIG', 'Invalid configuration revision');
          if (params.configurationRevision < this.callerConfigRevision) return this.status();
        }
        const desired = this.desiredPlugins(params.plugins);
        if (params.configurationRevision !== undefined) this.callerConfigRevision = params.configurationRevision;
        const revision = ++this.configRevision;
        // New settings withdraw execution immediately, even if an earlier plugin
        // is still connecting inside the serialized lifecycle queue.
        for (const [id, plugin] of this.plugins) {
          const config = desired.get(id);
          if (!config || JSON.stringify(config) !== plugin.fingerprint) plugin.enabled = false;
        }
        return this.mutate(() => this.configure(params, revision));
      }
      case 'plugins.listTools': return this.listTools();
      case 'mods.prepareSettingsChange': return this.prepareModSettingsChange(params);
      case 'plugins.promptContext': return this.promptContext(params);
      case 'plugins.callTool': return this.callTool(params);
      case 'commands.reconcile': return this.reconcileCommand(params);
      case 'qq.settleUnknown': return this.settleUnknownQQ(params);
      case 'channels.probe': return this.im.probe(params);
      case 'channels.connect': return this.im.connect(params);
      case 'channels.disconnect': return this.im.disconnect(params);
      case 'channels.restore': return this.im.restore(params);
      case 'channels.health': return this.im.has(params.pluginId) ? this.im.health(params) : this.channelHealth(params);
      case 'channels.friendProfile': return this.channelFriendProfile(params);
      case 'channels.conversationNames': return this.channelConversationNames(params);
      case 'channels.send': return this.im.has(params.pluginId) || 'route' in params || 'deliveryId' in params
        ? this.im.send(params) : this.sendChannel(params);
      case 'channels.action': return this.actionChannel(params);
      case 'channels.ack': return this.im.has(params.pluginId) ? this.im.ack(params) : this.ackChannel(params);
      case 'qq.runtime.status': return this.qqRuntime.status({ authenticatedDetail: params.authenticatedDetail === true, restoreDetail: params.restoreDetail === true });
      case 'qq.runtime.begin': return this.qqRuntimeAction('begin', { ownerAction: params.ownerAction === true, expectedSelfId: params.expectedSelfId });
      case 'qq.runtime.restore': return this.qqRuntimeAction('restore', { ownerAction: params.ownerAction === true, expectedSelfId: params.expectedSelfId, expectedAttemptId: params.expectedAttemptId, expectedLoginRevision: params.expectedLoginRevision });
      case 'qq.runtime.refresh': return this.qqRuntimeAction('refreshQR', { ownerAction: params.ownerAction === true });
      case 'qq.runtime.cancel': return this.qqRuntimeAction('cancel');
      case 'qq.runtime.stop': return this.qqRuntimeAction('stop');
      case 'qq.runtime.forget': return this.qqRuntimeAction('forget', { ownerAction: params.ownerAction === true });
      case 'virtual.receive': return this.receive(params);
      case 'virtual.deliver': return this.deliver(params);
      case 'virtual.activityStart': return this.startActivity(params);
      case 'virtual.activityRenew': return this.renewActivity(params);
      case 'virtual.activityStop': return this.stopActivity(params.commandId, 'requested');
      case 'receipts.list': return { receipts: this.receipts.filter(item => item.seq > (Number(params.after) || 0)), oldest: this.receipts[0]?.seq ?? this.receiptSeq + 1, latest: this.receiptSeq };
      case 'status': return this.status();
      case 'shutdown': return this.close();
      default: fail('METHOD', 'Unknown host method');
    }
  }

  async configureIM({ id, binding }, spec) {
    await this.im.stop({ pluginId: spec.im.pluginId, close: true });
    if (binding !== null) {
      const provider = await loadIntegration(id, binding);
      if (this.closed) fail('CLOSED', 'Host is closed');
      this.im.install(provider);
    }
    this.retiringMods.delete(id);
    return { id, enabled: binding !== null, stopped: binding === null };
  }

  async configureMod({ id, binding }) {
    const entry = binding === null ? undefined : (await loadIntegration(id, binding)).implementation;
    if (this.closed) fail('CLOSED', 'Host is closed');
    if (id === 'momo.minecraft') {
      await this.minecraft?.stop();
      this.minecraft = entry?.createMinecraftAdapter();
      this.minecraftModule = entry;
    } else if (id === 'momo.qq') {
      const plugin = this.plugins.get('momo-qq');
      if (plugin) {
        plugin.enabled = false;
        await this.disposePlugin(plugin);
        this.plugins.delete(plugin.id);
        this.toolVersion++;
      }
      if (this.qqRuntime) {
        const stopped = await this.qqRuntimeAction('stop');
        if (stopped.executorQuiescent !== true) fail('PLUGIN_STOP', 'QQ stop could not be confirmed');
        await Promise.allSettled([...this.inflight.values()]
          .filter(item => item.command.pluginId === 'momo-qq').map(item => item.promise));
        for (const command of this.unresolved.values()) {
          if (command.pluginId === 'momo-qq')
            await this.settleUnknownQQ({ commandId: command.commandId, accountId: command.accountId });
        }
      }
      this.qqRuntime = entry && await entry.openQQ(binding);
      this.qqModule = entry;
    } else fail('CONFIG', 'Unknown integration family');
    this.modSettings.delete(id);
    if (binding?.settingsTools) this.modSettings.set(id, {
      names: new Set(binding.settingsTools), revision: binding.packageRevision,
      prepare: entry.prepareSettingsChange,
    });
    this.retiringMods.delete(id);
    return { id, enabled: Boolean(entry), stopped: !entry };
  }

  async prepareModSettingsChange({ id, name, packageRevision, args, permit }) {
    this.checkPermit(permit);
    const toolset = this.modSettings.get(id);
    if (!toolset || this.retiringMods.has(id) || toolset.revision !== packageRevision || !toolset.names.has(name))
      fail('MOD_SETTINGS_UNAVAILABLE', 'Mod settings tool is unavailable');
    if (!args || typeof args !== 'object' || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 8192)
      fail('MOD_SETTINGS_INVALID', 'Invalid Mod settings arguments');
    const plan = await toolset.prepare(name, args);
    this.checkPermit(permit);
    if (this.modSettings.get(id) !== toolset || this.retiringMods.has(id))
      fail('MOD_SETTINGS_UNAVAILABLE', 'Mod settings changed while preparing');
    return { plan };
  }

  mutate(fn) {
    const next = this.mutations.then(fn, fn);
    this.mutations = next.catch(() => {});
    return next;
  }

  async qqRuntimeAction(method, params) {
    const { QQRuntimeError } = this.qqModule;
    try {
      if (method === 'forget') {
        if (params?.ownerAction !== true) throw new QQRuntimeError('OWNER_ACTION_REQUIRED');
        const plugin = this.plugins.get('momo-qq');
        if (plugin?.config.type === 'qq') {
          plugin.enabled = false; plugin.connected = false;
          this.plugins.delete(plugin.id); this.toolVersion++;
          for (const controller of plugin.controllers) controller.abort();
          // Retire only this adapter. Native logout must not wait behind an
          // unrelated MCP mutation or a blocked adapter cleanup. QQ close keeps
          // submitted echoes correlated until their original late receipt.
          void this.disposePlugin(plugin).catch(() => {});
        }
      }
      return await this.qqRuntime[method](params);
    }
    catch (cause) {
      const safe = cause instanceof QQRuntimeError ? cause : new QQRuntimeError('RUNTIME_FAILED');
      throw new HostError(safe.code, safe.message);
    }
  }

  checkActivity(permit) {
    if (this.closed || this.paused || this.now() - this.lastHeartbeat > this.heartbeatMs) fail('PAUSED', 'Coordinator is paused or unavailable');
    if (!permit || permit.coreInstance !== this.coreInstance || permit.hostInstance !== this.hostInstance || permit.activityEpoch !== this.epoch) fail('STALE_PERMIT', 'Command belongs to a stale runtime');
  }

  checkPermit(permit) {
    this.checkActivity(permit);
    if (!opaque(permit.runId) || !opaque(permit.commandId) || !Number.isFinite(permit.expiresAt) || permit.expiresAt <= this.now() || permit.expiresAt > this.now() + 30000) fail('INVALID_PERMIT', 'Command permit is invalid or expired');
  }

  beginCapture(permit) {
    // The short permit must be live at dispatch. Its result may take as long
    // as the helper timeout. A completion check cannot dispatch another command.
    this.checkPermit(permit);
    const { coreInstance, hostInstance, activityEpoch } = permit;
    const deadline = this.now() + CAPTURE_TIMEOUT_MS;
    return () => {
      this.checkActivity({coreInstance, hostInstance, activityEpoch});
      if (this.now() >= deadline) fail('INVALID_PERMIT', 'Capture deadline exceeded');
    };
  }

  beginCommand(permit, kind) {
    this.checkPermit(permit);
    const previous = this.commands.get(permit.commandId);
    if (previous) fail('DUPLICATE_COMMAND', 'Command has already been accepted');
    if (this.commands.size >= 10000) fail('CAPACITY', 'Restart the host after reconciling command receipts');
    const command = { commandId: permit.commandId, runId: permit.runId, activityEpoch: permit.activityEpoch, coreInstance: this.coreInstance, hostInstance: this.hostInstance, kind };
    this.commands.set(command.commandId, command);
    return command;
  }

  receipt(command, status, extra = {}) {
    const item = { ...command, seq: ++this.receiptSeq, at: this.now(), status, stale: command.activityEpoch !== this.epoch || this.paused, ...extra };
    this.receipts.push(item);
    if (this.receipts.length > 500) this.receipts.shift();
    this.event('receipt', item);
    return item;
  }

  desiredPlugins(plugins) {
    if (!Array.isArray(plugins) || plugins.length > 64) fail('CONFIG', 'Expected at most 64 plugin configurations');
    const desired = new Map();
    for (const config of plugins) {
      if (!config || !/^[A-Za-z0-9_-]{1,64}$/.test(config.id ?? '') || !['mcp', 'virtual', 'qq'].includes(config.type) || desired.has(config.id)) fail('CONFIG', 'Invalid or duplicate plugin');
      if (config.type === 'qq' && config.id !== `momo-${config.type}`) fail('CONFIG', 'Only reviewed official channel adapters are supported');
      if (config.type !== 'qq' && registeredChannel(config.id)) fail('CONFIG', 'Reserved IM channel ID');
      if (config.enabled !== false) desired.set(config.id, config);
    }
    return desired;
  }

  async configure({ plugins, tolerateErrors = false }, revision) {
    if (revision !== this.configRevision) return this.status();
    const desired = this.desiredPlugins(plugins);
    const failures = [];
    const closing = [];
    for (const [id, plugin] of this.plugins) {
      const config = desired.get(id);
      if (config && JSON.stringify(config) === plugin.fingerprint && plugin.connected && plugin.enabled) continue;
      // Withdraw execution and discovery synchronously before awaiting disposal.
      plugin.enabled = false;
      this.toolVersion++;
      closing.push(this.disposePlugin(plugin).then(() => { if (this.plugins.get(id) === plugin) this.plugins.delete(id); }));
    }
    await Promise.all(closing);
    for (const [id, config] of desired) {
      if (revision !== this.configRevision) break;
      if (this.closed) fail('CLOSED', 'Host is closed');
      if (this.plugins.has(id)) continue;
      const plugin = { id, config, fingerprint: JSON.stringify(config), enabled: true, connected: false, tools: [], mcp: null, controllers: new Set() };
      this.plugins.set(id, plugin);
      try {
        if (config.type === 'mcp') await this.connectMcp(plugin);
        if (config.type === 'qq') await this.connectChannel(plugin);
        if (this.closed || !plugin.enabled) fail('CLOSED', 'Plugin was stopped during startup');
        plugin.connected = true;
        if (plugin.catalogDirty) void plugin.refreshCatalog();
        this.toolVersion++;
      } catch {
        plugin.enabled = false;
        await this.disposePlugin(plugin);
        if (this.plugins.get(id) === plugin) this.plugins.delete(id);
        if (!tolerateErrors) fail('PLUGIN_START', `Plugin ${id} could not start`);
        failures.push({ id, code: 'PLUGIN_START' });
      }
    }
    return { ...this.status(), failures };
  }

  async connectChannel(plugin) {
    if (!this.qqRuntime || this.retiringMods.has('momo.qq')) fail('MOD_DISABLED', 'Enable the QQ Mod first');
    // Scope redelivery and delayed ACKs to this channel, even after a
    // reconnect with identical account settings and provider message IDs.
    plugin.channelId = randomUUID();
    const qq = {
      nativeRuntime: this.qqRuntime,
      structuredDisplay: true,
      now: this.now,
      active: () => plugin.enabled && this.plugins.get(plugin.id) === plugin,
      onInbox: data => {
        if (plugin.enabled && this.plugins.get(plugin.id) === plugin)
          this.event('inbox', { ...data, channelId: plugin.channelId });
      },
      onState: data => {
        if (data.status === 'disconnected' || data.status === 'identity_mismatch') plugin.connected = false;
        this.event('channel.status', data);
      },
      onLateReceipt: ({ commandId, status, ...facts }) => {
        const command = this.commands.get(commandId);
        if (!command) return;
        const isMessage = command.kind === 'channel.send' && (!command.action || qqMessageActions.has(command.action));
        if (isMessage && (status === 'completed' || status === 'delivered') && !confirmedQQMessage(facts)) return;
        this.unresolved.delete(commandId);
        this.receipt(command, status, { ...facts, late: true });
      },
    };
    const adapter = this.qqModule.imAdapter;
    if (adapter) {
      const { accountId, expectedSelfId: selfId, policyRevision } = plugin.config;
      const binding = bindingOf(adapter.descriptor, {
        source: 'qq', pluginId: plugin.id, accountId, appId: accountId, tenantId: 'personal', selfId,
        policyRevision, channelId: plugin.channelId,
      });
      plugin.lifetime = new AbortController();
      plugin.channel = checkInstance(await adapter.create({
        binding, config: plugin.config, signal: plugin.lifetime.signal, qq,
      }));
    } else {
      // Signed QQ packages through 1.1.19 predate the IM factory.
      plugin.channel = new this.qqModule.QQChannel(plugin.config, qq);
    }
    await plugin.channel.connect();
    if (!this.paused && plugin.channel.grant) await plugin.channel.grant();
    if (this.channelQuarantines.get(plugin.id) === plugin.fingerprint) plugin.channel.quarantine();
    else this.channelQuarantines.delete(plugin.id);
  }

  async channelHealth({ pluginId }) {
    const plugin = this.plugins.get(pluginId);
    if (!plugin?.channel) return { pluginId, status: 'disconnected', actualSelfId: null, capabilities: { receive: false, reply: false, proactive: false, contacts: false, history: false, groups: false }, executorQuiescent: true };
    return plugin.channel.health();
  }

  async promptContext({ pluginId, source, accountId, peerId, policyRevision }) {
    const plugin = this.plugins.get(pluginId);
    const checkCurrent = () => {
      if (!plugin?.channel || plugin.config.type !== 'qq' || !plugin.enabled || !plugin.connected || this.plugins.get(pluginId) !== plugin || plugin.channel.quarantined) fail('PLUGIN_UNAVAILABLE', 'Channel prompt context is unavailable');
      if (source !== plugin.config.type || accountId !== plugin.config.accountId || policyRevision !== plugin.config.policyRevision) fail('STALE_CONFIG', 'Channel prompt scope has changed');
      try { plugin.channel.checkPromptScope(peerId); }
      catch (cause) { throw new HostError(cause.code ?? 'CHANNEL', 'Channel prompt scope is not available'); }
    };
    checkCurrent();
    try { await plugin.channel.verifyPromptScope(peerId); }
    catch (cause) { throw new HostError(cause.code ?? 'CHANNEL', 'Channel prompt identity could not be verified'); }
    // A permission save may withdraw the plugin while identity verification is
    // pending. No stale adapter contribution may escape after that withdrawal.
    checkCurrent();
    return { pluginId, source, scope: 'current_turn', sections: plugin.channel.promptContext(peerId) };
  }

  ackChannel({ pluginId, accountId, channelId, inboxId, inboxIds }) {
    const plugin = this.plugins.get(pluginId);
    if (!plugin?.channel || plugin.config.accountId !== accountId ||
        (channelId !== undefined && channelId !== plugin.channelId)) fail('INPUT', 'Unknown channel inbox acknowledgement');
    if (inboxIds === undefined && opaque(inboxId)) return plugin.channel.ack(inboxId);
    if (inboxId !== undefined || !Array.isArray(inboxIds) || !inboxIds.length ||
        inboxIds.length > 128 || !inboxIds.every(opaque)) fail('INPUT', 'Invalid channel acknowledgement batch');
    let acknowledged = 0;
    for (const id of inboxIds) if (plugin.channel.ack(id).acknowledged) acknowledged++;
    return { acknowledged };
  }

  async sendChannel({ pluginId, accountId, peerId, text, policyRevision, permit }) {
    this.checkPermit(permit);
    const plugin = this.plugins.get(pluginId);
    if (!plugin?.channel || !plugin.enabled || !plugin.connected || plugin.channel.quarantined) fail('PLUGIN_UNAVAILABLE', 'Channel plugin is unavailable');
    if (accountId !== plugin.config.accountId || policyRevision !== plugin.config.policyRevision) fail('STALE_CONFIG', 'Channel account or permissions have changed');
    if (!opaque(peerId) || typeof text !== 'string' || !text.trim() || text.length > 32000) fail('INPUT', 'A private recipient and text are required');
    const { ChannelError } = this.qqModule;
    try { plugin.channel.check(peerId, 'reply'); } catch (error) { throw new HostError(error.code ?? 'CHANNEL', error.message); }
    const command = { ...this.beginCommand(permit, 'channel.send'), pluginId, accountId, peerId, policyRevision, payloadHash: createHash('sha256').update(text).digest('hex') };
    this.commands.set(command.commandId, command);
    const controller = new AbortController(); plugin.controllers.add(controller);
    const entry = { command, controller, plugin, promise: null };
    const promise = (async () => {
      try {
        const facts = await plugin.channel.send({ peerId, text, commandId: command.commandId, signal: controller.signal, beforeDispatch: () => {
          this.checkPermit(permit);
          if (!plugin.enabled || this.plugins.get(pluginId) !== plugin || policyRevision !== plugin.config.policyRevision) throw new ChannelError('STALE_CONFIG', 'Channel permissions changed before dispatch');
        } });
        if (plugin.config.type === 'qq' && !confirmedQQMessage(facts))
          throw new ChannelError('OUTCOME_UNKNOWN', 'QQ did not confirm the sent message', true);
        return { receipt: this.receipt(command, 'completed', facts) };
      } catch (error) {
        if (error instanceof ChannelError && error.submitted) {
          this.unresolved.set(command.commandId, command); this.paused = true; this.awaitingGrant = false;
          this.receipt(command, 'unknown', { deliveryStatus: 'unknown', requiresReconciliation: true });
          this.event('host.paused', { reason: 'unknown_command_outcome', commandId: command.commandId });
        } else this.receipt(command, 'failed', { deliveryStatus: 'not_sent' });
        throw new HostError(error instanceof ChannelError ? error.code : 'CHANNEL', error instanceof ChannelError ? error.message : 'Channel request failed');
      } finally { plugin.controllers.delete(controller); this.inflight.delete(command.commandId); }
    })();
    entry.promise = promise; this.inflight.set(command.commandId, entry);
    return promise;
  }

  async channelFriendProfile({ accountId, selfId, policyRevision, peerId }) {
    const plugin = this.plugins.get('momo-qq');
    const checkCurrent = () => {
      if (!plugin?.enabled || !plugin.connected || this.plugins.get('momo-qq') !== plugin ||
          plugin.config.accountId !== accountId || plugin.config.expectedSelfId !== selfId ||
          plugin.config.policyRevision !== policyRevision) fail('STALE_CONFIG', 'QQ friend profile scope changed');
    };
    checkCurrent();
    if (typeof plugin.channel.friendProfile !== 'function') fail('CAPABILITY_UNAVAILABLE', 'QQ friend profile unavailable');
    return plugin.channel.friendProfile(peerId, checkCurrent);
  }

  async channelConversationNames({ accountId, selfId, policyRevision, peerIds, settingsPeerIds = [] }) {
    const validPeer = peerId => typeof peerId === 'string' && /^(?:group:)?[1-9][0-9]{0,19}$/.test(peerId);
    if (!opaque(accountId) || typeof selfId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(selfId) ||
        !Number.isSafeInteger(policyRevision) || policyRevision < 0 || !Array.isArray(peerIds) ||
        peerIds.length > 100 || !peerIds.every(validPeer) || !Array.isArray(settingsPeerIds) ||
        settingsPeerIds.length > 100 || !settingsPeerIds.every(id => peerIds.includes(id)))
      fail('INPUT', 'Invalid QQ name lookup');

    const native = this.qqRuntime;
    const attempt = native?.status().attemptId;
    const plugin = this.plugins.get('momo-qq');
    const channel = plugin?.enabled && plugin.connected ? plugin.channel : null;
    const checkCurrent = () => {
      const status = native?.status();
      if (!attempt || !status?.connected || status.actualSelfId !== selfId || status.attemptId !== attempt ||
          this.closed || this.retiringMods.has('momo.qq') || this.qqRuntime !== native ||
          this.plugins.get('momo-qq') !== plugin || (channel && (!plugin.enabled || !plugin.connected ||
            plugin.config.accountId !== accountId || plugin.config.expectedSelfId !== selfId ||
            plugin.config.policyRevision !== policyRevision || channel.quarantined)))
        fail('STALE_CONFIG', 'QQ account or conversation scope changed');
    };
    checkCurrent();
    // Only the local settings projection supplies saved IDs after checking the
    // current persisted account scope. Ordinary phone queries cannot opt in.
    const saved = new Set(typeof native.conversationNames === 'function' ? settingsPeerIds : []);
    const allowed = id => saved.has(id) || channel?.allowed(id, 'receive');
    const scope = new Set(peerIds.filter(id => id !== selfId && allowed(id)));
    let result;
    if (typeof native.conversationNames === 'function') {
      result = await native.conversationNames([...scope]);
    } else {
      // Older signed packages can project two exact native pages. Avoid a
      // separate RPC for every row and never expand the caller's requested set.
      const contacts = [...scope].filter(id => !id.startsWith('group:'));
      const groups = [...scope].filter(id => id.startsWith('group:'));
      const page = async (action, ids, key) => {
        if (!ids.length) return [];
        const value = await channel.rpc(action, {scopePeerIds:ids, limit:ids.length}, {beforeDispatch:checkCurrent});
        return Array.isArray(value[key]) ? value[key].slice(0, ids.length) : [];
      };
      const [friends, joined] = await Promise.all([
        page('contacts.list', contacts, 'contacts'), page('groups.list', groups, 'groups'),
      ]);
      result = {selfId, conversations: [
        ...friends.map(row => ({peerId:row.peerId, nickname:row.name, remark:row.remark})),
        ...joined.map(row => ({peerId:row.peerId, groupName:row.name})),
      ]};
    }
    checkCurrent();
    if (result?.selfId !== selfId || !Array.isArray(result.conversations) || result.conversations.length > 100)
      fail('PROTOCOL', 'Invalid QQ name projection');
    const label = value => typeof value === 'string' ? value.trim().slice(0, 160) : '';
    const conversations = [];
    for (const row of result.conversations) {
      if (!scope.delete(row?.peerId) || !allowed(row.peerId)) continue;
      const item = {peerId:row.peerId};
      for (const key of row.peerId.startsWith('group:') ? ['groupName'] : ['nickname','remark']) {
        const name = label(row[key]);
        if (name) item[key] = name;
      }
      if (Object.keys(item).length > 1) conversations.push(item);
    }
    const selfNickname = label(result.selfNickname);
    return {selfId, ...(selfNickname && {selfNickname}), conversations};
  }

  async actionChannel({ pluginId, accountId, action, arguments: args = {}, policyRevision, permit, replyMode = false }) {
    this.checkPermit(permit);
    const reads = new Set(['stickers.preview','stickers.list','contacts.list','contacts.get','history.list','media.fetch','media.incoming','friends.listRequests','groups.list','groups.members']);
    const writes = new Set(['stickers.collect','private.send','group.send','media.send','message.send','contacts.remark','friends.respond','groups.manage']);
    if (!reads.has(action) && !writes.has(action)) fail('INPUT', 'Unknown reviewed QQ action');
    const mutation = writes.has(action);
    const plugin = this.plugins.get(pluginId);
    const checkCurrent = () => {
      this.checkPermit(permit);
      if (!plugin?.channel || plugin.config.type !== 'qq' || !plugin.enabled || !plugin.connected || plugin.channel.quarantined || this.plugins.get(pluginId) !== plugin) fail('STALE_CONFIG', 'QQ action authorization changed');
      if (accountId !== plugin.config.accountId || policyRevision !== plugin.config.policyRevision) fail('STALE_CONFIG', 'QQ account or permissions changed');
    };
    checkCurrent();
    if (typeof plugin.channel.action !== 'function') fail('CAPABILITY_UNAVAILABLE','QQ action unavailable');
    const command = { ...this.beginCommand(permit, mutation ? 'channel.send' : 'channel.query'), pluginId, accountId, policyRevision, action, ...(args.peerId ? {peerId:args.peerId} : {}) };
    this.commands.set(command.commandId,command);
    const controller = new AbortController();plugin.controllers.add(controller);
    const entry = {command,controller,plugin,promise:null};
    const promise = (async()=>{
      try {
        const result = await plugin.channel.action(action,args,{signal:controller.signal,commandId:command.commandId,beforeDispatch:checkCurrent,replyMode:replyMode===true});
        if (!mutation) checkCurrent();
        if (qqMessageActions.has(action) && !confirmedQQMessage(result))
          throw new this.qqModule.ChannelError('OUTCOME_UNKNOWN', 'QQ did not confirm the sent message', true);
        // Native operation results are returned privately; only original
        // command facts are broadcast as receipts (never bytes/contact lists).
        const facts = { deliveryStatus: mutation ? result?.deliveryStatus ?? 'provider_accepted' : 'queried' };
        if (typeof result?.externalMessageId === 'string' && result.externalMessageId.length <= 200) {
          facts.externalMessageId = result.externalMessageId;
        }
        if (typeof result?.externalMessageSequence === 'string' && /^[1-9][0-9]{0,24}$/.test(result.externalMessageSequence)) {
          facts.externalMessageSequence = result.externalMessageSequence;
        }
        return { result, receipt: this.receipt(command, 'completed', facts) };
      } catch(cause) {
        if (mutation && cause?.submitted === true) {
          this.unresolved.set(command.commandId,command);this.paused=true;this.awaitingGrant=false;
          this.receipt(command,'unknown',{deliveryStatus:'unknown',requiresReconciliation:true});
          this.event('host.paused',{reason:'unknown_command_outcome',commandId:command.commandId});
        } else this.receipt(command,'failed',{deliveryStatus:mutation?'not_sent':'query_failed'});
        throw new HostError(cause?.code ?? 'CHANNEL','QQ action failed or result is unknown');
      } finally {plugin.controllers.delete(controller);this.inflight.delete(command.commandId);}
    })();
    entry.promise=promise;this.inflight.set(command.commandId,entry);return promise;
  }

  async connectMcp(plugin) {
    // QQ, Minecraft and desktop-only sessions never need the MCP SDK. A
    // disable or shutdown can retire this plugin while the module is loading.
    const { McpSession } = await import('./mcp/session.mjs');
    if (this.closed || !plugin.enabled || this.plugins.get(plugin.id) !== plugin)
      fail('CLOSED', 'Plugin was stopped during startup');
    const publish = () => {
      this.toolVersion++;
      this.event('tools.changed', { version: this.toolVersion, pluginId: plugin.id });
    };
    const current = () => !this.closed && plugin.enabled && plugin.mcp === session &&
      this.plugins.get(plugin.id) === plugin && !plugin.closePending;
    // Remember notifications delivered during the initial list. Later bursts
    // share one read and a trailing refresh, so a slow old reply cannot win.
    plugin.refreshCatalog = async () => {
      if (!current()) return;
      plugin.catalogDirty = true;
      if (!plugin.connected || plugin.refreshing) return;
      plugin.refreshing = true;
      try {
        while (plugin.catalogDirty && current() && plugin.connected) {
          plugin.catalogDirty = false;
          const tools = await session.listTools();
          if (!current() || !plugin.connected) return;
          plugin.tools = tools;
          publish();
        }
      } catch { /* Keep the last complete catalog when the provider is unavailable. */ }
      finally { plugin.refreshing = false; }
    };
    const session = new McpSession(plugin.config, {
      onClose: () => {
        if (plugin.mcp !== session) return;
        plugin.catalogClosed = true;
        if (!plugin.connected) return;
        plugin.connected = false;
        plugin.tools = [];
        publish();
      },
      onCatalogChanged: plugin.refreshCatalog,
    });
    plugin.mcp = session;
    plugin.tools = await session.connect();
    if (plugin.catalogClosed) fail('CLOSED', 'MCP closed during discovery');
  }

  listTools() {
    const tools = [];
    for (const plugin of this.plugins.values()) {
      if (!plugin.enabled || !plugin.connected) continue;
      for (const tool of plugin.tools) tools.push({ name: `${plugin.id}__${tool.name}`, description: tool.description ?? '', inputSchema: tool.inputSchema, pluginId: plugin.id, originalName: tool.name,
        ...(tool.annotations?.readOnlyHint === true ? {annotations: {readOnlyHint: true}} : {}),
        ...(plugin.config.bindingFingerprint ? { configurationFingerprint: plugin.config.bindingFingerprint } : {}) });
    }
    return { version: this.toolVersion, tools };
  }

  async callTool({ name, arguments: args = {}, permit, configurationFingerprint }) {
    this.checkPermit(permit);
    const routes = [...this.plugins.values()].filter(item => item.enabled && item.connected &&
      item.tools.some(tool => `${item.id}__${tool.name}` === name));
    if (routes.length !== 1) fail('TOOL_UNAVAILABLE', 'Tool is disabled, unavailable or ambiguous');
    const [plugin] = routes;
    if (plugin.config.bindingFingerprint && plugin.config.bindingFingerprint !== configurationFingerprint) fail('STALE_CONFIG', 'Tool configuration has changed');
    const originalName = plugin.tools.find(tool => `${plugin.id}__${tool.name}` === name).name;
    const command = this.beginCommand(permit, 'mcp');
    const controller = new AbortController();
    plugin.controllers.add(controller);
    const entry = { command, controller, plugin, promise: null };
    let dispatched = false;
    const promise = (async () => {
      try {
        // Final gate is adjacent to the actual external dispatch.
        this.checkPermit(permit);
        if (!plugin.enabled || !plugin.connected) fail('TOOL_UNAVAILABLE', 'Tool is disabled or unavailable');
        dispatched = true;
        const result = await plugin.mcp.callTool(originalName, args, controller.signal);
        return { result, receipt: this.receipt(command, result.isError ? 'failed' : 'completed', { result }) };
      } catch (error) {
        const cancelled = controller.signal.aborted;
        if (dispatched) {
          // Transport failure says nothing about an already dispatched effect.
          // Neither another revoke nor a catalog refresh reconciles that fact.
          this.unresolved.set(command.commandId, command);
          this.paused = true;
          this.awaitingGrant = false;
          this.receipt(command, 'unknown', { requiresReconciliation: true });
          this.event('host.paused', { reason: 'unknown_command_outcome', commandId: command.commandId });
          // Keep local work owned until its bounded transport shutdown finishes;
          // a later revoke can no longer discover it after inflight is retired.
          if (plugin.config.transport === 'stdio') await this.closePluginConnection(plugin);
        } else {
          this.receipt(command, 'failed');
        }
        throw new HostError(cancelled ? 'CANCELLED' : 'MCP_CALL', dispatched ? 'Tool outcome is unknown; reconcile external state before continuing' : 'MCP tool call failed');
      } finally {
        plugin.controllers.delete(controller);
        this.inflight.delete(command.commandId);
      }
    })();
    entry.promise = promise;
    this.inflight.set(command.commandId, entry);
    return promise;
  }

  reconcileCommand({ commandId, status }) {
    if (!opaque(commandId) || !['completed', 'failed', 'closed_unknown'].includes(status)) fail('INPUT', 'An observed terminal command outcome is required');
    if (this.inflight.has(commandId)) fail('BUSY', 'Command execution has not settled');
    const command = this.unresolved.get(commandId);
    // A coordinator may reconcile a durable command belonging to a previous host.
    if (!command) return { reconciled: false };
    if (status === 'closed_unknown') {
      const plugin = this.plugins.get(command.pluginId);
      if (!plugin?.channel || plugin.channel.health().executorQuiescent !== true) fail('BUSY', 'Channel executor is not confirmed stopped');
      this.channelQuarantines.set(plugin.id, plugin.fingerprint);
      plugin.channel.quarantine();
    }
    this.unresolved.delete(commandId);
    return { reconciled: true, receipt: this.receipt(command, status, { reconciled: true, ...(status === 'closed_unknown' ? { deliveryStatus: 'unknown', executorQuiescent: true } : {}) }) };
  }

  async settleUnknownQQ({ commandId, accountId }) {
    if (!opaque(commandId) || !opaque(accountId)) fail('INPUT', 'A QQ command and account are required');
    const command = this.commands.get(commandId);
    // A new host's empty native runtime proves nothing about an old executor.
    if (!command) return { settled: false, executorQuiescent: false };
    if (command.kind !== 'channel.send' || command.pluginId !== 'momo-qq'
      || command.accountId !== accountId || command.hostInstance !== this.hostInstance
      || command.coreInstance !== this.coreInstance) fail('INPUT', 'The command is not an owned QQ send');
    if (this.inflight.has(commandId)) fail('BUSY', 'Command execution has not settled');
    const plugin = this.plugins.get('momo-qq');
    this.paused = true;
    this.awaitingGrant = false;
    if (plugin?.config.type === 'qq' && plugin.config.accountId === accountId) {
      plugin.enabled = false;
      plugin.connected = false;
      this.channelQuarantines.set(plugin.id, plugin.fingerprint);
      plugin.channel?.quarantine();
      for (const controller of plugin.controllers) controller.abort();
    }
    // This private RPC bypasses the MCP disposal queue. A submitted native
    // send loses its executor only after this owned process group is reaped.
    if (this.qqRuntime.channelQuiescent() !== true) {
      const stopped = await this.qqRuntimeAction('stop');
      if (stopped.executorQuiescent !== true || this.qqRuntime.channelQuiescent() !== true) {
        return { settled: false, executorQuiescent: false };
      }
    }
    // A provider echo may have arrived during stop. Preserve that real fact,
    // on the original command, rather than replacing it with an unknown close.
    if (!this.unresolved.has(commandId)) {
      const receipt = this.receipts.findLast(item => item.commandId === commandId
        && ['completed', 'delivered', 'failed', 'closed_unknown'].includes(item.status));
      return { settled: Boolean(receipt), executorQuiescent: true, ...(receipt ? { receipt } : {}) };
    }
    this.unresolved.delete(commandId);
    return { settled: true, executorQuiescent: true, receipt: this.receipt(command, 'closed_unknown', {
      deliveryStatus: 'unknown', executorQuiescent: true, automatic: true, requiresReconciliation: false,
    }) };
  }

  receive({ messageId, text, accountId = 'virtual' }) {
    if (!opaque(messageId) || !opaque(accountId) || typeof text !== 'string' || text.length > 32000) fail('INPUT', 'Invalid virtual message');
    if (![...this.plugins.values()].some(item => item.config.type === 'virtual' && item.enabled && item.connected)) fail('PLUGIN_UNAVAILABLE', 'Virtual channel is disabled');
    const data = { source: 'virtual', externalMessageId: messageId, accountId, text, receivedAt: this.now() };
    this.event('inbox', data);
    return { accepted: true };
  }

  deliver({ text, permit }) {
    if (typeof text !== 'string' || text.length > 32000) fail('INPUT', 'Invalid virtual delivery');
    if (![...this.plugins.values()].some(item => item.config.type === 'virtual' && item.enabled && item.connected)) fail('PLUGIN_UNAVAILABLE', 'Virtual channel is disabled');
    const command = this.beginCommand(permit, 'virtual.delivery');
    this.checkPermit(permit);
    return this.receipt(command, 'delivered', { text });
  }

  startActivity({ permit, tickMs = 100 }) {
    if (this.activity) fail('ACTIVITY_BUSY', 'An activity is already running');
    if (![...this.plugins.values()].some(item => item.config.type === 'virtual' && item.enabled && item.connected)) fail('PLUGIN_UNAVAILABLE', 'Virtual activity is disabled');
    const command = this.beginCommand(permit, 'virtual.activity');
    const activity = { command, permit, ticks: 0, timer: null };
    activity.timer = setInterval(() => {
      try { this.checkPermit(activity.permit); } catch { void this.stopActivity(command.commandId, 'permit_expired'); return; }
      activity.ticks++;
      this.event('activity.tick', { ...command, ticks: activity.ticks });
    }, Math.max(10, Math.min(Number(tickMs) || 100, 1000)));
    this.activity = activity;
    this.receipt(command, 'started');
    return { commandId: command.commandId, started: true };
  }

  renewActivity({ permit }) {
    this.checkPermit(permit);
    const activity = this.activity;
    if (!activity || activity.command.commandId !== permit.commandId || activity.command.runId !== permit.runId) fail('ACTIVITY_UNAVAILABLE', 'Activity is no longer active');
    activity.permit = permit;
    return { commandId: permit.commandId, expiresAt: permit.expiresAt };
  }

  async stopActivity(commandId, reason) {
    const activity = this.activity;
    if (!activity || (commandId && commandId !== activity.command.commandId)) return { stopped: true, ticks: 0 };
    clearInterval(activity.timer);
    this.activity = null;
    const receipt = this.receipt(activity.command, 'stopped', { reason, ticks: activity.ticks });
    this.event('activity.stopped', receipt);
    return { stopped: true, ticks: activity.ticks };
  }

  async closePluginConnection(plugin) {
    if (plugin.closePending) return plugin.closePending;
    const pending = this.closePluginConnectionOwned(plugin);
    plugin.closePending = pending;
    try { return await pending; }
    finally { if (plugin.closePending === pending) plugin.closePending = null; }
  }

  async closePluginConnectionOwned(plugin) {
    plugin.connected = false;
    plugin.tools = [];
    plugin.lifetime?.abort();
    for (const controller of plugin.controllers) controller.abort();
    try { await plugin.channel?.close(); }
    catch { fail('PLUGIN_STOP', 'Plugin channel stop could not be confirmed'); }
    await plugin.mcp?.close(this.stopTimeoutMs);
    plugin.mcp = null;
  }

  async disposePlugin(plugin) {
    if (plugin.config.type === 'virtual') await this.stopActivity(undefined, 'plugin_disabled');
    await this.closePluginConnection(plugin);
  }

  async stopAll(reason, imStop = this.im.stop({ close: this.closed }).then(() => true, () => false)) {
    this.computer.observing = false;
    this.computer.generation++;
    await this.stopActivity(undefined, reason);
    const active = [...this.inflight.values()];
    const channels = [...this.plugins.values()].filter(plugin => plugin.enabled && plugin.channel?.stop);
    const remoteUnknown = active.some(item => item.plugin.config.transport !== 'stdio');
    for (const item of active) item.controller.abort();
    const closing = [...new Set(active.map(item => item.plugin))].map(plugin => this.closePluginConnection(plugin));
    const channelStops = [...(this.nativeControl ? [this.nativeControl.stop()] : []),...channels.map(plugin => plugin.channel.stop()), this.minecraft?.stop()];
    const settled = Promise.allSettled([imStop, ...closing, ...active.map(item => item.promise), ...channelStops])
      .then(results => results[0].value === true && results.every(result => result.status === 'fulfilled' && result.value?.executorQuiescent !== false));
    let stopTimer;
    const stopped = await Promise.race([settled, new Promise(resolve => { stopTimer = setTimeout(() => resolve(false), this.stopTimeoutMs); })]);
    clearTimeout(stopTimer);
    const unknownExternal = remoteUnknown || this.unresolved.size > 0;
    return { stopped: stopped && !unknownExternal, unknownExternal, reason };
  }

  status() {
    return { hostInstance: this.hostInstance, coreInstance: this.coreInstance, activityEpoch: this.epoch, paused: this.paused, activity: this.activity ? { commandId: this.activity.command.commandId, ticks: this.activity.ticks } : null, inflight: this.inflight.size, unresolvedCommands: [...this.unresolved.keys()], plugins: [...this.plugins.values()].map(plugin => ({ id: plugin.id, type: plugin.config.type, connected: plugin.connected, enabled: plugin.enabled, ...(plugin.channel ? { channel: plugin.channel.health() } : {}) })), toolVersion: this.toolVersion };
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    if (this.closed) return this.closeResult ?? { stopped: false };
    this.closed = true;
    this.paused = true;
    this.epoch++;
    clearInterval(this.watchdog);
    // QQ owns a detached process group. Reclaim it immediately: an unrelated
    // provider's close() must not keep it alive until Python kills this host.
    const nativeStopped = !this.qqRuntime ? Promise.resolve(true) : this.qqRuntimeAction('stop')
      .then(async result => {
        if (result.executorQuiescent !== true) return false;
        // Persist this old host's real ownership proof before its pipe exits.
        // A future empty host cannot safely infer the same fact after restart.
        await Promise.allSettled([...this.inflight.values()]
          .filter(item => item.command.pluginId === 'momo-qq').map(item => item.promise));
        for (const command of [...this.unresolved.values()]) {
          if (command.kind === 'channel.send' && command.pluginId === 'momo-qq') {
            await this.settleUnknownQQ({ commandId: command.commandId, accountId: command.accountId });
          }
        }
        return true;
      }, () => false).catch(() => false);
    const pluginsStopped = (async () => {
      const operations = await this.stopAll('shutdown');
      const plugins = [...this.plugins.values()];
      this.plugins.clear();
      const disposed = await Promise.allSettled(plugins.map(plugin => this.disposePlugin(plugin)));
      return operations.stopped && disposed.every(result => result.status === 'fulfilled');
    })().catch(() => false);
    this.closePromise = (async () => {
      let timer;
      try {
        // The coordinator allows three seconds for the RPC and three more for
        // host exit. One five-second ceiling includes every shutdown phase.
        const budget = Math.max(10, Math.min(Number(this.stopTimeoutMs) || 5000, 5000));
        this.closeResult = await Promise.race([
          Promise.all([nativeStopped, pluginsStopped]).then(results => ({ stopped: results.every(Boolean) })),
          new Promise(resolve => { timer = setTimeout(() => resolve({ stopped: false }), budget); }),
        ]);
        return this.closeResult;
      } finally { clearTimeout(timer); }
    })();
    return this.closePromise;
  }
}
