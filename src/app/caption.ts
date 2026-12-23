import {splitForDisplay} from '../core/subtitle.ts'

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

/** 放不下的长句拆成几屏，不丢字也不缩字 */
export function paginate(text: string, fontSize: number, lines: number): string[] {
  const rows = splitForDisplay(text, charsPerLine(fontSize), 99).split('\n').filter(Boolean)
  const pages: string[] = []
  for (let i = 0; i < rows.length; i += lines) pages.push(rows.slice(i, i + lines).join('\n'))
  return pages.length ? pages : ['']
}

export function formatTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}

/** 接受 1:23:45、83:45、83 分钟 */
export function parseTime(text: string): number | null {
  const parts = text.trim().split(/[:：.]/)
  if (!parts.length || parts.length > 3 || parts.some(p => !/^\d{1,3}$/.test(p))) return null
  const n = parts.map(Number)
  if (n.length === 1) return n[0]! * 60000
  if (n.slice(1).some(v => v > 59)) return null
  return (n.length === 2 ? n[0]! * 60 + n[1]! : n[0]! * 3600 + n[1]! * 60 + n[2]!) * 1000
}
