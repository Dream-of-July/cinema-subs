import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import {
  autoPick, chooseTimeline, compareTimelines, fetchPair, inspect, parseLinks, parseSearch,
  rankMatches, searchLibrary, transferTiming, type AutoPickOptions, type LibraryMatch,
} from '../src/core/subtitleCat.ts'
import type { FetchLike } from '../src/core/types.ts'

const site = 'https://www.subtitlecat.com'
const year = 2026
const title = 'Glass Orchard'
const detail = (id: number) => `/subs/${id}/Glass%20Orchard.eng.html`
const english = (id: number) => `/subs/${id}/Glass%20Orchard.eng-en.srt`
const chinese = (id: number) => `/subs/${id}/Glass%20Orchard.eng-zh-CN.srt`
const translate = `<button id="zh-CN" onclick="translate_from_server_folder('zh-CN', 'original.srt', '/subs/1/')">Translate</button>`
const link = (id: string, url: string) => `<a href="${url}" onclick="log_download(1);" id="download_${id}">Download</a>`
const response = (body: string, status = 200) => ({ ok: status === 200, status, text: async () => body })

type Cue = { start: number; end: number; text: string }

function row(id: number, name = `${title} (${year}) (1080P).eng`, size = '95 KB', downloads = `${100 - id}`, rated = false) {
  return `<tr><td><a href="${id % 2 ? detail(id).slice(1) : detail(id)}">${name}</a> (translated from English)</td>
  <td class="sub-table__stars">${rated ? '<span title="Rated good by users">👍</span>' : '&nbsp;'}</td>
  <td class="sub-table__metric"><span class="sub-table__metric-label"><img alt=""> Size</span><span class="sub-table__metric-value">${size}</span></td>
  <td class="sub-table__metric"><span class="sub-table__metric-label">Downloads</span><span class="sub-table__metric-value">${downloads}<span> downloads</span></span></td>`
}

function dialogue(count = 120, series = 'orchard', interval = 6000): Cue[] {
  return Array.from({ length: count }, (_, i) => ({ start: 5000 + i * interval, end: 6200 + i * interval,
    text: ['invented', 'parcel', 'waits', 'beside', 'window', 'today', 'here'].map(word => `${series}${word}${i}`).join(' ') }))
}

function translated(en: Cue[]): Cue[] {
  return en.map((cue, i) => ({ ...cue, text: `这是自造字幕的第${i + 1}句。` }))
}

function retime(cues: Cue[], change: (ms: number, index: number) => number): Cue[] {
  return cues.map((cue, i) => ({ ...cue, start: change(cue.start, i), end: change(cue.end, i) }))
}

function srt(cues: Cue[]): string {
  const stamp = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
  return cues.map((cue, index) => `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}`).join('\n\n')
}

interface Fixture {
  id: number
  en: Cue[] | string
  zh?: Cue[]
  name?: string
  enId?: number
  zhTw?: Cue[]
}

function mockLibrary(fixtures: Fixture[]) {
  const pages = new Map<string, string>()
  const requests: string[] = []
  pages.set('/index.php', '<table>' + fixtures.map(item => row(item.id, item.name)).join('\n') + '</table>')
  for (const { id, enId = id, en, zh, zhTw } of fixtures) {
    const traditional = chinese(id).replace('-CN', '-TW')
    pages.set(detail(id), link('en', english(enId)) + (zh ? link('zh-CN', chinese(id)) : translate)
      + (zhTw ? link('zh-TW', traditional) : ''))
    pages.set(english(enId), typeof en === 'string' ? en : srt(en))
    if (zh) pages.set(chinese(id), srt(zh))
    if (zhTw) pages.set(traditional, srt(zhTw))
  }
  let active = 0
  let peak = 0
  const fetch: FetchLike = async (raw, init) => {
    const url = new URL(raw)
    assert.equal(url.origin, site)
    assert.equal(init?.method, 'GET')
    const path = url.pathname
    requests.push(path)
    active++
    peak = Math.max(peak, active)
    return { ok: pages.has(path), status: pages.has(path) ? 200 : 404, text: async () => {
      try {
        await setImmediate()
        return pages.get(path) ?? ''
      } finally { active-- }
    } }
  }
  return { fetch, requests, peak: () => peak }
}

