import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { AutoAligner } from '../src/core/align.ts'
import { splitLanguages } from '../src/core/subtitle.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Frozen on d8eca88. Include every intermediate result, including fractional offsets.
test('English feed, clip and peek results are byte-identical with or without from', () => {
  const pairs = [
    ["[rain] MAE: I can't move the copper hinge.", 'I can not move the copper hinge'],
    ['We’ll need 1,208 extra pins.', 'we will need one thousand two hundred and eight extra pins'],
    ['The northern rail has 007 dents.', 'the southern rail has seven dents'],
    ['Take a step.', 'take a step'],
    ['Where’s the blue spool hidden now?', 'where is the spool hidden'],
    ["Let's set twenty-nine tiles beside the gate.", 'let us set 29 tiles beside the gate'],
    ["I'm sure they’ve sealed the other case.", 'I am sure they have sealed the other case'],
    ['Take a step.', 'take a step'],
    ['She won’t touch the dial again.', 'she will not touch that dial again'],
    ['The basket holds three hundred and ten screws.', 'the basket holds 310 screws'],
    ['Those steps are covered with flour.', 'unrelated music'],
    ["That's what I'd call a quiet bridge.", 'that is what I would call a quiet bridge'],
  ]
  const cues = pairs.map(([en], i) => ({ start: 50000 + 3799 * i, end: 52039 + 3799 * i, en }))
  for (const from of [undefined, 'en'] as const) {
    const aligner = new AutoAligner({ id: 't', title: 't', durationMs: 100000, from, cues })
    const outputs = []
    for (const recorded of [false, true]) {
      aligner.reset()
      for (const [i, [, text]] of pairs.entries()) {
        const end = cues[i].end - 49999 + i * 13
        const clip = recorded ? { start: end - 2200, end } : undefined
        outputs.push(aligner.peek(text, end, pairs[i - 1]?.[1]))
        outputs.push(aligner.feed({ id: String(i), text, at: end + (recorded ? 800 : 0), isFinal: true, clip }))
      }
    }
    assert.equal(digest(outputs), '1e2d2cab2aad61246211a5efbe0fee09aacd24e28d60dc0e189abaa4ebca4fbd')
  }
})

test('implicit and explicit legacy language pair retain all imported fields', () => {
  const files = [
    ['欢迎回家\nOpen the latch', '42\nForty two', '等一下\nWait here', 'OK\nYes'],
    ['雪停了 The snow stopped', '风起了 The wind rose'],
    ['Plain words', 'More words', '字幕组', '00:42'],
    ['天黑了', '点灯吧', '…'],
    ['灯光\n（音效）', '旁白\nÉMILE:'],
    ['等待\n［BELL］', '等待\n（MUSIC）'],
    [],
  ].map(lines => lines.map((text, i) => ({ start: i * 3000, end: i * 3000 + 2000, text })))
  for (const pair of [undefined, { from: 'en', to: 'zh-Hans' }] as const) {
    assert.equal(digest(files.map(file => splitLanguages(file, pair))), '4303b620ffd7e4f274fd327e2d8e85b23ab1101164f6426a99f6d618a944e16e')
  }
})
