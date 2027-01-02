// The game and VitePress use the small component package. The interactive
// documentation is a separate, versioned release asset mounted only here.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const site = fileURLToPath(new URL('../',import.meta.url))
const versionPattern = /^\d+\.\d+\.\d+$/
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const cache = join(site,'node_modules/.cache/momo-ui')

async function asset(name, pin) {
  const file = join(cache,pin.sha256 + '-' + name)
  const local = process.env.MOMO_UI_RELEASE_DIR && join(process.env.MOMO_UI_RELEASE_DIR,name)
  if (local && existsSync(local)) return readFileSync(local)
  if (existsSync(file)) {
    const cached = readFileSync(file)
    if (digest(cached) === pin.sha256) return cached
  }
  if (!Number.isSafeInteger(pin.id) || pin.id <= 0) throw Error('Missing release ID for ' + name)
  const url = 'https://api.github.com/repos/Momoyeyu/momo-ui/releases/assets/' + pin.id
  const res = await fetch(url, { headers: { Accept:'application/octet-stream' }, signal:AbortSignal.timeout(60000) })
  if (!res.ok) throw Error(name + ' download failed (' + res.status + ')')
  return Buffer.from(await res.arrayBuffer())
}

export function inputs(release) {
  const { version, docs, packages } = release
  if (!versionPattern.test(version) || !packages[version]) throw Error('Missing current momo-ui package')
  const files = [['momo-ui-docs-' + version + '.tar.gz', docs]]
  for (const [number, pin] of Object.entries(packages)) {
    if (!versionPattern.test(number)) throw Error('Invalid package version')
    files.push(['momo-ui-' + number + '.tgz', pin])
  }
  for (const [name,pin] of files) {
    if (!/^[0-9a-f]{64}$/.test(pin?.sha256)) throw Error('Invalid checksum for ' + name)
  }
  return files
}

function checkDocs(directory, version) {
  const pages = ['index.html', ...readdirSync(join(directory,'components')).map(slug => 'components/' + slug + '/index.html')]
  for (const page of pages) {
    const html = readFileSync(join(directory,page),'utf8')
    if (page === 'components/layout/index.html') continue // legacy alias
    const canonical = 'https://momo.momoyeyu.com/ui/' + page.slice(0,-'index.html'.length)
    for (const key of ['name="momo-ui-version" content="' + version + '"', 'rel="canonical" href="' + canonical + '"',
      'data-testid="global-navigation"', 'href="/help/getting-started"', 'href="/ui/"']) {
      if (!html.includes(key)) throw Error('Invalid UI documentation in ' + page + ' (missing ' + key + ')')
    }
    for (const [,url] of html.matchAll(/(?:href|src|component-url|renderer-url)="(\/ui\/[^"?#]*)/g)) {
      if (!existsSync(join(directory,url.slice(4),url.endsWith('/') ? 'index.html' : '')))
        throw Error('Missing UI resource ' + url + ' in ' + page)
    }
  }
  return pages.length
}

export async function prepare(release, output, read = asset) {
  const pins = inputs(release)
  const staging = mkdtempSync(join(site,'.ui-build-'))
  const tree = join(staging,'ui')
  try {
    mkdirSync(tree)
    const files = await Promise.all(pins.map(async ([name,pin]) => {
      const bytes = await read(name,pin)
      if (digest(bytes) !== pin.sha256) throw Error('Release checksum mismatch for ' + name)
      return {name,bytes,pin}
    }))
    const [docs,...packages] = files
    const archive = join(staging,docs.name)
    writeFileSync(archive,docs.bytes)
    // Only the pinned documentation is unpacked. Packages stay byte-identical.
    const entries = execFileSync('tar',['-tzf',archive],{encoding:'utf8'}).trim().split('\n')
    if (entries.some(p => !/^(?:index\.html|(?:_astro|components)\/[A-Za-z0-9._/-]*)$/.test(p) || p.split('/').includes('..')))
      throw Error('Unexpected path in UI documentation')
    execFileSync('tar',['-xzf',archive,'-C',tree])
    mkdirSync(join(tree,'packages'))
    for (const {name,bytes} of packages) writeFileSync(join(tree,'packages',name),bytes)
    const count = checkDocs(tree,release.version)
    writeFileSync(join(tree,'release.json'),JSON.stringify(release,null,2)+'\n')
    if (existsSync(output)) {
      if (!existsSync(join(output,'release.json'))) throw Error('Refusing to replace an unmanaged ' + output)
      renameSync(output,join(staging,'old'))
    }
    try {
      renameSync(tree,output)
    } catch (error) {
      if (existsSync(join(staging,'old'))) renameSync(join(staging,'old'),output)
      throw error
    }
    if (read === asset) {
      mkdirSync(cache,{recursive:true})
      for (const {name,pin,bytes} of files) {
        const file = join(cache,pin.sha256 + '-' + name)
        if (!existsSync(file) || digest(readFileSync(file)) !== pin.sha256) writeFileSync(file,bytes)
      }
    }
    return count
  } finally {
    rmSync(staging,{recursive:true,force:true})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const release = JSON.parse(readFileSync(join(site,'ui-release.json'),'utf8'))
  const pages = await prepare(release,join(site,'docs/public/ui'))
  console.log('momo-ui', release.version, '·',pages,'documentation routes and',Object.keys(release.packages).length,'pinned packages')
}