function timers() {
  const pending = new Map<number, Set<() => void>>()
  const setTimer: NonNullable<AutoPickOptions['setTimer']> = (callback, ms) => {
    const callbacks = pending.get(ms) ?? new Set()
    pending.set(ms, callbacks)
    callbacks.add(callback)
    return () => { callbacks.delete(callback) }
  }
  return { setTimer, latest: (ms: number) => [...pending.get(ms) ?? []].at(-1), fire: (ms: number) => {
    const callbacks = [...pending.get(ms) ?? []]
    assert.ok(callbacks.length, `No timer registered for ${ms} ms`)
    for (const callback of callbacks) callback()
  }, remaining: () => [...pending.values()].reduce((sum, set) => sum + set.size, 0) }
}

const options = { year, pause: async () => {} }

function match(id = 1): LibraryMatch {
  return { page: site + detail(id), name: title, sizeKb: 95, downloads: 1, sourceLanguage: 'English', likely: true }
}

test('parses unclosed search rows, entities, source language, years, metrics, and ratings', () => {
  const matches = parseSearch('<table>' + row(1, 'Glass &amp; &#x4F;rchard (2026).eng', '113 KB', '1,029', true)
    + row(2, 'L&#39;Orée (2025).eng', '0.25 MB') + '</table>')
  assert.deepEqual(matches, [
    { ...match(), name: 'Glass & Orchard (2026).eng', sizeKb: 113, downloads: 1029, year },
    { ...match(2), name: "L'Orée (2025).eng", sizeKb: 256, downloads: 98, year: 2025 },
  ])
  assert.deepEqual(parseSearch('<!-- ' + row(1) + ' --><script>const row = `' + row(2) + '`</script>'), [])
})

test('ranks matching titles and sequel numbers, filters clips, older years and undersized files', () => {
  const names = [
    'Glass.Orchard.Three.(2026).eng', 'Glass Orchard III (2026).eng', 'Glass Orchard 2 (2026).eng',
    'Glass Orchard 3 (2024).eng', 'Glass Orchard 3', 'Glass Orchard 3 (2026) Trailer',
    'Glass Orchard 3 (2026) Teaser', 'Glass Orchard 3 (2026) Featurette', 'Glass Orchard 3 (2026) Behind-the-Scenes',
    'Glass Orchard 3 (2026) Review', 'Glass Orchard 3 (2026) Reaction', 'Glass Orchard 3 (2026) Soundtrack',
    'Glass Orchard 3 (2026).eng', 'Orchard 3 (2026).eng',
  ]
  const parsed = parseSearch(names.map((name, i) => row(i + 1, name, i === 12 ? '24 KB' : '95 KB', '200', i === 1)).join(''))
  const ranked = rankMatches('glass-orchard 3', parsed, year)
  assert.deepEqual(ranked.map(item => item.name), [names[1], names[0], names[4]])
  assert.ok(ranked.every(item => item.likely))
  assert.equal(rankMatches('Glass Orchard III (2026)', parsed)[0].name, names[1])
  assert.equal(rankMatches(title, [parsed[1], match()])[0].name, title)
  const roman = { ...match(), name: 'Glass Orchard XXVIII (2026).eng' }
  assert.equal(rankMatches('Glass Orchard Twenty-Eight', [roman], year)[0].name, roman.name)
  const sameName = { ...match(2), sourceLanguage: 'French', downloads: 20 }
  assert.equal(rankMatches(title, [sameName, match()])[0].page, match().page)
})

