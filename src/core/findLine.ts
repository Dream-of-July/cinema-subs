import { dialogueWords as words } from './subtitle.ts'
import type { Cue } from './types.ts'

/** 可以点的一句台词 */
export interface LineChoice { index: number; start: number; end: number; en: string; zh: string }

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** 只留听得到的句子，音乐和音效描述不算 */
function choice(cue: Cue, index: number): LineChoice | null {
  const en = flat(cue.en ?? '')
  if (!words(en.replace(/\[[^\]]*\]|\([^)]*\)|［[^］]*］|（[^）]*）|♪[^♪]*♪?/g, '')).length) return null
  return { index, start: cue.start, end: cue.end, en, zh: flat(cue.zh ?? '') }
}

/** 从某个影片时间起的若干句 */
export function linesFrom(cues: readonly Cue[], fromMs: number, count: number): LineChoice[] {
  const out: LineChoice[] = []
  for (let i = 0; i < cues.length && out.length < count; i++) {
    if (cues[i]!.end < fromMs) continue
    const line = choice(cues[i]!, i)
    if (line) out.push(line)
  }
  return out
}

/** 某个影片时间之前的若干句，按时间顺序 */
export function linesBefore(cues: readonly Cue[], beforeMs: number, count: number): LineChoice[] {
  const out: LineChoice[] = []
  for (let i = cues.length - 1; i >= 0 && out.length < count; i--) {
    if (cues[i]!.start >= beforeMs) continue
    const line = choice(cues[i]!, i)
    if (line) out.unshift(line)
  }
  return out
}

/**
 * 按听到的几个词找台词。一句话常被拆成两条，所以连着下一条一起比；
 * 最后一个词可能还没打完，按开头匹配。near 是目前估计的影片时间，同分时近的在前。
 */
export function searchLines(cues: readonly Cue[], query: string, count: number, near?: number): LineChoice[] {
  const wanted = words(query)
  if (!wanted.length) return []
  const split = cues.map(cue => words(cue.en ?? ''))
  const substring = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query) ? wanted.join('') : ''
  const hits: { line: LineChoice; score: number }[] = []
  for (let i = 0; i < cues.length; i++) {
    const own = split[i]!
    if (substring) {
      const current = own.join('')
      const at = (current + (split[i + 1] ?? []).join('')).indexOf(substring)
      if (at >= 0 && at < current.length) {
        const line = choice(cues[i]!, i)
        if (line) hits.push({ line, score: Number(at + substring.length <= current.length) })
      }
      continue
    }
    const joined = [...own, ...(split[i + 1] ?? [])]
    const at = wanted.map((word, k) => joined.findIndex(w => k === wanted.length - 1 ? w.startsWith(word) : w === word))
    const found = at.filter(p => p >= 0)
    // 至少有一个词在这一条里，否则应该选下一条
    if (found.length < Math.max(1, Math.ceil(wanted.length * 0.6)) || !found.some(p => p < own.length)) continue
    const line = choice(cues[i]!, i)
    if (!line) continue
    const inOrder = joined.some((_, s) => wanted.every((word, k) => {
      const w = joined[s + k]
      return w !== undefined && (k === wanted.length - 1 ? w.startsWith(word) : w === word)
    }))
    const inside = at.filter(p => p >= 0 && p < own.length).length
    hits.push({ line, score: found.length * 4 + inside + (inOrder ? 6 : 0) })
  }
  const away = (line: LineChoice) => near === undefined ? line.start : Math.abs(line.start - near)
  return hits.sort((a, b) => b.score - a.score || away(a.line) - away(b.line)).slice(0, count).map(h => h.line)
}
