import { AppError, type Cue, type Track } from './types.ts'

export interface Subtitle {
  start: number
  end: number
  text: string
}

const STAMP = String.raw`(?:(\d{1,3})\s*[:：]\s*)?(\d{1,3})\s*[:：]\s*(\d{1,2})(?:\s*[,.:，．]\s*(\d{1,3}))?`
const TIMING = new RegExp(String.raw`^\s*${STAMP}\s*(?:[-—–]+>|→)\s*${STAMP}(?:\s.*)?$`)

const stamp = (h: string | undefined, m: string, s: string, fraction = ''): number =>
  (Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(fraction.padEnd(3, '0'))

function clean(text: string): string {
  return text.replace(/<\/?[a-z][^<>]*>/gi, '').replace(/<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/g, '').replace(/\{\\[^}]*\}/g, '')
    .replace(/\\N/gi, '\n').replace(/\\h|&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .split('\n').map(line => line.trim()).filter(Boolean).join('\n')
}

/** 画面上的招牌、标题：放在顶上，或指定了位置 */
const SIGN = /\{[^}]*\\(?:an[789]|pos|move)\b/

function parseAss(lines: string[]): Subtitle[] {
  let fields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text']
  const spoken: Subtitle[] = [], signs: Subtitle[] = []
  let events = false
  for (const line of lines) {
    if (/^\s*\[/.test(line)) events = /^\s*\[events\]/i.test(line)
    const [, kind, rest] = /^\s*(format|dialogue)\s*:\s*(.*)$/i.exec(line) ?? []
    if (!kind) continue
    if (kind.toLowerCase() === 'format') { if (events) fields = rest.toLowerCase().split(',').map(name => name.trim()); continue }
    const parts = rest.split(','), cell = (name: string) => parts[fields.indexOf(name)] ?? ''
    const text = parts.slice(fields.length - 1).join(',')
    const from = new RegExp(`^\\s*${STAMP}\\s*$`).exec(cell('start')), to = new RegExp(`^\\s*${STAMP}\\s*$`).exec(cell('end'))
    // 大括号里是样式和制作者的备注，播放时都不显示
    const shown = text.replace(/\{[^}]*\}/g, '')
    // \p1 是画图形的坐标，不是台词
    if (!from || !to || !clean(shown) || /\{[^}]*\\p[1-9]/.test(text)) continue
    const cue = { start: stamp(from[1], from[2], from[3], from[4]), end: stamp(to[1], to[2], to[3], to[4]), text: shown }
    if (SIGN.test(text)) signs.push(cue); else spoken.push(cue)
  }
  // 眼镜上一次只显示一条，招牌会把同时说的台词挤掉，所以让给台词。和台词时间一样、语言不同的是放在顶上的译文，留着
  const byStart = (a: Subtitle, b: Subtitle) => a.start - b.start
  spoken.sort(byStart)
  let first = 0
  return [...spoken, ...signs.sort(byStart).filter(sign => {
    while (spoken[first]?.end <= sign.start) first++
    const over: Subtitle[] = []
    for (let i = first; spoken[i]?.start < sign.end; i++) if (spoken[i].end > sign.start) over.push(spoken[i])
    return !over.length || over.some(cue => cue.start === sign.start && cue.end === sign.end && isChinese(cue.text) !== isChinese(sign.text))
  })]
}

/** 逐行找时间轴，不靠空行分块：缺空行、多空行、正文夹空行都不丢 */
function parseSrt(lines: string[]): Subtitle[] {
  const at: number[] = []
  lines.forEach((line, i) => { if (TIMING.test(line)) at.push(i) })
  const above = (i: number) => { while (--i >= 0 && !lines[i].trim()); return i }
  const numbered = at.filter(i => /^\s*\d+\s*$/.test(lines[above(i)] ?? '')).length > at.length * 0.8
  return at.map((i, k) => {
    const m = TIMING.exec(lines[i])!
    const next = at[k + 1]
    const stop = next === undefined ? lines.length : numbered && above(next) > i && /^\s*\d+\s*$/.test(lines[above(next)]) ? above(next) : next
    return { start: stamp(m[1], m[2], m[3], m[4]), end: stamp(m[5], m[6], m[7], m[8]), text: lines.slice(i + 1, stop).join('\n') }
  })
}

function parseVtt(raw: string): Subtitle[] {
  return raw.split(/\n(?:[^\S\n]*\n)+/).flatMap(block => {
    const lines = block.split('\n')
    if (/^\s*(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) return []
    return parseSrt(lines.slice(TIMING.test(lines[0]) ? 0 : 1))
  })
}

export function parseSubtitles(source: string): Subtitle[] {
  // eslint-disable-next-line no-control-regex
  const raw = source.replace(/[\0\u200b\u200e\u200f\u202a-\u202e\u2060\ufeff]/g, '').replace(/\r+\n|\r/g, '\n').trim()
  const lines = raw.split('\n')
  // 台词也可能以「Dialogue:」开头，按 ASS 读不出东西就接着按别的格式读
  const ass = /^\s*Dialogue\s*:/im.test(raw) ? parseAss(lines) : []
  const found = ass.length ? ass : /^WEBVTT/.test(raw) ? parseVtt(raw) : parseSrt(lines)
  const sorted = found.map(cue => ({ ...cue, text: clean(cue.text) })).filter(cue => cue.text && cue.end > cue.start).sort((a, b) => a.start - b.start || a.end - b.end)
  // 中英文分成两条、时间相同的，合成一条；重复的描边层去掉
  const merged: Subtitle[] = []
  for (const cue of sorted) {
    const last = merged.at(-1)
    if (last?.start !== cue.start || last.end !== cue.end) merged.push(cue)
    else if (!`\n${last.text}\n`.includes(`\n${cue.text}\n`)) last.text += '\n' + cue.text
  }
  return merged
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

/** Chinese followed by at least two English words on one line, or the other way round. */
const ONE_LINE = [/^(.*[\u3400-\u9fff，。！？…”』」）、~～])\s*([-–"'“‘[(]*[A-Za-z][^\u3400-\u9fff]*\s[^\u3400-\u9fff]*)$/, /^([^\u3400-\u9fff]*[A-Za-z][^\u3400-\u9fff]*\s[^\u3400-\u9fff]*?)\s+(\S*[\u3400-\u9fff].*)$/]

/** Some bilingual files keep both languages on one line. Only trusted when most of the file looks like that. */
function breakLines(cues: readonly Subtitle[]): readonly Subtitle[] {
  for (const pattern of ONE_LINE) {
    const single = cues.filter(cue => !cue.text.includes('\n') && pattern.test(cue.text))
    if (single.length && single.length >= cues.length * 0.6) return cues.map(cue => ({ ...cue, text: cue.text.replace(pattern, '$1\n$2') }))
  }
  return cues
}

type Kind = 'zh' | 'en' | undefined

function divide(cues: readonly Subtitle[], kinds: readonly Kind[][]): { zh: Subtitle[]; en: Subtitle[] } {
  const zh: Subtitle[] = []
  const en: Subtitle[] = []
  cues.forEach((cue, at) => {
    const parts = { zh: [] as string[], en: [] as string[] }
    // A line without letters, such as "42" or "...", stays with the line before it.
    let kind = kinds[at].find(Boolean) ?? 'zh'
    cue.text.split('\n').forEach((line, i) => {
      kind = kinds[at][i] ?? kind
      parts[kind].push(line)
    })
    if (parts.zh.length) zh.push({ ...cue, text: parts.zh.join('\n') })
    if (parts.en.length) en.push({ ...cue, text: parts.en.join('\n') })
  })
  return { zh, en }
}

/** Sorts a file into Chinese and English. Cues holding both are split by line and keep their timing. */
export function splitLanguages(source: readonly Subtitle[]): { language: 'zh' | 'en' | 'both'; zh: Subtitle[]; en: Subtitle[] } {
  const cues = breakLines(source)
  const kinds = cues.map(cue => cue.text.split('\n').map((line): Kind =>
    isChinese(line) ? 'zh' : /[A-Za-z\u00c0-\u024f]/.test(line) ? 'en' : undefined))
  const split = divide(cues, kinds)
  // 中英文可以在同一条里，也可以各自成条、时间差一点。三分之一以上的台词两种都有才算双语：招牌、片头署名没有这么多
  const lines = mergeBilingual(split.zh, split.en)
  const paired = lines.filter(cue => cue.zh && cue.en).length
  const han = cues.filter((_, i) => kinds[i].includes('zh'))
  if (!paired || paired * 3 < lines.length) return han.length * 2 > cues.length ? { language: 'zh', zh: [...cues], en: [] } : { language: 'en', zh: [], en: [...cues] }

  // 「42」「OK」这样的中文行认不出来：没有汉字又不止一行的，按这份文件平常的行序分。同时另有中文的，是单独成条的英文
  const both = kinds.filter(kind => kind.includes('zh') && kind.includes('en'))
  const zhFirst = both.filter(kind => kind.indexOf('zh') < kind.indexOf('en')).length * 2 > both.length
  if (both.length * 2 < han.length) return { language: 'both', ...split }
  return { language: 'both', ...divide(cues, kinds.map((kind, at) => {
    const half = kind.length >> 1
    if (!half || kind.includes('zh') || han.some(cue => overlaps(cue, cues[at]))) return kind
    const inZh = (i: number) => zhFirst ? i < half : i >= kind.length - half
    // 有完整英文单词、又没有中文标点的，是没译的英文，不是中文行
    if (cues[at].text.split('\n').some((line, i) => inZh(i) && /[a-z]{3}/.test(line) && !/[\u3000-\u303f\uff00-\uffef]/.test(line))) return kind
    return kind.map((_, i) => inZh(i) ? 'zh' : 'en')
  })) }
}

/** Fewer lines than this do not show a frame rate. */
const enoughCues = 100

/**
 * How fast the film in a cinema, 24 frames a second, runs through subtitles made for 23.976.
 * Subtitles are cut on frames, so their times sit on the grid of the frame rate they were made
 * for. 1 when that grid is not 23.976 or there is none: the file then keeps real time.
 * A track says so itself; one saved by an older version does not, and is judged by its cues.
 */
export function cinemaSpeed(source: readonly { start: number }[] | { speed?: number; cues: readonly { start: number }[] }): number {
  if ('speed' in source && source.speed) return source.speed
  const cues = 'cues' in source ? source.cues : source
  if (cues.length < enoughCues) return 1
  let x = 0
  let y = 0
  for (const { start } of cues) {
    const phase = 2 * Math.PI * start * 24 / 1001
    x += Math.cos(phase)
    y += Math.sin(phase)
  }
  return Math.hypot(x, y) > 0.3 * cues.length ? 1.001 : 1
}

/** Cut on 25 fps frames, as European discs are. Files rounded to coarse times fit any grid and do not count. */
export function cutAt25(cues: readonly { start: number }[]): boolean {
  if (cues.length < 100) return false
  let x = 0
  let y = 0
  let coarse = 0
  for (const { start } of cues) {
    const phase = 2 * Math.PI * start / 40
    x += Math.cos(phase)
    y += Math.sin(phase)
    if (start % 200 === 0) coarse++
  }
  return Math.hypot(x, y) > 0.6 * cues.length && coarse < 0.5 * cues.length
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

/** Two cues belong together when they share at least 40% of the shorter one. */
function overlaps(a: Subtitle, b: Subtitle): boolean {
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start)
  return overlap > 0 && overlap >= 0.4 * Math.min(a.end - a.start, b.end - b.start)
}

/** 合并后开头跟着中文走，手打时间的中文看不出帧率。所以合并前先按英文定好影院速度，由 toTrack 存进影片 */
const speeds = new WeakMap<readonly Cue[], number>()

export function mergeBilingual(zh: readonly Subtitle[], en: readonly Subtitle[]): Cue[] {
  const english = en.map(({ start, end, text }) => ({ start, end, text: cleanEnglish(text) }))
    .filter(({ text }) => text)
    .sort((a, b) => a.start - b.start)
  const used = new Set<Subtitle>()
  let active: Subtitle[] = []
  let next = 0
  const cues: Cue[] = [...zh].sort((a, b) => a.start - b.start).map(own => {
    const { start, end, text } = own
    while (next < english.length && english[next].start < end) active.push(english[next++])
    active = active.filter(cue => cue.end > start)
    const overlapping = active.filter(cue => overlaps(own, cue))
    for (const cue of overlapping) used.add(cue)
    const cue: Cue = { start, end, zh: text }
    if (overlapping.length) cue.en = overlapping.map(cue => cue.text).join('\n')
    return cue
  })
  for (const cue of english) {
    if (!used.has(cue)) cues.push({ start: cue.start, end: cue.end, en: cue.text })
  }
  const timed = en.length < enoughCues ? zh : en
  if (timed.length >= enoughCues) speeds.set(cues, cinemaSpeed(timed))
  return cues.sort((a, b) => a.start - b.start)
}

/** speed：影院里该走多快，见 cinemaSpeed。太短看不出来的没有 */
export function toTrack(meta: Omit<Track, 'cues' | 'durationMs'> & { durationMs?: number }, cues: readonly Cue[]): Track {
  const durationMs = meta.durationMs ?? cues.reduce((end, cue) => Math.max(end, cue.end), 0)
  const speed = speeds.get(cues)
  return { ...meta, durationMs, ...(speed ? { speed } : {}), cues: [...cues].sort((a, b) => a.start - b.start) }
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

/** 行首不能放的：收尾标点，和离不开前一个字的虚词 */
const NOT_FIRST = /[，。！？、；：…）」』”’》】,.!?;:)\]%]/u
const CLINGS = /[的了吗呢吧啊呀着过们地得]/u
/** 常见的两字词，尽量不从中间断开 */
const PAIRS = /什么|怎么|我们|你们|他们|她们|没有|知道|因为|所以|如果|但是|可以|自己|现在|这个|那个|这里|那里|时候|已经|一个|不是|就是|还是|觉得|应该|可能|需要|究竟|到底/u

/** 在 at 前面断开有多别扭。0 是标点后面，最自然 */
function breakCost(chars: readonly string[], at: number): number {
  const before = chars[at - 1]!, after = chars[at]!
  if (NOT_FIRST.test(after) || /[（「『“‘《【(\[]/u.test(before)) return 40
  if (/[，。！？、；：…,.!?;:]/u.test(before) && !/[\d.,]/.test(after)) return 0
  if (before === ' ' || after === ' ') return 2
  if (/[\p{Script=Latin}\d.,'’-]/u.test(before) && /[\p{Script=Latin}\d.,'’-]/u.test(after)) return 100
  return 4 + (CLINGS.test(after) ? 3 : 0) + (PAIRS.test(before + after) ? 3 : 0)
}

/**
 * 月之门的换行：行数最少，各行差不多长，优先断在标点后面。
 * 比月之门多一条：离标点太远就不迁就它。眼镜一屏可能只有一行，开头两三个字单独占一屏，后面就来不及读。
 */
export function balanceLines(text: string, maxCharsPerLine: number): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n').flatMap(line => {
    const chars = [...line.trim()], rows: string[] = []
    let start = 0
    while (start < chars.length) {
      const total = chars.slice(start).reduce((sum, char) => sum + displayWidth(char), 0)
      if (total <= maxCharsPerLine) { rows.push(chars.slice(start).join('')); break }
      const left = Math.ceil(total / maxCharsPerLine), target = total / left
      let cut = start + 1, best = Infinity
      for (let at = start + 1, width = 0; at < chars.length; at++) {
        width += displayWidth(chars[at - 1]!)
        if (width > maxCharsPerLine) break
        // 剩下的多出一行，和断得不自然一样要尽量避免
        const extra = total - width > (left - 1) * maxCharsPerLine ? 20 : 0
        const cost = Math.abs(width - target) + breakCost(chars, at) * Math.max(1, target / 10) + extra
        if (cost < best) { best = cost; cut = at }
      }
      rows.push(chars.slice(start, cut).join('').trim())
      start = cut
      while (chars[start] === ' ') start++
    }
    return rows
  }).filter(Boolean)
}
