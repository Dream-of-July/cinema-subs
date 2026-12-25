import type { Subtitle } from './subtitle.ts'

export interface Version { cues: readonly Subtitle[]; weight?: number }
export interface Merged {
  cues: (Subtitle & { alt?: string[] })[]
  independent: number
  changed: number
  added: number
  doubtful: number
}
type Steps<T> = Generator<void, T>

// Keep offsets into the original strings. Only the word spans may be rewritten.
// Sound descriptions and speaker names are written, not heard: they match as one token and are skipped.
const tokens = /\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）|(?<=^|\n|- ?|[.!?…] )\p{Lu}[\p{Lu}\p{M}0-9 .’'_-]*[:：]|\d{1,3}(?:,\d{3})+\b|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]|[\p{L}\p{M}\p{N}](?:['’]?(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])[\p{L}\p{M}\p{N}])*/gu
const fillers = new Set(['uh', 'um', 'oh', 'well', 'hmm', 'uhh', 'erm', 'ah', 'er', '嗯', '呃'])
const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ')
const tens = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')
const numberStarts = new Set([...small, ...tens])
const units = small.slice(1, 10).join('|')
const belowHundred = `(?:${tens.slice(2).join('|')})(?:[ -](?:${units}))?|${small.join('|')}`
const belowThousand = `(?:${units}) hundred(?: (?:and )?(?:${belowHundred}))?|(?:${belowHundred})`
const spokenNumber = new RegExp(`(?:${belowThousand}) thousand(?: (?:and )?(?:${belowThousand}))?\\b|(?:${belowThousand})\\b`, 'iy')
const contractions = new Map(Object.entries({
  "won't": 'will not', "can't": 'can not', cannot: 'can not', "shan't": 'shall not', "i'm": 'i am',
  "it's": 'it is', "he's": 'he is', "she's": 'she is', "that's": 'that is', "there's": 'there is',
}))

function numberWords(n: number): string {
  if (n < 20) return small[n]
  const scale = n < 100 ? 10 : n < 1000 ? 100 : 1000
  const prefix = scale === 10 ? tens[Math.floor(n / 10)]
    : numberWords(Math.floor(n / scale)) + (scale === 100 ? ' hundred' : ' thousand')
  return n % scale ? prefix + ' ' + numberWords(n % scale) : prefix
}

// British and American spellings of one word compare as equal. This only affects comparison, never the text shown,
// so an ending may be folded whenever no two real words collide. Doubled letters can (filled, filed) and need a list.
const spellings = new Map(Object.entries({
  grey: 'gray', mum: 'mom', mums: 'moms', mummy: 'mommy', tyre: 'tire', tyres: 'tires', okay: 'ok', aluminium: 'aluminum',
  unshakeable: 'unshakable', sceptical: 'skeptical', programme: 'program', programmes: 'programs',
  defence: 'defense', offence: 'offense', licence: 'license',
}))

function american(word: string): string {
  return spellings.get(word) ?? word
    .replace(/^(\p{L}{2,})our(s|ed|ing|ful|able|ites?|less|hood|y)?$/u, '$1or$2')
    .replace(/^(cent|theat|(?:\p{L}+)?met|lit|fib)re(s?)$/u, '$1er$2')
    .replace(/^(\p{L}{3,})ys(e[ds]?|ing)$/u, '$1yz$2')
    .replace(/^(\p{L}{3,})is(e[ds]?|ing|ations?)$/u, '$1iz$2')
    .replace(/^(travel|cancel|signal|model|label|level|fuel|counsel|marvel|quarrel|tunnel|channel)l(ed|ing|ers?)$/, '$1$2')
}

function normalize(raw: string): string {
  const word = raw.replace(/,/g, '').normalize('NFKC').toLowerCase().replace(/’/g, "'")
  if (/^\d{1,6}$/.test(word)) return numberWords(Number(word))
  if (!word.includes("'") && word !== 'cannot') return american(word)
  return contractions.get(word) ?? word.replace(/n't$/, ' not').replace(/'re$/, ' are')
    .replace(/'ll$/, ' will').replace(/'ve$/, ' have').replace(/'d$/, ' would').replace(/'/g, '')
}

