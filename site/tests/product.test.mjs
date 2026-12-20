import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { helpLinks, releaseUrl } from '../docs/.vitepress/theme/product-content.mjs'
import { prepareSoundtrack } from '../scripts/prepare-soundtrack.mjs'
import { soundtrackTracks } from '../scripts/soundtrack-tracks.mjs'
import { prepareHelp } from '../scripts/prepare-help.mjs'

test('help is generated from actual usage documents and shipped with the site', () => {
  prepareHelp()
  for (const value of Object.values(helpLinks)) {
    assert.ok(value.startsWith('/help/'))
    const text = readFileSync(new URL(`../docs${value}.md`, import.meta.url), 'utf8')
    assert.ok(text.length > 300)
    assert.doesNotMatch(text, /\]\((?:\.\/)?[\w-]+\.md(?:[)#])/, 'Local Markdown links must resolve to a guide route')
    assert.doesNotMatch(text, /github\.com\/Momoyeyu\/momo\/blob\/master|\]\(\.\.\//)
  }
  assert.equal(releaseUrl, 'https://github.com/Momoyeyu/momo/releases')
})
test('showcase media is local and lightweight, with preserved provenance', () => {
  const root = new URL('../docs/public/media/', import.meta.url)
  assert.ok(statSync(new URL('momo-moments.webm', root)).size < 5 * 1024 * 1024)
  for (const name of ['first-meeting.png', 'momo-k1-signed.webp', 'asset-notice.txt']) assert.ok(existsSync(new URL(name, root)))
})
test('all font references resolve locally with preserved licenses', () => {
  const root = new URL('../docs/public/fonts/', import.meta.url)
  const css = readFileSync(new URL('fonts.css', root), 'utf8')
  for (const [,name] of css.matchAll(/url\(\.\/([^)]+)\)/g)) assert.ok(existsSync(new URL(name,root)),name)
  for (const name of ['notosanssc-OFL.txt','notosansjp-OFL.txt','nunito-OFL.txt']) assert.ok(existsSync(new URL(name, root)))
  assert.ok(readdirSync(root).length > 100)
})

test('three complete locale dictionaries keep the same product structure', async () => {
  const { copy, languages, localePath } = await import('../docs/.vitepress/theme/product-copy.mjs')
  assert.deepEqual(Object.keys(languages), ['zh', 'en', 'ja'])
  const shape = value => Array.isArray(value) ? value.map(shape) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k,shape(v)])) : 'text'
  for (const code of Object.keys(languages)) {
    assert.deepEqual(shape(copy[code]), shape(copy.zh), code)
    assert.match(copy[code].extensions.body, /K1.*K2/)
    assert.doesNotMatch(JSON.stringify(copy[code]), /形象导入|avatar imports|モデルの読み込み|Live2D|Hiyori/i)
    assert.equal(copy[code].faqs.length, 6)
    assert.equal(copy[code].horizon.nowItems.length, 5)
    assert.ok(copy[code].relationship.body.length > 40)
    assert.ok(existsSync(new URL(`../docs${localePath(code)}index.md`, import.meta.url)))
  }
})


test('the soundtrack stages all eight desktop OST tracks byte for byte', () => {
  prepareSoundtrack()
  assert.equal(soundtrackTracks.length, 8)
  for (const [id] of soundtrackTracks) {
    const name = `${id}-ost.mp3`
    const file = readFileSync(new URL(`../docs/public/soundtrack/${name}`, import.meta.url))
    assert.deepEqual(file, readFileSync(new URL(`../../app/frontend/public/audio/${name}`, import.meta.url)))
  }
})
