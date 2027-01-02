import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inputs, prepare } from '../scripts/prepare-ui.mjs'

const live = JSON.parse(readFileSync(new URL('../ui-release.json',import.meta.url),'utf8'))

test('the two clients agree on their downloaded component archive and its integrity',()=>{
  // The next reference can go live before either client switches to the new tarball.
  const pins = ['../','../../app/frontend/'].map(base=>{
    const read = file=>readFileSync(new URL(base+file,import.meta.url),'utf8')
    const url = JSON.parse(read('package.json')).dependencies['@momoyeyu/momo-ui']
    const version = /^https:\/\/momo\.momoyeyu\.com\/ui\/packages\/momo-ui-(\d+\.\d+\.\d+)\.tgz$/.exec(url)?.[1]
    assert.ok(live.packages[version],url)
    // pnpm 9 can omit integrity when a tarball is installed directly.
    const fields = read('pnpm-lock.yaml').split('\n').filter(line=>line.includes('tarball: '+url))
    assert.equal(fields.length,1,url)
    const integrity = fields[0].match(/integrity: (sha512-[A-Za-z0-9+/]{86}==)/)?.[1]
    assert.ok(integrity,'Missing archive checksum in '+base+'pnpm-lock.yaml')
    return {url,integrity}
  })
  assert.deepEqual(pins[0],pins[1])
})

test('both the reference and every package are immutable release assets',()=>{
  const entries=inputs(live)
  assert.equal(entries.length,1+Object.keys(live.packages).length)
  assert.ok(entries.some(([name])=>name==='momo-ui-'+live.version+'.tgz'))
  for (const [file, pin] of entries) {
    assert.match(pin.sha256,/^[a-f0-9]{64}$/)
    if (!process.env.MOMO_UI_RELEASE_DIR) assert.ok(Number.isSafeInteger(pin.id) && pin.id>0,file)
  }
  assert.throws(()=>inputs({...live,version:'9.9.9'}),/Missing current/)
  assert.throws(()=>inputs({...live,packages:{...live.packages,'../out':live.docs}}),/Invalid package version/)
})

test('an HTML response in place of a release never replaces a prepared site',async t=>{
  const root=mkdtempSync(join(tmpdir(),'momo-docs-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const sentinel=join(root,'release.json')
  writeFileSync(sentinel,'existing')
  await assert.rejects(prepare(live,root,async()=>Buffer.from('<html>')),/checksum mismatch/)
  assert.equal(readFileSync(sentinel,'utf8'),'existing')
  assert.equal(existsSync(join(root,'index.html')),false)
})
