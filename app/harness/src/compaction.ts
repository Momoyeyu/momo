import { SqliteSessionManager } from "./session-manager.ts";
import { SqliteSessionStore, durableValue, type StoredEntry } from "./storage.ts";

type Message = Record<string, any>;
export interface CompactMetric {
  waitedMs: number;
  tokens: number;
  hard: boolean;
  rejected: boolean;
  offloaded: number;
  published: boolean;
}
interface Options {
  manager: SqliteSessionManager;
  store: SqliteSessionStore;
  windowTokens: number;
  reserveTokens: number;
  overheadTokens?: () => number;
  summarize: (messages: Message[], signal: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
  onMetric?: (metric: CompactMetric) => void;
  policyVersion?: () => string;
  maxWaitMs?: number;
  // The host can resize scoped pixels and use measured provider usage. Set only
  // when its final materialized request has an authoritative pre-dispatch guard.
  requestBudgetGuard?: boolean;
}
interface Frozen {
  ids: string[];
  firstKept: string;
  policy: string;
  branch: number;
  tokens: number;
  summary?: string;
}

// UTF-8 bytes are conservative for ordinary text. Images use a separate bound;
// base64 transport costs are unrelated to the number of visual tokens.
function cost(value: unknown): number {
  let images = 0;
  const data = JSON.stringify(value, (_key, part) => {
    if (part && typeof part === "object" && (part.type === "image" || part.type === "image_url")) {
      images += Math.max(1024, Number(part.vision_tokens) || 16384);
      return "[image]";
    }
    return part;
  });
  return Buffer.byteLength(data ?? "") + images;
}

// A cut must precede a fresh user/assistant step, with every earlier call paired.
function closedCut(entries: StoredEntry[]): number {
  const open = new Set<string>();
  let latest = -1;
  let completed = false;
  for (const [index, entry] of entries.entries()) {
    const message = entry.message;
    if (!message || entry.type !== "message") continue;
    if (!open.size && completed && (message.role === "assistant" || message.role === "user")) latest = index;
    if (message.role === "assistant") {
      if (open.size) return -1;
      for (const part of message.content ?? []) if (part.type === "toolCall") open.add(part.id);
      completed = !open.size;
    } else if (message.role === "toolResult") {
      if (!open.delete(message.toolCallId)) return -1;
      completed = !open.size;
    }
  }
  return latest;
}

export class ActiveCompaction {
  private readonly options: Options;
  private readonly abort = new AbortController();
  private job?: Promise<void>;
  private candidate?: Frozen;
  private previousAttempt = "";
  private detach?: () => void;

  constructor(options: Options) {
    this.options = options;
    if (options.signal) {
      const onAbort = () => this.close();
      if (options.signal.aborted) onAbort();
      else {
        options.signal.addEventListener("abort",onAbort,{once:true});
        this.detach = () => options.signal?.removeEventListener("abort",onAbort);
      }
    }
  }

  private start(entries: StoredEntry[], tokens: number) {
    if (this.job) return;
    const cut = closedCut(entries);
    if (cut <= 0) return;
    const prefix = entries.slice(0,cut);
    const {store,manager,summarize} = this.options;
    const policy = this.options.policyVersion?.() ?? "";
    const key = String(store.branchRevision) + ":" + policy + ":" + entries[cut].id + ":" + prefix[0].id;
    if (key === this.previousAttempt) return;
    this.previousAttempt = key;
    const frozen: Frozen = {ids:prefix.map(entry=>entry.id),firstKept:entries[cut].id,branch:store.branchRevision,policy,tokens};
    const sourceIds = new Set(frozen.ids);
    // Apply context edits before preparing the request so offloaded output isn't
    // expanded again just to generate a summary.
    const messages = manager.buildSessionProjection().entries
      .filter(({sourceEntry}:any)=>sourceIds.has(sourceEntry.id)).flatMap(({messages}:any)=>messages);
    // System instructions and raw pixels are already owned by the current run; only
    // the completed steps being folded are supplied as untrusted summary evidence.
    const evidence = durableValue(messages.filter(message=>message.role !== "system"));
    this.job = Promise.resolve().then(async () => {
      if (this.abort.signal.aborted) return;
      const summary = await summarize(evidence,this.abort.signal);
      if (this.abort.signal.aborted || typeof summary !== "string" || !summary.trim() || cost(summary) >= cost(evidence)) return;
      manager.store.assertCurrent();
      this.candidate = {...frozen,summary};
    }).catch(() => { /* Continue the intact projection; a later boundary can retry. */ })
      .finally(() => { this.job = undefined; });
  }

