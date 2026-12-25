import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeVersions, mergeVersionsSync as merge, type Version } from '../src/core/consensus.ts'

const scene = (n = 80) => Array.from({ length: n }, (_, i) => ({
  start: 5000 + i * 3600, end: 7300 + i * 3600, text: `We parked the violet balloon near pier${i} before dawn today`,
}))
type Line = ReturnType<typeof scene>[number]
function edit(cues: Line[], changes: Record<number, string>): Version {
  return { cues: cues.map((cue, i) => ({ ...cue, text: changes[i] ?? cue.text })) }
}
function noisy(cues: Line[], seed: number): Version {
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  return { cues: cues.map(cue => ({ ...cue, text: cue.text.split(' ').map(word =>
    random() < 0.08 ? ['foam', 'bell', 'ivy', 'chalk'][Math.floor(random() * 4)] : word).join(' ') })) }
}

test('independent 8% recognition errors fall below the best of five inputs', t => {
  const lines = scene(400)
  function rate({ cues }: Version) {
    assert.equal(cues.length, lines.length)
    let errors = 0
    cues.forEach(({ text }, i) => {
      const words = text.split(' ')
      assert.equal(words.length, 10)
      lines[i].text.split(' ').forEach((word, j) => { if (word !== words[j]) errors++ })
    })
    return errors / (lines.length * 10)
  }
  for (const seed of [3, 29, 71, 156, 521]) {
    const versions = Array.from({ length: 5 }, (_, i) => noisy(lines, seed * 100 + i))
    const best = Math.min(...versions.map(rate))
    const result = merge(versions[0], versions.slice(1))
    const after = rate(result)
    t.diagnostic(`seed ${seed}: best ${(100 * best).toFixed(3)}%, merged ${(100 * after).toFixed(3)}%`)
    assert.equal(result.independent, 5)
    assert.ok(after < best / 3)
  }
})

test('reposts share one vote even with new punctuation, line breaks and timing', () => {
  const cues = scene()
  const bad = edit(cues, { 5: 'We parked the violent balloon near pier5 before dawn today' })
  const copy = { cues: bad.cues.map(c => ({ start: c.start + 5300, end: c.end + 5300, text: c.text.replace(' the', ',\nthe') + '!' })) }
  const good = edit(cues, { 31: cues[31].text.replace('near', 'at') })
  const result = merge(bad, [copy, bad, { cues }, good])
  assert.equal(result.independent, 3)
  assert.equal(result.cues[5].text, cues[5].text)
  assert.equal(result.changed, 1)
  assert.equal(result.cues[5].alt, undefined)
  assert.equal(merge({ cues }, [good]).independent, 2)
})

test('ties keep full alternatives, decoration survives and equivalent spellings are silent', () => {
  const cues = scene()
  cues[7].text = "- [wind] Don't take 12\n- ♪ amber bells!"
  const one = edit(cues, { 7: 'Do not take twelve silver bells.', 9: 'Well, ' + cues[9].text })
  const two = edit(cues, { 7: 'do not take 12 silver bells', 21: 'Oh ' + cues[21].text })
  const tie = merge({ cues }, [one])
  assert.deepEqual(tie.cues[7].alt, [one.cues[7].text])
  assert.equal(tie.doubtful, 1)
  assert.equal(tie.changed, 0)
  const win = merge({ cues }, [one, two])
  assert.equal(win.cues[7].text, "- [wind] Don't take 12\n- ♪ silver bells!")
  assert.equal(win.cues[7].alt, undefined)
  assert.equal(win.doubtful, 0)
  assert.deepEqual(merge({ cues }, []), { cues, independent: 1, changed: 0, added: 0, doubtful: 0 })
})

test('local anchors survive a cut, film speed, cue joins and repeated dialogue', () => {
  const cues = scene(240)
  for (const i of [8, 86, 166, 200]) cues[i].text = 'Bring the red wire home.'
  const base = edit(cues, { 166: 'Bring the read wire home.' })
  const shifted = (rate: number, extra: number) => {
    const other = []
    for (let i = 0; i < cues.length; i += 2) {
      if (i >= 60 && i < 72) continue
      const map = (ms: number) => Math.round(ms * rate + extra - (i >= 72 ? 43200 : 0))
      other.push({ start: map(cues[i].start), end: map(cues[i + 1].end),
        text: cues[i].text + '\n' + cues[i + 1].text + (i === extra % 10 ? ' indeed' : '') })
    }
    return { cues: other }
  }
  const result = merge(base, [shifted(24 / 23.976, 13002), shifted(23.976 / 24, 22004)])
  assert.equal(result.changed, 1)
  assert.deepEqual(result.cues.map(c => c.text), cues.map(c => c.text))
})

