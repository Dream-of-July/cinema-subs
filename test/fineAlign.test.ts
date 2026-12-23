import assert from 'node:assert/strict'
import test from 'node:test'
import { FineAligner, fineTracks } from '../src/core/fineAlign.ts'
import type { Cue, Track } from '../src/core/types.ts'

const CLOCK_START = 80_000
const FILM_START = 1370

function random(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 0x1_0000_0000
  }
}

function track(cues: Cue[], durationMs = 700_000): Track {
  return { id: 'synthetic', title: 'Synthetic', durationMs, cues }
}

function timeline(seed: number, durationMs = 700_000, gapScale = 1) {
  const rng = random(seed)
  const cues: Cue[] = []
  const speech: { start: number; end: number }[] = []
  let start = rng() * 700
  while (start < durationMs) {
    const end = start + 360 + rng() * 1150
    cues.push({ start, end, en: 'Dialogue' })
    if (rng() >= 0.15) speech.push({ start, end })
    const gap = (300 + rng() * 1700) * gapScale
    if (rng() < 0.15) speech.push({ start: end + gap * 0.18, end: end + gap * 0.82 })
    start = end + gap
  }
  return { subtitles: track(cues, durationMs), speech }
}

// Cache short, distinct waveforms so fixture generation stays cheap under --jitless.
function waveforms(sampleRate: number, rng: () => number) {
  const length = sampleRate / 50
  return [false, true].map(speaking => Array.from({ length: 32 }, () => {
    const voice = 780 + 570 * rng()
    const bass = 110 + 35 * rng()
    const gain = 0.6 + rng() * 0.8
    const frame = new Int16Array(length)
    for (let i = 0; i < length; i++) {
      const t = i * 2 * Math.PI / sampleRate
      const pulse = (Math.sin(voice * t) + Math.sin(voice * 1.67 * t) * 0.45) * (0.7 + 0.3 * Math.sin(285 * t))
      frame[i] = 2600 * Math.sin(bass * t) + 490 * (2 * rng() - 1) + (speaking ? gain * 3600 * pulse : 0)
    }
    return frame
  }))
}

function capture(
  aligner: FineAligner, speech: ReturnType<typeof timeline>['speech'], sampleRate: number,
  origin: number, rate: number, skew: number, seed: number,
) {
  const rng = random(seed)
  const forms = waveforms(sampleRate, rng)
  const chunkSizes = [127, 1849, 443, 2207, 997, 3061, 719]
  const buffer = new Int16Array(Math.max(...chunkSizes))
  const samplesPerFrame = sampleRate / 50
  let frame = new Int16Array(0)
  let pcmOffset = 0
  let consumed = 0
  let cursor = 0
  let block = 0
  let arrivedAt = origin
  let pushMs = 0
  return {
    through(ms: number) {
      const target = Math.round(ms * sampleRate / 1000)
      while (consumed < target) {
        const size = Math.min(target - consumed, chunkSizes[block++ % chunkSizes.length])
        let written = 0
        while (written < size) {
          if (pcmOffset === frame.length) {
            const film = FILM_START + (origin - CLOCK_START + (consumed + written + samplesPerFrame / 2)
              * 1000 / sampleRate * (1 + skew)) * rate
            while (cursor < speech.length && speech[cursor].end <= film) cursor++
            const active = cursor < speech.length && speech[cursor].start <= film
            frame = forms[Number(active)][Math.floor(rng() * 32)]
            pcmOffset = 0
          }
          const count = Math.min(size - written, frame.length - pcmOffset)
          buffer.set(frame.subarray(pcmOffset, pcmOffset + count), written)
          written += count
          pcmOffset += count
        }
        consumed += size
        const clock = origin + consumed * 1000 / sampleRate * (1 + skew)
        arrivedAt = Math.max(arrivedAt, clock + rng() * 200)
        const pcm = buffer.subarray(0, size)
        const started = performance.now()
        aligner.push(pcm, sampleRate, arrivedAt)
        pushMs += performance.now() - started
      }
      return arrivedAt
    },
    pushPerSecond() { return pushMs / (consumed / sampleRate) },
  }
}

