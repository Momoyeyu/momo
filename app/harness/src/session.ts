import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Agent } from "../vendor/pi/packages/agent/src/agent.ts";
import { SessionHooks } from "../vendor/pi/session-hooks.ts";
import { SqliteSessionStore } from "./storage.ts";
import { SqliteSessionManager } from "./session-manager.ts";
import { ActiveCompaction, SUMMARY_INSTRUCTION } from "./compaction.ts";
import { ExtensionRunner } from "./extensions.ts";
import { factoryFor, offerSessionReads, modelProjection } from "./extensions/registry.ts";
import { fromWire, toWire } from "./wire.ts";
import { hasForwardReference, isForwardRead, qqPageContext } from "./extensions/qq.ts";
import { LocalOutput, oneUseObservation, withoutToolMarkup } from "./extensions/local-output.ts";
import { RealtimeTurn } from "./realtime.ts";
import { modelFor, providerStream, callbackStream } from "./provider.ts";
import { ToolCallIds } from "./tool-call-ids.ts";

function durable(message) {
  if (message.role !== "assistant") return message;
  return { ...message, content: message.content.filter((p) => p.type !== "thinking") };
}

// Match the backend recipient projection before either the journal or presenter
// sees a reply. A quoted tag on its own is a literal example.
const quotes = new Map([["`", "`"], ["「", "」"], ["『", "』"], ["“", "”"], ['"', '"'], ["'", "'"]]);

function recipientText(text: string): string {
  const parts: string[] = [];
  const stack: string[] = [];
  let start = 0;
  for (const tag of text.matchAll(/<(\/?)(think|analysis|thinking|reasoning)\s*>/gi)) {
    const left = tag.index, right = left + tag[0].length;
    if (left && quotes.get(text[left - 1]) === text.charAt(right)) continue;
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      if (stack.pop() !== name) return "";
      if (!stack.length) start = right;
    } else {
      if (!stack.length) parts.push(text.slice(start, left));
      stack.push(name);
    }
  }
  if (!parts.length) return text;
  if (!stack.length) parts.push(text.slice(start));
  return parts.join("").trim();
}

function imJournalMessage(message, names: ReadonlySet<string>) {
  if (message.role !== "assistant") return message;
  const calls = message.content.filter(part => part.type === "toolCall");
  if (calls.length || message.stopReason !== "stop") return {...message, content: calls};
  // The model can use several text parts for one tag or one sentence.
  const raw = message.content.filter(part => part.type === "text").map(part => part.text).join("");
  const text = withoutToolMarkup(recipientText(raw), names);
  return {...message, content: text ? [{type:"text", text}] : []};
}

// The domain presenter already consumed local text deltas. It only needs
// tool names for scheduling and a settled, public IM reply at the end.
function dialogueSummary(message, instantMessage: boolean) {
  const calls = message.content
    .filter((part) => part.type === "toolCall")
    .map(({ name }) => ({ type: "toolCall", name }));
  return {
    role: "assistant", stopReason: message.stopReason, usage: message.usage,
    ...(message.errorMessage && { errorMessage: message.errorMessage }),
    content: instantMessage && !calls.length && message.stopReason === "stop" ? message.content : calls,
  };
}

