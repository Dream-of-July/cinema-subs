import { cleanEnglish } from './subtitle.ts'
import type { Track } from './types.ts'

/** Names of people and places in the dialogue, most frequent first. Speech recognition mishears these the most. */
export function properNames(track: Track, limit = 40): string[] {
  if (!['en', 'es', 'fr', 'it', 'pt'].includes(track.from ?? 'en')) return []
  const upper = new Map<string, number>()
  const lower = new Set<string>()
  for (const cue of track.cues) {
    if (!cue.en) continue
    const text = cleanEnglish(cue.en).normalize('NFC')
    // Shouted or all-capital lines say nothing about which words are names.
    if (text === text.toUpperCase()) continue
    let start = true
    for (const [token] of text.matchAll(/\p{Script=Latin}[\p{Script=Latin}'’]*|[.!?:"\n-]/gu)) {
      if (!/\p{Script=Latin}/u.test(token)) { start = true; continue }
      const word = token.replace(/['’].*$/, '')
      if (/^\p{Ll}/u.test(word)) lower.add(word)
      else if (!start && word.length > 2) upper.set(word, (upper.get(word) ?? 0) + 1)
      start = false
    }
  }
  return [...upper].filter(([word, count]) => count >= 2 && !lower.has(word.toLowerCase()))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([word]) => word)
}
