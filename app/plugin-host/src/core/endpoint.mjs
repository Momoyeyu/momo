import { PluginHost } from './host.mjs';
import { HostError, reject, reply } from './host-protocol.mjs';
import { nativeErrorCode } from './native-control.mjs';

/** Each live installation or transient MCP probe has independent tokens, epochs and pending actions. */
export function createHostEndpoint(send) {
  const host = new PluginHost({ emit: send });
  async function receive(message) {
    let result;
    try {
      result = await host.request(message);
    } catch (error) {
      const id = message?.id ?? null;
      const method = typeof message?.method === 'string' ? message.method : '';
      const minecraft = method.startsWith('minecraft.') ? host.minecraftModule : undefined;
      if (error instanceof HostError) {
        send(reject(id, error.code, error.message, minecraft?.minecraftErrorValidation(error)));
      } else if (method.startsWith('native.')) {
        send(reject(id, nativeErrorCode(error), 'Host request failed'));
      } else if (method.startsWith('minecraft.')) {
        send(reject(id, minecraft?.minecraftErrorCode(error) ?? 'MINECRAFT_UNKNOWN',
          'Host request failed', minecraft?.minecraftErrorValidation(error)));
      } else {
        send(reject(id, 'INTERNAL', 'Host request failed'));
      }
      return false;
    }
    send(reply(message.id, result));
    return true;
  }
  return { receive, close: () => host.close() };
}
