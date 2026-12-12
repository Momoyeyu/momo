import { createHostEndpoint } from './endpoint.mjs';

/** Main transfers this port to the application utility once. Independent
 * sessions let a short-lived MCP probe coexist with the installed plugins. */
export function bindPluginPort(port, createEndpoint = createHostEndpoint) {
  const channels = new Map();
  const retiring = new Set();
  let stopping;

  function retire(channel, host) {
    channels.delete(channel);
    const task = host.close();
    retiring.add(task);
    const forget = () => retiring.delete(task);
    task.then(forget, forget);
  }

  function close() {
    if (!stopping) {
      for (const [channel, host] of channels) retire(channel, host);
      // A close from Python may already be draining QQ or MCP subprocesses.
      // The utility must wait for those same tasks before exiting.
      stopping = Promise.allSettled(retiring);
      port.close();
    }
    return stopping;
  }

  port.on('message', ({ data }) => {
    if (stopping || data?.type !== 'worker' || data.worker !== 'plugin') return;
    const { channel, op, packet } = data;
    if (typeof channel !== 'string' || !/^[a-f0-9]{32}$/.test(channel)) return;
    const host = channels.get(channel);
    if (op === 'open' && !host) {
      const endpoint = createEndpoint(message => {
        if (channels.get(channel) === endpoint)
          port.postMessage({ type: 'worker', worker: 'plugin', channel, op: 'packet', packet: message });
      });
      channels.set(channel, endpoint);
    } else if (op === 'close' && host) {
      retire(channel, host);
    } else if (op === 'send' && host) {
      void host.receive(packet);
    }
  });
  port.once('close', close);
  port.start();
  return close;
}
