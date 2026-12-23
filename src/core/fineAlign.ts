import type { Track } from './types.ts'

/** sure: how likely offsetMs is within 0.2 s of the truth, from 0 to 1. fit: compares answers for different speeds. */
export interface Settled { offsetMs: number; sure: number; fit: number; seconds: number }

const FRAME_MS = 20
const HISTORY = 600_000 / FRAME_MS
const MEAN_FRAMES = 5_000 / FRAME_MS
const CLOCK_BUCKET_MS = 60_000
const MAX_CLOCK_SKEW = 100e-6
/** settle() weighs the last five minutes at most, and looks up to 3 s either way. */
const SETTLE_FRAMES = 300_000 / FRAME_MS
const SETTLE_STEPS = 3000 / FRAME_MS
const SETTLE_NEAR = 200 / FRAME_MS
/** A line starting shows as the sound rising: 160 ms after compared with 160 ms before. */
const RISE = 160 / FRAME_MS
const ONSET_REACH = 12
const ONSET_SHAPE = Array.from({ length: 2 * ONSET_REACH + 1 }, (_, i) => Math.exp(-(((i - ONSET_REACH) * FRAME_MS / 90) ** 2) / 2))
/** Subtitles tend to stay up a little after the words, and to appear a little before them. */
const LINGER = 60 / FRAME_MS
const LEAD = 160 / FRAME_MS
/** Speech changes slowly, so one second of it counts as about three independent observations. */
const PER_SECOND = 3
/** How far off a position found from a few recognised words usually is. */
const EXPECTED_ERROR_MS = 600
const FULL_TRUST_S = 300
const LOCATE_STRIDE = 200 / FRAME_MS
const LOCATE_REFINE = 400 / FRAME_MS
const LOCATE_EXCLUSION = 2000 / FRAME_MS
const LOCATE_PEAKS = 6
const LOCATE_SLICE_MS = 5

interface Interval { start: number; end: number }
interface CaptureClock { origin: number; skew: number }
interface Biquad { b0: number; a1: number; a2: number }
interface LocateOptions { windowMs?: number; fromMs?: number; toMs?: number; pause?: () => Promise<void> }

const defaultPause = () => new Promise<void>(resolve => { setTimeout(resolve, 0) })

function correlation(observed: number, total: number, norm: number, speech: number, energy: number): number {
  return (observed * energy - total * speech) / Math.sqrt(norm * speech * (observed - speech))
}

function coarsePeaks(scores: Float64Array): number[] {
  const peaks: number[] = []
  for (let i = 0; i < scores.length; i++) {
    const score = scores[i]
    if (score <= (scores[i - 1] ?? -Infinity) || score < (scores[i + 1] ?? -Infinity)) continue
    let rank = peaks.length
    while (rank > 0 && score > scores[peaks[rank - 1]]) rank--
    if (rank === LOCATE_PEAKS) continue
    peaks.splice(rank, 0, i)
    if (peaks.length > LOCATE_PEAKS) peaks.pop()
  }
  return peaks
}

function spokenCues(track: Track): Interval[] {
  const english = track.cues.some(cue => cue.en?.trim())
  return track.cues.filter(cue => (english ? cue.en : cue.zh)?.trim()
    && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start)
    .sort((a, b) => a.start - b.start)
}

/** Select and merge the intervals that make up the binary speech mask. */
export function fineTracks(track: Track): Interval[] {
  const intervals: Interval[] = []
  for (const { start, end } of spokenCues(track)) {
    const previous = intervals[intervals.length - 1]
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end)
    else intervals.push({ start, end })
  }
  return intervals
}

// Butterworth biquad coefficients, normalized by a0. b1 and b2 are multiples of b0.
function biquad(frequency: number, sampleRate: number, highPass: boolean): Biquad {
  const angle = 2 * Math.PI * frequency / sampleRate
  const cos = Math.cos(angle)
  const alpha = Math.sin(angle) / Math.SQRT2
  return {
    b0: (1 + (highPass ? cos : -cos)) / (2 * (1 + alpha)),
    a1: -2 * cos / (1 + alpha),
    a2: (1 - alpha) / (1 + alpha),
  }
}

export class FineAligner {
  private readonly intervals: Interval[]
  private readonly onsets: number[]
  private readonly durationMs: number
  private readonly energy = new Float32Array(HISTORY)
  private readonly elapsed = new Float64Array(HISTORY)
  private readonly clocks = new Array<CaptureClock | undefined>(HISTORY)
  private head = 0
  private size = 0

