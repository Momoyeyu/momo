// Deterministic in-process transport. Only selected by a test-scoped registry.
export function fixture(descriptor, hooks = {}) {
  const channels = new Map(), writes = [], histories = [];
  const provider = {
    im: descriptor,
    implementation: {
      probeIdentity: hooks.probe,
      imAdapter: { descriptor, create(context) {
        const { binding, receive, report, signal } = context;
        const slot = { ...binding, receive, report, signal };
        channels.set(binding.accountId, slot);
        histories.push(slot);
        let status = 'disconnected';
        return {
          async connect() {
            status = 'connecting';
            await hooks.connect?.(slot);
          },
          grant() { status = 'connected'; },
          health() { return { status }; },
          async send(op) {
            await hooks.before?.(slot, op);
            op.beforeDispatch();
            writes.push({ text: op.text, route: op.route, deliveryId: op.deliveryId });
            if (hooks.send) return hooks.send(slot, op);
            return { status: 'accepted', externalMessageId: 'out' + writes.length };
          },
          stop() { status = 'paused'; return hooks.stop?.(slot); },
          close() { status = 'disconnected'; return hooks.close?.(slot); },
        };
      } },
    },
  };
  return { provider, channels, histories, writes };
}
