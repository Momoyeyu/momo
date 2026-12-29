import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { copy, languages, localePath } from '../docs/.vitepress/theme/product-copy.mjs'
import { guidePath, helpLinks, pageLocale, pagePath, releaseUrl, latestReleaseUrl } from '../docs/.vitepress/theme/product-content.mjs'
import { prepareSoundtrack } from '../scripts/prepare-soundtrack.mjs'
import { soundtrackTracks } from '../scripts/soundtrack-tracks.mjs'
import { prepareHelp } from '../scripts/prepare-help.mjs'

test('help is generated from actual usage documents and shipped with the site', () => {
  prepareHelp()
  for (const path of Object.values(helpLinks)) {
    const ids = []
    for (const code of Object.keys(languages)) {
      const page = guidePath(code, path)
      const source = page.slice(1) + '.md'
      assert.equal(pageLocale(source), code)
      assert.equal(pagePath(source), path)
      const text = readFileSync(new URL('../docs/' + source, import.meta.url), 'utf8')
      assert.ok(text.startsWith('<!-- Generated from docs/usage' + localePath(code)))
      assert.ok(text.length > 300)
      assert.doesNotMatch(text, /github\.com\/Momoyeyu\/momo\/blob\/master|\]\(\.\.\/|\]\([^.]*\.md\)|\{#undefined\}/)
      assert.doesNotMatch(text, /\]\((?:\.\/)?[\w-]+\.md(?:[)#])/, 'Local Markdown links must resolve to a guide route')
      const anchors = [...text.matchAll(/^#{1,2} .+ \{#(.+)\}$/gm)].map(match => match[1])
      assert.ok(anchors.length >= 4)
      assert.equal(anchors.length, new Set(anchors).size)
      if (code === 'zh') ids.push(...anchors)
      else assert.deepEqual(anchors, ids)
      if (path === helpLinks.voice) {
        assert.ok(anchors.includes('microphone'))
        const voiceChoice = { zh: '选择声线', en: 'Choose a voice', ja: '声を選ぶ' }[code]
        assert.ok(text.includes('## ' + voiceChoice + ' {#voice-choice}'))
        assert.deepEqual(anchors.slice(-3), ['部署语音引擎', '网页管理', 'cli'])
        assert.ok(text.includes('850'))
        assert.ok(text.includes({zh: '语音轻纠错', en: 'Voice corrections', ja: '音声入力の補正'}[code]))
        assert.ok(text.includes({zh: '旁的问号', en: 'question mark', ja: '横にある「？」'}[code]))
        assert.ok(text.includes('https://github.com/Momoyeyu/momo-tts#readme'))
        assert.ok(text.includes('Hi，我是 momo'))
        assert.doesNotMatch(text, /make (?:deploy|upgrade)|admin-key/)
      }
      if (path === helpLinks.start) {
        assert.ok(text.includes(latestReleaseUrl))
        assert.ok(text.includes('momo-plugin/releases/tag/v1.1.19'))
        assert.match(text, /Rust \+ Tauri/)
        assert.ok(text.includes({zh: '暂不开启', en: 'Not now', ja: '今は許可しない'}[code]))
        const languageStep = text.split('\n').find(line => line.startsWith('1. '))
        assert.ok(languageStep?.includes({zh: '「继续」', en: '**Continue**', ja: '「次へ」'}[code]))
        assert.ok(text.includes({zh: '跟随立绘', en: 'Match portrait', ja: '立ち絵に合わせる'}[code]))
        assert.match(text, /\]\(\.\/voice\)/)
        assert.match(text, /\]\(\.\/data\)/)
        assert.match(text, /\]\(\.\/game-observation\)/)
      }
      if (path === helpLinks.minecraft) {
        assert.ok(text.includes('momo-plugin/releases/tag/v1.0.4'))
        assert.match(text, /1\.21\.1/)
      }
      if (path === helpLinks.data) {
        assert.ok(text.includes({zh: '通用 → 数据备份', en: 'General → Data backup', ja: '一般 → データのバックアップ'}[code]))
        assert.ok(text.includes({zh: '数据 → 备份', en: 'Data → Backup', ja: 'データ → バックアップ'}[code]))
        const upgrade = text.split('{#upgrade}')[1]?.split('\n## ')[0] ?? ''
        assert.match(upgrade, /ZIP/)
        assert.match(upgrade, /Rust \+ Tauri/)
        assert.ok(text.includes({zh: '不能合并', en: 'can’t be merged', ja: '上書き'}[code]))
        assert.ok(text.includes('~/Library/Application Support/momo/data'))
        assert.ok(text.includes('%APPDATA%\\momo\\data'))
        assert.ok(text.includes('v0.4.1'))
        assert.deepEqual(anchors.slice(1), ['contents', 'upgrade', 'transfer', 'limits'])
      }
    }
  }
  assert.equal(releaseUrl, 'https://github.com/Momoyeyu/momo/releases')
})
test('download, personal license and portrait samples match the public desktop release', () => {
  assert.equal(latestReleaseUrl, releaseUrl + '/tag/v0.4.1')
  for (const [lang, text] of Object.entries(copy)) {
    assert.ok(text.startBody[0].includes('v0.4.1'))
    assert.match(text.releaseNote[0], /Windows x64/)
    assert.doesNotMatch(text.releaseNote[0], /Linux/)
    assert.match(text.voice.note, /K1.+K2/)
    assert.ok(text.copyright.includes({ zh: '许可', en: 'License', ja: 'ライセンス' }[lang]))
    assert.doesNotMatch(JSON.stringify(text), /v0\.3\.2|未发布|開発版|preview build/)
  }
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

test('three complete locale dictionaries keep the same product structure', () => {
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


test('the soundtrack stages the complete album with matching names, order and run times', () => {
  prepareSoundtrack()
  assert.equal(soundtrackTracks.length, 12)
  assert.deepEqual(soundtrackTracks.slice(-4).map(row => row[0]), ['early', 'window', 'summer', 'lamp'])
  const manifest = JSON.parse(readFileSync(new URL('../../app/frontend/public/audio/manifest.json', import.meta.url)))
  assert.deepEqual(soundtrackTracks.map(row => row[0]), Object.keys(manifest.music))
  for (const [id, zh, en, ja, time] of soundtrackTracks) {
    const loop = manifest.music[id]
    assert.deepEqual([zh, en, ja], [loop.title, loop.titleEn, loop.titleJa])
    const [m, s] = time.split(':').map(Number)
    assert.equal(m * 60 + s, Math.floor(loop.ostSeconds))
  }
  for (const [id] of soundtrackTracks) {
    const name = `${id}-ost.mp3`
    const file = readFileSync(new URL(`../docs/public/soundtrack/${name}`, import.meta.url))
    assert.deepEqual(file, readFileSync(new URL(`../../app/frontend/public/audio/${name}`, import.meta.url)))
  }
})
