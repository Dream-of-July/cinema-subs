import { cleanEnglish, cleanLegacyEnglish, dialogueWords } from './subtitle.ts'
import type { Heard, Track } from './types.ts'

export interface AlignResult {
  status: 'searching' | 'candidate' | 'locked'
  offsetMs?: number
  confidence: number
  matchedText?: string
  /** How many heard segments support the locked offset. */
  samples?: number
  /** Width of the feasible offset interval for recorded clips. */
  spreadMs?: number
}

export interface AlignOptions {
  expectedOffsetMs?: number
}

interface IndexedWord {
  text: string
  time: number
  cueText: string
}

interface Match {
  offsetMs: number
  confidence: number
  matchedText: string
  words: number
}

interface Segment {
  at: number
  matches: Match[]
}

interface WindowMatch extends Match {
  start: number
  end: number
}

interface ClipMatch {
  low: number
  high: number
  confidence: number
  matchedText: string
}

interface ClipSegment {
  at: number
  matches: ClipMatch[]
}

interface ClipConsensus extends ClipMatch {
  samples: number
}

function ambiguousClips(matches: ClipMatch[]): boolean {
  return Math.max(...matches.map(match => match.low)) > Math.min(...matches.map(match => match.high))
}

function editRow(columns: number) {
  return {
    cost: new Float64Array(columns),
    count: new Uint8Array(columns),
    start: new Int32Array(columns).fill(-1),
    end: new Int32Array(columns).fill(-1),
  }
}

const AGREEMENT_MS = 1500
const HISTORY_MS = 90_000
const EXPECTED_RADIUS_MS = 120_000
const MAX_POSTINGS = 192
const MAX_WINDOWS = 24
const MAX_ALTERNATIVES = 8
const CLIP_TOLERANCE_MS = 800
const MAX_CLIP_SPREAD_MS = 6000
const CONTESTED_SPREAD_MS = 2000
const MAX_QUERY_WORDS = 64
// [matched words, confidence, lead over the next scene]. Fewer words must match almost perfectly,
// or have no similar line anywhere else in the film. Over 475 starting points of a full film these picked
// a wrong scene eight times, so a second sentence has to agree before listening stops.
const PEEK_RULES = [[6, 0.75, 0.12], [5, 0.9, 0.2], [5, 0.7, 0.5], [4, 0.95, 0.25], [4, 0.7, 0.6]] as const
const PEEK_WORDS = 4
const PEEK_WINDOWS = [16, 8, 5]

const contractions: Record<string, string> = {
  "ain't": 'is not', "can't": 'can not', "cannot": 'can not', "won't": 'will not', "shan't": 'shall not',
  "let's": 'let us', "it's": 'it is', "that's": 'that is', "what's": 'what is', "who's": 'who is',
  "where's": 'where is', "there's": 'there is', "here's": 'here is', "how's": 'how is',
  "he's": 'he is', "she's": 'she is', "one's": 'one is',
}

const smallNumbers = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
]
const tens = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const numberWords = new Map([
  ...smallNumbers.map((word, value) => [word, value] as const),
  ...tens.map((word, index) => [word, 20 + 10 * index] as const),
])

function underHundred(tokens: string[], start: number): [number, number] | undefined {
  const first = numberWords.get(tokens[start])
  if (first === undefined) return
  const second = numberWords.get(tokens[start + 1])
  if (first >= 20 && second !== undefined && second >= 1 && second <= 9) return [first + second, start + 2]
  return [first, start + 1]
}

function underThousand(tokens: string[], start: number): [number, number] | undefined {
  const first = numberWords.get(tokens[start])
  if (first === undefined || first < 1 || first > 9 || tokens[start + 1] !== 'hundred') {
    return underHundred(tokens, start)
  }
  const afterScale = start + 2
  const rest = underHundred(tokens, afterScale + Number(tokens[afterScale] === 'and'))
  return rest ? [first * 100 + rest[0], rest[1]] : [first * 100, afterScale]
}