  private clock: CaptureClock | undefined
  private firstLowDelay = Infinity
  private firstLowElapsed = 0
  private lastLowDelay = Infinity
  private lastLowElapsed = 0
  private lowDelay = Infinity
  private lowElapsed = 0
  private bucket = 0

  private sampleRate = 0
  private sampled = 0
  private frame = 0
  private frameEnd = 0
  private frameEnergy = 0
  private high: Biquad = { b0: 0, a1: 0, a2: 0 }
  private low: Biquad = { b0: 0, a1: 0, a2: 0 }
  private high1 = 0
  private high2 = 0
  private low1 = 0
  private low2 = 0
  private readonly mean = new Float64Array(MEAN_FRAMES)
  private meanSum = 0
  private meanHead = 0

  private resetVersion = 0

  constructor(track: Track) {
    this.intervals = fineTracks(track)
    this.onsets = [...new Set(spokenCues(track).map(cue => cue.start))]
    this.durationMs = track.durationMs
  }

  push(pcm: Int16Array, sampleRate: number, arrivedAt: number): void {
    if (!pcm.length || !Number.isFinite(arrivedAt) || !Number.isFinite(sampleRate) || sampleRate < 50) return
    if (sampleRate !== this.sampleRate) {
      this.gap()
      this.sampleRate = sampleRate
      this.clock = { origin: Infinity, skew: 0 }
      this.frameEnd = Math.round(sampleRate / 50)
      this.high = biquad(Math.min(300, sampleRate * 0.2), sampleRate, true)
      this.low = biquad(Math.min(3400, sampleRate * 0.45), sampleRate, false)
    }
    const clock = this.clock!
    this.observeClock((this.sampled + pcm.length) * 1000 / sampleRate, arrivedAt, clock)
    const { b0: hb, a1: ha1, a2: ha2 } = this.high
    const { b0: lb, a1: la1, a2: la2 } = this.low
    let { high1, high2, low1, low2, sampled, frameEnergy } = this
    let cursor = 0
    while (cursor < pcm.length) {
      const end = Math.min(pcm.length, cursor + this.frameEnd - sampled)
      sampled += end - cursor
      for (; cursor < end; cursor++) {
        const highIn = hb * pcm[cursor]
        const highOut = highIn + high1
        high1 = high2 - 2 * highIn - ha1 * highOut
        high2 = highIn - ha2 * highOut
        const lowIn = lb * highOut
        const lowOut = lowIn + low1
        low1 = low2 + 2 * lowIn - la1 * lowOut
        low2 = lowIn - la2 * lowOut
        frameEnergy += lowOut * lowOut
      }
      if (sampled === this.frameEnd) {
        const frameStart = Math.round(this.frame * sampleRate / 50)
        this.addFrame(Math.log1p(frameEnergy / (sampled - frameStart)), clock)
        frameEnergy = 0
        this.frameEnd = Math.round((this.frame + 1) * sampleRate / 50)
      }
    }
    this.high1 = high1
    this.high2 = high2
    this.low1 = low1
    this.low2 = low2
    this.sampled = sampled
    this.frameEnergy = frameEnergy
  }

  gap(): void {
    this.sampleRate = 0
    this.clock = undefined
    this.firstLowDelay = this.lastLowDelay = this.lowDelay = Infinity
    this.firstLowElapsed = this.lastLowElapsed = this.lowElapsed = this.bucket = 0
    this.sampled = this.frame = this.frameEnd = this.frameEnergy = 0
    this.high1 = this.high2 = this.low1 = this.low2 = 0
    this.meanSum = this.meanHead = 0
  }

  reset(): void {
    this.resetVersion++
    this.gap()
    this.head = this.size = 0
    this.clocks.fill(undefined)
  }

