import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontend = path.join(app, 'frontend');
const mode = process.argv[2] ?? 'build';
if (mode === 'build') {
  const check = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], {cwd: frontend, stdio: 'inherit'});
  if (check.status !== 0) process.exit(check.status ?? 1);
}
const result = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', ...(mode === 'build' ? ['build'] : []), ...process.argv.slice(3)], {cwd: frontend, stdio: 'inherit'});
process.exit(result.status ?? 1);