test('two independent witnesses fill a gap on the base clock, never moving existing cues', () => {
  const cues = scene()
  const base = { cues: cues.filter((_, i) => i !== 39) }
  const shifted = edit(cues, { 1: 'A new crate just arrived' }).cues.map(cue =>
    ({ ...cue, start: cue.start + 7400, end: cue.end + 7400 }))
  const result = merge(base, [{ cues }, { cues: shifted }])
  assert.equal(result.added, 1)
  assert.deepEqual(result.cues.map(({ start, end, text }) => ({ start, end, text })), cues)
  assert.ok(result.cues.every((c, i) => !i || c.start >= result.cues[i - 1].end))
  assert.equal(merge(base, [{ cues }, { cues }]).added, 0)
})

test('Japanese characters vote individually and an unrelated film is excluded', () => {
  const cues = scene().map((c, i) => ({ ...c, text: `波止場の青い風船を探す日記${i}。` }))
  const base = edit(cues, { 32: cues[32].text.replace('青', '白') })
  const result = merge(base, [{ cues }, edit(cues, { 9: '港には大きな船が並ぶ。' }), { cues: scene() }])
  assert.equal(result.independent, 3)
  assert.equal(result.cues[32].text, cues[32].text)
})

test('a base-only sentence during other dialogue is doubtful without an empty alternative', () => {
  const cues = scene()
  const base = { cues: [...cues.slice(0, 21), { ...cues[20], start: cues[20].start + 300, text: 'Twelve spoons crashed.' }, ...cues.slice(21)] }
  const result = merge(base, [{ cues }, edit(cues, { 4: 'Um ' + cues[4].text })])
  assert.equal(result.cues.length, base.cues.length)
  assert.equal(result.doubtful, 1)
  assert.ok(!('alt' in result.cues[21]))
})

test('150 minutes, 2500 cues, eight versions yield in short steps', t => {
  const cues = scene(2500)
  const versions = Array.from({ length: 8 }, (_, i) => noisy(cues, 7500 + i))
  const steps = mergeVersions(versions[0], versions.slice(1))
  let longest = 0, total = 0, count = 0
  for (;;) {
    const start = performance.now()
    const step = steps.next()
    const elapsed = performance.now() - start
    longest = Math.max(longest, elapsed)
    total += elapsed
    if (step.done) {
      assert.equal(step.value.independent, 8)
      assert.ok(step.value.changed > 500)
      break
    }
    count++
  }
  t.diagnostic(`total ${total.toFixed(2)} ms, longest ${longest.toFixed(2)} ms, yields ${count}`)
  assert.ok(count > 10)
  assert.ok(total < 1500)
  assert.ok(longest < 30)
})

test('unrelated dialogue in the same time slot cannot replace a whole sentence', () => {
  const cues = scene()
  cues[7].text = 'Kim moved the brown crates.'
  const other = 'Our lantern floated over hills.'
  const result = merge({ cues }, [edit(cues, { 7: other }), edit(cues, { 7: other, 55: 'Oh ' + cues[55].text })])
  assert.equal(result.cues[7].text, cues[7].text)
  assert.equal(result.cues[7].alt, undefined)
  assert.equal(result.doubtful, 1)
})

test('a minority insertion cannot flag a settled reading, and expanded words change as a unit', () => {
  const cues = scene()
  cues[1].text = 'We hid the keys.'
  cues[2].text = "We can't carry 21 crates."
  const correct = "We won't carry 23 crates."
  const result = merge({ cues }, [edit(cues, { 1: 'We hid the blue keys.', 2: correct }), edit(cues, { 2: correct })])
  assert.equal(result.cues[1].alt, undefined)
  assert.equal(result.cues[2].text, correct)
  assert.equal(result.doubtful, 0)
  assert.equal(result.changed, 1)
})

test('shared minority mistakes identify lightly edited copies even when one is the base', () => {
  const cues = scene()
  const errors = Object.fromEntries([5, 12, 30, 40, 51].map(i => [i, cues[i].text.replace('violet', 'violin')]))
  const result = merge(edit(cues, errors), [edit(cues, { ...errors, 70: 'Well ' + cues[70].text }),
    { cues }, edit(cues, { 8: 'Um ' + cues[8].text }), edit(cues, { 23: 'Oh ' + cues[23].text })])
  assert.equal(result.independent, 4)
  assert.equal(result.changed, 5)
})

