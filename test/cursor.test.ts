import test from 'node:test'
import assert from 'node:assert/strict'
import { CueCursor } from '../src/core/cursor.ts'

test('finds the latest active Chinese cue even after shorter overlaps have ended', () => {
  const long = { start: 100, end: 1200, zh: '长字幕' }
  const short = { start: 200, end: 300, zh: '短字幕' }
  const later = { start: 500, end: 700, zh: '新字幕' }
  const cursor = new CueCursor([later, { start: 400, end: 1100, en: 'Hidden' }, short, long])
  assert.equal(cursor.at(99), null)
  assert.equal(cursor.at(100), long)
  assert.equal(cursor.at(200), short)
  assert.equal(cursor.at(300), long)
  assert.equal(cursor.at(500), later)
  assert.equal(cursor.at(700), long)
  assert.equal(cursor.at(1200), null)
  assert.equal(cursor.next(200), later)
  assert.equal(cursor.next(500), null)
  assert.equal(cursor.prev(500), short)
  assert.equal(cursor.prev(100), null)
})

test('returns null for an English-only track', () => {
  const cursor = new CueCursor([{ start: 100, end: 1000, en: 'Test' }])
  assert.equal(cursor.at(200), null)
  assert.equal(cursor.next(0), null)
  assert.equal(cursor.prev(2000), null)
})
