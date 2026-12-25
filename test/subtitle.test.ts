import test from 'node:test'
import assert from 'node:assert/strict'
import {
  balanceLines, cinemaSpeed, cleanEnglish, decodeSubtitleBytes, estimateShift, isChinese, mergeBilingual, parseSubtitles, shiftCues, splitLanguages, toTrack, withoutMusicMarks } from '../src/core/subtitle.ts'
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

test('reads the sloppy timings found in real files', () => {
  for (const timing of ['0:0:1,5 --> 0:0:2,0', '00:00:01.500 -> 00:00:02.000', '00:00:01，500 --> 00:00:02，000', '00:00:01,500-->00:00:02,000', '00 : 00 : 01 , 500 --> 00 : 00 : 02 , 000']) {
    assert.deepEqual(parseSubtitles(`1\n${timing}\nHello there`), [{ start: 1500, end: 2000, text: 'Hello there' }], timing)
  }
  const crowded = '1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\n\nTwo\n\nstill two\n3\n00:00:05,000 --> 00:00:06,000\n42'
  assert.deepEqual(parseSubtitles(crowded).map(cue => cue.text), ['One', 'Two\nstill two', '42'])
})

test('splits lines that hold Chinese and English side by side', () => {
  const cues = ['晚安，船长。 Good night, captain.', '船在哪里？Where is the boat?', '42'].map((text, i) => ({ start: i * 1000, end: i * 1000 + 900, text }))
  const { language, zh, en } = splitLanguages(cues)
  assert.equal(language, 'both')
  assert.deepEqual([zh[0]!.text, en[0]!.text, zh[1]!.text, en[1]!.text], ['晚安，船长。', 'Good night, captain.', '船在哪里？', 'Where is the boat?'])
  const plain = [{ start: 0, end: 900, text: '他在 New York 工作' }, { start: 1000, end: 1900, text: '你好' }]
  assert.equal(splitLanguages(plain).language, 'zh')
})

