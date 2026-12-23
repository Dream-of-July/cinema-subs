import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { AutoAligner } from '../src/core/align.ts'
import { toTrack } from '../src/core/subtitle.ts'
import type { Cue } from '../src/core/types.ts'

const base = { id: 'test', title: '原创对时用例' }
const makeCue = (start: number, en: string, duration = 3000): Cue => ({ start, end: start + duration, en })
const heard = (id: string, text: string, at: number, isFinal = true) => ({ id, text, at, isFinal })

test('one unique segment can lock with 20% substitutions', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(11_000, 'Please carry those small copper lanterns across our frozen garden'),
    makeCue(48_000, 'Please collect that fresh yellow paper beside the silent turbine'),
  ]))
  const result = aligner.feed(heard('a', 'please carry these small copper lanterns across our cold garden', 5000))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 9000)
  assert.ok(result.confidence >= 0.75)
  assert.match(result.matchedText!, /copper lanterns/)
})

test('matches across cues with a missing word and interpolates within the last cue', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(12_000, 'Bring the silver key from storage', 3000),
    makeCue(15_500, 'Then open the little blue cabinet', 3000),
  ]))
  const result = aligner.feed(heard('a', 'silver key storage then open the little', 10_000))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 7500)
})

test('a partial endpoint of the same match does not make a unique phrase ambiguous', () => {
  const intro = 'If you find the little wooden drawer near our kitchen window please bring me the blue'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(1000, intro, 4000),
    makeCue(7800, 'folder', 700),
  ]))
  assert.deepEqual(aligner.feed(heard('a', intro + ' folder', 1500)), {
    status: 'locked',
    offsetMs: 7000,
    samples: 1,
    confidence: 1,
    matchedText: 'folder',
  })
})

test('matches continuous speech across subtitles separated by a long pause', () => {
  const first = 'Find the bright copper lantern'
  const second = 'hiding behind the wooden gate'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(0, first, 1000),
    makeCue(4100, second, 1100),
  ]))
  const result = aligner.feed(heard('a', first + ' ' + second, 5200))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 0)
})

test('matches part of a cue after contraction and number normalization', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(10_000, 'Wait outside. We don’t move twenty-one brass crates before sunrise. Thank you.', 6500),
  ]))
  const result = aligner.feed(heard('a', 'we do not move 21 brass crates', 4000))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 10_500)
})

test('repeated short responses do not lock on their own', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(3000, 'Yes'), makeCue(6000, 'What?'), makeCue(9000, 'Come on.'),
    makeCue(50_000, 'Yes.'), makeCue(60_000, 'What?'), makeCue(65_000, 'Come on.'),
  ]))
  assert.equal(aligner.feed(heard('a', 'yes', 2000)).status, 'searching')
  assert.equal(aligner.feed(heard('b', 'what', 5000)).status, 'searching')
  assert.notEqual(aligner.feed(heard('c', 'come on', 8000)).status, 'locked')
})

test('exact repeated dialogue stays ambiguous until nearby dialogue corroborates one occurrence', () => {
  const repeated = 'Bring those small copper lanterns to the garden'
  const hint = 'under the silent archway'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(5000, repeated), makeCue(45_000, repeated), makeCue(49_000, hint),
  ]))
  assert.equal(aligner.feed(heard('a', repeated, 1000)).status, 'candidate')
  assert.equal(aligner.feed(heard('b', hint, 4700, false)).status, 'candidate')
  assert.equal(aligner.feed(heard('a', repeated, 1100)).status, 'candidate')
  const result = aligner.feed(heard('b', hint, 4700))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 47_150)
  aligner.reset()
  assert.equal(aligner.feed(heard('a', repeated, 1000)).status, 'candidate')
})

