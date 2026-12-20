import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { helpLinks } from '../docs/.vitepress/theme/product-content.mjs'

// Keep source file names and public help URLs together. Voice predates tts.md.
const guides = Object.values(helpLinks).map(path => {
  const slug = path.slice('/help/'.length)
  return { source: path === helpLinks.voice ? 'tts' : slug, slug }
})

export function prepareHelp() {
  const destination = new URL('../docs/help/', import.meta.url)
  mkdirSync(destination, { recursive: true })
  for (const { source, slug } of guides) {
    let markdown = readFileSync(new URL(`../../docs/usage/${source}.md`, import.meta.url), 'utf8')
      .replace('[`deploy/tts/`](../../deploy/tts/)', '`deploy/tts/`')
    for (const link of guides) {
      markdown = markdown.replaceAll(`](${link.source}.md)`, `](./${link.slug})`)
    }
    writeFileSync(new URL(`${slug}.md`, destination), `<!-- Generated from docs/usage/${source}.md; edit the source. -->\n${markdown}`)
  }
  return fileURLToPath(destination)
}