test('subtitles cut on 23.976 fps frames run slightly fast in a cinema, all others in real time', () => {
  let seed = 7
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  const times = Array.from({ length: 1500 }, (_, i) => i * 4000 + random() * 3000)
  const onGrid = (fps: number, share = 1) => times.map(ms => ({ start: random() < share ? Math.round(Math.round(ms * fps / 1000) * 1000 / fps + 337) : Math.round(ms) }))
  assert.equal(cinemaSpeed(onGrid(24000 / 1001)), 1.001)
  assert.equal(cinemaSpeed(onGrid(24000 / 1001, 0.5)), 1.001, 'half of the lines moved by hand')
  for (const fps of [24, 25, 30000 / 1001, 30, 10]) assert.equal(cinemaSpeed(onGrid(fps)), 1, String(fps))
  assert.equal(cinemaSpeed(times.map(start => ({ start: Math.round(start) }))), 1)
  assert.equal(cinemaSpeed(onGrid(24000 / 1001).slice(0, 50)), 1, 'too few to tell')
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

test('wraps at punctuation, counts half-width characters and keeps every character', () => {
  assert.deepEqual(balanceLines('甲乙，丙丁戊', 4), ['甲乙，', '丙丁戊'])
  assert.deepEqual(balanceLines('甲乙，丙', 2), ['甲', '乙，', '丙'])
  assert.deepEqual(balanceLines('甲AB乙', 2), ['甲', 'AB乙'])
  assert.deepEqual(balanceLines('甲Ａ乙', 2), ['甲', 'Ａ乙'])
  assert.deepEqual(balanceLines('甲\n乙\n丙', 8), ['甲', '乙', '丙'])
  assert.deepEqual(balanceLines('𠀀乙', 1), ['𠀀', '乙'])
  assert.deepEqual(balanceLines('', 4), [])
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

const clockTime = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
const srt = (cues: { start: number; end: number; text: string }[]) =>
  cues.map(({ start, end, text }, i) => `${i + 1}\n${clockTime(start)} --> ${clockTime(end)}\n${text}`).join('\n\n')

test('a bilingual file keeps both languages when they are separate cues with slightly different times', () => {
  const zh = Array.from({ length: 60 }, (_, i) => `自造第${i}句`), en = zh.map((_, i) => i % 5 ? `Made up line ${i}` : `Made up line ${i}\nin two rows`)
  for (const equal of [0, 0.5, 0.75, 1]) for (const late of [125, -125]) {
    const cues = zh.flatMap((text, i) => {
      const start = 5000 + i * 2600, moved = i % 4 < equal * 4 ? 0 : late
      return [{ start, end: start + 2500, text }, { start: start + moved, end: start + 2500 + moved, text: en[i]! }]
    })
    const split = splitLanguages(parseSubtitles(srt(cues)))
    assert.equal(split.language, 'both', `${equal} ${late}`)
    assert.deepEqual([split.zh.map(cue => cue.text), split.en.map(cue => cue.text)], [zh, en], `${equal} ${late}`)
    assert.deepEqual(mergeBilingual(split.zh, split.en).map(cue => [cue.zh, cue.en]), zh.map((text, i) => [text, en[i]]))
  }
})

test('signs and credits in the other language do not make a file bilingual', () => {
  const main = (text: (i: number) => string) => Array.from({ length: 60 }, (_, i) => ({ start: i * 3000, end: i * 3000 + 2000, text: text(i) }))
  const extra = (count: number, text: string, gap = 0) => Array.from({ length: count }, (_, i) => ({ start: i * 9000 + 300 + gap, end: i * 9000 + 900 + gap, text }))
  for (const cues of [[...main(i => `自造第${i}句`), ...extra(12, 'PIER NINE')], [...main(i => `自造第${i}句`), ...extra(20, 'Hey!', 1900)]]) {
    const split = splitLanguages(parseSubtitles(srt(cues)))
    assert.deepEqual([split.language, split.zh.length, split.en.length], ['zh', cues.length, 0])
  }
  const english = splitLanguages(parseSubtitles(srt([...main(i => `Made up line ${i}`), ...extra(6, '字幕：某某字幕组')])))
  assert.deepEqual([english.language, english.zh.length, english.en.length], ['en', 0, 66])
})

test('a Chinese line without Han characters follows the usual line order of a bilingual file', () => {
  const pairs = [['把灯打开', 'Turn on the lamp'], ['42', '42'], ['船在哪里？', 'Where is the boat?'], ['OK', 'Okay.'], ['……', 'Well...'],
    ['Milo！', 'Milo, come over\nright now'], ['好', 'Fine'], ['- 42\n- OK', '- Forty-two.\n- Okay.'], ['晚安', 'Good night']]
  for (const flip of [false, true]) {
    const { language, zh, en } = splitLanguages(lines(...pairs.map(([a, b]) => flip ? `${b}\n${a}` : `${a}\n${b}`), 'See you'))
    assert.equal(language, 'both')
    assert.deepEqual(zh.map(cue => cue.text), pairs.map(([text]) => text))
    assert.deepEqual(en.map(cue => cue.text), [...pairs.map(([, text]) => text), 'See you'])
  }
})

test('the cinema speed comes from the English lines even when the Chinese ones are timed by hand', () => {
  const frame = 1001 / 24
  const onGrid = Array.from({ length: 400 }, (_, i) => { const start = Math.round((120 + i * 97) * frame); return { start, end: start + 2500, text: `Made up line ${i}` } })
  const byHand = onGrid.map((cue, i) => ({ start: cue.start + 20 + i * 7919 % 211, end: cue.end, text: `自造第${i}句` }))
  const meta = { id: 'demo', title: '示例' }
  const merged = mergeBilingual(byHand, onGrid)
  assert.equal(cinemaSpeed(merged), 1, 'the merged starts no longer show it')
  const track = toTrack(meta, merged)
  assert.equal(cinemaSpeed(track), 1.001)
  assert.equal(cinemaSpeed(JSON.parse(JSON.stringify({ ...track, zhMachine: true }))), 1.001, 'survives saving')
  assert.equal(cinemaSpeed(toTrack(meta, mergeBilingual(onGrid, byHand))), 1, 'English decides')
  assert.equal(cinemaSpeed(toTrack(meta, mergeBilingual(onGrid, []))), 1.001, 'Chinese alone')
  assert.equal(cinemaSpeed(toTrack(meta, mergeBilingual(onGrid, byHand.slice(0, 20)))), 1.001, 'too little English to tell')
  assert.equal(cinemaSpeed({ cues: onGrid }), 1.001, 'saved before the speed was stored')
  assert.equal('speed' in toTrack(meta, mergeBilingual(byHand.slice(0, 20), onGrid.slice(0, 20))), false)
})

const ass = (...events: [from: string, to: string, text: string][]) => '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
  + events.map(([from, to, text], i) => `Dialogue: ${i},0:00:${from},0:00:${to},Default,,0,0,0,,${text}`).join('\n')

test('ASS layers show a line once and comments in braces stay hidden', () => {
  assert.deepEqual(parseSubtitles(ass(['01.00', '02.00', '{\\bord3}把灯打开\\NTurn on the lamp'], ['01.00', '02.00', '把灯打开\\NTurn on the lamp'])),
    [{ start: 1000, end: 2000, text: '把灯打开\nTurn on the lamp' }])
  assert.deepEqual(parseSubtitles(ass(['01.00', '02.00', '{校对：这里是双关}走吧{TL note}'], ['03.00', '04.00', '{only a note}'])),
    [{ start: 1000, end: 2000, text: '走吧' }])
})

test('ASS signs give way to the spoken line they overlap and stay when they are alone', () => {
  for (const tag of ['\\an8', '\\fs20\\pos(320,40)', '\\move(0,0,9,9)\\an5']) {
    assert.deepEqual(parseSubtitles(ass(['02.00', '06.00', `{${tag}}九号码头`], ['01.00', '03.00', '别出声'], ['07.00', '08.00', `{${tag}}三天以后`])).map(cue => cue.text),
      ['别出声', '三天以后'], tag)
  }
  assert.equal(parseSubtitles(ass(['01.00', '03.00', '别出声'], ['02.00', '06.00', '{\\an2}有人来了'])).length, 2)
  // a translation placed at the top is not a sign
  assert.deepEqual(parseSubtitles(ass(['01.00', '03.00', '别出声'], ['01.00', '03.00', '{\\an8}Keep quiet'], ['02.90', '05.00', '有人来了'])).map(cue => cue.text),
    ['别出声\nKeep quiet', '有人来了'])
})

test('a spoken line that starts with "Dialogue:" does not turn SRT into ASS', () => {
  assert.deepEqual(parseSubtitles(srt(lines('Good night', 'Dialogue: a play in two acts'))).map(cue => cue.text), ['Good night', 'Dialogue: a play in two acts'])
})

test('an untranslated two-line sentence in a bilingual file stays English', () => {
  const cues = Array.from({ length: 12 }, (_, i) => ({ start: i * 3000, end: i * 3000 + 2000, text: i === 5 ? 'We should go\nback to the harbour' : i === 7 ? '42\nForty-two' : `第${i}句台词\nLine number ${i}` }))
  const { language, zh, en } = splitLanguages(cues)
  assert.equal(language, 'both')
  assert.ok(!zh.some(cue => /go|harbour/.test(cue.text)), JSON.stringify(zh))
  assert.ok(en.some(cue => /harbour/.test(cue.text)))
  assert.ok(zh.some(cue => cue.text === '42'))
})

test('doubtful hearings survive pairing with the translation', () => {
  const zh = [{ start: 0, end: 4000, text: '他把灯放在桥边，然后走了' }]
  const en = [{ start: 0, end: 1900, text: 'He left the lamp by the bridge', alt: ['TOM: He left the lamb by the bridge'] },
    { start: 2000, end: 4000, text: 'and walked away' }, { start: 9000, end: 9900, text: 'Good night', alt: ['Good light'] }]
  assert.deepEqual(mergeBilingual(zh, en).map(cue => cue.alt), [['He left the lamb by the bridge\nand walked away'], ['Good light']])
  assert.ok(!('alt' in mergeBilingual(zh, [en[1]!])[0]!))
})

test('bare music marks left by speech recognition leave the line, spoken words stay', () => {
  const cue = (en: string, zh: string, alt?: string[]) => ({ start: 0, end: 1000, en, zh, ...(alt && { alt }) })
  const text = (cues: { en?: string; zh?: string }[]) => cues.map(({ en, zh }) => [en, zh])
  assert.deepEqual(text(withoutMusicMarks([
    cue('MUSIC I left the lamp on.', '音乐 我把灯开着。'), cue('MUSIC.', '音乐。'), cue('♪ MUSIC ♪', '（音乐）'), cue('MUSIC', ''),
    cue('MUSIC We should go', '我们该走了'), cue('MUSIC.', '灯还亮着'),
  ])), [['I left the lamp on.', '我把灯开着。'], ['We should go', '我们该走了'], [undefined, '灯还亮着']])
  const spoken = [cue('Music is all I have', '音乐是我的全部'), cue('MUSIC IS ALL I HAVE', '音乐是我的全部'), cue('Turn the music down', '音乐小点声'),
    cue('MUSIC Hall is closed', '音乐厅关门了'), cue('Music.', '音乐。')]
  assert.deepEqual(text(withoutMusicMarks(spoken)).filter((_, i) => i !== 3), text(spoken).filter((_, i) => i !== 3))
  assert.equal(withoutMusicMarks(spoken)[3].zh, '音乐厅关门了')
  assert.deepEqual(withoutMusicMarks([cue('We go', '走', ['MUSIC We go now', 'MUSIC.'])])[0].alt, ['We go now'])
  assert.deepEqual(text(withoutMusicMarks([cue('Wait here.\nMUSIC.', '在这等着。')])), [['Wait here.', '在这等着。']])
  const track = toTrack({ id: 'a', title: 'a' }, [cue('MUSIC.', '音乐'), cue('Good night', '晚安')])
  assert.equal(track.cues.length, 1)
})