test('two segments must agree strictly within 1500ms and within 90 seconds', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(10_000, 'ten paper lanterns'), makeCue(100_000, 'purple padded seats'),
    makeCue(102_000, 'rain outside now'),
  ]))
  assert.equal(aligner.feed(heard('a', 'ten paper lanterns', 1000)).status, 'candidate')
  assert.equal(aligner.feed(heard('b', 'purple padded seats', 91_001)).status, 'candidate')
  assert.equal(aligner.feed(heard('c', 'rain outside now', 91_501)).status, 'candidate')
})

test('locks well outside the prior when the evidence is strong', () => {
  const exact = 'Please count every crimson ribbon beside our wooden doorway'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(10_000, 'Please count some crimson packets beside our iron doorway'),
    makeCue(450_000, exact),
  ]), { expectedOffsetMs: 12_000 })
  const result = aligner.feed(heard('a', exact, 1000))
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 452_000)
})

test('prefers the nearby occurrence when equally strong evidence exists elsewhere', () => {
  const en = 'Lift the heavy ceramic planter away from the side entrance'
  const aligner = new AutoAligner(toTrack(base, [makeCue(10_000, en), makeCue(400_000, en)]),
    { expectedOffsetMs: 402_000 })
  const result = aligner.feed(heard('a', en, 1000))
  assert.equal(result.status, 'candidate')
  assert.equal(result.offsetMs, 402_000)
})

test('a single contradictory match or noise cannot move a lock; two consecutive new matches can', () => {
  const intro = 'Our tiny brass compass fell under the windowsill'
  const jump1 = 'Please move those empty wicker baskets toward the orchard'
  const jump2 = 'Hang your striped apron above the green sideboard'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(10_000, intro),
    makeCue(400_000, jump1),
    makeCue(405_000, jump2),
  ]))
  const initial = aligner.feed(heard('a', intro, 1000))
  assert.equal(initial.status, 'locked')
  assert.equal(initial.offsetMs, 12_000)
  assert.deepEqual(aligner.feed(heard('b', jump1, 10_000)), initial)
  assert.deepEqual(aligner.feed(heard('noise', 'unrelated nonsense syllables', 10_200)), initial)
  assert.deepEqual(aligner.feed(heard('c', jump2, 15_000)), initial)
  assert.deepEqual(aligner.feed(heard('d', jump1, 20_000)), initial)
  const relocked = aligner.feed(heard('e', jump2, 25_400))
  assert.equal(relocked.status, 'locked')
  assert.equal(relocked.offsetMs, 382_800)
})

test('indexes and matches a synthetic 2500-cue track within the desktop budget', () => {
  const cues = Array.from({ length: 2500 }, (_, index) => makeCue(index * 3200,
    `Please place parcel ${index} next to marker ${index} on the shelf`))
  const track = toTrack(base, cues)
  const start = performance.now()
  const aligner = new AutoAligner(track)
  const buildMs = performance.now() - start
  const startFeed = performance.now()
  const result = aligner.feed(heard('a', 'place parcel 1892 next to marker 1892 on the shelf', 1500))
  const feedMs = performance.now() - startFeed
  assert.equal(result.status, 'locked')
  assert.equal(result.offsetMs, 1892 * 3200 + 3000 - 1500)
  assert.ok(buildMs < 300, `Index construction took ${buildMs.toFixed(2)}ms`)
  assert.ok(feedMs < 20, `Feed took ${feedMs.toFixed(2)}ms`)
})

test('segments after the lock refine the offset with their median', () => {
  const texts = ['copper lantern beside frozen harbour', 'seven quiet gardeners measured rainfall', 'the violet engine needs fresh bearings']
  const aligner = new AutoAligner(toTrack(base, texts.map((text, i) => makeCue(10_000 + i * 10_000, text, 3000))))
  // Heard 0, 600 and 300 ms late: the median is the one heard 300 ms late.
  const results = [0, 600, 300].map((late, i) => aligner.feed(heard(`s${i}`, texts[i]!, 3000 + i * 10_000 + late)))
  const last = results.at(-1)!
  assert.equal(last.status, 'locked')
  assert.equal(last.samples, 3)
  assert.equal(last.offsetMs, 10_000 - 300)
})