  /**
   * Refines a position already known to within a second or so. Two things are compared with the
   * subtitles: when anyone is speaking, and when each line starts. The evidence is weighed against
   * how far off such a position usually is, so with little to go on the answer stays close to it.
   */
  settle(now: number, expectedOffsetMs: number, rate = 1): Settled | null {
    if (!Number.isFinite(now) || !Number.isFinite(expectedOffsetMs) || !this.onsets.length) return null
    const frames = SETTLE_FRAMES
    const grid = new Float32Array(frames)
    this.captureGrid(now - frames * FRAME_MS, grid)
    const sum = new Float64Array(frames + 1)
    const count = new Uint16Array(frames + 1)
    let squared = 0
    for (let i = 0; i < frames; i++) {
      const heard = !Number.isNaN(grid[i])
      sum[i + 1] = sum[i] + (heard ? grid[i] : 0)
      count[i + 1] = count[i] + Number(heard)
      if (heard) squared += grid[i] * grid[i]
    }
    const observed = count[frames]
    const total = sum[frames]
    const norm = observed * squared - total * total
    const seconds = observed * FRAME_MS / 1000
    if (seconds < 60 || norm <= 0) return null

    const rise = new Float32Array(frames)
    let rises = 0
    let riseSquares = 0
    for (let i = RISE; i < frames - RISE; i++) {
      const value = (sum[i + RISE] - 2 * sum[i] + sum[i - RISE]) / RISE
      if (value <= 0) continue
      rise[i] = value
      rises += value
      riseSquares += value * value
    }
    const riseNorm = observed * riseSquares - rises * rises
    // How much the sound rises around each frame, so a line costs one lookup per step below.
    const rising = new Float32Array(frames)
    for (let i = 0; i < frames; i++) {
      if (!rise[i]) continue
      const last = Math.min(2 * ONSET_REACH, i + ONSET_REACH)
      for (let k = Math.max(0, i + ONSET_REACH - frames + 1); k <= last; k++) rising[i + ONSET_REACH - k] += rise[i] * ONSET_SHAPE[k]
    }
    const shapeSum = ONSET_SHAPE.reduce((a, b) => a + b, 0)
    const shapeSquares = ONSET_SHAPE.reduce((a, b) => a + b * b, 0)

    const toFrame = (film: number) => (film - now - expectedOffsetMs) / (FRAME_MS * rate) + frames
    const reach = SETTLE_STEPS + LEAD
    const spoken = this.intervals.map(({ start, end }) => ({ start: toFrame(start) - 0.5, end: toFrame(end) - 0.5 }))
      .filter(({ start, end }) => end > -reach && start < frames + reach)
    const onsets = this.onsets.map(start => Math.round(toFrame(start))).filter(at => at > -reach && at < frames + reach)

    const speaking = (step: number): number => {
      let speech = 0
      let energy = 0
      for (const { start, end } of spoken) {
        const from = Math.max(0, Math.ceil(start - step))
        const to = Math.min(frames, Math.ceil(end - step))
        if (from >= to) continue
        speech += count[to] - count[from]
        energy += sum[to] - sum[from]
      }
      return speech > 0 && speech < observed ? correlation(observed, total, norm, speech, energy) : 0
    }
    const starting = (step: number): number => {
      let lines = 0
      let match = 0
      for (const onset of onsets) {
        const at = onset - step
        if (at < 0 || at >= frames || count[at] === count[at + 1]) continue
        lines++
        match += rising[at]
      }
      const variance = riseNorm * (observed * lines * shapeSquares - (lines * shapeSum) ** 2)
      return variance > 0 ? (observed * match - rises * lines * shapeSum) / Math.sqrt(variance) : 0
    }
    const evidence = (score: number) => score > 0 ? -0.5 * PER_SECOND * seconds * Math.log(1 - Math.min(0.99, score) ** 2) : 0

    const weights: number[] = []
    let best = 0
    for (let step = -SETTLE_STEPS; step <= SETTLE_STEPS; step++) {
      const away = step * FRAME_MS
      // A position from recognised words is now and then further off than usual.
      const expected = 0.98 * Math.exp(-(away ** 2) / 2 / EXPECTED_ERROR_MS ** 2) + 0.02 * Math.exp(-(away ** 2) / 2 / 2000 ** 2)
      weights.push(evidence(speaking(step + LINGER)) + evidence(starting(step - LEAD)) + Math.log(expected))
      if (weights[weights.length - 1] > weights[best]) best = weights.length - 1
    }
    let all = 0
    let near = 0
    weights.forEach((weight, i) => {
      const share = Math.exp(weight - weights[best])
      all += share
      if (Math.abs(i - best) <= SETTLE_NEAR) near += share
    })
    return { offsetMs: expectedOffsetMs + (best - SETTLE_STEPS) * FRAME_MS, sure: near / all, fit: weights[best], seconds }
  }

