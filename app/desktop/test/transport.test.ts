import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  address,
  resolveAddress,
  routes,
  webRequest,
} from "../../contracts/commands.ts";
import {
  CHUNK_SIZE,
  FrameDecoder,
  sendFrame,
} from "../../scripts/driver-framing.ts";

test("every published desktop operation round-trips against the HTTP adapter", () => {
  const { paths } = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../backend/openapi.json"),
      "utf8",
    ),
  );
  const normalize = (url: string) => url.replace(/[:*]\w+|\{[^}]+\}/g, "#");
  const operations = new Set(Object.values(routes).map(normalize));
  for (const [name, methods] of Object.entries(paths)) {
    for (const method of Object.keys(methods as object)) {
      const route = normalize(method.toUpperCase() + " " + name);
      // Phone changes have their own event port. Historical mutations return 410.
      if (
        route === "GET /api/phone/events" ||
        route === "POST /api/computer/ask" ||
        route === "POST /api/computer/react" ||
        (name.startsWith("/api/checkpoints") && method !== "get")
      )
        continue;
      assert.ok(operations.delete(route), route);
    }
  }
  assert.equal(operations.size, 0);
  for (const [command, route] of Object.entries(routes)) {
    const [method, spec] = route.split(" ");
    const pathname = spec
      .replace(/:\w+/g, "中文用户名")
      .replace("*path", "icons/a.png");
    const resolved = address(method, encodeURI(pathname) + "?cursor=45");
    assert.equal(resolved.command, command);
    assert.deepEqual(resolveAddress(resolved), {
      method,
      path: pathname,
      query: "cursor=45",
    });
  }
});

test("only the Web adapter encodes literal percent signs and Unicode assets", () => {
  const path = "/api/mods/music/assets/新年/100%25 完成.flac";
  const query = "track=%2Ffoo&language=zh";
  const url = encodeURI(path) + "?" + query;
  const target = address("GET", url);
  assert.deepEqual(resolveAddress(target), { method: "GET", path, query });
  assert.deepEqual(webRequest(target), { method: "GET", path: url });
});

test("incremental frames tolerate any prefix split, concatenation and binary data", () => {
  const output = new PassThrough();
  const binary = Uint8Array.from([0, 255, 128, 0]);
  const first = { type: "result", id: 42, label: "夜" };
  const second = { type: "closed", id: 43 };
  sendFrame(output, first, binary);
  sendFrame(output, second);
  const all = output.read();
  for (let i = 0; i <= all.length; i++) {
    const values: unknown[] = [];
    const decoder = new FrameDecoder((...parts) => values.push(parts));
    decoder.push(all.subarray(0, i));
    decoder.push(all.subarray(i));
    assert.deepEqual(values, [
      [first, binary],
      [second, new Uint8Array()],
    ]);
  }
  for (const length of [0, 64 * 1024 * 1024 + 1]) {
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(length);
    assert.throws(() => new FrameDecoder(() => assert.fail()).push(prefix));
  }
  assert.throws(() => sendFrame(output, {}, new Uint8Array(CHUNK_SIZE + 1)));
});
