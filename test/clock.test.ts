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

test('a film speed changes the pace but never the current position, and survives a restart', () => {
  let now = 0
  const clock = new PlaybackClock(() => now)
  clock.start(1000)
  now += 1000
  clock.setRate(1.001)
  assert.equal(clock.position(), 2000)
  now += 100_000
  assert.equal(Math.round(clock.position()), 102_100)
  clock.pause()
  clock.resume()
  assert.equal(Math.round(clock.position()), 102_100)
  const again = new PlaybackClock(() => now)
  again.restore(JSON.parse(JSON.stringify(clock.snapshot(0))), 100_000)
  assert.equal(Math.round(again.position()), 202_200)
})

test('a clock started ahead of the film waits for it instead of dropping the lead', () => {
  let now = 0
  const clock = new PlaybackClock(() => now)
  clock.start(-1000)
  assert.equal(clock.position(), 0)
  now += 400
  clock.nudge(-200)
  clock.setRate(1)
  assert.equal(clock.position(), 0)
  now += 1000
  assert.equal(clock.position(), 200)
  clock.pause()
  clock.seek(-500)
  assert.equal(clock.position(), 0)
  clock.resume()
  now += 100
  assert.equal(clock.position(), 100, 'a paused clock never goes below the beginning')
})