const recorded = (id: string, text: string, start: number, end: number, receipt = end + 3000) => ({
  ...heard(id, text, receipt),
  clip: { start, end },
})

test('clips with 0–8 seconds of trailing silence intersect and refine a lock independently of receipt time', () => {
  const offset = 28_000
  const texts = [
    'copper lantern beside the frozen harbour',
    'seven quiet gardeners measured the rainfall',
    'the violet engine needs fresh bearings',
    'bring our striped cushions inside tomorrow',
  ]
  const cues = texts.map((text, i) => makeCue(40_000 + 20_000 * i, text, 2400))
  const aligner = new AutoAligner(toTrack(base, cues))
  const results = cues.map(({ start, end }, i) => {
    const last = end - offset + [8000, 0, 4000, 500][i]
    return aligner.feed(recorded(
      String(i), texts[i], start + 400 - offset - [1000, 2000, 0, -200][i], last, last + [2500, 9000, 300, 5000][i],
    ))
  })
  assert.deepEqual(results.map(result => result.status), ['candidate', 'locked', 'locked', 'locked'])
  // The early lock only has to land inside the first waveform search radius.
  assert.ok(Math.abs(results[1].offsetMs! - offset) <= 3000)
  assert.equal(results[2].samples, 3)
  assert.equal(results[3].samples, 4)
  assert.ok(results[3].spreadMs! < results[2].spreadMs!)
  assert.ok(Math.abs(results[3].offsetMs! - offset) <= 1000)
})

test('repeated short phrases with equally consistent occurrences remain ambiguous', () => {
  const phrase = 'come on'
  const aligner = new AutoAligner(toTrack(base, [10_000, 15_000, 20_000, 25_000, 30_000]
    .map(start => makeCue(start, phrase, 1000))))
  for (let i = 0; i < 3; i++) {
    const start = 1000 + i * 5000
    const result = aligner.feed(recorded(String(i), phrase, start, start + 600))
    assert.equal(result.status, 'candidate')
    assert.ok(result.spreadMs! > 2000)
  }
})

test('a contradiction clears a clip lock and later consistent recordings can replace the old constraints', () => {
  const texts = [
    'copper lantern beside the frozen harbour',
    'seven quiet gardeners measured the rainfall',
    'the violet engine needs fresh bearings',
    'bring our striped cushions inside tomorrow',
    'several northern trains crossed the bridge',
  ]
  const starts = [20_000, 30_000, 90_000, 100_000, 110_000]
  const aligner = new AutoAligner(toTrack(base, texts.map((text, i) => makeCue(starts[i], text, 2400))))
  const offsets = [10_000, 10_000, 50_000, 50_000, 50_000]
  const results = starts.map((start, i) => aligner.feed(recorded(
    String(i), texts[i], start + 400 - offsets[i], start + 2400 - offsets[i],
  )))
  assert.deepEqual(results.map(result => result.status), ['candidate', 'locked', 'candidate', 'locked', 'locked'])
  assert.equal(results[2].samples, 1)
  assert.equal(results[4].samples, 3)
  assert.ok(Math.abs(results[4].offsetMs! - 50_000) <= 1000)
})

test('two clips truncated at the front cannot supply an upper bound, but a complete clip can', () => {
  const long = (noun: string) => Array.from({ length: 40 }, (_, i) => `${noun} ${1000 + i}`).join(' ')
  const first = long('parcel')
  const second = long('marker')
  const third = 'our striped cushions are stacked inside'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(20_000, first, 10_000), makeCue(40_000, second, 10_000), makeCue(60_000, third, 2400),
  ]))
  assert.equal(aligner.feed(recorded('a', first, 10_000, 20_000)).spreadMs, Infinity)
  const partial = aligner.feed(recorded('b', second, 30_000, 40_000))
  assert.equal(partial.status, 'candidate')
  assert.equal(partial.samples, 2)
  assert.equal(partial.spreadMs, Infinity)
  const full = aligner.feed(recorded('c', third, 50_400, 52_400))
  assert.equal(full.status, 'locked')
  assert.equal(full.samples, 3)
  assert.equal(full.offsetMs, 10_000)
})