  private publish(entries: StoredEntry[]) {
    const candidate = this.candidate;
    this.candidate = undefined;
    if (!candidate?.summary || candidate.policy !== (this.options.policyVersion?.() ?? "") || candidate.branch !== this.options.store.branchRevision ||
        entries[candidate.ids.length]?.id !== candidate.firstKept ||
        !candidate.ids.every((id, index) => entries[index]?.id === id)) return false;
    this.options.manager.appendCompaction(candidate.summary,candidate.firstKept,candidate.tokens,
      {version:1, sourceStart:candidate.ids[0], sourceEnd:candidate.ids.at(-1)},true);
    return true;
  }

  async prepare(): Promise<{messages?: Message[]}> {
    const {manager,store,windowTokens,reserveTokens,onMetric} = this.options;
    if (this.abort.signal.aborted) throw new Error("Context preparation cancelled");
    store.assertCurrent();
    const hard = Math.floor(windowTokens*.92) - reserveTokens;
    const soft = Math.max(1, hard-Math.ceil(windowTokens*.22));
    const metric: CompactMetric = {waitedMs:0,tokens:0,hard:false,rejected:false,offloaded:0,published:false};
    const measure = () => cost(manager.buildSessionContext().messages) + (this.options.overheadTokens?.() ?? 0);
    let entries = manager.buildContextEntries();
    try {
      metric.published = this.publish(entries);
      metric.tokens = measure();
      if (metric.tokens > hard) {
        metric.hard = true;
        // Shed the largest complete result first. Original bytes and exact tool IDs remain in SQLite.
        const projection = manager.buildContextEntries();
        const offloaded = new Set(projection.filter(e=>e.type === "context_edit").map(e=>e.targetId));
        const large = projection.filter(e => e.message?.role === "toolResult" && !offloaded.has(e.id))
          .map(e => ({id:e.id,size:cost(e.message.content)})).filter(e => e.size > 512).sort((a,b) => b.size-a.size);
        for (const row of large) {
          manager.offloadResult(row.id);
          metric.offloaded++;
          if ((metric.tokens = measure()) <= hard) break;
        }
      }
      entries = manager.buildContextEntries();
      if (metric.tokens > soft) this.start(entries,metric.tokens);
      const hostFitsMedia = this.options.requestBudgetGuard && manager.buildSessionContext().messages.some(
        (message:Message) => Array.isArray(message.content) && message.content.some(
          (part:any) => part.type === "image" || part.type === "image_url"));
      if (metric.tokens > hard && this.job && !hostFitsMedia) {
        const start = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel: (()=>void) | undefined;
        try {
          await Promise.race([this.job, new Promise<void>((_,reject) => {
            cancel = () => reject(new Error("Context preparation cancelled"));
            this.abort.signal.addEventListener("abort",cancel,{once:true});
            timer = setTimeout(() => reject(new Error("Context maintenance timed out")),this.options.maxWaitMs ?? 3000);
          })]);
        } finally {
          clearTimeout(timer);
          if (cancel) this.abort.signal.removeEventListener("abort",cancel);
          metric.waitedMs = performance.now()-start;
        }
        store.assertCurrent();
        metric.published = this.publish(manager.buildContextEntries()) || metric.published;
        metric.tokens = measure();
      }
      if (metric.tokens > hard && !this.options.requestBudgetGuard) throw new Error("Active turn exceeds model context budget");
      return metric.published || metric.offloaded ? {messages:manager.buildSessionContext().messages} : {};
    } catch (error) {
      metric.rejected = true;
      throw error;
    } finally {
      onMetric?.(metric);
    }
  }

  close() {
    this.detach?.();
    this.abort.abort();
    this.candidate = undefined;
  }
}
