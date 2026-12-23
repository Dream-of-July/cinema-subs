import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanEnglish, decodeSubtitleBytes, estimateShift, isChinese, mergeBilingual, parseSubtitles, shiftCues, splitForDisplay, splitLanguages, toTrack,
} from '../src/core/subtitle.ts'
import { AppError } from '../src/core/types.ts'

test('parses SRT without requiring sequence numbers, drops invalid cues and sorts', () => {
  const input = '\uFEFF7\r\n00:00:07,100 --> 00:00:08,500\r\n<i>先</i>\r\n{\\an8}后\r\n\r\n'
    + '00:00:00.250 --> 00:00:01.300\r\n开始\r\n \r\n'
    + '00:00:02,000 --> 00:00:02,000\r\n丢弃\r\n\r\n'
    + '00:00:04,000 --> 00:00:05,000\r\n<i></i>'
  assert.deepEqual(parseSubtitles(input), [
    { start: 250, end: 1300, text: '开始' },
    { start: 7100, end: 8500, text: '先\n后' },
  ])
})

test('parses WebVTT timestamps, named cues and settings', () => {
  const input = 'WEBVTT\n\nNOTE\n00:00.000 --> 00:01.000\n说明\n\n'
    + 'opening\n00:01.000 --> 00:02.000 line:90%\n<v Narrator>Test <00:01.500><c.a>signal</c>\nnext line'
  assert.deepEqual(parseSubtitles(input), [{ start: 1000, end: 2000, text: 'Test signal\nnext line' }])
})

test('decodes UTF-8 and both UTF-16 byte orders with BOM', () => {
  assert.equal(decodeSubtitleBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0xe5, 0xad, 0x97])), '字')
  assert.equal(decodeSubtitleBytes(new TextEncoder().encode('字幕')), '字幕')
  assert.equal(decodeSubtitleBytes(new Uint8Array([0xff, 0xfe, 0x57, 0x5b])), '字')
  assert.equal(decodeSubtitleBytes(new Uint8Array([0xfe, 0xff, 0x5b, 0x57])), '字')
  assert.throws(() => decodeSubtitleBytes(new Uint8Array([0xc0, 0xaf])), {
    code: 'SUBTITLE_ENCODING',
  })
  assert.throws(() => decodeSubtitleBytes(new Uint8Array([0xff, 0xfe, 0x00])), AppError)
})

test('accepts an injected TextDecoder when the runtime does not expose one', () => {
  const decoder = globalThis.TextDecoder
  try {
    Object.defineProperty(globalThis, 'TextDecoder', { configurable: true, value: undefined, writable: true })
    assert.equal(decodeSubtitleBytes(new Uint8Array([0x41]), decoder), 'A')
    assert.throws(() => decodeSubtitleBytes(new Uint8Array([0x41])), { code: 'SUBTITLE_ENCODING' })
  } finally {
    Object.defineProperty(globalThis, 'TextDecoder', { configurable: true, value: decoder, writable: true })
  }
})

test('cleans SDH markings and detects Han characters', () => {
  assert.equal(cleanEnglish('[alarm] PILOT 2: ♪Bring tea (softly)\n- COPILOT: Please.♪'), 'Bring tea\nPlease.')
  assert.equal(isChinese('test字'), true)
  assert.equal(isChinese('かな English Ａ'), false)
})

test('merges qualifying overlaps even when one English cue covers two Chinese cues', () => {
  const zh = [
    { start: 2100, end: 3100, text: '第二句' },
    { start: 1100, end: 2100, text: '第一句' },
    { start: 4000, end: 5000, text: '第三句' },
  ]
  const en = [
    { start: 1600, end: 2600, text: '[knock] VOICE: Shared.' },
    { start: 4500, end: 4900, text: 'Wait.' },
    { start: 4900, end: 5900, text: 'Afterwards.' },
    { start: 4900, end: 5150, text: 'Exactly forty percent.' },
    { start: 100, end: 150, text: 'Opening.' },
    { start: 5900, end: 6000, text: '[applause]' },
  ]
  const cues = mergeBilingual(zh, en)
  assert.deepEqual(cues, [
    { start: 100, end: 150, en: 'Opening.' },
    { start: 1100, end: 2100, zh: '第一句', en: 'Shared.' },
    { start: 2100, end: 3100, zh: '第二句', en: 'Shared.' },
    { start: 4000, end: 5000, zh: '第三句', en: 'Wait.\nExactly forty percent.' },
    { start: 4900, end: 5900, en: 'Afterwards.' },
  ])
  assert.equal(toTrack({ id: 'demo', title: '示例' }, cues).durationMs, 5900)
  assert.equal(toTrack({ id: 'demo', title: '示例', durationMs: 7000 }, cues).durationMs, 7000)
})

