import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { completionsFetch } from "../src/completions-fetch.ts";

async function open(t, handler, idleMs) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = completionsFetch(false, undefined, undefined, idleMs);
  return request(`http://127.0.0.1:${server.address().port}/`, {});
}

test("a responding chat stream can outlive its idle timeout", { timeout: 5000 }, async t => {
  const result = await open(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const block = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
    res.write(block);
    let count = 0;
    const timer = setInterval(() => {
      if (++count === 8) res.end("data: [DONE]\n\n");
      else res.write(block);
    }, 25);
    res.on("close", () => clearInterval(timer));
  }, 130);
  assert.match(await result.text(), /\[DONE\]/);
});

test("a stream that stalls after its first event expires", { timeout: 2500 }, async t => {
  const result = await open(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
  }, 120);
  await assert.rejects(result.text(), error => error.name === "TimeoutError");
});