function offset(now: number, rate: number) {
  return FILM_START + (now - CLOCK_START) * rate - now
}

test('selects English intervals, merges overlaps, and falls back to Chinese timing', () => {
  assert.deepEqual(fineTracks(track([
    { start: 0, end: 50, zh: '字幕' },
    { start: 120, end: 200, en: 'Two' },
    { start: 80, end: 150, en: 'One' },
    { start: 10, end: 60, en: ' ', zh: '字幕' },
  ])), [{ start: 80, end: 200 }])
  assert.deepEqual(fineTracks(track([{ start: 10, end: 60, zh: '字幕' }])), [{ start: 10, end: 60 }])
})

test('recovers the offset with irregular 44.1 kHz chunks, jitter, and a capture gap', t => {
  const fixture = timeline(89)
  const aligner = new FineAligner(fixture.subtitles)
  const first = capture(aligner, fixture.speech, 44_100, CLOCK_START, 1, -100e-6, 36)
  let now = first.through(59_000)
  assert.equal(aligner.estimate(now, offset(now, 1), 1500), null)
  now = first.through(86_000)
  let target = offset(now, 1)
  const before = aligner.estimate(now, target - 633, 1500)
  assert.ok(before)
  const beforeError = Math.abs(before.offsetMs - target)
  assert.ok(beforeError <= 80, `pre-gap offset error ${beforeError} ms`)

  aligner.gap()
  const second = capture(aligner, fixture.speech, 44_100, CLOCK_START + 114_000, 1, 100e-6, 38)
  now = second.through(27_000)
  target = offset(now, 1)
  const after = aligner.estimate(now, target + 437, 1500)
  assert.ok(after)
  const afterError = Math.abs(after.offsetMs - target)
  assert.ok(afterError <= 80, `post-gap offset error ${afterError} ms`)
  assert.equal(after.rate, 1)
  assert.ok(after.seconds > 112 && after.seconds <= 113.02, String(after.seconds))
  const wide = aligner.estimate(now, target + 437, 2500)
  assert.equal(wide?.offsetMs, after.offsetMs)
  t.diagnostic(`44.1 kHz pre-gap error ${beforeError} ms, post-gap error ${afterError} ms, observed ${after.seconds} s`)

  assert.equal(aligner.estimate(now + 600_000, target, 1500), null)
  aligner.reset()
  assert.equal(aligner.estimate(now, target, 1500), null)
})

for (const { rate, sampleRate, skew } of [
  { rate: 24 / 23.976, sampleRate: 16_000, skew: 100e-6 },
  { rate: 23.976 / 24, sampleRate: 48_000, skew: -100e-6 },
]) test(`recovers drift at rate ${rate} after repeated evidence, within the jitter and runtime budgets`, t => {
  const fixture = timeline(114)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, fixture.speech, sampleRate, CLOCK_START, rate, skew, 44)
  function estimate(through: number) {
    const now = audio.through(through)
    const truth = offset(now, rate)
    return aligner.estimate(now, truth - 365, 1500)
  }
  assert.equal(estimate(275_000)?.rate, 1)
  assert.equal(estimate(360_000)?.rate, 1)
  assert.equal(estimate(360_000)?.rate, 1)
  const elapsed: number[] = []
  let error = 0
  let confidence = 0
  for (let run = 0; run < 8; run++) {
    const now = audio.through(600_000 + run * 1000)
    const truth = offset(now, rate)
    const started = performance.now()
    const result = aligner.estimate(now, truth - 365, 1500)
    elapsed.push(performance.now() - started)
    assert.ok(result)
    assert.equal(result.rate, rate)
    error = Math.max(error, Math.abs(result.offsetMs - truth))
    confidence = run === 0 ? result.confidence : Math.min(confidence, result.confidence)
    assert.ok(error <= 120, `offset error ${error} ms`)
    assert.ok(result.seconds > 599 && result.seconds <= 600)
  }
  const estimateMax = Math.max(...elapsed)
  const pushMean = audio.pushPerSecond()
  t.diagnostic(`${sampleRate / 1000} kHz, 600 s drift max error ${error.toFixed(2)} ms, min confidence ${confidence.toFixed(3)}, estimate max ${estimateMax.toFixed(2)} ms, push mean ${pushMean.toFixed(2)} ms/audio s`)
  if (process.execArgv.includes('--jitless')) {
    assert.ok(estimateMax < 40, `estimate max ${estimateMax.toFixed(2)} ms`)
    assert.ok(pushMean < 15, `push mean ${pushMean.toFixed(2)} ms/audio s`)
  }
})