test('closely spaced repeats are separate occurrences when comparing clips', () => {
  const phrase = 'come on'
  const aligner = new AutoAligner(toTrack(base, [10_000, 11_200, 20_000, 21_200]
    .map(start => makeCue(start, phrase, 500))))
  assert.equal(aligner.feed(recorded('a', phrase, 1000, 1250)).status, 'candidate')
  const result = aligner.feed(recorded('b', phrase, 11_000, 11_250))
  assert.equal(result.status, 'candidate')
  assert.equal(result.samples, 2)
  assert.equal(result.spreadMs, 2800)
})

test('common short phrases remain ambiguous when occurrences exceed the match budget', () => {
  const phrase = 'come on'
  const starts = [10_000, 20_000, 32_000, 49_000, 70_000, 96_000, 127_000, 163_000, 204_000, 214_000]
  const aligner = new AutoAligner(toTrack(base, starts.map(start => makeCue(start, phrase, 500))))
  assert.equal(aligner.feed(recorded('a', phrase, 1000, 1250)).status, 'candidate')
  assert.equal(aligner.feed(recorded('b', phrase, 11_000, 11_250)).status, 'candidate')
})

test('disjoint alternatives inside the locked interval return to candidate', () => {
  const first = 'copper lantern beside the frozen harbour'
  const second = 'seven quiet gardeners measured the rainfall'
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(20_000, first, 2400), makeCue(30_000, second, 2400),
    makeCue(40_000, 'come on', 1000), makeCue(42_800, 'come on', 1000),
  ]))
  aligner.feed(recorded('a', first, 10_400, 12_400))
  assert.equal(aligner.feed(recorded('b', second, 20_400, 22_400)).status, 'locked')
  assert.equal(aligner.feed(recorded('c', 'come on', 32_050, 32_250)).status, 'candidate')
})

test('peek places an unmistakable half sentence without touching the lock state', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(11_000, 'Please carry those small copper lanterns across our frozen garden'),
    makeCue(48_000, 'Nobody told the captain about it'),
    makeCue(98_000, 'Nobody told the captain about it'),
  ]))
  assert.equal(aligner.peek('please carry those', 5000), undefined)
  const half = aligner.peek('please carry those small copper lanterns', 5000)
  assert.equal(half?.offsetMs, 11_000 + 3000 * 6 / 10 - 5000)
  assert.equal(aligner.peek('nobody told the captain about it', 5000), undefined)
  assert.equal(aligner.feed(heard('a', 'unrelated words entirely', 6000)).status, 'searching')
})

test('peek uses earlier words as context but only times a match that ends in the new ones', () => {
  const aligner = new AutoAligner(toTrack(base, [
    makeCue(11_000, 'Please carry those small copper lanterns across our frozen garden'),
  ]))
  assert.equal(aligner.peek('small copper lanterns', 5000), undefined)
  const joined = aligner.peek('small copper lanterns', 5000, 'please carry those')
  assert.equal(joined?.offsetMs, 11_000 + 3000 * 6 / 10 - 5000)
  // Words misheard at the start of a long turn must not hide a clear ending.
  const late = aligner.peek('mumble rumble tumble bumble fumble carry those small copper lanterns', 5000)
  assert.equal(late?.offsetMs, 11_000 + 3000 * 6 / 10 - 5000)
  assert.equal(aligner.peek('okay', 9000, 'please carry those small copper lanterns'), undefined)
  assert.equal(aligner.peek('okay then', 9000, 'please carry those small copper lanterns across'), undefined)
})