test('alternatives are distinct full readings with a three-item and 200-character bound', () => {
  const cues = scene()
  const variants = ['violetish', 'indigo', 'blue', 'orange', 'gold'].map((word, i) =>
    edit(cues, { 25: cues[25].text.replace('violet', word.repeat(50)), [i]: 'Well ' + cues[i].text }))
  const result = merge({ cues }, variants)
  const alt = result.cues[25].alt!
  assert.equal(alt.length, 3)
  assert.equal(new Set(alt).size, 3)
  assert.ok(alt.every(a => a.length <= 200 && a.startsWith('We parked the ')))
})

test('equivalent contractions and numbers are symmetric even with a separate disagreement', () => {
  const cues = scene()
  cues[16].text = 'Do not pack twenty-one spools in 1,000 crates.'
  const other = edit(cues, { 16: "Don't pack 21 spools in one thousand crates.", 24: 'Oh ' + cues[24].text })
  for (const [a, b] of [[{ cues }, other], [other, { cues }]]) {
    const result = merge(a, [b])
    assert.equal(result.doubtful, 0)
    assert.equal(result.changed, 0)
  }
})

test('a number with multiple spoken parts changes only as a whole', () => {
  const cues = scene()
  cues[12].text = 'There were 12 tea boxes.'
  const correct = 'There were twenty five tea boxes.'
  const result = merge({ cues }, [edit(cues, { 12: correct }), edit(cues, { 12: correct, 14: 'Um ' + cues[14].text })])
  assert.equal(result.cues[12].text, correct)
  assert.equal(result.doubtful, 0)
})

test('speaker names, sound descriptions and British or American spelling are not disagreements', () => {
  const lines = scene()
  const base = edit(lines, { 5: 'TOM: We kept the grey harbour lantern for the neighbour', 9: 'We realised the colour had travelled further', 20: '- Hang on. DR. LEE: Bring the rope now' })
  const other = edit(lines, { 5: 'We kept the grey harbor lantern for the neighbor', 9: 'We realized the color had traveled further', 20: '- Hang on. - Bring the rope now', 30: `(SIGHS) ${lines[30].text}` })
  const third = { cues: other.cues.map((cue, i) => i === 40 ? { ...cue, text: cue.text.replace('dawn', 'noon') } : cue) }
  const result = merge(base, [other, third])
  assert.deepEqual([result.changed, result.added], [0, 0])
  assert.deepEqual(result.cues.map(cue => cue.text), base.cues.map(cue => cue.text))
  assert.deepEqual(result.cues.flatMap((cue, i) => cue.alt ? [i] : []), result.independent > 2 ? [] : [40])
  assert.ok(result.doubtful <= 1)
})

test('words that merely look alike still count as different', () => {
  const lines = scene()
  const wrong = edit(lines, { 5: 'He filled the four forms before the tour', 9: 'They were hoping to be paid' })
  const right = edit(lines, { 5: 'He filed the for forms before the tor', 9: 'They were hopping to be paid' })
  const other = edit(lines, { 5: 'He filed the for forms before the tor', 9: 'They were hopping to be paid', 50: 'We parked the violet balloon near pier50 before noon today' })
  assert.equal(merge(wrong, [right, other]).cues[5].text, right.cues[5].text)
  assert.equal(merge(wrong, [right, other]).cues[9].text, right.cues[9].text)
})

test('three lightly edited uploads of one transcript have one vote between them', () => {
  const lines = scene(400)
  const first = noisy(lines, 7100)
  const upload = (at: number) => ({ cues: first.cues.map((cue, i) => i === at ? { ...cue, text: cue.text.replace('today', 'tonight') } : cue) })
  const others = [noisy(lines, 7101), noisy(lines, 7102)]
  for (const [base, rest] of [[first, [upload(12), upload(200), ...others]], [others[0], [first, upload(12), upload(200), others[1]]]] as const) {
    const result = merge(base, rest)
    assert.equal(result.independent, 3)
    const alone = merge(base, base === first ? others : [first, others[1]])
    const differing = result.cues.filter((cue, i) => cue.text !== alone.cues[i].text).map(cue => cue.text)
    assert.ok(differing.every(text => text.includes('tonight')), 'the re-uploads changed nothing else')
  }
  // Careful versions that all agree closely are left alone: nobody stands apart from them.
  assert.equal(merge(edit(lines, { 3: lines[3].text.replace('dawn', 'noon') }), [edit(lines, {}), edit(lines, { 90: lines[90].text.replace('dawn', 'dusk') })]).independent, 3)
})