test('preserves narrow peaks between 100 ms coarse steps and measures the strongest alternative', () => {
  const rng = random(173)
  const cues: Cue[] = []
  const features = new Float64Array(30_000)
  for (let i = 100; i < features.length - 100; i++) {
    if (rng() >= 0.12) continue
    cues.push({ start: i * 20, end: (i + 1) * 20, en: 'Dialogue' })
    features[i - 2] += 1
    features[i + 25] += 0.6
  }
  const aligner = new FineAligner(track(cues))
  const search = aligner as unknown as {
    sum: Float64Array; count: Uint16Array; positive: Float64Array
    search(filmNow: number, radiusMs: number, rate: number, observed: number, total: number, norm: number):
      { offsetMs: number; score: number; confidence(): number } | null
  }
  const total = features.reduce((sum, value) => sum + value, 0)
  const mean = total / features.length
  let squared = 0
  for (let i = 0; i < features.length; i++) {
    const value = features[i]
    search.sum[i + 1] = search.sum[i] + value
    search.count[i + 1] = i + 1
    search.positive[i + 1] = search.positive[i] + Math.max(0, value - mean)
    squared += value * value
  }
  const norm = features.length * squared - total * total
  const peak = search.search(600_000, 2500, 1, features.length, total, norm)
  const alternative = search.search(599_500, 0, 1, features.length, total, norm)
  assert.ok(peak && alternative)
  assert.equal(peak.offsetMs, 40)
  assert.ok(Math.abs(peak.confidence() - (peak.score - alternative.score)) < 1e-10)
})

test('returns null for sparse subtitles and never reports confident alignment for music alone', t => {
  const fixture = timeline(52)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, [], 48_000, CLOCK_START, 1, 0, 218)
  const now = audio.through(78_000)
  const result = aligner.estimate(now, offset(now, 1) + 170, 1500)
  assert.ok(result === null || result.confidence < 0.03, JSON.stringify(result))
  const pushMean = audio.pushPerSecond()
  t.diagnostic(`48 kHz music-only result ${result === null ? 'null' : result.confidence.toFixed(3)}, push mean ${pushMean.toFixed(2)} ms/audio s`)
  if (process.execArgv.includes('--jitless')) assert.ok(pushMean < 15)

  const waveform = waveforms(48_000, random(224))[1][0]
  const second = new Int16Array(48_000)
  for (let i = 0; i < second.length; i += waveform.length) second.set(waveform, i)
  let cpuMax = 0
  for (let i = 1; i <= 60; i++) {
    const start = process.cpuUsage()
    aligner.push(second, 48_000, now + i * 1000)
    const { user, system } = process.cpuUsage(start)
    cpuMax = Math.max(cpuMax, (user + system) / 1000)
  }
  t.diagnostic(`48 kHz one-second PCM push max CPU ${cpuMax.toFixed(2)} ms`)
  if (process.execArgv.includes('--jitless')) assert.ok(cpuMax < 15, `push max CPU ${cpuMax.toFixed(2)} ms`)

  const sparse = new FineAligner(track([{ start: 15_000, end: 15_550, en: 'Dialogue' }]))
  const withSpeech = capture(sparse, fixture.speech, 16_000, CLOCK_START, 1, 0, 45)
  const sparseNow = withSpeech.through(66_000)
  assert.equal(sparse.estimate(sparseNow, offset(sparseNow, 1), 1500), null)
})

