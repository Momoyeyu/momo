// Pi owns dispatch. Broken providers sometimes send their private tool syntax
// in the text channel. Drop that suffix before it enters the session tree.
// Never decode an argument, ID, executable operation or instruction from it.

// Parse at most one partial control marker across provider chunks. Both the
// streaming presenter and Pi's finalized entry use exactly this grammar.
const toolTags = ["tool_call","tool_calls","tool_response"];
const plainTags = ["tool_code",...toolTags,"function","invoke","parameter","image",
  "system-note","system_note","system-reminder"];
const channels = [...toolTags,"dsml","image_start","image_pad","image_end",
  "vision_start","vision_pad","vision_end"];
const localTools = new Set(["minecraft_action", "screen_observe", "computer_observe",
  "computer_action", "computer_request", "computer_targets", "computer_release"]);
const quoted = "`";
const cap = 24;

// Only the live host receipt can identify a one-use frame. User photos,
// quoted JSON and replayed history must not disable ordinary text repair.
export function oneUseObservation(name: string, content: string): boolean {
  if (!localTools.has(name)) return false;
  try {
    return JSON.parse(content)?.pixelsFollow === true;
  } catch {
    return false;
  }
}

function control(value: string, calls: readonly string[]): "prefix" | "marker" | "text" {
  // Providers can omit the opening tag. Recognize only a known name followed
  // by the opening brace. Never parse the supplied arguments or infer a call.
  if (value[0] === "c") {
    for (const marker of calls) {
      if (marker === value) return "marker";
      if (marker.startsWith(value)) return "prefix";
    }
    return "text";
  }
  let name = value.slice(1).toLowerCase().replaceAll("｜","|");
  if (name.startsWith("/")) name = name.slice(1);
  const channel = name.startsWith("|");
  if (channel) name = name.replace(/^\|+/, "");
  const labels = channel ? channels : plainTags;
  for (const tag of labels) {
    // A mismatched pair such as <tool_call|> or <|tool_response> still
    // identifies private protocol text, including when split across deltas.
    if (toolTags.includes(tag) && name.startsWith(tag) &&
        (name[tag.length] === "|" || name[tag.length] === ">")) return "marker";
    if (name.startsWith(tag) && name.length > tag.length &&
        (channel ? name[tag.length] === "|" : /[\s=>/]/.test(name[tag.length]))) return "marker";
    if (tag.startsWith(name)) return value.length < cap ? "prefix" : "marker";
  }
  return "text";
}

class PublicText {
  constructor(readonly calls: readonly string[]) {}
  private part = "";
  private word = false;
  private code = 0;
  private ticks = 0;
  private escaped = false;
  blocked = false;

  push(delta: string) {
    if (this.blocked) return "";
    let ready = "";
    for (const ch of delta) {
      const callStart = ch === "c" && !this.word;
      this.word = /[A-Za-z0-9_]/.test(ch);
      if (this.part) {
        const next = this.part + ch;
        const kind = control(next, this.calls);
        if (kind === "prefix") {
          this.part = next;
          continue;
        }
        if (kind === "marker") {
          this.part = "";
          this.blocked = true;
          break;
        }
        ready += this.part;
        this.part = "";
      }
      // Explicit code spans let momo transcribe literal markup. No control
      // marker in a code span, valid or otherwise, is executable.
      if (ch === quoted && !this.escaped) {
        this.ticks++;
        ready += ch;
        continue;
      }
      if (this.ticks) {
        if (!this.code) this.code = this.ticks;
        else if (this.ticks === this.code) this.code = 0;
        this.ticks = 0;
      }
      if ((ch === "<" || callStart) && !this.code && !this.escaped) this.part = ch;
      else ready += ch;
      this.escaped = !this.escaped && ch === "\\";
    }
    return ready;
  }

  finish() {
    const tail = this.part;
    this.part = "";
    if (tail.startsWith("<") && tail.length > 2) this.blocked = true;
    return this.blocked ? "" : tail;
  }
}

function callMarkers(names: ReadonlySet<string>) {
  return [...new Set([...localTools, ...names])].map(name => "call:" + name + "{");
}

// An IM waits for the whole reply. Use the same grammar as local streaming
// without enabling desktop hooks, retries or game decisions.
export function withoutToolMarkup(text: string, names: ReadonlySet<string>) {
  if (!text.includes("<") && !text.includes("call:")) return text;
  const check = new PublicText(callMarkers(names));
  return check.push(text) + check.finish();
}

function safeRead(call) {
  // Only a fresh facts read can support another request without replaying
  // pixels or side effects. No retry after submit, error or unknown outcome.
  if (call.name !== "minecraft_action" || call.arguments?.action !== "observe") return false;
  const view = call.arguments.query;
  return typeof view === "string" && /^(?:vitals|state|entities|terrain|inventory|slot:[0-9]{1,3}|station|chat)$/.test(view);
}

export class LocalOutput {
  private stream?: PublicText;
  private game = false;
  private read = false;
  private readOnly = true;
  private used = false;
  private quarantined = false;
  private correction = false;

  constructor(private readonly owner: boolean) {}

  // Start only after the first preflight. Older dialogue rows and quoted
  // inputs are never treated as new provider output.
  prepared(names: Set<string>, guard: boolean) {
    if (guard || this.stream || [...names].some(name => localTools.has(name))) {
      this.stream = new PublicText(callMarkers(names));
    }
    this.game = names.has("minecraft_action");
    this.correction = false;
    this.quarantined = false;
  }

  delta(text: string) {
    return this.stream ? this.stream.push(text) : text;
  }

  finishText() {
    return this.stream?.finish() ?? "";
  }

  get filtered() {
    return this.quarantined;
  }

  attach = (pi) => {
    pi.on("message_end", ({message}) => {
      if (!this.stream) return;
      if (message.role === "toolResult") {
        if (message.isError) this.read = false;
        return;
      }
      if (message.role !== "assistant") return;
      const calls = message.content.filter(p => p.type === "toolCall");
      if (calls.length) {
        this.read = calls.every(safeRead);
        if (!this.read) this.readOnly = false;
      }
      const text = message.content.filter(p => p.type === "text").map(p => p.text).join("");
      const check = new PublicText(this.stream.calls);
      const publicText = check.push(text) + check.finish();
      if (!check.blocked) return;
      this.quarantined = !calls.length && !publicText.trim();
      const content = message.content.filter(p => p.type !== "text");
      if (publicText.trim()) content.unshift({ type:"text", text:publicText });
      return { message:{ ...message, content } };
    });
  };

  finish(message, allowed: boolean) {
    if (!this.quarantined || message.stopReason !== "stop") return;
    if (!allowed || !this.owner || !this.game || !this.readOnly || !this.read || this.used)
      return { action:"end" as const };
    this.used = this.correction = true;
    return { action:"continue" as const };
  }

  project(rows) {
    if (!this.correction) return;
    // A repair is a single new decision, never a replay. Project only a
    // constant protocol reminder, charged by the normal host budget.
    const last = rows.at(-1);
    if (last?.role === "assistant" && !last.content && !last.tool_calls) rows.pop();
    rows.push({
      role: "system",
      content: "Your previous output was invalid. No action was executed. Use the existing observation. " +
        "Only if the user requested an available action, use native tool calling with minecraft_action, " +
        "action=submit, a fresh taskId, skill and args. Otherwise answer directly. Never print tool markup or arguments.",
    });
  }
}