interface Word { id: number; line: number; start: number; end: number; raw: string; filler: boolean }
interface Track { cues: readonly Subtitle[]; words: Word[]; bounds: number[] }

function* tokenize({ cues }: Version, dictionary: Map<string, number>): Steps<Track> {
  const words: Word[] = []
  const bounds: number[] = []
  for (let line = 0; line < cues.length; line++) {
    bounds.push(words.length)
    let through = 0
    for (const match of cues[line].text.matchAll(tokens)) {
      if (match.index! < through) continue
      let raw = match[0]
      if (/^[[(【（]|[:：]$/.test(raw)) continue
      let key = normalize(raw)
      const numeric = numberStarts.has(key) || /^\d/.test(raw)
      if (numberStarts.has(key)) {
        spokenNumber.lastIndex = match.index!
        const phrase = spokenNumber.exec(cues[line].text)?.[0]
        if (phrase && phrase.length > raw.length) {
          raw = phrase
          through = match.index! + raw.length
          key = raw.toLowerCase().replace(/-/g, ' ').replace(/ and /g, ' ')
        }
      }
      for (const part of !numeric && key.includes(' ') ? key.split(' ') : [key]) {
        let id = dictionary.get(part)
        if (id === undefined) dictionary.set(part, id = dictionary.size + 1)
        words.push({ id, line, start: match.index!, end: match.index! + raw.length, raw, filler: fillers.has(part) })
        if (words.length % 512 === 0) yield
      }
    }
    if (line % 128 === 127) yield
  }
  bounds.push(words.length)
  return { cues, words, bounds }
}

// Unique triples straddle cue boundaries. Verify the words after hashing, then take
// the longest increasing subsequence so a repeated line cannot rewind the film.
function* triples(words: Word[]): Steps<Map<number, number>> {
  const index = new Map<number, number>()
  for (let i = 1; i + 1 < words.length; i++) {
    const key = (words[i - 1].id * 65536 + words[i].id) * 65536 + words[i + 1].id
    index.set(key, index.has(key) ? -1 : i)
    if (i % 1024 === 0) yield
  }
  return index
}

interface Anchor { a: number; b: number }
function* anchors(base: Track, other: Track, index: Map<number, number>): Steps<Anchor[]> {
  const found = yield* triples(other.words)
  const tails: number[] = []
  const chain: (Anchor & { prev: number })[] = []
  let processed = 0
  for (const [key, a] of index) {
    if (++processed % 512 === 0) yield
    if (a < 0) continue
    const b = found.get(key)
    if (b === undefined || b < 0 || base.words[a].id !== other.words[b].id
      || base.words[a - 1].id !== other.words[b - 1].id || base.words[a + 1].id !== other.words[b + 1].id) continue
    let lo = 0, hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (chain[tails[mid]].b < b) lo = mid + 1
      else hi = mid
    }
    tails[lo] = chain.push({ a, b, prev: tails[lo - 1] }) - 1
  }
  const result: Anchor[] = []
  for (let i = tails.at(-1); i !== undefined; i = chain[i].prev) {
    result.push(chain[i])
    if (result.length % 1024 === 0) yield
  }
  return result.reverse()
}

// Bounded edit distance between neighbouring anchors. Break ties in favour of
// whole-cue gaps instead of sliding repeated words across a cut.
function alignBlock(a: Track, b: Track, x: number, y: number, n: number, m: number, map: Int32Array, cost: Float64Array) {
  if (!n || !m) return
  const stride = m + 1
  const gap = (track: Track, i: number) => !track.words[i] || track.bounds[track.words[i].line] === i ? 100 : 101
  for (let j = 0; j <= m; j++) cost[j] = j * gap(a, x)
  for (let i = 1; i <= n; i++) {
    const row = i * stride
    cost[row] = i * gap(b, y)
    const left = a.words[x + i - 1]
    for (let j = 1; j <= m; j++) {
      const right = b.words[y + j - 1]
      const penalty = left.id === right.id ? 0 : 100
      const boundary = n !== m && (left.start === 0) !== (right.start === 0) ? 1 : 0
      cost[row + j] = Math.min(cost[row + j - 1] + gap(a, x + i), cost[row - stride + j] + gap(b, y + j),
        cost[row - stride + j - 1] + penalty + boundary)
    }
  }
  while (n && m) {
    const p = n * stride + m
    if (cost[p] === cost[p - 1] + gap(a, x + n)) m--
    else if (cost[p] === cost[p - stride] + gap(b, y + m)) n--
    else map[x + --n] = y + --m
  }
}

interface Alignment {
  track: Track
  map: Int32Array
  score: number
  // Other cue start -> base cue start, using only exact local matches.
  points: { time: number; offset: number }[]
}

function* align(base: Track, track: Track, index: Map<number, number>): Steps<Alignment> {
  const map = new Int32Array(base.words.length).fill(-1)
  const stops = yield* anchors(base, track, index)
  stops.push({ a: map.length, b: track.words.length })
  const cost = new Float64Array(97 * 97)
  let x = 0, y = 0, work = 0
  for (const { a, b } of stops) {
    const chunks = Math.ceil(Math.max(a - x, b - y) / 96)
    for (let k = chunks; k > 0; k--) {
      const n = Math.round((a - x) / k), m = Math.round((b - y) / k)
      alignBlock(base, track, x, y, n, m, map, cost)
      x += n
      y += m
      work += n * m
      if (work >= 24000) { yield; work = 0 }
    }
    if (a < map.length) map[a] = b
    x = a + 1
    y = b + 1
    if (++work % 1024 === 0) yield
  }
  const points: Alignment['points'] = []
  let hits = 0
  let lastLine = -1
  for (let i = 0; i < map.length; i++) {
    if (i % 1024 === 0) yield
    const word = track.words[map[i]]
    if (word?.id !== base.words[i].id) continue
    hits++
    if (word.line === lastLine) continue
    lastLine = word.line
    const time = track.cues[word.line].start
    points.push({ time, offset: base.cues[base.words[i].line].start - time })
  }
  return { track, map, points, score: hits / Math.max(1, map.length, track.words.length) }
}

function offsetAt({ points }: Alignment, time: number): number | undefined {
  let lo = 0, hi = points.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].time < time) lo = mid + 1
    else hi = mid
  }
  const before = points[lo - 1], after = points[lo]
  if (!before) return after?.offset
  if (!after) return before.offset
  const ratio = (time - before.time) / (after.time - before.time)
  if (Math.abs(after.offset - before.offset) > 1500) return ratio < 0.5 ? before.offset : after.offset
  return Math.round(before.offset + (after.offset - before.offset) * ratio)
}

