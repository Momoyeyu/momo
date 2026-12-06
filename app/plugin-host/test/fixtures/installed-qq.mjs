import { PluginHost as CoreHost } from '../../src/core/host.mjs';
import * as channel from '../../src/channels.mjs';
import * as runtime from '../../src/qq-runtime.mjs';
import { createManagedQQRuntime } from '../../src/qq-invocation.mjs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const root = process.env.QQ_FIXTURE_SIGNED_ROOT;
const qqModule = root
  ? await import(pathToFileURL(path.join(root, 'src/entry.mjs')).href)
  : {...channel, ...runtime, createManagedQQRuntime};
export const QQRuntimeManager = qqModule.QQRuntimeManager;

export { HostError } from '../../src/core/host.mjs';
export class PluginHost extends CoreHost {
  constructor(options) {
    super({ qqModule, ...options });
  }
}
