import type { Lang } from './language.ts'
import { languageEvidence } from './subtitle.ts'

/** Guess the file language only when the script and vocabulary give a clear answer. */
export function detectLanguage(cues: readonly { text: string }[]): Lang | undefined {
  const { lang } = languageEvidence(cues)
  if (!lang) return
  // Two identifiable languages in parallel columns cannot be described by one language code.
  const pairs = cues.map(cue => cue.text.split('\n')).filter(row => row.length === 2)
  if (pairs.length && pairs.length * 2 >= cues.length) {
    const first = languageEvidence(pairs.map(row => ({ text: row[0] }))).lang
    const second = languageEvidence(pairs.map(row => ({ text: row[1] }))).lang
    if (first && second && first !== second) return
  }
  return lang
}
