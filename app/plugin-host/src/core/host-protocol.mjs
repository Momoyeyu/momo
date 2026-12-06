export class HostError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function fail(code, message) {
  throw new HostError(code, message);
}

export function opaque(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

export const HOST_PROTOCOL_VERSION = 1;
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;

export function parseFrame(line) {
  if (Buffer.byteLength(line) > MAX_REQUEST_BYTES)
    fail('PROTOCOL', 'Invalid protocol message');
  try { return JSON.parse(line); }
  catch { fail('PROTOCOL', 'Invalid protocol message'); }
}

export function validateRequest(message) {
  if (message?.v !== HOST_PROTOCOL_VERSION || !opaque(String(message?.id ?? '')) ||
      typeof message?.method !== 'string') {
    fail('PROTOCOL', 'Invalid protocol envelope');
  }
}

export function reply(id, result) {
  return { v: HOST_PROTOCOL_VERSION, id, ok: true, result };
}

export function reject(id, code, message, validation) {
  return {
    v: HOST_PROTOCOL_VERSION, id, ok: false,
    error: { code, message, ...(validation ? { validation } : {}) },
  };
}
