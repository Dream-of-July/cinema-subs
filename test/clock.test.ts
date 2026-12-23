import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaybackClock } from '../src/core/clock.ts'

test('starts, pauses, seeks and nudges in both playback states', () => {
  let now = 100
  const clock = new PlaybackClock(() => now)
  assert.equal(clock.position(), 0)
  assert.equal(clock.isRunning(), false)
  clock.start(800)
  now += 120
  clock.resume()
  assert.equal(clock.position(), 920)
  clock.pause()
  now += 500
  clock.pause()
  assert.equal(clock.position(), 920)
  clock.seek(2300)
  clock.nudge(300)
  assert.equal(clock.position(), 2600)
  clock.nudge(-3000)
  assert.equal(clock.position(), 0)
  clock.resume()
  now += 200
  assert.equal(clock.isRunning(), true)
  assert.equal(clock.position(), 200)
  clock.seek(1700)
  now += 50
  clock.nudge(-250)
  now += 25
  assert.equal(clock.position(), 1525)
})

test('restores JSON snapshots using wall time only when running', () => {
  let sourceNow = 1000
  const source = new PlaybackClock(() => sourceNow)
  source.start(300)
  sourceNow += 200
  const snapshot = JSON.parse(JSON.stringify(source.snapshot(50_000)))

  let restoredNow = 9000
  const restored = new PlaybackClock(() => restoredNow)
  restored.restore(snapshot, 50_700)
  assert.equal(restored.position(), 1200)
  restoredNow += 200
  assert.equal(restored.position(), 1400)
  restored.restore(snapshot, 49_900)
  assert.equal(restored.position(), 500)

  source.pause()
  restored.restore(JSON.parse(JSON.stringify(source.snapshot(50_800))), 100_000)
  restoredNow += 200
  assert.equal(restored.isRunning(), false)
  assert.equal(restored.position(), 500)
})
