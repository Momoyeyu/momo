import { readFileSync } from 'node:fs'

// Build-time only. Do not ship production notes, hashes or the SFX bank to the page.
const source = new URL('../../app/frontend/public/audio/manifest.json', import.meta.url)
const { album, music } = JSON.parse(readFileSync(source, 'utf8'))
const seen = new Set()

export const soundtrackTracks = album.map((track, index) => {
  const { id, number, title, titleEn, titleJa, seconds, file } = track
  if (!/^[a-z][a-z0-9-]*$/.test(id) || seen.has(id) || number !== index + 1 ||
      !Object.hasOwn(music, id) || file !== id + '-ost.mp3' || !Number.isFinite(seconds) || seconds <= 0 ||
      ![title, titleEn, titleJa].every(value => typeof value === 'string' && value.trim()))
    throw Error('Invalid soundtrack entry at position ' + (index + 1))
  seen.add(id)
  return [id, title, titleEn, titleJa, Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')]
})
if (seen.size !== Object.keys(music).length || !seen.size) throw Error('Incomplete soundtrack')
