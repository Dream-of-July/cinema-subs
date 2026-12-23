import { AppError, type Cue, type Track } from './types.ts'

interface Subtitle {
  start: number
  end: number
  text: string
}

const TIMING = /^\s*((?:\d+:)?\d{2}:\d{2}[,.]\d{3})\s*-->\s*((?:\d+:)?\d{2}:\d{2}[,.]\d{3})(?:\s.*)?$/

function timestamp(value: string): number {
  const [seconds, minutes, hours = 0] = value.replace(',', '.').split(':').map(Number).reverse()
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
}

export function parseSubtitles(raw: string): Subtitle[] {
  const blocks = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n(?:[^\S\n]*\n)+/)
  const subtitles: Subtitle[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    if (/^\s*(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue
    const timingLine = TIMING.test(lines[0]) ? 0 : 1
    const match = lines[timingLine]?.match(TIMING)
    if (!match) continue
    const start = timestamp(match[1])
    const end = timestamp(match[2])
    const text = lines.slice(timingLine + 1).join('\n')
      .replace(/<\/?[a-z][^<>]*>/gi, '')
      .replace(/<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/g, '')
      .replace(/\{\\[^}]*\}/g, '')
      .trim()
    if (text && end > start) subtitles.push({ start, end, text })
  }
  return subtitles.sort((a, b) => a.start - b.start)
}

interface SubtitleDecoder {
  new (encoding: string, options: { fatal: boolean }): {
    decode(bytes: Uint8Array): string
  }
}

export function decodeSubtitleBytes(bytes: Uint8Array, decoder?: SubtitleDecoder): string {
  const Decoder = decoder ?? (globalThis as { TextDecoder?: SubtitleDecoder }).TextDecoder
  if (!Decoder) throw new AppError('SUBTITLE_ENCODING', '当前环境缺少字幕解码器。')

  let encoding = 'utf-8'
  let bomLength = 0
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf-16le'
    bomLength = 2
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'utf-16be'
    bomLength = 2
  } else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bomLength = 3
  }

  try {
    return new Decoder(encoding, { fatal: true }).decode(bytes.subarray(bomLength))
  } catch {
    throw new AppError('SUBTITLE_ENCODING', '字幕编码无效，请使用 UTF-8 或带 BOM 的 UTF-16。')
  }
}

export function isChinese(text: string): boolean {
  return /[\u3005\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ee5f}\u{2f800}-\u{2fa1f}\u{30000}-\u{323af}]/u.test(text)
}

/** Sorts a file into Chinese and English. Cues holding both are split by line and keep their timing. */
export function splitLanguages(cues: readonly Subtitle[]): { language: 'zh' | 'en' | 'both'; zh: Subtitle[]; en: Subtitle[] } {
  const zh: Subtitle[] = []
  const en: Subtitle[] = []
  let paired = 0
  let han = 0
  for (const cue of cues) {
    const lines = cue.text.split('\n')
    const kinds = lines.map((line): 'zh' | 'en' | undefined =>
      isChinese(line) ? 'zh' : /[A-Za-z\u00c0-\u024f]/.test(line) ? 'en' : undefined)
    const parts = { zh: [] as string[], en: [] as string[] }
    // A line without letters, such as "42" or "...", stays with the line before it.
    let kind = kinds.find(Boolean) ?? 'zh'
    lines.forEach((line, i) => {
      kind = kinds[i] ?? kind
      parts[kind].push(line)
    })
    if (parts.zh.length) zh.push({ ...cue, text: parts.zh.join('\n') })
    if (parts.en.length) en.push({ ...cue, text: parts.en.join('\n') })
    if (kinds.includes('zh')) han++
    if (kinds.includes('zh') && kinds.includes('en')) paired++
  }
  if (paired && paired >= cues.length * 0.6) return { language: 'both', zh, en }
  return han * 2 > cues.length ? { language: 'zh', zh: [...cues], en: [] } : { language: 'en', zh: [], en: [...cues] }
}

const binMs = 100
const reachBins = 600
/** Starts within 0.4 s count as the same line: translators rarely cut on exactly the same frame. */
const nearBins = 4
const peakBins = 15

/**
 * Finds the constant shift, up to 60 s, that puts Chinese starts on the English timeline.
 * Two versions of one film pile up at a single start difference, while unrelated files spread evenly.
 * matched is false when the timings disagree even after applying shiftMs.
 */
export function estimateShift(zh: readonly Subtitle[], en: readonly Subtitle[]): { shiftMs: number; matched: boolean } {
  const size = Math.min(zh.length, en.length)
  // Too few lines to tell a coincidence from a match.
  if (size < 30) return { shiftMs: 0, matched: true }
  const from = zh.map(cue => cue.start).sort((a, b) => a - b)
  const to = en.map(cue => cue.start).sort((a, b) => a - b)
  const reach = binMs * reachBins
  const gaps: number[] = []
  let first = 0
  for (const start of from) {
    while (first < to.length && to[first] < start - reach) first++
    for (let i = first; i < to.length && to[i] <= start + reach; i++) gaps.push(to[i] - start)
  }
  const bins = new Array<number>(2 * reachBins + 1).fill(0)
  for (const gap of gaps) bins[Math.round(gap / binMs) + reachBins]++
  const near = bins.map((_, at) => bins.slice(Math.max(0, at - nearBins), at + nearBins + 1).reduce((sum, n) => sum + n, 0))
  let peak = reachBins
  near.forEach((count, at) => {
    if (count > near[peak] || count === near[peak] && Math.abs(at - reachBins) < Math.abs(peak - reachBins)) peak = at
  })
  const others = near.filter((_, at) => Math.abs(at - peak) > peakBins)
  const chance = others.reduce((sum, n) => sum + n, 0) / others.length
  const excess = near[peak] - chance
  const share = (at: number) => (near[at] - chance) / Math.max(1, size - chance)
  // Evenly spaced cues line up at many shifts, so one peak has to stand out from the rest.
  const clear = share(peak) >= 0.4 && excess * excess >= 36 * chance && Math.max(...others) - chance <= 0.6 * excess
  if (!clear) return { shiftMs: 0, matched: share(reachBins) >= 0.4 }
  let shiftMs = (peak - reachBins) * binMs
  for (let pass = 0; pass < 2; pass++) {
    const close = gaps.filter(gap => Math.abs(gap - shiftMs) <= (nearBins + 1) * binMs).sort((a, b) => a - b)
    shiftMs = close[close.length >> 1]
  }
  return { shiftMs: Math.abs(shiftMs) < 300 ? 0 : shiftMs, matched: true }
}

