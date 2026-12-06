import { createInterface } from 'node:readline';
import { PluginHost } from './core/host.mjs';
import { HostError, parseFrame, reject, reply } from './core/host-protocol.mjs';
import { nativeErrorCode } from './core/native-control.mjs';


const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const host = new PluginHost({ emit: write });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  input.close();
  await host.close();
  process.exitCode = 0;
}
input.on('line', line => {
  if (closing) return;
  let message;
  try {
    message = parseFrame(line);
  } catch (error) {
    write(reject(null, error.code, error.message));
    return;
  }
  void host.request(message).then(result => {
    write(reply(message.id, result));
    if (message.method === 'shutdown') void shutdown();
  }, error => {
    const id = message?.id ?? null;
    const method = typeof message?.method === 'string' ? message.method : '';
    const minecraft = method.startsWith('minecraft.') ? host.minecraftModule : undefined;
    const validation = minecraft?.minecraftErrorValidation(error);
    if (error instanceof HostError) {
      write(reject(id, error.code, error.message, validation));
    } else if (method.startsWith('native.')) {
      write(reject(id, nativeErrorCode(error), 'Host request failed'));
    } else if (method.startsWith('minecraft.')) {
      write(reject(id, minecraft?.minecraftErrorCode(error) ?? 'MINECRAFT_UNKNOWN',
        'Host request failed', validation));
    } else {
      write(reject(id, 'INTERNAL', 'Host request failed'));
    }
  });
});
input.on('close', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.stdout.on('error', () => { void shutdown(); });
// Never print exception objects: they may contain a transport URL, headers, or user content.
process.on('uncaughtException', () => { process.stderr.write('Plugin host stopped after an internal failure\n'); void shutdown(); });
process.on('unhandledRejection', () => { process.stderr.write('Plugin host stopped after an internal failure\n'); void shutdown(); });
