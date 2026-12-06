// pi-ai consumes streams. Several existing settings/maintenance providers only
// implement complete JSON responses. Adapt that single response inside fetch,
// without registering tools, starting an Agent, persisting entries, or retrying.
import { providerStream } from "./provider.ts";

export async function completeOnce({ config, payload, timeoutMs, returnReasoning = false }, signal) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("llm timeout");
  const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
  const operationSignal = AbortSignal.any([signal, deadline]);
  let received;
  const adapter = {
    completePayload: payload,
    badResponse: false,
    receiveJson: (data) => {
      received = data;
    },
  };
  const response = await providerStream(
    { ...config, thinking: payload.thinking?.type === "enabled" },
    payload.messages,
    payload.tools ?? [],
    operationSignal,
    adapter,
  ).result();
  if (deadline.aborted) throw new Error("llm timeout");
  if (operationSignal.aborted) throw new Error("cancelled");
  if (adapter.badResponse) throw new Error("bad llm response");
  if (response.stopReason === "error" || response.stopReason === "aborted")
    throw new Error(response.errorMessage || "llm unreachable");
  if (!received) throw new Error("bad llm response");
  const { reasoning_content: thinking, ...message } = received.choices[0].message;
  const result = { message, usage: received.usage ?? {} };
  if (returnReasoning && typeof thinking === "string") result.reasoning = { reasoning_content: thinking };
  return result;
}