test('search sends an encoded query and detects changed HTML separately from an empty search', async () => {
  const fake: FetchLike = async url => {
    assert.equal(url, site + '/index.php?search=Glass+%26+Orchard')
    return response(row(1))
  }
  assert.equal((await searchLibrary('  Glass & Orchard  ', fake))[0].name, `${title} (${year}) (1080P).eng`)
  assert.deepEqual(await searchLibrary(title, async () => response('<p>No subtitles found.</p>')), [])
  await assert.rejects(searchLibrary(title, async () => response('<main>Unexpected layout</main>')), { code: 'SERVICE' })
  await assert.rejects(searchLibrary(title, async () => response(`<tr><td><a href="${detail(1)}">${title}</a></td>`)),
    { code: 'SERVICE' })
  await assert.rejects(searchLibrary(title, async () => { throw new Error('fixture failure') }), { code: 'NETWORK' })
})

test('accepts only same-site download anchors and encodes spaces, parentheses, and entities once', () => {
  const html = link('zh-CN', '/subs/1861/Glass &amp; Orchard (Final).eng-zh-CN.srt')
    + link('en', 'subs/1855/Glass%20Orchard%20%28Final%29.eng-en.srt')
    + link('zh-TW', '//www.subtitlecat.com/subs/1861/Glass Orchard.eng-zh-TW.srt') + translate
  assert.deepEqual(parseLinks(html), {
    en: `${site}/subs/1855/Glass%20Orchard%20%28Final%29.eng-en.srt`,
    zh: `${site}/subs/1861/Glass%20%26%20Orchard%20%28Final%29.eng-zh-CN.srt`,
    zhTw: `${site}/subs/1861/Glass%20Orchard.eng-zh-TW.srt`,
  })
  for (const href of ['https://other.test/subs/1/file.srt', '//www.subtitlecat.com.other.test/subs/1/file.srt',
    'https://www.subtitlecat.com@other.test/subs/1/file.srt', 'http://www.subtitlecat.com/subs/1/file.srt',
    '/elsewhere/1/file.srt', '/subs/1/../../file.srt', '/subs/1/%2Ffile.srt', '/subs/1/file.zip']) {
    assert.deepEqual(parseLinks(link('en', href)), {}, href)
  }
  assert.deepEqual(parseLinks(translate), {})
})

test('fetchPair parses English, prefers simplified, falls back to traditional, and rejects an external detail URL', async () => {
  const en = dialogue(12)
  const zh = translated(en)
  const stub = mockLibrary([{ id: 1, en, zh, zhTw: zh }, { id: 2, en, zhTw: zh }, { id: 3, en }])
  assert.deepEqual(await fetchPair(match(1), stub.fetch), { en, zh, zhIsTraditional: false })
  assert.deepEqual(await fetchPair(match(2), stub.fetch), { en, zh, zhIsTraditional: true })
  assert.deepEqual(await fetchPair(match(3), stub.fetch), { en, zh: [], zhIsTraditional: false })
  await assert.rejects(fetchPair({ ...match(), page: 'https://other.test/subs/1/file.html' }, async () => {
    assert.fail('external detail URL must not be fetched')
  }), { code: 'NOT_FOUND' })
  assert.ok(stub.peak() <= 2)
})

test('compares a constant offset and 24/23.976 drift, but rejects stair-step and bouncing offsets', () => {
  const full = dialogue(280)
  const offset = retime(full, ms => ms + 3200)
  const drift = retime(full, ms => Math.round(ms * (24 / 23.976) + 700))
  const cut = retime(full, (ms, i) => ms - Math.floor(i / 40) * 43_000)
    .sort((a, b) => a.start - b.start)
  const bouncing = retime(full, (ms, i) => ms + (i > 90 && i < 203 ? 46_000 : 9000))
    .sort((a, b) => a.start - b.start)
  assert.deepEqual(compareTimelines(full, offset), { sameFilm: true, sameTimeline: true, overlap: 1, offsetMs: 3200, rate: 1 })
  // A long enough interval distinguishes frame-rate compensation from an ordinary offset.
  const long = retime(full, (ms, i) => ms + i * 15_000)
  assert.equal(compareTimelines(long, retime(long, ms => Math.round(ms * (24 / 23.976) + 700))).rate, 24 / 23.976)
  assert.equal(compareTimelines(full, drift).sameTimeline, true)
  for (const version of [cut, bouncing]) {
    assert.equal(compareTimelines(full, version).sameFilm, true)
    assert.equal(compareTimelines(full, version).sameTimeline, false)
  }
  assert.equal(compareTimelines(full, dialogue(280, 'different')).sameFilm, false)
})

