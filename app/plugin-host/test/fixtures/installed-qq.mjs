import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PluginHost as CoreHost } from '../../src/core/host.mjs';

// Only the integration harness supplies a separately verified installation.
// Keep constructors and instanceof checks on the same selected module.
const root = process.env.QQ_FIXTURE_SIGNED_ROOT;
const qqModule = root
  ? await import(pathToFileURL(join(root, 'src/entry.mjs')).href)
  : await import('@momoyeyu/qq-fixture');
export const { ChannelError, QQRuntimeError, QQRuntimeManager } = qqModule;

export { HostError } from '../../src/core/host.mjs';
export class PluginHost extends CoreHost {
  constructor(options) {
    super({ qqModule, ...options });
  }
}
