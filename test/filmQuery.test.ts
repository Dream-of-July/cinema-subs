import test from 'node:test'
import assert from 'node:assert/strict'
import { filmQueries, parseFilmQuery } from '../src/core/filmQuery.ts'

test('only a plausible trailing year after a title counts as the release year', () => {
  const cases: [string, string, number?][] = [
    ['Blade Runner 2049', 'Blade Runner 2049'],
    ['Blade Runner 2049 2017', 'Blade Runner 2049', 2017],
    ['1917', '1917'],
    ['(1917)', '(1917)'],
    ['1917 (2019)', '1917', 2019],
    ['1917（2019）', '1917', 2019],
    ['Inception 2010', 'Inception', 2010],
    ['  Inception   [ 2010 ] ', 'Inception', 2010],
    ['Wonder Woman 1984', 'Wonder Woman', 1984],
    ['2001 A Space Odyssey', '2001 A Space Odyssey'],
    ['Dune 2027', 'Dune', 2027],
    ['Dune 2028', 'Dune 2028'],
    ['Room 12010', 'Room 12010'],
    ['Dune Part Three', 'Dune Part Three'],
    ['', ''],
  ]
  for (const [text, title, year] of cases) assert.deepEqual(parseFilmQuery(text, 2026), year ? { title, year } : { title }, text)
})

test('attempts go from the most specific search to any year without duplicates', () => {
  assert.deepEqual(filmQueries('Wonder Woman 1984', 2026), [
    { title: 'Wonder Woman', year: 1984 }, { title: 'Wonder Woman 1984', year: 2026 }, { title: 'Wonder Woman 1984' },
  ])
  assert.deepEqual(filmQueries(' Blade  Runner 2049 ', 2026), [{ title: 'Blade Runner 2049', year: 2026 }, { title: 'Blade Runner 2049' }])
})