test('chooses the largest timing group and breaks ties by the longer timing span', () => {
  const full = dialogue(140)
  const cut = retime(full.filter((_, i) => i < 40 || i >= 46), (ms, i) => ms - (i >= 40 ? 36_000 : 0))
  const tracks = [
    { id: 'cut', en: cut }, { id: 'cut-copy', en: retime(cut, ms => ms + 60000) },
    { id: 'wrong', en: dialogue(140, 'wrong') }, { id: 'full', en: full },
    { id: 'full-offset', en: retime(full, ms => ms + 2050) },
  ]
  const chosen = chooseTimeline(tracks)
  assert.deepEqual(chosen.group.map(item => item.id), ['full', 'full-offset'])
  assert.equal(chosen.candidates.length, 4)
  assert.ok(!chosen.candidates.includes(tracks[2]))
})

test('transfers Chinese across a cut, skips unmapped cues, and enforces the 70% coverage floor', () => {
  const full = dialogue(100)
  const cut = retime(full.filter((_, i) => i < 30 || i >= 39), (ms, i) => ms - (i >= 30 ? 54_000 : 0))
  assert.deepEqual(transferTiming({ en: cut, zh: translated(cut) }, full).map(cue => cue.start),
    full.filter((_, i) => i < 30 || i >= 39).map(cue => cue.start))
  const shiftedChinese = translated(full)
  const onlyHalf = full.slice(0, 50)
  assert.deepEqual(transferTiming({ en: full, zh: shiftedChinese }, onlyHalf), [])
  const mapped = transferTiming({ en: full, zh: shiftedChinese }, cut)
  assert.equal(mapped.length, cut.length)
  assert.ok(!mapped.some(cue => cue.text === shiftedChinese[35].text))
})

test('reviews cue count, final timestamp and repeated dialogue', () => {
  const en = dialogue(8)
  en[1].text = en[0].text
  assert.deepEqual(inspect(en), { cues: 8, lastMs: en.at(-1)?.end, repeated: 1 / 8 })
})

test('autoPick skips corrupt and wrong-film results, checks the year, and maps Chinese from a cut', async () => {
  const full = dialogue(140)
  const cut = retime(full.filter((_, i) => i < 48 || i >= 55), (ms, i) => ms - (i >= 48 ? 42_000 : 0))
  const wrong = dialogue(140, 'wrong')
  const stub = mockLibrary([
    { id: 1, en: 'damaged subtitle' }, { id: 2, en: wrong, zh: translated(wrong) },
    { id: 3, en: retime(wrong, ms => ms + 2000), zh: translated(wrong) },
    { id: 4, en: cut, zh: translated(cut) }, { id: 5, en: full },
    { id: 6, en: retime(full, ms => ms + 2100) }, { id: 7, en: retime(full, ms => ms + 4700) },
    { id: 8, en: full, name: `${title} (2024).eng` },
  ])
  const progress: string[] = []
  const picked = await autoPick(title, stub.fetch, value => progress.push(value), options)
  assert.equal(picked.match.page, site + detail(5))
  assert.equal(picked.verified, true)
  assert.equal(picked.agreeing, 3)
  assert.equal(picked.note, '3 份字幕互相吻合')
  assert.deepEqual(picked.zh.map(cue => cue.start), full.filter((_, i) => i < 48 || i >= 55).map(cue => cue.start))
  assert.deepEqual(new Set(picked.alternatives.map(item => item.page)), new Set([4, 6, 7].map(id => site + detail(id))))
  assert.ok(!stub.requests.includes(detail(8)))
  assert.ok(!stub.requests.includes(chinese(2)))
  assert.ok(stub.peak() <= 2)
  assert.equal(progress.length, 3)
})

