import {balanceLines} from '../core/subtitle.ts'
import type {Cue} from '../core/types.ts'

/** 眼镜画布与安全区，取自雷鸟 iO 眼镜 UI 指南 */
export const CANVAS = {width: 540, height: 220, padX: 16, padY: 8}
export const LINE_RATIO = 1.35

export interface CaptionLayout {fontSize: number; lines: number; showEnglish: boolean}

export function charsPerLine(fontSize: number): number {
  return Math.max(6, Math.floor((CANVAS.width - CANVAS.padX * 2) / fontSize))
}

/** 按当前字号能放下几行，防止大字号加英文时超出安全区 */
export function usableLines({fontSize, lines, showEnglish}: CaptionLayout): number {
  const room = CANVAS.height - CANVAS.padY * 2 - (showEnglish ? englishHeight() : 0)
  return Math.max(1, Math.min(lines, Math.floor(room / (fontSize * LINE_RATIO))))
}

export const ENGLISH_SIZE = 20
export function englishHeight(): number { return Math.ceil(ENGLISH_SIZE * LINE_RATIO) }

export function blockHeight(layout: CaptionLayout): number {
  return Math.ceil(usableLines(layout) * layout.fontSize * LINE_RATIO) + (layout.showEnglish ? englishHeight() : 0)
}

/** height：0 为最低，100 为最高 */
export function blockTop(layout: CaptionLayout, height: number): number {
  const room = CANVAS.height - CANVAS.padY * 2 - blockHeight(layout)
  return CANVAS.padY + Math.round(Math.max(0, room) * (1 - Math.min(100, Math.max(0, height)) / 100))
}

function joinShort(text: string, most: number): string {
  return text.split('\n').reduce((all, line) => {
    const last = all.slice(all.lastIndexOf('\n') + 1)
    return all + (balanceLines(`${last}  ${line}`, most).length === 1 ? '  ' : '\n') + line
  })
}

/** 放不下的长句拆成几屏，不丢字也不缩字 */
export function paginate(text: string, fontSize: number, lines: number): string[] {
  const most = charsPerLine(fontSize)
  // 只显示一行时，字幕自带的换行会变成翻屏：放得下就并成一行
  const rows = balanceLines(lines === 1 ? joinShort(text, most) : text, most)
  const pages: string[] = []
  for (let i = 0; i < rows.length; i += lines) pages.push(rows.slice(i, i + lines).join('\n'))
  return pages.length ? pages : ['']
}

/** 要读的字：不算空白和标点 */
const readable = (text: string): number => text.replace(/[\s\p{P}\p{S}]/gu, '').length

/** 要读多久，按相当于几个汉字算。拼音文字一个字母快得多：字幕行业常用每秒 17 个字符左右 */
const reading = (text: string): number => readable(text) * (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3\uf900-\ufaff]/.test(text) ? 1 : 0.75)

/** 现在该显示第几屏、到什么时候翻页。每屏按字数分时间，另加一点换屏后找到开头的工夫 */
export function pageAt(cue: {start: number; end: number}, pages: readonly string[], at: number): {index: number; until: number} {
  const weights = pages.map(page => readable(page) + 2), total = weights.reduce((sum, n) => sum + n, 0)
  let passed = 0
  for (let index = 0; index < pages.length - 1; index++) {
    passed += weights[index]!
    const until = cue.start + (cue.end - cue.start) * passed / total
    if (at < until) return {index, until}
  }
  return {index: pages.length - 1, until: cue.end}
}

/** 月之门的停留标准：每秒 11 个汉字，最短 0.9 秒，最多多留 1.5 秒，和下一句之间空 0.08 秒 */
const READ = {perSecond: 11, least: 900, most: 6000, extend: 1500, gap: 80}

/** 一闪而过的中文在后面的空当里多留一会儿。开头不动，所以不影响和声音对齐 */
export function holdForReading(cues: readonly Cue[]): Cue[] {
  const starts = cues.filter(cue => cue.zh?.trim()).map(cue => cue.start).sort((a, b) => a - b)
  return cues.map(cue => {
    if (!cue.zh?.trim()) return cue
    const need = Math.min(READ.most, Math.max(READ.least, Math.round(reading(cue.zh) / READ.perSecond * 1000)))
    const next = starts.find(start => start > cue.start) ?? Infinity
    const end = Math.min(cue.start + need, cue.end + READ.extend, next - READ.gap)
    return end > cue.end ? {...cue, end} : cue
  })
}

export function formatTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}