// Headless AgentSession assembly: keep upstream tool interception and Agent,
// replace CLI resources, SessionManager persistence and compaction policies.
export class AgentSession extends SessionHooks {
  readonly agent;
  readonly store;
  readonly manager;
  readonly compact;
  _extensionRunner;
  schemas;
  private allowed = new Set<string>();
  private prepared;
  private round = 0;
  private stopped = false;
  private usedObservation = false;
  private reader = false;
  private readOffers = new Map();
  private admittedReads = new Set<string>();
  private compactPolicy;
  private maintenanceSchemas?: typeof this.schemas;
  private last;
  private loadedDomains = [];
  private nativeDefinitions = new Map();
  private resultContexts = new Map();
  // Domains may be re-registered mid-run (e.g. after a result is paged).
  // A session ends with this single model turn. Never carry state to another one.
  private readonly domainState = new Map<string, Map<string, unknown>>();
  private readonly realtime = new RealtimeTurn();
  private _turnIndex = 0;
  private _boundaryDispatchedMessages = new WeakSet();
  private compactionEvents = [];
  private readonly instantMessage: boolean;
  private readonly dialogueOnly: boolean;
  private readonly dialogueWire: boolean;
  private readonly output: LocalOutput | null;
  private readonly promptMessages = [];
  constructor(
    readonly params,
    readonly rpc,
    readonly emit,
    readonly signal,
    readonly factories = [],
  ) {
    super();
    // Unscoped standalone callers predate channel categories. A named source
    // must be selected by the core, never taken directly from a provider ID.
    if (params.source !== undefined && !["meeting", "qq", "im", "virtual"].includes(params.source))
      throw new Error("Invalid Pi turn source");
    this.instantMessage = params.source === "qq" || params.source === "im";
    this.dialogueOnly = params.eventMode === "dialogue" && !factories.length;
    this.dialogueWire = this.dialogueOnly && params.dialogueWire === 2;
    const output = this.output = this.dialogueWire && params.source === "meeting"
      ? new LocalOutput(params.scope?.audience === "owner") : null;
    this.schemas = params.tools ?? [];
    this.store = new SqliteSessionStore(params.dbPath, params.scope);
    this.manager = new SqliteSessionManager(this.store);
    const model = modelFor(params.config);
    const callIds = new ToolCallIds(params.messages);
    this.agent = new Agent({
      initialState: { model },
      identity: { attribution: null },
      streamFn: (_model, _context, options) => {
        const { config, callbackModel, messages, tools } = this.prepared;
        return callbackModel
          ? callbackStream(modelFor(config), rpc, { messages, tools, round: this.round - 1 }, callIds)
          : providerStream(config, messages, tools, options.signal, undefined, callIds, this.realtime);
      },
      prepareNextTurnWithContext: (_turn, signal) => signal?.throwIfAborted(),
      prepareRequest: async ({ context }) => {
        if (this.promptMessages.length) {
          this.manager.appendMessages(this.promptMessages);
          this.promptMessages.length = 0;
        }
        this.store.assertCurrent();
        this.nativeDefinitions.clear();
        for (const ext of this._extensionRunner.extensions) {
          if (this.loadedDomains.includes(ext)) continue;
          for (const { definition: t } of ext.tools.values()) {
            if (this.readOffers.has(t.name)) throw new Error("Reserved session tool name");
            this.nativeDefinitions.set(t.name, {
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            });
          }
        }
        let projection = context.messages;
        let compactBy: number | undefined;
        let canRecover = params.requestBudgetGuard === true;
        const round = this.round++;
        let initialRequest = round === 0;
        let p;
        do {
          // The first model call can already contain completed exchanges. Negotiate
          // capacity at the same boundary for the initial input and later tool steps.
          // A completed action may have retired its own tools (e.g. window
          // release). Check the catalog before committing a speculative prefix,
          // without preparing pixels, granting tools or consuming a model round.
          if (this.dialogueWire && params.compactionCatalog === true &&
              (this.compact.hasCandidate || compactBy !== undefined)) {
            const catalog = await rpc("compaction_catalog", {});
            if (!Array.isArray(catalog?.tools)) throw new Error("Invalid compaction catalog");
            this.maintenanceSchemas = catalog.tools;
          }
          const update = await this.compact.prepare({hostPreflight:canRecover, compactBy});
          for (const event of this.compactionEvents.splice(0)) await this._extensionRunner.emit(event);
          if (update.messages) {
            projection = update.messages;
            this.compactPolicy = this.maintenancePolicy();
            if (this.manager.buildContextEntries().some(entry => entry.type === "context_edit")) this.reader = true;
          } else if (compactBy !== undefined) {
            canRecover = false; // Let the host report the exact irreducible request error.
          }
          this.maintenanceSchemas = undefined;
          const current = this._extensionRunner.hasHandlers("context")
            ? await this._extensionRunner.emitContext(projection)
            : projection;
          // The dialogue host already owns the domain catalog. Only native
          // read offers can add tools to its request-scoped projection.
          const requested = this.dialogueOnly ? [] : [...this.schemas, ...this.nativeDefinitions.values()];
          this.readOffers = offerSessionReads({ hasOffloadedResult: this.reader });
          if (this.schemas.some(item => this.readOffers.has(item.function.name))) {
            throw new Error("Bundled session tool collides with a domain declaration");
          }
          for (const offer of this.readOffers.values()) requested.push(offer.schema);
          const rows = current.filter(m => m.role !== "system" || m.content).map(toWire);
          output?.project(rows);
          const sameInput = this.dialogueWire && initialRequest && params.plainTextStart === true &&
            !update.messages && isDeepStrictEqual(rows, params.messages);
          initialRequest = false;
          if (!params.callbackModel) await this.realtime.beforeProjection(params.config, signal);
          p = await rpc("prepare", {
            ...(this.dialogueWire && {dialogueWire: 2}),
            ...(sameInput ? {initialMessages: true} : {messages: rows}),
            tools: requested, nativeReads: [...this.readOffers.keys()], round, canRecover,
            folded: projection.some(message => message.role === "compactionSummary"),
          });
          if (this.dialogueWire && p?.initialMessages === true) {
            if (!sameInput || p.messages !== undefined) throw new Error("Invalid initial message reference");
            p = { ...p, messages: params.messages };
          }
          if (this.dialogueWire && p?.initialCatalog === true) {
            if (p.tools !== undefined || p.bindings !== undefined || p.readOnlyTools !== undefined)
              throw new Error("Invalid initial catalog reference");
            p = { ...p, tools: params.tools };
          }
          compactBy = p?.compactBy;
          if (compactBy !== undefined && (!canRecover || !Number.isSafeInteger(compactBy) || compactBy < 1)) {
            throw new Error("Invalid host compaction request");
          }
        } while (compactBy !== undefined);
        if (p?.stop) {
          this.stopped = true;
          throw new Error("Run settled");
        }
        if (!Array.isArray(p?.messages) || !Array.isArray(p.tools)) throw new Error("Invalid model preparation");
        const nextSchemas = p.tools.filter(
          (t) => !this.readOffers.has(t.function.name) && !this.nativeDefinitions.has(t.function.name),
        );
        if (
          this.compactPolicy &&
          this.compactPolicy !== this.policyVersion(p.config ?? params.config, nextSchemas)
        ) {
          throw new Error("Compacted projection belongs to a changed tool or model configuration");
        }
        this.compactPolicy = undefined;
        this.admittedReads = new Set(
          p.tools.filter((t) => this.readOffers.has(t.function.name)).map((t) => t.function.name),
        );
        this.refreshTools(nextSchemas, p.bindings ?? params.bindings, p.readOnlyTools ?? params.readOnlyTools);
        const activeNames = new Set(p.tools.map((t) => t.function.name));
        this.agent.state.tools = this._extensionRunner.getTools().filter((t) => activeNames.has(t.name));
        output?.prepared(activeNames, p.streamLocalOutput === true);
        this.prepared = { ...p, config: p.config ?? params.config };
        return { context: { ...context, messages: projection, tools: this.agent.state.tools }, model: modelFor(this.prepared.config) };
      },
      finishTurn: ({ message }) => {
        // The host consumes a frame on its first projection. A retry would
        // carry its still-actionable receipt without the corresponding image.
        const retry = params.retryEmpty === true && !this.usedObservation;
        const repair = output?.finish(message, retry);
        if (repair) return repair;
        if (
          retry &&
          message.stopReason === "stop" &&
          !message.content.some((p) => p.type === "toolCall" || (p.type === "text" && p.text.trim()))
        )
          return { action: "continue" };
      },
    });
    this.compact = new ActiveCompaction({
      manager: this.manager,
      store: this.store,
      signal,
      windowTokens: model.contextWindow,
      reserveTokens: model.maxTokens,
      requestBudgetGuard: params.requestBudgetGuard === true,
      overheadTokens: () => Buffer.byteLength(JSON.stringify(this.maintenanceSchemas ?? this.schemas)),
      summarize: async (messages, signal) => {
        if (params.callbackModel) throw new Error("No summary model configured in callback mode");
        const rows = [
          {role:"system",content:SUMMARY_INSTRUCTION},
          ...messages.map(toWire),
        ];
        const response = await providerStream({ ...params.config, thinking: false }, rows, [], signal).result();
        if (response.stopReason !== "stop")
          throw new Error("Summary unavailable");
        return response.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("");
      },
      policyVersion: () => this.maintenancePolicy(),
      onMetric: (metric) => {
        emit({ type: "compaction_metric", metric });
        if (metric.published)
          this.compactionEvents.push({
            type: "session_compact",
            compactionEntry: this.manager.getEntry(this.manager.getLeafId()),
            fromExtension: false,
          });
      },
    });
    this._extensionRunner = new ExtensionRunner(
      () => ({
        sessionManager: this.manager,
        signal: this.signal,
        model: this.agent.state.model,
        hasUI: false,
        executeNested: (parent, name, args, options) => this._executeNestedToolCall(parent, name, args, options),
        getSystemPrompt: () => this.agent.state.systemPrompt,
      }),
      ({ event }) => this.emit({ type: "extension_error", event }),
    );
    if (output) this._extensionRunner.attach("momo.local-output", output.attach);
    for (const { id, factory } of this.factories) this._extensionRunner.attach(id, factory);
    this.refreshTools(this.schemas, params.bindings, params.readOnlyTools);
    this.agent.state.tools = this._extensionRunner.getTools();
    this._installAgentToolHooks();
    this.agent.subscribe((event) => this.consume(event));
  }
  private maintenancePolicy() {
    return this.policyVersion(this.prepared?.config ?? this.params.config, this.maintenanceSchemas ?? this.schemas);
  }

