import test from 'node:test'
import assert from 'node:assert/strict'
import { readFilms, sureFilm, suggestFilms, type Film } from '../src/core/filmInfo.ts'

const image = 'https://m.media-amazon.com/images/M/abc._V1_.jpg'
const item = (id: string, l: string, y?: number, qid = 'movie') => ({ id, l, y, qid, i: { imageUrl: image } })
const body = (...d: unknown[]) => JSON.stringify({ d })
const ok = (text: string) => async () => ({ ok: true, status: 200, text: async () => text })

test('keeps films only and asks for a small poster from the known host', () => {
  assert.deepEqual(readFilms(body(item('tt1', 'Harbour', 2014), item('tt2', 'Harbour', 2015, 'tvSeries'), null, { id: 'nm1', l: 'Someone' },
    { ...item('tt3', 'Pier'), i: { imageUrl: 'https://elsewhere.example/a._V1_.jpg' } })), [
    { id: 'tt1', title: 'Harbour', year: 2014, poster: 'https://m.media-amazon.com/images/M/abc._V1_UX180_.jpg' }, { id: 'tt3', title: 'Pier' },
  ])
  assert.deepEqual(readFilms('{}'), [])
})

test('sends the name without the year and puts that year first', async () => {
  let asked = ''
  const films = await suggestFilms('灯塔 2015', async url => { asked = url; return ok(body(item('tt1', 'Lighthouse', 2014), item('tt2', 'The Lighthouse', 2015)))() }, 2026)
  assert.equal(asked, `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent('灯塔')}.json`)
  assert.deepEqual(films.map(f => f.id), ['tt2', 'tt1'])
})

test('no network, a refusal or nonsense only means no guesses', async () => {
  assert.deepEqual(await suggestFilms('Harbour', async () => { throw new Error('offline') }, 2026), [])
  assert.deepEqual(await suggestFilms('Harbour', async () => ({ ok: false, status: 403, text: async () => '' }), 2026), [])
  assert.deepEqual(await suggestFilms('Harbour', ok('<html>'), 2026), [])
})

test('goes straight ahead only when there is one possible film', () => {
  const a: Film = { id: 'tt1', title: 'Harbour: Part Two', year: 2014 }, b: Film = { id: 'tt2', title: 'Harbour', year: 2015 }, c: Film = { id: 'tt3', title: 'Harbour', year: 1984 }
  assert.equal(sureFilm('港口2', [a], 2026), a)
  assert.equal(sureFilm('harbour part two', [a, b], 2026), a)
  assert.equal(sureFilm('Harbour', [b, c], 2026), undefined)
  assert.equal(sureFilm('Harbour 1984', [b, c], 2026), c)
  assert.equal(sureFilm('Harbourt', [b, a], 2026), undefined)
})
