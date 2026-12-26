import { createInterface } from 'node:readline';
import { createHostEndpoint } from './core/endpoint.mjs';
import { parseFrame, reject } from './core/host-protocol.mjs';

function stdioHost() {
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  const host = createHostEndpoint(send);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    let message;
    try {
      message = parseFrame(line);
    } catch (error) {
      send(reject(null, error.code, error.message));
      return;
    }
    void host.receive(message).then(accepted => {
      if (accepted && message.method === 'shutdown') void shutdown();
    });
  });
  input.once('close', () => { void shutdown(); });
  process.stdout.on('error', () => { void shutdown(); });
  return async () => {
    input.close();
    await host.close();
  };
}

const close = stdioHost();
let closing = false;
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  await close();
  process.exitCode = code;
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
// Diagnostics must never include provider URLs, headers, private paths or user data.
process.on('uncaughtException', () => { void shutdown(1); });
process.on('unhandledRejection', () => { void shutdown(1); });
