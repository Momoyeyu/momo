export const helpLinks = Object.freeze({
  start: '/help/getting-started',
  voice: '/help/voice',
  data: '/help/data',
  minecraft: '/help/game-observation',
})

// Guide routes share the same locale prefixes as the home page.
export const pageLocale = relativePath => relativePath.startsWith('en/') ? 'en' : relativePath.startsWith('ja/') ? 'ja' : 'zh'
export function pagePath(relativePath) {
  const path = relativePath.replace(/^(?:en|ja)\//, '').replace(/\.md$/, '')
  return path === 'index' ? '/' : '/' + path
}
export const guidePath = (code, path = helpLinks.start) => (code === 'zh' ? '' : '/' + code) + path

export const releaseUrl = 'https://github.com/Momoyeyu/momo/releases'

export const latestReleaseUrl = releaseUrl + '/tag/v0.3.2'