test('keeps fixed history storage across two and a half hours', t => {
  const aligner = new FineAligner(track([{ start: 0, end: 1_000_000, en: 'Dialogue' }]))
  const state = aligner as unknown as { size: number; energy: Float32Array; elapsed: Float64Array; clocks: unknown[] }
  const { energy, elapsed, clocks } = state
  const silence = new Int16Array(16_000)
  const loopStarted = performance.now()
  let pushMax = 0
  for (let second = 1; second <= 9_000; second++) {
    const started = performance.now()
    aligner.push(silence, 16_000, 1000 * second)
    pushMax = Math.max(pushMax, performance.now() - started)
  }
  const pushMean = (performance.now() - loopStarted) / 9000
  assert.equal(state.energy, energy)
  assert.equal(state.elapsed, elapsed)
  assert.equal(state.clocks, clocks)
  assert.equal(energy.length, 30_000)
  assert.equal(elapsed.length, energy.length)
  assert.equal(clocks.length, energy.length)
  assert.equal(state.size, energy.length)
  t.diagnostic(`9,000 s streaming history ${state.size} frames, push mean ${pushMean.toFixed(2)} ms/audio s, max ${pushMax.toFixed(2)} ms/audio s`)
  if (process.execArgv.includes('--jitless')) assert.ok(pushMean < 15)
})

test('locates the full film and yields during the search', async t => {
  const fixture = timeline(72, 2.8 * 3600_000, 3.55)
  assert.ok(fixture.subtitles.cues.length >= 1900 && fixture.subtitles.cues.length <= 2100)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, fixture.speech, 8_000, CLOCK_START + 6_100_000, 1, 0, 56)
  const now = audio.through(300_000)
  const started = performance.now()
  let resumed = started
  let maxSlice = 0
  let yields = 0
  const result = await aligner.locate(now, { pause: async () => {
    maxSlice = Math.max(maxSlice, performance.now() - resumed)
    yields++
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    resumed = performance.now()
  } })
  maxSlice = Math.max(maxSlice, performance.now() - resumed)
  const elapsed = performance.now() - started
  assert.ok(result)
  const error = Math.abs(result.offsetMs - offset(now, 1))
  assert.ok(error <= 60, `whole film offset error ${error} ms`)
  assert.ok(result.confidence > 0.05)
  assert.ok(result.seconds >= 299.7 && result.seconds <= 300)
  assert.ok(yields > 1)
  t.diagnostic(`${fixture.subtitles.cues.length} cues, offset error ${error.toFixed(2)} ms, ${elapsed.toFixed(2)} ms total, ${maxSlice.toFixed(2)} ms max slice, ${yields} yields`)
  if (process.execArgv.includes('--jitless')) {
    assert.ok(maxSlice <= 10, `locate max slice ${maxSlice.toFixed(2)} ms`)
    assert.ok(elapsed <= 1500, `locate total ${elapsed.toFixed(2)} ms`)
  }
})

test('locates near the start with a short capture and respects inclusive film-time bounds', async () => {
  const fixture = timeline(90)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, fixture.speech, 8_000, CLOCK_START, 1, 0, 44)
  const early = audio.through(59_000)
  assert.equal(await aligner.locate(early), null)
  const now = audio.through(76_000)
  const filmNow = now + offset(now, 1)
  const fromMs = filmNow - 617
  const toMs = filmNow + 238
  const result = await aligner.locate(now, { fromMs, toMs })
  assert.ok(result)
  assert.ok(Math.abs(result.offsetMs - offset(now, 1)) <= 60)
  assert.ok(result.seconds >= 75.7 && result.seconds <= 76)
  const boundary = await aligner.locate(now, { fromMs: toMs, toMs })
  assert.equal(boundary?.offsetMs, toMs - now)
  assert.equal(boundary?.confidence, 0)
  const clipped = await aligner.locate(now, { fromMs: 40_000, toMs: 40_000 })
  assert.equal(clipped, null)
})

