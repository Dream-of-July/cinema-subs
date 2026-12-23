import assert from 'node:assert/strict'
import test from 'node:test'
import { linesBefore, linesFrom, searchLines } from '../src/core/findLine.ts'

const cues = [
  { start: 1000, end: 2000, en: '[wind howling]', zh: '' },
  { start: 3000, end: 4000, en: "We don't have\nmuch time left", zh: '时间不多了' },
  { start: 5000, end: 6000, en: 'Open the red door', zh: '打开红门' },
  { start: 6100, end: 7000, en: 'and count to nine', zh: '数到九' },
  { start: 60_000, end: 61_000, en: 'Open the window', zh: '开窗' },
]

test('lists audible lines around a film time', () => {
  assert.deepEqual(linesFrom(cues, 0, 2).map(l => l.index), [1, 2])
  assert.deepEqual(linesFrom(cues, 5500, 9).map(l => l.index), [2, 3, 4])
  assert.deepEqual(linesBefore(cues, 6100, 9).map(l => l.index), [1, 2])
  assert.equal(linesFrom(cues, 0, 1)[0]!.en, "We don't have much time left")
})

test('finds a line from a few heard words', () => {
  assert.equal(searchLines(cues, 'dont have much', 5)[0]!.index, 1)
  assert.equal(searchLines(cues, 'Red do', 5)[0]!.index, 2)
  assert.equal(searchLines(cues, 'door and count', 5)[0]!.index, 2, 'a phrase may span two cues')
  assert.equal(searchLines(cues, 'red elephant count', 5)[0]!.index, 2, 'one misheard word is tolerated')
  assert.deepEqual(searchLines(cues, 'elephant', 5), [])
  assert.deepEqual(searchLines(cues, ' ', 5), [])
})

test('prefers the hit nearest the current position', () => {
  assert.equal(searchLines(cues, 'open the', 5)[0]!.index, 2)
  assert.equal(searchLines(cues, 'open the', 5, 58_000)[0]!.index, 4)
})
