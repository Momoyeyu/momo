import { address } from "../../contracts/commands.ts";
let sequence = 1_000_000_000;

/** Drives only the public desktop API in an isolated native WebView. */
export async function request(page, route, init = {}) {
  const target =
    typeof route === "string" ? address(init.method ?? "GET", route) : route;
  const encoded = new Response(init.body, { headers: init.headers });
  const packet = {
    type: "request",
    id: ++sequence,
    ...target,
    contentType:
      init.body instanceof FormData
        ? encoded.headers.get("content-type")
        : "application/json",
    ifMatch: encoded.headers.get("if-match") ?? undefined,
  };
  const bytes =
    init.body == null
      ? null
      : Buffer.from(await encoded.arrayBuffer()).toString("base64");
  const value = await page.execute(
    async ({ packet, bytes }) => {
      const bridge = window.momoDesktop;
      await bridge.getRuntime();
      const body = bytes == null ? undefined : Uint8Array.fromBase64(bytes);
      const parts = [];
      let start,
        cursor = 0;
      const id = packet.id;
      return new Promise((resolve, reject) => {
        // The mod host allows 240s to prepare a fresh QQ runtime and 45s
        // for rollback. Keep the normal 30s cap for all other commands.
        const timeout = packet.command === "mods.configure" ? 300_000 : 30_000;
        const timer = setTimeout(() => {
          off();
          bridge.postRuntime({ type: "cancel", id });
          reject(Error("Timed out testing " + packet.command));
        }, timeout);
        const off = bridge.onRuntimeReply((reply) => {
          if (reply.type !== "disconnected" && reply.id !== id) return;
          if (reply.type === "upload") {
            const chunk = body.slice(cursor, cursor + 262144);
            cursor += chunk.length;
            bridge.postRuntime({
              type: "body",
              id,
              body: chunk,
              end: cursor === body.length,
            });
            return;
          }
          if (reply.type === "response") {
            if (reply.status)
              start = { status: reply.status, headers: reply.headers };
            if (reply.body?.length) parts.push(reply.body);
            if (!reply.end) {
              bridge.postRuntime({ type: "pull", id });
              return;
            }
          }
          clearTimeout(timer);
          off();
          if (reply.type !== "response")
            reject(Error("Operation rejected: " + packet.command));
          else {
            const merged = new Uint8Array(
              parts.reduce((size, part) => size + part.length, 0),
            );
            let offset = 0;
            for (const part of parts) {
              merged.set(part, offset);
              offset += part.length;
            }
            resolve({ ...start, base64: merged.toBase64() });
          }
        });
        if (body && body.length > 262144)
          bridge.postRuntime({ ...packet, upload: true });
        else bridge.postRuntime({ ...packet, body });
      });
    },
    { packet, bytes },
  );
  const body = Buffer.from(value.base64, "base64");
  return new Response(body.length ? body : null, {
    status: value.status,
    headers: value.headers,
  });
}

export async function observeReplies(page) {
  await page.execute(() => {
    const pending = new Map();
    const visits = (window.nativeVisits = []);
    const replies = (window.nativeReplies = []);
    window.momoDesktop.onRuntimeReply((frame) => {
      if (frame.type !== "response") return;
      if (frame.status)
        pending.set(frame.id, {
          status: frame.status,
          body: "",
          decoder: new TextDecoder(),
        });
      const current = pending.get(frame.id);
      if (!current) return;
      current.body += current.decoder.decode(frame.body, {
        stream: !frame.end,
      });
      if (!frame.end) return;
      pending.delete(frame.id);
      if (current.status !== 200) return;
      if (current.body.includes("桌面测试回复")) replies.push(current.body);
      try {
        const value = JSON.parse(current.body);
        if (
          typeof value?.observation === "boolean" &&
          typeof value?.mode === "string"
        )
          visits.push(value);
      } catch {
        /* Stream responses need no parsing here. */
      }
    });
  });
}