function idAt(item: Alignment, i: number) {
  return item.track.words[item.map[i]]?.id ?? 0
}

// Identical normalized streams (including insertions) are the same transcript.
// For lightly edited copies, compare *where and how* they disagree with the
// plurality after exact deduplication. Require multiple shared minority readings
// and few private errors. Shared correct words alone never establish dependence.
function* independent(base: Track, aligned: Alignment[]): Steps<Alignment[]> {
  const unique: Alignment[] = []
  const seen = new Set([base.words.map(word => word.id).join(',')])
  const best = Math.max(0, ...aligned.map(item => item.score))
  for (const item of aligned) {
    if (item.score < Math.max(0.35, best * 0.65)) continue
    const ids: number[] = []
    for (const word of item.track.words) {
      ids.push(word.id)
      if (ids.length % 2048 === 0) yield
    }
    const key = ids.join(',')
    if (!seen.has(key)) unique.push(item)
    seen.add(key)
    yield
  }
  const list = [undefined, ...unique]
  const errors = list.map(() => new Map<number, number>())
  const counts = new Map<number, number>()
  for (let i = 0; i < base.words.length; i++) {
    if (i % 512 === 0) yield
    const original = base.words[i].id
    counts.clear()
    counts.set(original, 1)
    let max = 1
    for (const item of unique) {
      const id = idAt(item, i)
      const n = (counts.get(id) ?? 0) + 1
      counts.set(id, n)
      max = Math.max(max, n)
    }
    if (counts.size === 1 || max < 2) continue
    for (let j = 0; j < list.length; j++) {
      const id = j ? idAt(unique[j - 1], i) : original
      if (id && counts.get(id)! < max) errors[j].set(i, id)
    }
  }
  // Re-uploads of one transcript also share its mistakes, and as a bloc they would be the plurality themselves.
  // They stand out by differing from each other far less than both differ from someone else.
  // Only words both of them have count: a cut scene is not another hearing.
  const apart = list.map(() => new Float64Array(list.length))
  const both = list.map(() => new Float64Array(list.length))
  for (let i = 0; i < base.words.length; i++) {
    if (i % 512 === 0) yield
    for (let j = 1; j < list.length; j++) {
      const id = idAt(unique[j - 1], i)
      for (let k = 0; k < j; k++) {
        const other = k ? idAt(unique[k - 1], i) : base.words[i].id
        if (!id || !other) continue
        both[j][k]++
        if (id !== other) apart[j][k]++
      }
    }
  }
  for (let j = 1; j < list.length; j++) {
    for (let k = 0; k < j; k++) apart[k][j] = apart[j][k] /= Math.max(1, both[j][k])
  }
  const sameUpload = (i: number, j: number) => apart[i].some((far, k) => k !== i && k !== j
    && Math.min(far, apart[j][k]) > Math.max(0.05, 5 * apart[i][j]))

  const kept = [0]
  for (let i = 1; i < list.length; i++) {
    let copy = kept.some(j => sameUpload(i, j))
    for (const j of kept) {
      let shared = 0, checked = 0
      for (const [at, id] of errors[i]) {
        if (errors[j].get(at) === id) shared++
        if (++checked % 1024 === 0) yield
      }
      if (shared >= 3 && shared >= 0.8 * Math.max(errors[i].size, errors[j].size)) { copy = true; break }
    }
    if (!copy) kept.push(i)
  }
  return kept.slice(1).map(i => unique[i - 1])
}