test('an explicit undefined year searches every year and keeps a number that belongs to the title', async () => {
  const names = ['Glass Orchard 2049 (2017).eng', 'Glass.Orchard.2049.2017.1080p.eng', 'Glass Orchard (2026).eng', 'Glass Orchard (1982).eng']
  const parsed = parseSearch(names.map((name, i) => row(i + 1, name)).join(''))
  const found = (query: string, ...limit: [year?: number]) => rankMatches(query, parsed, ...limit).map(item => item.name).sort()
  const numbered = names.slice(0, 2).sort()
  assert.deepEqual(found('Glass Orchard 2049', undefined), numbered)
  assert.deepEqual(found('Glass Orchard 2049', 2017), numbered)
  assert.deepEqual(found('Glass Orchard 2049', year), [])
  // Most releases of such films carry no other year. The number in the title is not when it came out.
  const [undated] = rankMatches('Glass Orchard 2049', parseSearch('<table>' + row(9, 'Glass Orchard 2049.720p.WEB-DL.en') + '</table>'), year)
  assert.equal(undated.name, 'Glass Orchard 2049.720p.WEB-DL.en')
  assert.equal(undated.year, undefined)
  assert.deepEqual(found('Glass Orchard (1982)'), [names[3]])
  const en = dialogue(45)
  const stub = mockLibrary([{ id: 1, en, name: names[0] }])
  await assert.rejects(autoPick('Glass Orchard 2049', stub.fetch, undefined, options), { code: 'NOT_FOUND' })
  assert.equal((await autoPick('Glass Orchard 2049', stub.fetch, undefined, { ...options, year: undefined })).match.year, 2017)
  const { pause } = options
  const old = mockLibrary([{ id: 1, en, name: names[3] }])
  await assert.rejects(autoPick(title, old.fetch, undefined, { pause }), { code: 'NOT_FOUND' })
})

test('autoPick returns English alone with one vote for different files containing identical cues', async () => {
  const en = dialogue(45)
  const stub = mockLibrary([{ id: 1, en, zhTw: translated(en) }, { id: 2, en }, { id: 3, en, enId: 1 }])
  const picked = await autoPick(`${title} (${year})`, stub.fetch)
  assert.equal(picked.agreeing, 1)
  assert.equal(picked.verified, false)
  assert.equal(picked.note, '只找到 1 份，未能核对')
  assert.deepEqual(picked.en, en)
  assert.deepEqual(picked.zh, [])
  assert.deepEqual(picked.alternatives, [])
  assert.equal(stub.requests.filter(path => path === english(1)).length, 1)
  assert.ok(!stub.requests.some(path => path.endsWith('-TW.srt')))
})

test('autoPick keeps Chinese metadata from a duplicate and stops after four agreeing timelines', async () => {
  const en = dialogue(80)
  const stub = mockLibrary(Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, en: retime(en, ms => ms + Math.max(0, i - 1) * 1200),
    ...(i === 1 ? { zh: translated(en), enId: 1 } : {}),
  })))
  const picked = await autoPick(title, stub.fetch, undefined, options)
  assert.equal(picked.agreeing, 4)
  assert.equal(picked.match.page, site + detail(2))
  assert.deepEqual(picked.zh, translated(en))
  assert.ok(stub.requests.filter(url => url.endsWith('.html')).length <= 6)
})

test('autoPick reserves English samples for lower-ranked pages already offering simplified Chinese', async () => {
  const en = dialogue(80)
  const stub = mockLibrary(Array.from({ length: 12 }, (_, i) => {
    const shifted = retime(en, ms => ms + i * 1400)
    return { id: i + 1, en: shifted, ...(i === 9 ? { zh: translated(shifted) } : {}) }
  }))
  const picked = await autoPick(title, stub.fetch, undefined, options)
  assert.equal(picked.match.page, site + detail(10))
  assert.ok(picked.zh.length > 0)
  assert.ok(stub.requests.filter(url => url.endsWith('-en.srt')).length <= 8)
  assert.ok(stub.peak() <= 2)
})