  policyVersion(config, schemas) {
    return createHash("sha256")
      .update(JSON.stringify([config, schemas]))
      .digest("hex");
  }
  _limitsModel() {
    return this.agent.state.model;
  }
  normalizeToolImages(content) {
    return content;
  } // Momo resolves and normalizes scoped media before provider transport.
  _getCallableTools() {
    return this.agent.state.tools;
  }
  _emit(event) {
    // Nested tool events also carry arguments and raw results.
    if (!this.instantMessage) this.emit(event);
  }
  _dispatchTurnEndBoundary(message, toolResults) {
    return this._extensionRunner.emit({ type: "turn_end", turnIndex: this._turnIndex, message, toolResults });
  }
  refreshTools(schemas, bindings = {}, readOnlyTools = []) {
    const key = JSON.stringify([schemas, bindings, readOnlyTools, [...this.admittedReads]]);
    if (this._extensionRunner.loadoutKey === key) return;
    this.schemas = schemas;
    this.allowed = new Set(schemas.map((item) => item.function.name));
    this._extensionRunner.extensions = this._extensionRunner.extensions.filter(
      (ext) => !this.loadedDomains.includes(ext),
    );
    this.loadedDomains = [];
    const parallelReads = new Set(readOnlyTools);
    const groups = new Map();
    for (const schema of schemas) {
      const id = Object.hasOwn(bindings ?? {}, schema.function.name) ? bindings[schema.function.name] : "momo";
      if (typeof id !== "string" || !id) throw new Error("Invalid tool extension binding");
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(schema);
    }
    for (const name of this.admittedReads) {
      const offer = this.readOffers.get(name);
      if (!groups.has(offer.id)) groups.set(offer.id, []);
      groups.get(offer.id).push(offer.schema);
      this.allowed.add(name);
    }
    for (const [id, items] of groups) {
      const names = new Set(items.map((item) => item.function.name));
      const check = (name) => {
        this.store.assertCurrent();
        if (this.signal.aborted || !names.has(name) || !this.allowed.has(name))
          throw new Error("Tool no longer authorized");
      };
      if (!this.domainState.has(id)) this.domainState.set(id, new Map());
      const host = {
        runState: this.domainState.get(id),
        schemas: items,
        isReadOnly: (name) => parallelReads.has(name),
        check,
        invoke: async (callId, name, args, signal) => {
          check(name);
          if (signal?.aborted) throw new Error("Tool cancelled");
          const message = await this.rpc("tool", {
            call: { id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } },
            ...(modelProjection(id) && { projection: id }),
          });
          if (message?.role !== "tool" || message.tool_call_id !== callId || typeof message.content !== "string")
            throw new Error("Invalid domain tool response");
          this.usedObservation ||= oneUseObservation(name, message.content);
          if (id === "momo.qq") this.resultContexts.set(callId, qqPageContext(name, message.content, args));
          return { content: [{ type: "text", text: message.content }], details: {} };
        },
        readResult: async (name, entryId, offset, limit, signal) => {
          check(name);
          if (!this.admittedReads.has(name) || signal?.aborted) throw new Error("Result read not admitted");
          const permit = await this.rpc("authorize_session_read", { name });
          if (permit?.allowed !== true) throw new Error("Result read no longer authorized");
          check(name);
          return this.manager.readResult(entryId, offset, limit);
        },
      };
      this._extensionRunner.attach(id, factoryFor(id, this.readOffers)(host));
      this.loadedDomains.push(this._extensionRunner.extensions.at(-1));
    }
    this._extensionRunner.loadoutKey = key;
  }
  async consume(event) {
    if (this.stopped) return;
    await this._emitExtensionEvent(event);
    if (event.type === "message_end" && event.message.role === "toolResult") {
      const nested = this._nestedToolCalls?.takeRecord(event.message.toolCallId);
      if (nested) Object.assign(event.message, nested);
    }
    if (event.type === "message_end") {
      const msg = event.message;
      if (msg.role === "assistant") this.last = msg;
      let journal = this.instantMessage ? imJournalMessage(msg, this.allowed) : msg;
      if (msg.role === "toolResult") {
        const context = this.resultContexts.get(msg.toolCallId);
        if (context?.tool === msg.toolName) {
          journal = {...journal, momoResultContext:context, ...(context.quoted && {momoRunLocal:true})};
        }
        if (msg.toolName === "history_read" && this.params.source === "qq") {
          try {
            if (hasForwardReference(JSON.parse(msg.content[0].text))) journal = {...journal, momoRunLocal:true};
          } catch { /* An unsuccessful history lookup has no structured handles. */ }
        }
        this.resultContexts.delete(msg.toolCallId);
      }
      if (msg.role === "assistant" && journal.content.some(part => part.type === "toolCall")) {
        journal = {...journal, content:journal.content.map(part =>
          part.type === "toolCall" && isForwardRead(part.name, part.arguments)
            ? {...part, momoRunLocal:true} : part)};
      }
      // The built-in dialogue hooks never query partial prompt history.
      // Publish all initial entries atomically before the first model call.
      if (this.dialogueOnly && !this.round) {
        this.promptMessages.push(journal);
        // Historical assistant rows go through Pi hooks and storage once.
        // They are not new model outputs or foreground usage observations.
        if (this.dialogueWire) return;
      } else this.manager.appendMessage(journal);
      // The IM privacy boundary also applies to legacy clients and custom
      // hooks. Only the original model turn may see pending tool narration.
      if (this.instantMessage && (!this.round || msg.role !== "assistant")) return;
      if (this.dialogueOnly && msg.role !== "assistant") return;
      const summary = this.dialogueWire || this.instantMessage
        ? dialogueSummary(journal, this.instantMessage) : durable(msg);
      if (this.output) {
        const tail = this.output.finishText();
        if (tail && (!this.prepared?.callbackModel || this.prepared?.streamLocalOutput)) {
          this.emit({ type:"message_update", assistantMessageEvent:{type:"text_delta", delta:tail, contentIndex:0} });
        }
        if (this.output.filtered) summary.filtered = true;
      }
      this.emit({ type: "message_end", message: summary });
    } else if (event.type === "message_update") {
      if (this.instantMessage || (this.dialogueWire && this.prepared?.callbackModel && !this.prepared?.streamLocalOutput))
        return;
      const { type, contentIndex } = event.assistantMessageEvent;
      if (type === "text_delta") {
        const raw = event.assistantMessageEvent.delta;
        const delta = this.output?.delta(raw) ?? raw;
        if (delta) this.emit({ type: event.type, assistantMessageEvent: { type, delta, contentIndex } });
      }
    } else if (this.dialogueOnly || this.instantMessage) {
      // Pi extensions have already seen the full event. The Python broker
      // consumes assistant events, compaction metrics and callbacks only.
      return;
    } else if (event.type === "agent_end" || event.type === "turn_end" || event.type === "message_start") {
      this.emit({ type: event.type, ...(event.message && { role: event.message.role }) });
    } else this.emit(event);
  }
  async run() {
    const abort = () => this.agent.abort();
    this.signal.addEventListener("abort", abort, { once: true });
    try {
      if (this.signal.aborted) throw new Error("Run aborted");
      if (this.manager.getLeafId())
        throw new Error("Run already has journal entries; unresolved tools are never replayed");
      const initial = this.params.messages.map((row) => fromWire(row, this.agent.state.model));
      const input = this.params.runLocalInput === true && initial.findLast(row => row.role === "user");
      if (input) input.momoRunLocal = true;
      await this._extensionRunner.emit({ type: "session_start", reason: "startup" });
      if (this._extensionRunner.hasHandlers("before_agent_start")) {
        const systems = initial
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n\n");
        const user = initial.findLast((m) => m.role === "user");
        const before = await this._extensionRunner.beforeStart(user?.content ?? "", systems);
        if (before.systemPrompt !== undefined) {
          for (let i = initial.length - 1; i >= 0; i--) if (initial[i].role === "system") initial.splice(i, 1);
          initial.unshift({ role: "system", content: before.systemPrompt, timestamp: Date.now() });
        }
        initial.unshift(...before.messages);
      }
      await this.agent.prompt(initial);
      await this._extensionRunner.emit({ type: "agent_settled", aborted: this.signal.aborted });
      return this.stopped ? "stop" : (this.last?.stopReason ?? "stop");
    } finally {
      try {
        await this._extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        this.signal.removeEventListener("abort", abort);
        this.realtime.close();
        this.compact.close();
        this.manager.close();
      }
    }
  }
}