  async locate(now: number, {
    windowMs = 300_000, fromMs = 0, toMs = this.durationMs, pause = defaultPause,
  }: LocateOptions = {}): Promise<{ offsetMs: number; confidence: number; seconds: number } | null> {
    if (!Number.isFinite(now) || !Number.isFinite(windowMs) || !Number.isFinite(fromMs) || !Number.isFinite(toMs)
      || this.size < 60_000 / FRAME_MS || !this.intervals.length || !(this.durationMs > 0)) return null
    const frames = Math.min(HISTORY, Math.floor(windowMs / FRAME_MS))
    fromMs = Math.max(0, fromMs)
    toMs = Math.min(toMs, this.durationMs + frames * FRAME_MS)
    if (frames < 60_000 / FRAME_MS || fromMs > toMs) return null

    const version = this.resetVersion
    let sliceStarted = performance.now()
    // Project the ring and its mutable capture clocks before the first yield.
    const grid = new Float32Array(frames)
    this.captureGrid(now - frames * FRAME_MS, grid)
    const sum = new Float64Array(frames + 1)
    const square = new Float64Array(frames + 1)
    const count = new Uint16Array(frames + 1)
    let observed = 0
    let total = 0
    let squared = 0
    for (let i = 0; i < frames; i++) {
      const value = grid[i]
      if (!Number.isNaN(value)) {
        observed++
        total += value
        squared += value * value
      }
      count[i + 1] = observed
      sum[i + 1] = total
      square[i + 1] = squared
    }
    const seconds = observed * FRAME_MS / 1000
    if (seconds < 60 || observed * squared - total * total <= 0) return null

    const toFrame = (ms: number) => Math.ceil((ms - fromMs) / FRAME_MS + frames - 0.5)
    const filmStart = toFrame(0)
    const filmEnd = toFrame(this.durationMs)
    const starts: number[] = []
    const ends: number[] = []
    for (const interval of this.intervals) {
      const start = toFrame(interval.start)
      const end = toFrame(interval.end)
      if (start < end) {
        starts.push(start)
        ends.push(end)
      }
    }

    const minCoverage = Math.ceil(observed * 0.7)
    const score = (step: number): number => {
      const left = Math.max(0, filmStart - step)
      const right = Math.min(frames, filmEnd - step)
      if (right - left < minCoverage) return -Infinity
      const covered = count[right] - count[left]
      if (covered < minCoverage) return -Infinity

      // Skip subtitles that end before the current window, then sum its speech intervals.
      let first = 0
      let last = ends.length
      while (first < last) {
        const middle = (first + last) >>> 1
        if (ends[middle] <= left + step) first = middle + 1
        else last = middle
      }
      let speech = 0
      let energy = 0
      for (let i = first; i < starts.length; i++) {
        const start = starts[i] - step
        if (start >= right) break
        const lo = Math.max(left, start)
        const hi = Math.min(right, ends[i] - step)
        speech += count[hi] - count[lo]
        energy += sum[hi] - sum[lo]
      }
      if (speech * 20 < covered || speech * 20 > covered * 19) return -Infinity
      const windowTotal = sum[right] - sum[left]
      const norm = covered * (square[right] - square[left]) - windowTotal * windowTotal
      return norm > 0 ? correlation(covered, windowTotal, norm, speech, energy) : -Infinity
    }

    const lastStep = Math.floor((toMs - fromMs) / FRAME_MS)
    const coarse = new Float64Array(Math.ceil(lastStep / LOCATE_STRIDE) + 1)
    const coarseStep = (index: number) => Math.min(index * LOCATE_STRIDE, lastStep)
    for (let i = 0; i < coarse.length; i++) {
      coarse[i] = score(coarseStep(i))
      if ((i & 15) === 15 && performance.now() - sliceStarted >= LOCATE_SLICE_MS) {
        await pause()
        if (version !== this.resetVersion) return null
        sliceStarted = performance.now()
      }
    }
    await pause()
    if (version !== this.resetVersion) return null
    sliceStarted = performance.now()

    let best = 0
    let bestScore = -Infinity
    const refined = new Map<number, number>()
    const refine = async (peaks: number[]) => {
      for (const peak of peaks) {
        for (let step = Math.max(0, peak - LOCATE_REFINE); step <= Math.min(lastStep, peak + LOCATE_REFINE); step++) {
          if (refined.has(step)) continue
          const value = score(step)
          refined.set(step, value)
          if (value > bestScore) {
            bestScore = value
            best = step
          }
          if ((step & 15) === 15 && performance.now() - sliceStarted >= LOCATE_SLICE_MS) {
            await pause()
            if (version !== this.resetVersion) return
            sliceStarted = performance.now()
          }
        }
      }
    }
    const coarseRunner = () => {
      let runner = -1
      let runnerScore = -Infinity
      for (let i = 0; i < coarse.length; i++) {
        const step = coarseStep(i)
        if (Math.abs(step - best) > LOCATE_EXCLUSION && coarse[i] > runnerScore) {
          runner = step
          runnerScore = coarse[i]
        }
      }
      return { runner, runnerScore }
    }

    await refine(coarsePeaks(coarse).map(coarseStep))
    if (version !== this.resetVersion || bestScore === -Infinity) return null
    // Also refine the strongest coarse candidate outside the winning peak's exclusion zone.
    const { runner } = coarseRunner()
    if (runner >= 0) await refine([runner])
    if (performance.now() - sliceStarted >= LOCATE_SLICE_MS) await pause()
    if (version !== this.resetVersion) return null
    let second = coarseRunner().runnerScore
    for (const [step, value] of refined) {
      if (Math.abs(step - best) > LOCATE_EXCLUSION && value > second) second = value
    }
    const confidence = second === -Infinity ? 0 : (bestScore - second) * Math.min(1.3, Math.sqrt(seconds / FULL_TRUST_S))
    return { offsetMs: fromMs + best * FRAME_MS - now, confidence, seconds }
  }

