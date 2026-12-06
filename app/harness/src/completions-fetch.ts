// Some OpenAI-compatible services terminate completed text with the explicit SSE
// sentinel alone. Never infer success at EOF, after a tool delta, or on errors.
const MAX_RESPONSE = 48 * 1024 * 1024;
const MAX_EVENT = 16 * 1024 * 1024;

function compatibleSse(body) {
  let received = 0,
    scanFrom = 0;
  let pending = "",
    sawText = false,
    sawTool = false,
    finished = false;
  const encoder = new TextEncoder(),
    decoder = new TextDecoder();
  const transform = new TransformStream({
    transform(bytes, controller) {
      received += bytes.byteLength;
      if (received > MAX_RESPONSE) throw new Error("Model response exceeds size limit");
      pending += decoder.decode(bytes, { stream: true });
      let match;
      const delimiter = /\r?\n\r?\n/g;
      delimiter.lastIndex = scanFrom;
      while ((match = delimiter.exec(pending))) {
        if (match.index > MAX_EVENT) throw new Error("Model event exceeds size limit");
        const block = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        delimiter.lastIndex = 0;
        const payload = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (payload === "[DONE]" && sawText && !sawTool && !finished) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'),
          );
          finished = true;
        } else if (payload && payload !== "[DONE]") {
          try {
            const row = JSON.parse(payload);
            if (row.error) finished = true;
            for (const c of row.choices ?? []) {
              sawText ||= typeof c.delta?.content === "string" && c.delta.content.length > 0;
              sawTool ||= !!(c.delta?.tool_calls || c.delta?.function_call);
              finished ||= !!c.finish_reason;
            }
          } catch {
            finished = true;
          }
        }
        controller.enqueue(encoder.encode(block + "\n\n"));
      }
      scanFrom = Math.max(0, pending.length - 3);
      if (pending.length > MAX_EVENT) throw new Error("Model event exceeds size limit");
    },
    flush(controller) {
      const tail = pending + decoder.decode();
      if (tail) controller.enqueue(encoder.encode(tail));
    },
  });
  return body.pipeThrough(transform);
}

async function asPiStream(response, receiveJson) {
  const decoder = new TextDecoder(),
    parts = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("MOMO_BAD_COMPLETION");
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE) {
        await reader.cancel();
        throw new Error("MOMO_BAD_COMPLETION");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  let data;
  try {
    data = JSON.parse(parts.join("") + decoder.decode());
  } catch {
    throw new Error("MOMO_BAD_COMPLETION");
  }
  const choice = data?.choices?.[0],
    message = choice?.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("MOMO_BAD_COMPLETION");
  const calls = message.tool_calls;
  if (
    calls !== undefined &&
    (!Array.isArray(calls) ||
      calls.some(
        (c) => !c || !c.function || typeof c.function.name !== "string" || typeof c.function.arguments !== "string",
      ))
  )
    throw new Error("MOMO_BAD_COMPLETION");
  receiveJson(data);
  const delta = { ...message, ...(calls && { tool_calls: calls.map((c, index) => ({ ...c, index })) }) };
  const chunk = {
    choices: [{ index: 0, delta, finish_reason: choice.finish_reason ?? (calls?.length ? "tool_calls" : "stop") }],
    usage: data.usage,
    model: data.model,
    id: data.id,
  };
  return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

export function completionsFetch(keyProvided, signal, completion = undefined, idleMs = 60000) {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    if (!keyProvided) headers.delete("authorization");
    const idle = new AbortController();
    // Apply the transport timeout while waiting for headers or a chunk. A
    // healthy reasoning stream may run for several minutes. Non-stream calls
    // additionally receive their caller's absolute deadline in signal.
    const read = async operation => {
      const timer = setTimeout(() => idle.abort(new DOMException("Model read timed out", "TimeoutError")), idleMs);
      try {
        return await operation();
      } catch (error) {
        if (idle.signal.aborted) throw idle.signal.reason;
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const signals = [signal, init?.signal, idle.signal].filter(Boolean);
    const request = completion ? { ...init, body: JSON.stringify(completion.completePayload) } : init;
    let response = await read(() => fetch(url, { ...request, headers, signal: AbortSignal.any(signals), redirect: "error" }));
    if (!response.ok) {
      await response.body?.cancel();
      return new Response(JSON.stringify({ error: { message: "Model HTTP " + response.status } }), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (response.body) {
      const reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(controller) {
          const { done, value } = await read(() => reader.read());
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel(reason) { return reader.cancel(reason); },
      });
      response = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    if (completion) {
      try {
        return await asPiStream(response, completion.receiveJson);
      } catch (error) {
        completion.badResponse = !signal?.aborted;
        throw error;
      }
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
    return new Response(compatibleSse(response.body), { status: response.status, headers: response.headers });
  };
}
