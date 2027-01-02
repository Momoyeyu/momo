import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inputs, prepare } from '../scripts/prepare-ui.mjs'

const live = JSON.parse(readFileSync(new URL('../ui-release.json',import.meta.url),'utf8'))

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