test('autoPick degrades an English track with a machine loop despite its available Chinese', async () => {
  const en = dialogue(80)
  const loop = dialogue(12, 'error').map(cue => ({ ...cue, text: 'transcription has stopped repeating the same text' }))
  const looping = [...en, ...retime(loop, ms => ms + en.at(-1)!.end)]
  const stub = mockLibrary([{ id: 1, en: looping, zh: translated(looping) }, { id: 2, en }])
  const picked = await autoPick(title, stub.fetch, undefined, options)
  assert.equal(picked.match.page, site + detail(2))
  assert.equal(picked.agreeing, 2)
  assert.deepEqual(picked.zh, translated(looping).slice(0, en.length))
})

test('request timeout covers reading the entire body and retries the next ranked candidate', async () => {
  const clock = timers()
  const en = dialogue(35)
  const stub = mockLibrary([{ id: 1, en }, { id: 2, en }, { id: 3, en }])
  let stalledSignal: AbortSignal | undefined
  let timeout: (() => void) | undefined
  let enterBody!: () => void
  const started = new Promise<void>(resolve => { enterBody = resolve })
  const fetch: FetchLike = async (url, init) => {
    if (new URL(url).pathname !== english(1)) return stub.fetch(url, init)
    timeout = clock.latest(15_000)
    return { ok: true, status: 200, text: () => {
      stalledSignal = init?.signal
      enterBody()
      return new Promise(() => {})
    } }
  }
  const task = autoPick(title, fetch, undefined, { ...options, setTimer: clock.setTimer })
  await started
  assert.ok(stalledSignal)
  assert.ok(timeout)
  timeout()
  const picked = await task
  assert.equal(stalledSignal.aborted, true)
  assert.equal(picked.match.page, site + detail(2))
  assert.equal(clock.remaining(), 0)
})

test('the overall deadline returns verified English when a Chinese response stalls', async () => {
  const clock = timers()
  const en = dialogue(40)
  const stub = mockLibrary([{ id: 1, en, zh: translated(en) }, { id: 2, en: retime(en, ms => ms + 3000) }])
  let enterChinese!: () => void
  const started = new Promise<void>(resolve => { enterChinese = resolve })
  const fetch: FetchLike = async (url, init) => {
    if (new URL(url).pathname !== chinese(1)) return stub.fetch(url, init)
    enterChinese()
    return new Promise(() => {})
  }
  const task = autoPick(title, fetch, undefined, { ...options, setTimer: clock.setTimer })
  await started
  clock.fire(40_000)
  const picked = await task
  assert.equal(picked.verified, true)
  assert.deepEqual(picked.zh, [])
  assert.equal(clock.remaining(), 0)
})

test('samples at most eight distinct English files and yields between timing comparison chunks', async t => {
  const en = dialogue(1900, 'orchard', 5200)
  const stub = mockLibrary(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, en: retime(en, ms => ms + i * 2000) })))
  let pauses = 0
  let lastYield = performance.now()
  let longest = 0
  const picked = await autoPick(title, stub.fetch, progress => {
    if (progress === '正在比对英文字幕') lastYield = performance.now()
  }, { year, pause: async () => {
    const now = performance.now()
    longest = Math.max(longest, now - lastYield)
    pauses++
    await setImmediate()
    lastYield = performance.now()
  } })
  assert.equal(picked.agreeing, 8)
  assert.ok(pauses > 28)
  assert.ok(stub.peak() <= 2)
  assert.equal(stub.requests.filter(url => url.endsWith('.srt')).length, 8)
  if (process.execArgv.includes('--jitless')) {
    t.diagnostic(`Longest block: ${longest.toFixed(2)} ms`)
    assert.ok(longest < 30)
  }
})
