/** Electron bootstrap. Only main can transfer a new document port. */
import { randomUUID } from "node:crypto";
import { start } from "./runtime.ts";

const parent = process.parentPort;
let application: ReturnType<typeof start> | undefined;
const lifetime = new AbortController();

parent.on("message", async ({ data, ports }) => {
  try {
    if (data.type === "stop") {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      try {
        await (await application)?.close();
      } finally {
        process.exit(0);
      }
    } else if (data.type === "init" && !application && ports.length === 1) {
      application = start(data, ports[0], parent, lifetime.signal);
      await application;
      if (!lifetime.signal.aborted)
        parent.postMessage({ type: "ready", instanceId: randomUUID() });
    } else if (
      data.type === "connect" &&
      application &&
      !lifetime.signal.aborted &&
      ports.length === 1
    ) {
      (await application).connect(ports[0]);
    }
  } catch {
    parent.postMessage({ type: "failed" });
  }
});
