/** Only the installed desktop ships the registry. No profile or model transport
 * supplies a module URL, provider, publisher or a capability ceiling. */
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import registrations from './integrations.json' with { type: 'json' };
import { descriptorOf } from './im-sdk.mjs';
import { fail, HostError } from './host-protocol.mjs';

const reserved = new Set(['qq', 'wechat', 'legacy', 'owner', 'meeting', 'mcp', 'minecraft', 'system', 'local', 'virtual']);
const textOnly = new Set(['receive', 'reply', 'groups', 'directMention', 'threads']);
const byId = new Map();
const pluginIds = new Set();
const sources = new Set();
for (const [id, row] of Object.entries(registrations)) {
  const im = row.im && descriptorOf({ ...row.im, modId: id });
  if (im) {
    if (pluginIds.has(im.pluginId) || sources.has(im.provider)) throw Error('Duplicate IM registration');
    pluginIds.add(im.pluginId);
    sources.add(im.provider);
  }
  if (row.family === 'im' && (!im || im.kind !== 'bot' || reserved.has(im.provider) ||
      ['momo-qq', 'momo-wechat'].includes(im.pluginId) || im.settings.auth === 'native' ||
      im.capabilities.some(c => !textOnly.has(c)))) throw Error('Invalid text integration');
  byId.set(id, Object.freeze({ ...row, im, platforms: Object.freeze([...row.platforms]) }));
}

export const registeredChannel = pluginId => pluginIds.has(pluginId);

export function registration(id) {
  const row = byId.get(id);
  if (!row) fail('CONFIG', 'Unregistered integration');
  return row;
}

function approvedDescriptor(row, request) {
  if (request === undefined) {
    if (row.im && !row.legacyThrough) fail('CONFIG', 'Missing IM descriptor');
    return;
  }
  const im = descriptorOf(request);
  if (!row.im || !isDeepStrictEqual(im, { ...row.im, capabilities: im.capabilities }) ||
      im.capabilities.some(cap => !row.im.capabilities.includes(cap)) ||
      (im.kind === 'personal' && im.capabilities.length !== row.im.capabilities.length))
    fail('CONFIG', 'IM descriptor exceeds the registered scope');
  return im;
}

/** Python verifies the official signature, platform and entire immutable
 * inventory. Independently check the selected entry before dynamic import. */
export async function loadIntegration(id, binding) {
  const row = registration(id);
  try {
    const im = approvedDescriptor(row, binding.im);
    const { modRoot: root, modEntrypoint: entry, entryHash } = binding;
    if (!isAbsolute(root) || !isAbsolute(entry) || resolve(root) !== root ||
        join(root, row.entry) !== entry || await realpath(root) !== root || await realpath(entry) !== entry ||
        (row.family === 'im' && binding.settingsTools !== undefined) ||
        !/^[a-f0-9]{64}$/.test(entryHash)) fail('CONFIG', 'Invalid integration binding');
    const info = await lstat(entry);
    if (!info.isFile() || info.nlink !== 1 ||
        createHash('sha256').update(await readFile(entry)).digest('hex') !== entryHash)
      fail('CONFIG', 'Invalid integration entry');
    const implementation = await import(pathToFileURL(entry).href);
    if (im && (!isDeepStrictEqual(im, descriptorOf(implementation.imAdapter?.descriptor)) ||
        typeof implementation.imAdapter.create !== 'function' ||
        (im.settings.auth === 'appSecret' && typeof implementation.probeIdentity !== 'function')))
      fail('CONFIG', 'Invalid IM implementation');
    if (!im && implementation.imAdapter !== undefined) fail('CONFIG', 'Undeclared IM adapter');
    if (binding.settingsTools && (typeof implementation.prepareSettingsChange !== 'function'
        || !/^[0-9a-f]{32}$/.test(binding.packageRevision) || !Array.isArray(binding.settingsTools)))
      fail('MOD_SETTINGS_UNAVAILABLE', 'Invalid signed Mod settings binding');
    return { implementation, im };
  } catch (error) {
    if (error instanceof HostError) throw error;
    fail('CONFIG', 'Integration validation failed');
  }
}
