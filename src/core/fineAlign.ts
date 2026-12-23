import type { Track } from './types.ts'

export interface FineResult { offsetMs: number; rate: number; confidence: number; seconds: number }

const FRAME_MS = 20
const HISTORY = 600_000 / FRAME_MS
const MEAN_FRAMES = 5_000 / FRAME_MS
const CLOCK_BUCKET_MS = 60_000
const MAX_CLOCK_SKEW = 100e-6
const RATES = [1, 24 / 23.976, 23.976 / 24]
const WIDE_RADIUS_MS = 1000
const MIN_SCORE = 0.08
const RATE_MARGIN = 0.025
const FULL_TRUST_S = 300
const LOCATE_STRIDE = 200 / FRAME_MS
const LOCATE_REFINE = 400 / FRAME_MS
const LOCATE_EXCLUSION = 2000 / FRAME_MS
const LOCATE_PEAKS = 6
const LOCATE_SLICE_MS = 5
const DRIFT_CONFIDENCE = 0.03
const DRIFT_SPAN_MS = 240_000
const DRIFT_BREAK_MS = 1000
const MAX_DRIFT_POINTS = 720

interface Interval { start: number; end: number }
interface CaptureClock { origin: number; skew: number }
interface Biquad { b0: number; a1: number; a2: number }
interface Peak { offsetMs: number; score: number; confidence(): number }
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

