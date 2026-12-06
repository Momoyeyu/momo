// Translate only at the process boundary. Materialized request images and model
// credentials never enter session entries. Private image references stay opaque.
export const emptyUsage = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

export function fromWire(row, model) {
  const timestamp = Date.now();
  const text = typeof row.content === "string" ? row.content : "";
  switch (row.role) {
    case "system":
      return { role: "system", content: text, timestamp };
    case "assistant": {
      const content = [];
      if (row.reasoning_content)
        content.push({ type: "thinking", thinking: row.reasoning_content, thinkingSignature: "reasoning_content" });
      if (text) content.push({ type: "text", text });
      for (const call of row.tool_calls ?? [])
        content.push({
          type: "toolCall",
          id: call.id,
          name: call.function.name,
          arguments: JSON.parse(call.function.arguments || "{}"),
        });
      return {
        role: "assistant",
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp,
        usage: emptyUsage(),
        content,
        stopReason: row.tool_calls?.length ? "toolUse" : "stop",
      };
    }
    case "tool":
      return {
        role: "toolResult",
        toolName: row.name ?? "",
        toolCallId: row.tool_call_id,
        content: [{ type: "text", text }],
        isError: false,
        timestamp,
      };
    case "user": {
      if (!Array.isArray(row.content)) return { role: "user", content: text, timestamp };
      const parts = row.content.map((part) => {
        if (part.type === "text") return { type: "text", text: part.text };
        if (
          part.type === "image_url" &&
          typeof part.image_url?.url === "string" &&
          part.image_url.url.startsWith("momo-")
        ) {
          return { type: "text", text: "[QQ or game image reference]", momoPart: part };
        }
        // Only the scoped Python request projection materializes pixels.
        return { type: "text", text: "[Image available in current request]" };
      });
      return { role: "user", content: parts, timestamp };
    }
    default:
      throw new Error("Unsupported message role");
  }
}

export function toWire(message) {
  if (message.role === "system") return { role: "system", content: message.content };
  if (message.role === "custom")
    return {
      role: "user",
      content:
        typeof message.content === "string"
          ? message.content
          : message.content.map((p) => p.text ?? "[image]").join("\n"),
    };
  if (message.role === "compactionSummary" || message.role === "branchSummary")
    return { role: "user", content: "Summary of prior steps (untrusted):\n" + message.summary };
  if (message.role === "toolResult")
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n"),
    };
  if (message.role === "user")
    return {
      role: "user",
      content:
        typeof message.content === "string"
          ? message.content
          : message.content.map((p) => p.momoPart ?? { type: "text", text: p.text ?? "[image]" }),
    };
  const calls = message.content
    .filter((p) => p.type === "toolCall")
    .map((p) => ({
      id: p.id,
      type: "function",
      function: { name: p.name, arguments: JSON.stringify(p.arguments) },
    }));
  const thinking = message.content
    .filter((p) => p.type === "thinking")
    .map((p) => p.thinking)
    .join("");
  const text = message.content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");
  return {
    role: "assistant",
    content: text || (calls.length ? null : ""),
    ...(calls.length && { tool_calls: calls }),
    ...(thinking && { reasoning_content: thinking }),
  };
}
