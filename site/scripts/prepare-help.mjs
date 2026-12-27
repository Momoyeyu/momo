import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { languages, localePath } from '../docs/.vitepress/theme/product-copy.mjs'
import { helpLinks } from '../docs/.vitepress/theme/product-content.mjs'

// Published IDs keep old bookmarks and cross-language section links valid.
// Only the generated VitePress files need explicit heading anchors.
const anchors = {
  start: ['初次见面', '开始聊天', '换个样子-接着聊', '留下一件事', '让她使用工具'],
  voice: ['让-momo-开口说话', 'microphone', '连接语音服务', 'voice-choice', '部署语音引擎', '网页管理', 'cli'],
  data: ['备份与迁移', 'contents', 'upgrade', 'transfer', 'limits'],
  minecraft: ['和-momo-一起玩-minecraft', '从看一眼开始', '让她试着动一下', '想连续游玩', '兼容范围'],
}
const guides = Object.entries(helpLinks).map(([key, path]) => {
  const slug = path.slice('/help/'.length)
  return { source: key === 'voice' ? 'tts' : slug, slug, ids: anchors[key] }
})

function renderArticle(code, { source, ids }) {
  const file = 'docs/usage' + localePath(code) + source + '.md'
  const markdown = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
  const headings = [...markdown.matchAll(/^#{1,2} .+$/gm)]
  if (headings.length !== ids?.length) throw Error('Check translated sections and anchors in ' + file)
  let index = 0
  let body = markdown.replace(/^#{1,2} .+$/gm, title => title + ' {#' + ids[index++] + '}')
  for (const link of guides) {
    body = body.replaceAll('](' + link.source + '.md)', '](./' + link.slug + ')')
  }
  return '<!-- Generated from ' + file + '. Edit the source. -->\n' + body
}

export function prepareHelp() {
  const docs = new URL('../docs/', import.meta.url)
  for (const code of Object.keys(languages)) {
    const destination = new URL('.' + localePath(code) + 'help/', docs)
    mkdirSync(destination, { recursive: true })
    for (const guide of guides) {
      writeFileSync(new URL(guide.slug + '.md', destination), renderArticle(code, guide))
    }
  }
  return fileURLToPath(new URL('help/', docs))
}