test('wraps at punctuation, counts half-width characters and keeps overflow', () => {
  assert.equal(splitForDisplay('甲乙，丙丁戊', 4, 2), '甲乙，\n丙丁戊')
  assert.equal(splitForDisplay('甲乙，丙', 2, 3), '甲\n乙，\n丙')
  assert.equal(splitForDisplay('甲AB乙丙丁戊', 2, 2), '甲AB\n乙丙丁戊')
  assert.equal(splitForDisplay('甲Ａ乙', 2, 3), '甲Ａ\n乙')
  assert.equal(splitForDisplay('甲\n乙\n丙', 8, 2), '甲\n乙 丙')
  assert.equal(splitForDisplay('𠀀乙', 1, 2), '𠀀\n乙')
  assert.equal(splitForDisplay('', 4, 2), '')
})

const lines = (...texts: string[]) => texts.map((text, i) => ({ start: i * 3000, end: i * 3000 + 2000, text }))

test('splits a bilingual file by line in either order and keeps the timing', () => {
  const cues = lines('把灯打开\nTurn on the lamp', 'Where is the boat?\n船在哪里？', '叫 Milo 过来\nCall Milo over',
    '- 有几个？\n- 42\n- How many?\n- 42', '（钟声）', 'Good night')
  const split = splitLanguages(cues)
  assert.equal(split.language, 'both')
  assert.deepEqual(split.zh.map(cue => cue.text), ['把灯打开', '船在哪里？', '叫 Milo 过来', '- 有几个？\n- 42', '（钟声）'])
  assert.deepEqual(split.en.map(cue => cue.text), ['Turn on the lamp', 'Where is the boat?', 'Call Milo over', '- How many?\n- 42', 'Good night'])
  assert.deepEqual(split.en[1], { start: 3000, end: 5000, text: 'Where is the boat?' })
})

test('a stray credit line or a few mixed cues do not change the language of a file', () => {
  const english = lines('字幕：某某字幕组', 'Turn on the lamp', 'Where is the boat?', 'Good night')
  assert.deepEqual(splitLanguages(english), { language: 'en', zh: [], en: english })
  const chinese = lines('Subtitles by Nobody', '把灯打开', '船在哪里？', '好\nOK', '晚安')
  assert.deepEqual(splitLanguages(chinese), { language: 'zh', zh: chinese, en: [] })
})

/** Repeatable film-like timing: speech with short gaps and a pause now and then. */
function timeline(count: number, seed: number) {
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  let at = 20_000
  return Array.from({ length: count }, (_, i) => {
    const start = Math.round(at)
    const end = Math.round(start + 900 + random() * 3000)
    at = end + random() * (random() < 0.12 ? 25_000 : 900)
    return { start, end, text: `line ${i}` }
  })
}

test('finds the constant shift between two versions despite loose timing and missing lines', () => {
  const en = timeline(2500, 7)
  const loose = en.filter((_, i) => i % 6).map((cue, i) => ({ ...cue, start: cue.start + (i * 7919 % 601) - 300 }))
  for (const offset of [8000, -23_456, 58_000]) {
    assert.deepEqual(estimateShift(shiftCues(en, offset), en), { shiftMs: -offset, matched: true })
    const { shiftMs, matched } = estimateShift(shiftCues(loose, offset), en)
    assert.ok(matched && Math.abs(shiftMs + offset) < 50, `${offset}: ${shiftMs}`)
  }
  assert.deepEqual(estimateShift(loose, en), { shiftMs: 0, matched: true })
  const started = performance.now()
  estimateShift(loose, en)
  assert.ok(performance.now() - started < 300)
})

test('leaves timing alone when the evidence is unclear and reports files that never match', () => {
  const en = timeline(1200, 7)
  assert.deepEqual(estimateShift(timeline(1200, 8), en), { shiftMs: 0, matched: false })
  const faster = en.map(cue => ({ ...cue, start: cue.start * 0.96, end: cue.end * 0.96 }))
  assert.deepEqual(estimateShift(faster, en), { shiftMs: 0, matched: false })
  // Evenly spaced cues match at every multiple of the spacing.
  const even = Array.from({ length: 400 }, (_, i) => ({ start: i * 5000, end: i * 5000 + 2000, text: 'tick' }))
  assert.deepEqual(estimateShift(even, even), { shiftMs: 0, matched: true })
  assert.deepEqual(estimateShift(shiftCues(even, 7000), even), { shiftMs: 0, matched: false })
  assert.deepEqual(estimateShift(en.slice(0, 10), timeline(10, 8)), { shiftMs: 0, matched: true })
})

test('shifting drops cues that end before the film starts', () => {
  assert.deepEqual(shiftCues(lines('一', '二', '三'), -4000), [
    { start: 0, end: 1000, text: '二' }, { start: 2000, end: 4000, text: '三' },
  ])
})
