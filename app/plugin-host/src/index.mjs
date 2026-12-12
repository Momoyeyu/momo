import { createInterface } from 'node:readline';
import { createHostEndpoint } from './core/endpoint.mjs';
import { parseFrame, reject } from './core/host-protocol.mjs';
import { bindPluginPort } from './core/utility.mjs';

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

function utilityHost(parent) {
  let closePort;
  parent.on('message', ({ data, ports }) => {
    if (data?.type === 'stop') {
      void shutdown();
    } else if (data?.type === 'bind' && !closePort && !closing && ports.length === 1) {
      closePort = bindPluginPort(ports[0]);
    }
  });
  return () => closePort?.();
}

const parent = process.type === 'utility' && process.parentPort;
const close = parent ? utilityHost(parent) : stdioHost();
let closing = false;
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  await close();
  if (parent) process.exit(code);
  process.exitCode = code;
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
// Diagnostics must never include provider URLs, headers, private paths or user data.
process.on('uncaughtException', () => { void shutdown(1); });
process.on('unhandledRejection', () => { void shutdown(1); });