interface Reading { first: number; last: number; extra: boolean; missing: boolean }
interface Gap extends Subtitle { key: string; source: number }

// Project each witness onto base lines. Unused complete cues can only fill an
// actual gap. An extra word inside a line is retained for review, never spliced in.
function* project(base: Track, item: Alignment, source: number, gaps: Gap[], absent: Uint8Array): Steps<Reading[]> {
  const { track, map } = item
  const used = new Uint8Array(track.cues.length)
  const readings: Reading[] = []
  let cursor = 0
  for (let line = 0; line < base.cues.length; line++) {
    if (line % 128 === 0) yield
    const reading = { first: -1, last: -1, extra: false, missing: false }
    let matched = false
    readings.push(reading)
    for (let i = base.bounds[line]; i < base.bounds[line + 1]; i++) {
      const j = map[i]
      if (j < 0) continue
      if (base.words[i].id === track.words[j].id) matched = true
      used[track.words[j].line] = 1
      if (reading.first < 0) reading.first = j
      for (let k = reading.last + 1; reading.last >= 0 && k < j; k++) {
        if (!track.words[k].filler) reading.extra = true
      }
      reading.last = j
    }
    // With no common word in an entire sentence, substitution costs alone
    // cannot distinguish different dialogue from a recognition mistake.
    const length = base.bounds[line + 1] - base.bounds[line]
    if (!matched && length && (reading.first < 0 || length >= 3)) {
      const cue = base.cues[line]
      while (cursor < track.cues.length) {
        const other = track.cues[cursor]
        const offset = offsetAt(item, other.start) ?? 0
        if (other.end + offset > cue.start) {
          if (other.start + offset < cue.end && track.bounds[cursor] !== track.bounds[cursor + 1]) {
            absent[line]++
            reading.missing = true
          }
          break
        }
        cursor++
      }
    }
  }
  // Include leading/trailing insertions only if they aren't assigned to an adjacent line.
  let previous = -1
  let next = 0
  for (let i = 0; i < readings.length; i++) {
    if (i % 256 === 0) yield
    const r = readings[i]
    if (r.first < 0) continue
    next = Math.max(next, i + 1)
    while (next < readings.length && readings[next].first < 0) next++
    const first = Math.max(previous + 1, track.bounds[track.words[r.first].line])
    const last = Math.min(readings[next]?.first ?? Infinity, track.bounds[track.words[r.last].line + 1]) - 1
    for (let k = first; k < r.first; k++) if (!track.words[k].filler) r.extra = true
    for (let k = r.last + 1; k <= last; k++) if (!track.words[k].filler) r.extra = true
    r.first = first
    previous = r.last = last
  }

  let line = 0, end = 0
  for (let i = 0; i < track.cues.length; i++) {
    if (i % 256 === 0) yield
    if (used[i] || track.bounds[i] === track.bounds[i + 1]) continue
    const cue = track.cues[i]
    const offset = offsetAt(item, cue.start)
    if (offset === undefined) continue
    const start = cue.start + offset
    while (line < base.cues.length && base.cues[line].start <= start) end = Math.max(end, base.cues[line++].end)
    const stop = cue.end + offset
    if (start < end || stop > (base.cues[line]?.start ?? Infinity) || stop <= start) continue
    const key = track.words.slice(track.bounds[i], track.bounds[i + 1]).map(w => w.id).join(',')
    gaps.push({ start, end: stop, text: cue.text, source, key })
  }
  return readings
}