  private observeClock(elapsed: number, arrivedAt: number, clock: CaptureClock): void {
    const bucket = Math.floor(elapsed / CLOCK_BUCKET_MS)
    if (bucket !== this.bucket) {
      if (Number.isFinite(this.lowDelay)) {
        if (!Number.isFinite(this.firstLowDelay)) {
          this.firstLowDelay = this.lowDelay
          this.firstLowElapsed = this.lowElapsed
        }
        this.lastLowDelay = this.lowDelay
        this.lastLowElapsed = this.lowElapsed
        const span = this.lastLowElapsed - this.firstLowElapsed
        if (span >= CLOCK_BUCKET_MS) {
          const skew = (this.lastLowDelay - this.firstLowDelay) / span
          clock.skew = Math.max(-MAX_CLOCK_SKEW, Math.min(MAX_CLOCK_SKEW, skew))
        }
      }
      this.bucket = bucket
      this.lowDelay = Infinity
    }
    const delay = arrivedAt - elapsed
    // Keep the least-delayed callback in each bucket after accounting for clock skew.
    const corrected = delay - elapsed * clock.skew
    if (corrected < this.lowDelay - this.lowElapsed * clock.skew) {
      this.lowDelay = delay
      this.lowElapsed = elapsed
      clock.origin = Math.min(corrected, this.firstLowDelay - this.firstLowElapsed * clock.skew,
        this.lastLowDelay - this.lastLowElapsed * clock.skew)
    }
  }

  private addFrame(logEnergy: number, clock: CaptureClock): void {
    if (this.frame >= MEAN_FRAMES) this.meanSum -= this.mean[this.meanHead]
    this.meanSum += logEnergy
    this.mean[this.meanHead] = logEnergy
    if (++this.meanHead === MEAN_FRAMES) this.meanHead = 0
    const centered = logEnergy - this.meanSum / Math.min(this.frame + 1, MEAN_FRAMES)
    this.energy[this.head] = Math.max(-3, Math.min(3, centered))
    this.elapsed[this.head] = (this.frame + 0.5) * FRAME_MS
    this.clocks[this.head] = clock
    this.frame++
    if (++this.head === HISTORY) this.head = 0
    if (this.size < HISTORY) this.size++
  }

  private captureGrid(start: number, grid: Float32Array): void {
    const { clocks, elapsed, energy } = this
    grid.fill(NaN)
    let slot = this.head
    for (let i = 0; i < this.size; i++) {
      if (--slot < 0) slot = HISTORY - 1
      const clock = clocks[slot]!
      const index = Math.floor((clock.origin - start + elapsed[slot] * (1 + clock.skew)) / FRAME_MS)
      if (index >= 0 && index < grid.length && Number.isNaN(grid[index])) grid[index] = energy[slot]
    }
  }
}
