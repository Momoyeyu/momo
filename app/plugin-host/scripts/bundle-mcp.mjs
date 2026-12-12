/** Build the private MCP client used by the staged Electron plugin host. */
import { build } from 'esbuild';
import { isBuiltin } from 'node:module';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = path.resolve(process.argv[2] ?? path.join(root, 'dist'));
const entry = 'src/core/mcp/sdk.mjs';

const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  outfile: path.join(destination, entry),
  platform: 'node',
  target: 'node22.19',
  format: 'esm',
  bundle: true,
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'eof',
  metafile: true,
  banner: {
    js: "import {createRequire as buildRequire} from 'node:module';const require=buildRequire(import.meta.url);",
  },
});

for (const output of Object.values(metafile.outputs)) {
  for (const item of output.imports) {
    if (!isBuiltin(item.path)) throw Error('Unbundled MCP dependency: ' + item.path);
  }
}

// Preserve notices for every included package, including nested dependencies.
// Both the graph and the installed versions come from the locked npm build.
const dependencies = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.replaceAll('\\', '/').match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) dependencies.add(match[1]);
}
const notices = [];
for (const directory of [...dependencies].sort()) {
  const source = path.join(root, directory);
  const { name, version } = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  const files = (await readdir(source, { withFileTypes: true }))
    .filter(item => item.isFile() && /^(licen[cs]e|copying|notice|copyright)([._-].*)?$/i.test(item.name))
    .map(item => item.name).sort();
  if (!files.length) throw Error('Missing license for ' + name);
  for (const file of files) {
    notices.push([name + '@' + version + ' / ' + file, await readFile(path.join(source, file), 'utf8')].join('\n\n'));
  }
}
if (!notices.length) throw Error('Empty MCP dependency graph');
await mkdir(path.join(destination, 'licenses'), { recursive: true });
await writeFile(path.join(destination, 'licenses/mcp.txt'), notices.join('\n\n'));