function alternative(track: Track, { first, last }: Reading): string {
  const a = track.words[first], b = track.words[last]
  const parts: string[] = []
  for (let i = a.line; i <= b.line; i++) {
    const start = i === a.line && first > track.bounds[i] ? a.start : 0
    const end = i === b.line && last + 1 < track.bounds[i + 1] ? b.end : undefined
    parts.push(track.cues[i].text.slice(start, end))
  }
  return parts.join(' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')
}

function styled(original: string, word: string) {
  if (original.toUpperCase() === original && original.toLowerCase() !== original) return word.toUpperCase()
  if (/^\p{Lu}/u.test(original)) return word[0].toUpperCase() + word.slice(1)
  return word
}

function sameSpan(a: Word | undefined, b: Word | undefined) {
  return a && b && a.line === b.line && a.start === b.start
}

// A single printed word can expand into several alignment columns. Vote
// together across that span to avoid emitting half a number or contraction.
function readingKey(words: Word[], first: number, last: number): string | number {
  if (first < 0 || last < first || sameSpan(words[first - 1], words[first]) || sameSpan(words[last], words[last + 1])) return 0
  if (first === last) return words[first].id
  return words.slice(first, last + 1).map(w => w.id).join(',')
}

function spelling(words: Word[], first: number, last: number): string {
  let raw = words[first].raw
  for (let i = first + 1; i <= last; i++) if (!sameSpan(words[i - 1], words[i])) raw += ' ' + words[i].raw
  return raw
}