/** Select and merge the intervals that make up the binary speech mask. */
export function fineTracks(track: Track): Interval[] {
  const english = track.cues.some(cue => cue.en?.trim())
  const cues = track.cues.filter(cue => (english ? cue.en : cue.zh)?.trim()
    && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start)
    .sort((a, b) => a.start - b.start)
  const intervals: Interval[] = []
  for (const { start, end } of cues) {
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

  private readonly grid = new Float32Array(HISTORY)
  private readonly sum = new Float64Array(HISTORY + 1)
  private readonly count = new Uint16Array(HISTORY + 1)
  private readonly positive = new Float64Array(HISTORY + 1)
  private rateIndex = 0
  private pendingRate = 0
  private rateVotes = 0
  private samplesAtVote = 0
  private totalFrames = 0
  private resetVersion = 0
  /** Film offset at the centre of each trusted window, where a wrong rate causes no bias. */
  private drift: { at: number; offset: number }[] = []

  constructor(track: Track) {
    this.intervals = fineTracks(track)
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
    this.drift = []
    this.rateIndex = this.pendingRate = this.rateVotes = this.samplesAtVote = this.totalFrames = 0
  }

  estimate(now: number, expectedOffsetMs: number, radiusMs: number): FineResult | null {
    if (!Number.isFinite(now) || !Number.isFinite(expectedOffsetMs) || !Number.isFinite(radiusMs)
      || radiusMs < 0 || this.size < 60_000 / FRAME_MS || !this.intervals.length) return null
    const { observed, total, norm, centre } = this.buildPrefix(now, radiusMs > WIDE_RADIUS_MS)
    const seconds = observed * FRAME_MS / 1000
    if (seconds < 60 || norm <= 0) return null
    const filmNow = now + expectedOffsetMs
    let peak: Peak | null
    if (seconds >= 300 && this.totalFrames !== this.samplesAtVote) {
      const peaks = RATES.map(rate => this.search(filmNow, radiusMs, rate, observed, total, norm))
      this.chooseRate(peaks)
      peak = peaks[this.rateIndex]
    } else {
      peak = this.search(filmNow, radiusMs, RATES[this.rateIndex], observed, total, norm)
    }
    if (!peak || peak.score < MIN_SCORE) return null
    const offsetMs = expectedOffsetMs + peak.offsetMs
    const rate = RATES[this.rateIndex]
    // Chance correlation shrinks with the square root of the time heard.
    const confidence = peak.confidence() * Math.min(1, Math.sqrt(seconds / FULL_TRUST_S))
    if (confidence >= DRIFT_CONFIDENCE) this.followDrift(centre, offsetMs + (now - centre) * (1 - rate))
    return { offsetMs, rate, confidence, seconds }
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
    this.totalFrames++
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

  private buildPrefix(now: number, wideSearch: boolean) {
    const start = now - HISTORY * FRAME_MS
    const { grid, sum, count } = this
    this.captureGrid(start, grid)
    let total = 0
    let squared = 0
    let observed = 0
    let indices = 0
    for (let i = 0; i < HISTORY; i++) {
      const value = grid[i]
      if (!Number.isNaN(value)) {
        total += value
        squared += value * value
        observed++
        indices += i
      }
      sum[i + 1] = total
      count[i + 1] = observed
    }
    if (wideSearch && observed > 0) {
      const mean = total / observed
      let positive = 0
      for (let i = 0; i < HISTORY; i++) {
        if (grid[i] > mean) positive += grid[i] - mean
        this.positive[i + 1] = positive
      }
    }
    return { observed, total, norm: observed * squared - total * total,
      centre: start + (observed ? indices / observed + 0.5 : 0) * FRAME_MS }
  }

  private search(filmNow: number, radiusMs: number, rate: number, observed: number, total: number, norm: number): Peak | null {
    const steps = Math.floor(radiusMs / FRAME_MS)
    const frameScale = 1 / (FRAME_MS * rate)
    const origin = filmNow - HISTORY / frameScale
    const starts: number[] = []
    const ends: number[] = []
    for (const { start, end } of this.intervals) {
      if (end <= origin - radiusMs) continue
      if (start >= filmNow + radiusMs) break
      starts.push((start - origin) * frameScale - 0.5)
      ends.push((end - origin) * frameScale - 0.5)
    }
    const first = Math.max(-steps, Math.floor((this.intervals[0].start - filmNow) / FRAME_MS))
    const last = Math.min(steps, Math.ceil((this.intervals[this.intervals.length - 1].end - origin) / FRAME_MS))
    if (first > last || !starts.length) return null
    const { sum, count, positive } = this
    const minSpeech = Math.ceil(observed * 0.08)
    const scores = new Float64Array(last - first + 1).fill(NaN)
    const score = (step: number): number => {
      const cached = scores[step - first]
      if (!Number.isNaN(cached)) return cached
      let speech = 0
      let energy = 0
      const shift = step / rate
      for (let i = 0; i < starts.length; i++) {
        let start = Math.ceil(starts[i] - shift)
        let end = Math.ceil(ends[i] - shift)
        if (start < 0) start = 0
        if (end > HISTORY) end = HISTORY
        if (start < end) {
          speech += count[end] - count[start]
          energy += sum[end] - sum[start]
        }
      }
      const value = speech < minSpeech || speech === observed ? -Infinity
        : correlation(observed, total, norm, speech, energy)
      scores[step - first] = value
      return value
    }

    // A coarse block's required frames appear in every mask. Optional frames can
    // only improve its covariance by contributing their positive centered energy.
    const upperBound = (left: number, right: number): number => {
      const minShift = left / rate
      const maxShift = right / rate
      const mean = total / observed
      let required = 0
      let possible = 0
      let covariance = 0
      for (let i = 0; i < starts.length; i++) {
        const outerStart = Math.max(0, Math.ceil(starts[i] - maxShift))
        const outerEnd = Math.min(HISTORY, Math.ceil(ends[i] - minShift))
        if (outerStart >= outerEnd) continue
        const innerStart = Math.max(outerStart, Math.ceil(starts[i] - minShift))
        const innerEnd = Math.min(outerEnd, Math.ceil(ends[i] - maxShift))
        possible += count[outerEnd] - count[outerStart]
        covariance += positive[outerEnd] - positive[outerStart]
        if (innerStart < innerEnd) {
          const speech = count[innerEnd] - count[innerStart]
          required += speech
          covariance += sum[innerEnd] - sum[innerStart] - mean * speech - (positive[innerEnd] - positive[innerStart])
        }
      }
      const low = Math.max(required, minSpeech)
      const high = Math.min(possible, observed - 1)
      if (low > high) return -Infinity
      const variance = Math.min(low * (observed - low), high * (observed - high))
      return observed * Math.max(0, covariance) / Math.sqrt(norm * variance) + 1e-10
    }

    const stride = radiusMs > WIDE_RADIUS_MS ? 5 : 1
    let best = Math.max(first, Math.min(last, 0))
    let bestScore = score(best)
    const consider = (step: number) => {
      const value = score(step)
      if (value > bestScore) {
        bestScore = value
        best = step
      }
    }
    for (let step = first; step < last; step += stride) consider(step)
    consider(last)

    const bounds: number[] = []
    if (stride > 1) {
      for (let block = first; block < last; block += stride) {
        const right = Math.min(last, block + stride) - 1
        const bound = block + 1 <= right ? upperBound(block + 1, right) : -Infinity
        bounds.push(bound)
        if (bound <= bestScore) continue
        for (let step = block + 1; step <= right; step++) consider(step)
      }
    }
    if (!Number.isFinite(bestScore)) return null

    return {
      offsetMs: best * FRAME_MS,
      score: bestScore,
      // Rate selection uses peak scores. Only the chosen rate needs a runner-up.
      confidence() {
        const exclusion = 400 / FRAME_MS
        let second = -Infinity
        for (let step = first; step <= last; step++) {
          const value = scores[step - first]
          if (Math.abs(step - best) > exclusion && value > second) second = value
        }
        for (let i = 0; i < bounds.length; i++) {
          if (bounds[i] <= second) continue
          const block = first + i * stride
          for (let step = block + 1; step < Math.min(last, block + stride); step++) {
            if (Math.abs(step - best) > exclusion) second = Math.max(second, score(step))
          }
        }
        return Number.isFinite(second) ? bestScore - second : 0
      }
    }
  }

  private chooseRate(peaks: (Peak | null)[]): void {
    this.samplesAtVote = this.totalFrames
    let best = this.rateIndex
    for (let i = 0; i < peaks.length; i++) {
      if ((peaks[i]?.score ?? -Infinity) > (peaks[best]?.score ?? -Infinity)) best = i
    }
    const score = peaks[best]?.score ?? -Infinity
    if (best === this.rateIndex || score < MIN_SCORE
      || peaks.some((peak, i) => i !== best && peak && score - peak.score < RATE_MARGIN)) {
      this.rateVotes = 0
      return
    }
    if (best !== this.pendingRate) {
      this.pendingRate = best
      this.rateVotes = 0
    }
    if (++this.rateVotes >= 2) {
      this.rateIndex = best
      this.rateVotes = 0
    }
  }

  /** Peak scores barely separate the rates on real speech. Accumulated drift does. */
  private followDrift(at: number, offset: number): void {
    const last = this.drift[this.drift.length - 1]
    if (last && (at < last.at || Math.abs(offset - last.offset) > DRIFT_BREAK_MS)) this.drift = []
    this.drift.push({ at, offset })
    if (this.drift.length > MAX_DRIFT_POINTS) this.drift.shift()
    const { drift } = this
    if (drift.length < 12 || at - drift[0].at < DRIFT_SPAN_MS) return
    let meanAt = 0
    let meanOffset = 0
    for (const point of drift) {
      meanAt += (point.at - drift[0].at) / drift.length
      meanOffset += point.offset / drift.length
    }
    let covariance = 0
    let variance = 0
    for (const point of drift) {
      const x = point.at - drift[0].at - meanAt
      covariance += x * (point.offset - meanOffset)
      variance += x * x
    }
    const measured = 1 + covariance / variance
    let best = this.rateIndex
    for (let i = 0; i < RATES.length; i++) {
      // Leave the current rate only when another is clearly nearer.
      if (Math.abs(RATES[i] - measured) + 0.0003 < Math.abs(RATES[best] - measured)) best = i
    }
    this.rateIndex = best
  }
}
