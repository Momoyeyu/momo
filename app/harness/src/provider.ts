import { stream } from "../vendor/pi/packages/ai/src/api/openai-completions.ts";
import { AssistantMessageEventStream } from "./pi-ai.ts";
import { emptyUsage } from "./wire.ts";
import { ToolCallIds } from "./tool-call-ids.ts";
import { completionsFetch } from "./completions-fetch.ts";
import { isRealtime, RealtimeTurn } from "./realtime.ts";

export function modelFor(config) {
  return {
    id: config.model || "momo",
    name: config.model || "momo",
    provider: "momo",
    api: "openai-completions",
    baseUrl: (config.url ?? "").replace(/\/+$/, "") + "/v1",
    reasoning: !!config.thinking,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: config.maxTokens || 4096,
    contextWindow: config.contextWindow || 65536,
  };
}

export function providerStream(config, messages, tools, signal, completion = undefined, callIds?: ToolCallIds,
                               realtime?: RealtimeTurn) {
  const endpoint = new URL(config.url);
  if (!["https:", "http:"].includes(endpoint.protocol)) throw new Error("Unsupported model URL");
  const isDeepSeek = endpoint.hostname === "api.deepseek.com";
  if (config.thinking && !isDeepSeek) throw new Error("native thinking is not supported for this provider");
  const model = modelFor(config);
  const payloadMessages =
    isDeepSeek && config.thinking && tools.length
      ? messages.map((row) =>
          row.role === "assistant" ? { ...row, reasoning_content: row.reasoning_content || "" } : row,
        )
      : messages;
  const upstream = stream(
    model,
    { messages: [] },
    {
      fetch: isRealtime(endpoint)
        ? (realtime ?? new RealtimeTurn()).fetch(config, signal, completion, !realtime)
        : completionsFetch(Boolean(config.key), signal, completion),
      signal,
      apiKey: config.key || "unused-local-key",
      maxRetries: 0,
      cacheRetention: "none",
      identity: { attribution: null },
      headers: config.key ? {} : { Authorization: null },
      onProviderStreamEvent: callIds?.stream(),
      onPayload: () => ({
        model: model.id,
        stream: true,
        stream_options: { include_usage: true },
        messages: payloadMessages,
        max_tokens: model.maxTokens,
        ...(tools.length ? { tools, tool_choice: "auto" } : {}),
        ...(isDeepSeek ? { thinking: { type: config.thinking ? "enabled" : "disabled" } } : {}),
      }),
    },
  );
  // Upstream diagnostics can include provider response bodies. Preserve only
  // trusted status categories before any error reaches SQLite, Python or UI.
  function sanitized(message) {
    if (message.stopReason !== "error") return message;
    const raw = String(message.errorMessage ?? "");
    const status = raw.match(/Model HTTP (\d{3})\b/);
    const reason = status
      ? "http " + status[1]
      : /timeout|timed out/i.test(raw)
        ? "llm timeout"
        : raw.includes("MOMO_BAD_COMPLETION")
          ? "bad llm response"
          : /connection|fetch failed|unreachable/i.test(raw)
            ? "llm unreachable"
            : raw.includes("Stream ended without finish_reason")
              ? "Model stream ended without a completion marker"
              : "llm request failed";
    return { ...message, errorMessage: reason, rawStopReason: undefined };
  }
  return {
    result: async () => sanitized(await upstream.result()),
    async *[Symbol.asyncIterator]() {
      for await (const event of upstream)
        yield event.type === "error" ? { ...event, error: sanitized(event.error) } : event;
    },
  };
}

// A deterministic, credential-free stream adapter for contract tests. Production
// streams are always decoded by the pinned pi-ai provider.
export function callbackStream(model, rpc, params, callIds: ToolCallIds) {
  const events = new AssistantMessageEventStream();
  const message = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    usage: emptyUsage(),
    timestamp: Date.now(),
    stopReason: "pending",
  };
  events.push({ type: "start", partial: message });
  let text;
  const finishText = () => {
    if (!text) return;
    events.push({
      type: "text_end",
      contentIndex: message.content.indexOf(text),
      content: text.text,
      partial: message,
    });
    text = null;
  };
  void rpc("model", params, (chunk) => {
    if (chunk.type === "text") {
      if (!text) {
        text = { type: "text", text: "" };
        message.content.push(text);
        events.push({ type: "text_start", contentIndex: message.content.length - 1, partial: message });
      }
      text.text += chunk.delta;
      events.push({
        type: "text_delta",
        contentIndex: message.content.length - 1,
        delta: chunk.delta,
        partial: message,
      });
    } else if (chunk.type === "tool_calls") {
      finishText();
      for (const call of chunk.calls) {
        let args;
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          throw new Error("Invalid streamed tool arguments");
        }
        const part = { type: "toolCall", id: callIds.claim(call.id), name: call.function.name, arguments: args };
        message.content.push(part);
        const i = message.content.length - 1;
        events.push({ type: "toolcall_start", contentIndex: i, partial: message });
        events.push({ type: "toolcall_end", contentIndex: i, toolCall: part, partial: message });
      }
    }
  })
    .then((result) => {
      finishText();
      const usage = result?.usage ?? {};
      Object.assign(message.usage, {
        input: Math.max(0, (usage.prompt_tokens || 0) - (usage.prompt_cache_hit_tokens || 0)),
        output: usage.completion_tokens || 0,
        cacheRead: usage.prompt_cache_hit_tokens || 0,
        totalTokens: usage.total_tokens || 0,
      });
      if (result?.reasoning?.reasoning_content)
        message.content.unshift({
          type: "thinking",
          thinking: result.reasoning.reasoning_content,
          thinkingSignature: "reasoning_content",
        });
      message.stopReason =
        result?.stopReason ?? (message.content.some((p) => p.type === "toolCall") ? "toolUse" : "stop");
      events.push({ type: "done", reason: message.stopReason, message });
      events.end();
    })
    .catch((err) => {
      message.stopReason = "error";
      message.errorMessage = err.message;
      events.push({ type: "error", reason: "error", error: message });
      events.end();
    });
  return events;
}