export function shiftCues(cues: readonly Subtitle[], ms: number): Subtitle[] {
  return cues.filter(cue => cue.end + ms > 0).map(cue => ({ ...cue, start: Math.max(0, cue.start + ms), end: cue.end + ms }))
}

export function cleanEnglish(text: string): string {
  return text.replace(/\[[^\]]*\]|\([^)]*\)|♪/g, ' ')
    .replace(/^[ \t]*(?:-[ \t]*)?[A-Z][A-Z0-9 .’'_-]*:[ \t]*/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
}

export function mergeBilingual(zh: readonly Subtitle[], en: readonly Subtitle[]): Cue[] {
  const english = en.map(({ start, end, text }) => ({ start, end, text: cleanEnglish(text) }))
    .filter(({ text }) => text)
    .sort((a, b) => a.start - b.start)
  const used = new Set<Subtitle>()
  let active: Subtitle[] = []
  let next = 0
  const cues: Cue[] = [...zh].sort((a, b) => a.start - b.start).map(({ start, end, text }) => {
    while (next < english.length && english[next].start < end) active.push(english[next++])
    active = active.filter(cue => cue.end > start)
    const overlapping = active.filter(cue => {
      const overlap = Math.min(end, cue.end) - Math.max(start, cue.start)
      return overlap > 0 && overlap >= 0.4 * Math.min(end - start, cue.end - cue.start)
    })
    for (const cue of overlapping) used.add(cue)
    const cue: Cue = { start, end, zh: text }
    if (overlapping.length) cue.en = overlapping.map(cue => cue.text).join('\n')
    return cue
  })
  for (const cue of english) {
    if (!used.has(cue)) cues.push({ start: cue.start, end: cue.end, en: cue.text })
  }
  return cues.sort((a, b) => a.start - b.start)
}

export function toTrack(meta: Omit<Track, 'cues' | 'durationMs'> & { durationMs?: number }, cues: readonly Cue[]): Track {
  const durationMs = meta.durationMs ?? cues.reduce((end, cue) => Math.max(end, cue.end), 0)
  return { ...meta, durationMs, cues: [...cues].sort((a, b) => a.start - b.start) }
}

function displayWidth(char: string): number {
  if (/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\u302a-\u302f\u3099-\u309a\ufe00-\ufe0f\ufe20-\ufe2f\u{e0100}-\u{e01ef}]/u.test(char)) return 0
  const point = char.codePointAt(0)!
  const wide = (point >= 0x1100 && point <= 0x115f) || point === 0x2329 || point === 0x232a
    || (point >= 0x2e80 && point <= 0xa4cf && point !== 0x303f)
    || (point >= 0xac00 && point <= 0xd7a3) || (point >= 0xf900 && point <= 0xfaff)
    || (point >= 0xfe10 && point <= 0xfe19) || (point >= 0xfe30 && point <= 0xfe6f)
    || (point >= 0xff01 && point <= 0xff60) || (point >= 0xffe0 && point <= 0xffe6)
    || (point >= 0x1f300 && point <= 0x1faff) || (point >= 0x20000 && point <= 0x3fffd)
  return wide ? 1 : 0.5
}

export function splitForDisplay(text: string, maxCharsPerLine: number, maxLines: number): string {
  const chars = [...text.replace(/\r\n?/g, '\n')]
  const lines: string[] = []
  let start = 0
  for (let line = 1; line < maxLines && start < chars.length; line++) {
    let width = 0
    let afterPunctuation = start
    let end = start
    for (; end < chars.length && chars[end] !== '\n'; end++) {
      const nextWidth = width + displayWidth(chars[end])
      if (end > start && nextWidth > maxCharsPerLine) break
      width = nextWidth
      if (/[，。！？、；：,.!?;:\s]/u.test(chars[end])) afterPunctuation = end + 1
    }
    if (end === chars.length) break
    if (chars[end] === '\n') {
      lines.push(chars.slice(start, end).join(''))
      start = end + 1
    } else {
      if (afterPunctuation > start) end = afterPunctuation
      else if (end > start + 1 && /[，。！？、；：,.!?;:）】》]/u.test(chars[end])
        && displayWidth(chars[end - 1]) + displayWidth(chars[end]) <= maxCharsPerLine) end--
      lines.push(chars.slice(start, end).join(''))
      start = end
    }
  }
  lines.push(chars.slice(start).join('').replace(/\n/g, ' '))
  return lines.join('\n')
}