function* vote(base: Track, others: Alignment[], out: Merged): Steps<void> {
  const gaps: Gap[] = []
  const absent = new Uint8Array(base.cues.length)
  const readings: Reading[][] = []
  for (let i = 0; i < others.length; i++) readings.push(yield* project(base, others[i], i, gaps, absent))
  const counts = new Map<number | string, number>()
  const keys: (number | string)[] = []
  const disputed = new Set<number>()
  for (let line = 0; line < base.cues.length; line++) {
    if (line % 64 === 0) yield
    const cue = base.cues[line]
    let text = '', cursor = 0
    disputed.clear()
    let noExtra = 1
    for (let k = 0; k < others.length; k++) {
      const r = readings[k][line]
      if (r.first < 0 || r.missing && absent[line] >= 2) continue
      if (r.extra) disputed.add(k)
      else noExtra++
    }
    if (noExtra > disputed.size) disputed.clear()
    for (let i = base.bounds[line]; i < base.bounds[line + 1]; i++) {
      if (i % 512 === 0) yield
      const first = i
      const word = base.words[first]
      while (sameSpan(base.words[i], base.words[i + 1])) i++
      const original = readingKey(base.words, first, i)
      counts.clear()
      counts.set(original, 1)
      let top = 1, winner = original, split = false, missing = 0
      for (let k = 0; k < others.length; k++) {
        const { track, map } = others[k]
        const r = readings[k][line]
        if (r.first < 0 || r.missing && absent[line] >= 2) { keys[k] = original; continue }
        const id = first === i && idAt(others[k], i) === original
          ? original : readingKey(track.words, map[first], map[i])
        keys[k] = id
        if (!id) { missing++; continue }
        const count = (counts.get(id) ?? 0) + 1
        counts.set(id, count)
        if (count > top) { top = count; winner = id; split = false }
        else if (count === top) split = true
      }
      if (!split && top >= 2 && top > missing) {
        if (winner === original) continue
        const { track, map } = others[keys.indexOf(winner)]
        if (word.filler && track.words[map[first]].filler) continue
        text += cue.text.slice(cursor, word.start) + styled(word.raw, spelling(track.words, map[first], map[i]))
        cursor = word.end
        continue
      }
      for (let k = 0; k < others.length; k++) {
        if (keys[k] === original) continue
        const other = others[k].track.words[others[k].map[first]]
        if (word.filler && (!other || other.filler)) continue
        disputed.add(k)
      }
    }
    const merged: Merged['cues'][number] = { ...cue, text: text + cue.text.slice(cursor) }
    if (merged.text !== cue.text) out.changed++
    if (disputed.size || absent[line] >= 2) {
      out.doubtful++
      const alternatives = new Set<string>()
      for (const k of disputed) {
        const alt = alternative(others[k].track, readings[k][line])
        if (alt && alt !== merged.text) alternatives.add(alt)
        if (alternatives.size === 3) break
      }
      if (alternatives.size) merged.alt = [...alternatives]
    }
    out.cues.push(merged)
  }

  gaps.sort((a, b) => a.start - b.start)
  let lastEnd = -1
  for (let i = 0; i < gaps.length; i++) {
    if (i % 128 === 0) yield
    const { start, end, text, key, source } = gaps[i]
    if (start < lastEnd) continue
    for (let j = i + 1; j < gaps.length && gaps[j].start < end && gaps[j].start <= start + 1500; j++) {
      if (gaps[j].source === source || gaps[j].key !== key) continue
      out.cues.push({ start, end, text })
      out.added++
      lastEnd = end
      break
    }
  }
  if (out.added) out.cues.sort((a, b) => a.start - b.start)
}

export function* mergeVersions(base: Version, others: readonly Version[]): Steps<Merged> {
  const out: Merged = { cues: [], independent: 1, changed: 0, added: 0, doubtful: 0 }
  if (others.length && base.cues.length) {
    const dictionary = new Map<string, number>()
    const original = yield* tokenize(base, dictionary)
    const index = yield* triples(original.words)
    const aligned: Alignment[] = []
    for (const other of others) {
      const track = yield* tokenize(other, dictionary)
      aligned.push(yield* align(original, track, index))
    }
    const voters = yield* independent(original, aligned)
    if (voters.length) {
      out.independent += voters.length
      yield* vote(original, voters, out)
      return out
    }
  }
  for (const cue of base.cues) {
    out.cues.push({ ...cue })
    if (out.cues.length % 256 === 0) yield
  }
  return out
}

export function mergeVersionsSync(base: Version, others: readonly Version[]): Merged {
  const steps = mergeVersions(base, others)
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value
}