function englishWords(text: string): string[] {
  const tokens = cleanLegacyEnglish(text).toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\b\d{1,3}(?:,\d{3})+\b/g, number => number.replace(/,/g, ''))
    .replace(/[a-z]+(?:'[a-z]+)?/g, word => Object.prototype.hasOwnProperty.call(contractions, word)
      ? contractions[word]
      : word.replace(/n't$/, ' not').replace(/'m$/, ' am').replace(/'re$/, ' are')
        .replace(/'ve$/, ' have').replace(/'ll$/, ' will').replace(/'d$/, ' would').replace(/'/g, ''))
    .match(/[a-z]+|\d+/g) ?? []
  const result: string[] = []
  for (let i = 0; i < tokens.length;) {
    const first = underThousand(tokens, i)
    if (!first) {
      result.push(tokens[i++].replace(/^0+(?=\d)/, ''))
      continue
    }
    let [value, next] = first
    if (tokens[next] === 'thousand' && value > 0) {
      next++
      const rest = underThousand(tokens, next + Number(tokens[next] === 'and'))
      value = value * 1000 + (rest?.[0] ?? 0)
      next = rest?.[1] ?? next
    }
    result.push(String(value))
    i = next
  }
  return result
}

function bigrams(text: string): string[] {
  const chars = [...dialogueWords(cleanEnglish(text)).join('')]
  return chars.slice(1).map((char, i) => chars[i] + char)
}

function agree(a: number, b: number): boolean {
  return Math.abs(a - b) < AGREEMENT_MS
}

function median(values: number[]): number {
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2
}

export class AutoAligner {
  private readonly tokenize: (text: string) => string[]
  private readonly compact: boolean
  private readonly words: IndexedWord[] = []
  private readonly index = new Map<string, number[]>()
  private readonly expectedOffsetMs: number | undefined
  private result: AlignResult = { status: 'searching', confidence: 0 }
  private recent: Segment[] = []
  private pending: Segment | undefined
  private support: number[] = []
  private seen = new Map<string, number>()
  private latestAt = -Infinity
  private clipResult: AlignResult = { status: 'searching', confidence: 0 }
  private clipHistory: ClipSegment[] = []
  private clipLock?: ClipConsensus

  constructor(track: Track, options: AlignOptions = {}) {
    const from = track.from ?? 'en'
    this.compact = from === 'ja' || from === 'zh-Hans' || from === 'zh-Hant'
    this.tokenize = from === 'en' ? englishWords : this.compact ? bigrams
      : text => dialogueWords(cleanEnglish(text), from === 'fr' || from === 'it')
    this.expectedOffsetMs = options.expectedOffsetMs
    const cues = track.cues.filter(cue => cue.en).sort((a, b) => a.start - b.start)
    for (const cue of cues) {
      const cueText = cue.en!
      const tokens = this.tokenize(cueText)
      for (let i = 0; i < tokens.length; i++) {
        const time = cue.start + (cue.end - cue.start) * (i + 1) / tokens.length
        this.words.push({ text: tokens[i], time, cueText })
      }
    }

    for (let i = 0; i < this.words.length; i++) {
      const word = this.words[i]
      let key = word.text
      for (let size = 1; size <= 3; size++) {
        const postings = this.index.get(key)
        if (!postings) this.index.set(key, [i])
        else if (postings.length <= MAX_POSTINGS) postings.push(i)
        const next = this.words[i + size]
        if (!next) break
        key += ' ' + next.text
      }
    }
  }

  reset(): void {
    this.result = { status: 'searching', confidence: 0 }
    this.recent = []
    this.support = []
    this.pending = undefined
    this.seen.clear()
    this.latestAt = -Infinity
    this.clipResult = { status: 'searching', confidence: 0 }
    this.clipHistory = []
    this.clipLock = undefined
  }

  feed(heard: Heard): AlignResult {
    if (!heard.isFinal || !Number.isFinite(heard.at) || heard.at < this.latestAt || this.seen.has(heard.id)) {
      return heard.clip ? this.clipResult : this.result
    }
    this.latestAt = heard.at
    this.seen.set(heard.id, heard.at)
    for (const [id, at] of this.seen) {
      if (heard.at - at <= HISTORY_MS) break
      this.seen.delete(id)
    }
    if (heard.clip) return this.feedClip(heard, heard.clip)

    const prior = this.result.status === 'locked' ? this.result.offsetMs : this.expectedOffsetMs
    const matches = this.findMatches(heard, prior)
    const segment = { at: heard.at, matches }

    if (this.result.status === 'locked') {
      const best = Math.max(...matches.map(match => match.confidence))
      const agreeing = matches.find(match => agree(match.offsetMs, this.result.offsetMs!) && match.confidence >= best - 0.1)
      if (!matches.length || agreeing) {
        this.pending = undefined
        // One segment is only accurate to about half a second, so refine with the ones that follow.
        if (agreeing && agreeing.words >= 3) {
          this.support = [...this.support, agreeing.offsetMs].slice(-9)
          this.result = { ...this.result, offsetMs: median(this.support), samples: this.support.length }
        }
      } else {
        const previous = this.pending
        this.pending = segment
        if (previous && heard.at - previous.at <= HISTORY_MS) {
          const consensus = this.consensus([previous], segment, undefined)
          if (consensus) return this.lock(consensus)
        }
      }
      return this.result
    }

    this.recent = this.recent.filter(previous => heard.at - previous.at <= HISTORY_MS)
    if (!matches.length) {
      if (!this.recent.length) this.result = { status: 'searching', confidence: 0 }
      return this.result
    }
    const [best] = matches
    const consensus = this.consensus(this.recent, segment, prior)
    if (consensus) return this.lock(consensus)
    // Adjacent bigrams share a character. Wait for independent agreement from another phrase.
    if (!this.compact && best.words >= 6 && best.confidence >= 0.75
      && best.confidence - Math.max(...matches.slice(1).map(match => match.confidence)) >= 0.12) {
      return this.lock([best])
    }

    this.recent.push(segment)
    this.result = {
      status: 'candidate', offsetMs: best.offsetMs, confidence: best.confidence, matchedText: best.matchedText,
    }
    return this.result
  }

  /**
   * Position suggested by an unfinished sentence, only when it is unmistakable. Leaves all state alone.
   * `before` is what was heard just earlier. It adds context, but `text` itself must be part of the match,
   * because `at` is the time of its last word.
   */
  peek(text: string, at: number, before = ''): { offsetMs: number; matchedText: string } | undefined {
    if (!Number.isFinite(at)) return
    const fresh = this.tokenize(text)
    const all = [...this.tokenize(before), ...fresh]
    // Misheard words at the front would drag down the ones after them, so the latest few also get a try alone.
    for (const size of PEEK_WINDOWS) {
      const words = all.slice(-size)
      const match = words.length >= PEEK_WORDS && this.unmistakable(words, Math.min(fresh.length, words.length), at)
      if (match) return match
      if (words.length === all.length && size !== PEEK_WINDOWS[0]) break
    }
  }

  private unmistakable(words: string[], fresh: number, at: number): { offsetMs: number; matchedText: string } | undefined {
    const [best, ...others] = this.findMatches({ id: '', text: '', at, isFinal: false }, undefined, words)
    if (!best) return
    const lead = best.confidence - Math.max(0, ...others.map(match => match.confidence))
    if (this.compact && best.words < 10) return
    if (!PEEK_RULES.some(([count, sure, ahead]) => best.words >= count && best.confidence >= sure && lead >= ahead)) return
    if (!words.slice(-2).includes(this.words[best.end].text)) return
    if (fresh < words.length) {
      const tail = this.words.slice(Math.max(best.start, best.end - fresh - 1), best.end + 1).map(word => word.text)
      if (words.slice(-fresh).filter(word => tail.includes(word)).length < Math.max(2, fresh * 0.6)) return
    }
    return { offsetMs: best.offsetMs, matchedText: best.matchedText }
  }

  private feedClip(heard: Heard, clip: NonNullable<Heard['clip']>): AlignResult {
    if (!Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.end < clip.start) return this.clipResult
    const words = this.tokenize(heard.text)
    // A common short phrase can have equally good occurrences outside the
    // match budget. Keep listening without treating the retained subset as unique.
    if (words.length <= 3 && (this.index.get(words.join(' '))?.length ?? 0) > MAX_ALTERNATIVES) {
      if (this.clipResult.status === 'searching') {
        this.clipResult = { status: 'candidate', confidence: 1, spreadMs: Infinity }
      }
      return this.clipResult
    }
    const truncated = words.length > MAX_QUERY_WORDS
    const matches = this.findMatches({ ...heard, at: clip.end }, undefined, words)
      .map(match => ({
        low: this.words[match.end].time - clip.end - CLIP_TOLERANCE_MS,
        high: truncated ? Infinity : this.words[match.start].time - clip.start + CLIP_TOLERANCE_MS,
        confidence: match.confidence,
        matchedText: match.matchedText,
      }))
      .filter(match => match.low <= match.high)

    this.clipHistory = this.clipHistory.filter(previous => heard.at - previous.at <= HISTORY_MS)
    const [first] = matches
    if (!first) {
      if (!this.clipLock && !this.clipHistory.length) this.clipResult = { status: 'searching', confidence: 0 }
      return this.clipResult
    }
    const plausible = matches.filter(match => match.confidence >= first.confidence - 0.1)
    if (this.clipLock) {
      const locked = this.clipLock
      const intersections = plausible.map(match => ({
        ...match,
        low: Math.max(locked.low, match.low),
        high: Math.min(locked.high, match.high),
      })).filter(match => match.low <= match.high)
      if (intersections.length && !ambiguousClips(intersections)) {
        // Keep every compatible occurrence inside the existing uncertainty.
        return this.setClipResult({
          ...intersections[0],
          low: Math.min(...intersections.map(match => match.low)),
          high: Math.max(...intersections.map(match => match.high)),
          samples: locked.samples + 1,
        }, true)
      }
      this.clipLock = undefined
    }

    const segment = { at: heard.at, matches: plausible }
    const consensus = this.clipConsensus(segment)
    if (consensus.locked) {
      this.clipHistory = []
    } else {
      this.clipHistory.push(segment)
    }
    return this.setClipResult(consensus.interval, consensus.locked)
  }

  private clipConsensus(latest: ClipSegment) {
    const groups: ClipConsensus[] = []
    const segments = [latest, ...this.clipHistory]
    // The lower edge of every possible intersection is one of the observed bounds.
    for (const edge of new Set(segments.flatMap(segment => segment.matches.map(match => match.low)))) {
      const covered = (segment: ClipSegment) => segment.matches.filter(match => match.low <= edge && edge <= match.high)
      const anchors = covered(latest)
      if (!anchors.length) continue
      // Alternatives that contain the same edge form a continuous range.
      const group = {
        ...anchors[0],
        low: Math.min(...anchors.map(match => match.low)),
        high: Math.max(...anchors.map(match => match.high)),
        samples: 1,
      }
      for (const segment of this.clipHistory) {
        const matches = covered(segment)
        if (!matches.length) continue
        group.low = Math.max(group.low, Math.min(...matches.map(match => match.low)))
        group.high = Math.min(group.high, Math.max(...matches.map(match => match.high)))
        group.confidence += matches[0].confidence
        group.samples++
      }
      group.confidence /= group.samples
      groups.push(group)
    }
    groups.sort((a, b) => b.samples - a.samples || b.confidence - a.confidence)
    const best = groups[0]
    const rivals = groups.filter(group => group.samples === best.samples && best.confidence - group.confidence < 0.05)
    const interval = {
      ...best,
      low: Math.min(...rivals.map(group => group.low)),
      high: Math.max(...rivals.map(group => group.high)),
    }
    // Trailing silence only widens one interval, and waveform refinement narrows it later.
    // Competing occurrences of a line may be seconds apart, so they need a tight bound.
    const contested = interval.high - interval.low > best.high - best.low
    const limit = contested ? CONTESTED_SPREAD_MS : MAX_CLIP_SPREAD_MS
    const locked = best.samples >= 2 && interval.high - interval.low <= limit && !ambiguousClips(rivals)
    return { interval, locked }
  }

  private setClipResult(interval: ClipConsensus, locked: boolean): AlignResult {
    if (locked) this.clipLock = interval
    this.clipResult = {
      status: locked ? 'locked' : 'candidate',
      offsetMs: Number.isFinite(interval.high) ? (interval.low + interval.high) / 2 : interval.low,
      samples: interval.samples,
      spreadMs: interval.high - interval.low,
      confidence: interval.confidence,
      matchedText: interval.matchedText,
    }
    return this.clipResult
  }

  private lock(matches: Match[]): AlignResult {
    this.pending = undefined
    this.recent = []
    this.support = matches.map(match => match.offsetMs)
    this.result = {
      status: 'locked',
      offsetMs: median(this.support),
      samples: this.support.length,
      confidence: matches.reduce((sum, match) => sum + match.confidence, 0) / matches.length,
      matchedText: matches[0].matchedText,
    }
    return this.result
  }

  private preference(offsetMs: number, prior: number | undefined): number {
    return prior !== undefined && Math.abs(offsetMs - prior) <= EXPECTED_RADIUS_MS ? 0.06 : 0
  }

  private consensus(previous: Segment[], latest: Segment, prior: number | undefined): Match[] | undefined {
    const agreed: { matches: Match[]; score: number }[] = []
    for (const anchor of latest.matches) {
      const matches = [anchor]
      let min = anchor.offsetMs
      let max = anchor.offsetMs
      for (let i = previous.length - 1; i >= 0; i--) {
        const match = previous[i].matches.find(match => agree(match.offsetMs, min) && agree(match.offsetMs, max))
        if (!match) continue
        matches.push(match)
        min = Math.min(min, match.offsetMs)
        max = Math.max(max, match.offsetMs)
      }
      if (matches.length < 2) continue
      const score = matches.reduce((sum, match) => sum + match.confidence, 0) / matches.length
        + this.preference(anchor.offsetMs, prior)
      agreed.push({ matches, score })
    }
    agreed.sort((a, b) => b.matches.length - a.matches.length || b.score - a.score)
    const [best, second] = agreed
    if (!best || (second && best.matches.length === second.matches.length && best.score - second.score < 0.05)) return
    return best.matches
  }

  private findMatches(heard: Heard, prior: number | undefined, words = this.tokenize(heard.text)): WindowMatch[] {
    const query = words.slice(-MAX_QUERY_WORDS)
    if (query.length < (this.compact ? 5 : 2)) return []
    const votes = new Map<number, number>()
    for (let i = 0; i < query.length; i++) {
      let key = query[i]
      for (let size = 1; size <= 3 && i + size <= query.length; size++) {
        const postings = this.index.get(key)
        if (postings && postings.length <= MAX_POSTINGS) {
          const vote = size * size / Math.sqrt(postings.length)
          for (const position of postings) {
            const start = Math.max(0, position - i)
            votes.set(start, (votes.get(start) ?? 0) + vote)
          }
        }
        if (i + size < query.length) key += ' ' + query[i + size]
      }
    }

    const ranked = [...votes].map(([start, vote]) => ({
      start, score: vote * (1 + this.preference(this.words[start].time - heard.at, prior)),
    })).sort((a, b) => b.score - a.score)
    const weights = query.map(word => 1 + 1 / Math.sqrt(this.index.get(word)?.length ?? 1))
    const padding = Math.max(2, Math.ceil(query.length * 0.25))
    const windows = new Set<number>()
    const endpoints = new Map<number, WindowMatch>()
    for (const { start } of ranked) {
      const left = Math.max(0, start - padding)
      const right = Math.min(this.words.length, start + query.length + padding)
      const key = left * (this.words.length + 1) + right
      if (windows.has(key)) continue
      windows.add(key)
      this.matchWindow(query, weights, left, right, heard.at, endpoints)
      if (windows.size >= MAX_WINDOWS) break
    }

    const rankedMatches = [...endpoints.values()].sort((a, b) => b.confidence - a.confidence || b.words - a.words)
    const matches: WindowMatch[] = []
    for (const match of rankedMatches) {
      // A shorter alignment over the same words is another endpoint of this occurrence.
      if (matches.some(other => {
        const overlap = Math.min(match.end, other.end) - Math.max(match.start, other.start) + 1
        const shorter = Math.min(match.end - match.start + 1, other.end - other.start + 1)
        return overlap >= 0.6 * shorter || (!heard.clip && agree(match.offsetMs, other.offsetMs))
      })) continue
      matches.push(match)
    }
    return matches.sort((a, b) => b.confidence + this.preference(b.offsetMs, prior)
      - a.confidence - this.preference(a.offsetMs, prior)).slice(0, MAX_ALTERNATIVES)
  }

  private matchWindow(query: string[], weights: number[], left: number, right: number,
    heardAt: number, endpoints: Map<number, WindowMatch>): void {
    const columns = right - left + 1
    let prev = editRow(columns)
    let curr = editRow(columns)
    let totalWeight = 0
    // The first row costs zero, allowing the heard phrase to start anywhere in the window.
    for (let row = 0; row < query.length; row++) {
      const weight = weights[row]
      totalWeight += weight
      curr.cost[0] = totalWeight
      for (let col = 1; col < columns; col++) {
        const position = left + col - 1
        const equal = query[row] === this.words[position].text
        let cost = prev.cost[col - 1] + (equal ? 0 : weight)
        let count = prev.count[col - 1] + Number(equal)
        let start = equal && count === 1 ? position : prev.start[col - 1]
        let end = equal ? position : prev.end[col - 1]
        const insert = prev.cost[col] + weight
        if (insert < cost || (insert === cost && prev.count[col] > count)) {
          cost = insert
          count = prev.count[col]
          start = prev.start[col]
          end = prev.end[col]
        }
        const remove = curr.cost[col - 1] + 0.9
        if (remove < cost || (remove === cost && curr.count[col - 1] > count)) {
          cost = remove
          count = curr.count[col - 1]
          start = curr.start[col - 1]
          end = curr.end[col - 1]
        }
        curr.cost[col] = cost
        curr.count[col] = count
        curr.start[col] = start
        curr.end[col] = end
      }
      const previous = prev
      prev = curr
      curr = previous
    }
    for (let col = 1; col < columns; col++) {
      const confidence = 1 - prev.cost[col] / totalWeight
      const words = prev.count[col]
      if (confidence < 0.61 || words < (this.compact ? 5 : 2)) continue
      const end = prev.end[col]
      const existing = endpoints.get(end)
      if (existing && (existing.confidence > confidence
        || (existing.confidence === confidence && existing.words >= words))) continue
      const { cueText, time } = this.words[end]
      endpoints.set(end, { confidence, words, offsetMs: time - heardAt, matchedText: cueText, start: prev.start[col], end })
    }
  }
}
