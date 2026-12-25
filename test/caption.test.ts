import assert from 'node:assert/strict'
import test from 'node:test'
import { holdForReading, pageAt, paginate } from '../src/app/caption.ts'

const width = (row: string) => [...row].reduce((sum, c) => sum + (c > '\u2e7f' ? 1 : 0.5), 0)
const bare = (text: string) => text.replace(/\s/g, '')

test('one-line pages are balanced instead of leaving a few characters alone', () => {
  // 508 / 30 = 16 characters a line
  const pages = paginate('船长，我们今天晚上究竟要在哪里靠岸？', 30, 1)
  assert.equal(pages.length, 2)
  for (const page of pages) assert.ok(width(page) >= 6 && width(page) <= 16, page)
  assert.equal(pages.join(''), '船长，我们今天晚上究竟要在哪里靠岸？')
})

test('a break after punctuation near the middle wins', () => {
  assert.deepEqual(paginate('把灯塔的灯全部打开，然后回到船上等我的消息', 30, 1), ['把灯塔的灯全部打开，', '然后回到船上等我的消息'])
})

test('wrapping keeps every character, English words, numbers and punctuation in place', () => {
  for (const text of ['他把 Harbour Light 号的航线改到了 1,250 公里以外的地方去了', '甲'.repeat(47), 'Supercalifragilisticexpialidocious一二三四五六七八九十', '- 走吗？\n- 走。']) {
    for (const size of [22, 30, 44]) {
      const rows = paginate(text, size, 1), most = Math.max(6, Math.floor(508 / size))
      assert.equal(bare(rows.join('')), bare(text))
      for (const row of rows) { assert.ok(width(row) <= most, row); assert.doesNotMatch(row, /^[，。！？、；：）」』”]/) }
    }
  }
  assert.ok(!paginate('他把 Harbour Light 号的航线改到了 1,250 公里以外的地方去了', 30, 1).some(row => /Harb$|^our|1,$|^250/.test(row)))
  assert.equal(paginate('- 走吗？\n- 走。', 30, 2)[0], '- 走吗？\n- 走。')
  assert.deepEqual(paginate('', 30, 1), [''])
})

test('each page stays for its share of the characters', () => {
  const cue = { start: 1000, end: 5000 }, pages = ['一二', '一二三四五六七八九十']
  const first = pageAt(cue, pages, 1000)
  assert.equal(first.index, 0)
  assert.ok(first.until > 1500 && first.until < 2500, String(first.until))
  assert.equal(pageAt(cue, pages, first.until).index, 1)
  assert.equal(pageAt(cue, pages, 4999).until, 5000)
})

test('a line too short to read is held into the silence, never into the next line', () => {
  const held = holdForReading([
    { start: 0, end: 500, zh: '这一句有十一个字要读完' },
    { start: 5000, end: 5400, zh: '这一句有十一个字要读完' },
    { start: 5600, end: 9000, zh: '好' },
    { start: 9000, end: 9100, en: 'No Chinese' },
    { start: 20000, end: 20100, zh: '字'.repeat(60) },
  ])
  assert.deepEqual(held.map(cue => cue.end), [1000, 5520, 9000, 9100, 21600])
  assert.deepEqual(held.map(cue => cue.start), [0, 5000, 5600, 9000, 20000])
})

test('two short speakers share the only line when both fit', () => {
  assert.deepEqual(paginate('- 走吗？\n- 走。', 30, 1), ['- 走吗？  - 走。'])
  assert.deepEqual(paginate('- 走吗？\n- 走。', 30, 2), ['- 走吗？\n- 走。'])
  assert.equal(paginate('今天晚上大家都要回到船上来\n一个也不能少', 30, 1).length, 2)
})

test('Korean breaks between words, Japanese never starts a row with a small kana', () => {
  const korean = '오늘 밤에는 모두 배로 돌아와서 등대의 불을 함께 켜야 합니다'
  const words = new Set(korean.split(' '))
  for (const size of [24, 30, 44]) for (const row of paginate(korean, size, 1)) for (const word of row.split(' ')) assert.ok(words.has(word), row)
  for (let size = 20; size <= 44; size += 2) for (const row of paginate('きょうはみんなでとうだいへいって、あかりをつけなくっちゃいけないんだってさ', size, 1)) assert.doesNotMatch(row, /^[っゃゅょ、]/)
})

test('a line in letters needs less time than the same number of Chinese characters', () => {
  const [letters, han] = holdForReading([{ start: 0, end: 100, zh: 'abcdefghijklmnopqrst' }, { start: 20000, end: 20100, zh: '字'.repeat(20) }])
  assert.ok(letters!.end < han!.end - 20000)
})