test('uses observed frames across a gap and tolerates 0.1% frame-rate drift', async t => {
  const fixture = timeline(114)
  const aligner = new FineAligner(fixture.subtitles)
  const rate = 1.001
  const shift = 300_000
  const first = capture(aligner, fixture.speech, 8_000, CLOCK_START + shift, rate, 0, 58)
  first.through(135_000)
  aligner.gap()
  const second = capture(aligner, fixture.speech, 8_000, CLOCK_START + shift + 175_000, rate, 0, 52)
  const now = second.through(125_000)
  const result = await aligner.locate(now)
  assert.ok(result)
  const error = Math.abs(result.offsetMs - offset(now, rate))
  assert.ok(error <= 400, `drift offset error ${error} ms`)
  assert.ok(result.seconds >= 259.7 && result.seconds <= 260, `observed ${result.seconds} s`)
  t.diagnostic(`drift and gap offset error ${error.toFixed(2)} ms, observed ${result.seconds} s`)
})

test('locates with partial coverage past the film end and rejects extreme speech ratios', async () => {
  const fixture = timeline(31)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, fixture.speech, 8_000, CLOCK_START + 620_000, 1, 0, 23)
  const now = audio.through(100_000)
  const filmNow = now + offset(now, 1)
  const options = { fromMs: filmNow - 2000, toMs: filmNow + 2000, windowMs: 100_000 }
  const result = await aligner.locate(now, options)
  assert.ok(result)
  assert.ok(Math.abs(result.offsetMs - offset(now, 1)) <= 60)
  assert.equal(await aligner.locate(now, { fromMs: 735_000, toMs: 735_000 }), null)

  for (const cues of [
    [{ start: 650_000, end: 651_000, en: 'Dialogue' }],
    [{ start: 610_000, end: 700_000, en: 'Dialogue' }],
  ]) {
    const extreme = new FineAligner(track(cues))
    const captureNow = capture(extreme, fixture.speech, 8_000, CLOCK_START + 620_000, 1, 0, 23).through(100_000)
    assert.equal(await extreme.locate(captureNow, options), null)
  }
})

test('locate reports a tied peak outside the two-second exclusion with zero confidence', async () => {
  const fixture = timeline(18, 130_000)
  const cues = fixture.subtitles.cues
  const shift = 240_000
  const repeated = cues.concat(cues.map(cue => ({ ...cue, start: cue.start + shift, end: cue.end + shift })))
  const aligner = new FineAligner(track(repeated, 400_000))
  const now = capture(aligner, fixture.speech, 8_000, CLOCK_START, 1, 0, 67).through(120_000)
  const result = await aligner.locate(now)
  assert.ok(result)
  const error = result.offsetMs - offset(now, 1)
  assert.ok(Math.min(Math.abs(error), Math.abs(error - shift)) <= 60)
  assert.ok(Math.abs(result.confidence) < 1e-10)
})

test('locate snapshots capture history and cancels if reset during a yield', async () => {
  const fixture = timeline(44)
  const aligner = new FineAligner(fixture.subtitles)
  const audio = capture(aligner, fixture.speech, 8_000, CLOCK_START, 1, 0, 54)
  const now = audio.through(120_000)
  const expected = await aligner.locate(now)
  assert.ok(expected)
  let pushed = false
  const duringPush = await aligner.locate(now, { pause: async () => {
    if (pushed) return
    pushed = true
    // Overwrite the entire ring after locate starts.
    audio.through(720_000)
  } })
  assert.ok(pushed)
  assert.deepEqual(duringPush, expected)
  const fresh = audio.through(721_000)
  let reset = false
  const cancelled = await aligner.locate(fresh, { pause: async () => {
    reset = true
    aligner.reset()
  } })
  assert.ok(reset)
  assert.equal(cancelled, null)
  assert.equal(await aligner.locate(fresh), null)
})
