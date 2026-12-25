import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

/** Stands in for the phone runtime: 'rapp' only exists inside the app. */
const phone = { disk: new Map<string, Uint8Array>(), stored: null as unknown, picked: [] as string[], log: [] as string[], refuse: null as unknown }
const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
Object.assign(globalThis, { rappStub: {
  storage: {
    get: async () => structuredClone(phone.stored),
    set: async (_key: string, value: unknown) => { phone.log.push('set'); phone.stored = structuredClone(value) },
  },
  resources: { resolvePath: async (path: string) => path },
  compress: { decode: async (data: Uint8Array, options: { format: string }) => { assert.equal(options.format, 'raw'); return inflateRawSync(data) } },
  files: {
    importFiles: async () => {
      if (phone.refuse) throw phone.refuse
      return phone.picked.map(name => ({ name, path: name }))
    },
    async *createReadStream(path: string) {
      const bytes = phone.disk.get(path)
      if (!bytes) throw missing()
      yield bytes
    },
    promises: {
      mkdir: async () => {},
      writeFile: async (path: string, data: Uint8Array) => { phone.disk.set(path, data) },
      appendFile: async (path: string, data: Uint8Array) => { phone.disk.set(path, Uint8Array.from([...phone.disk.get(path)!, ...data])) },
      rename: async (from: string, to: string) => { phone.disk.set(to, phone.disk.get(from)!); phone.disk.delete(from) },
      rm: async (path: string, options?: { force?: boolean }) => {
        phone.log.push('rm')
        if (!phone.disk.delete(path) && !options?.force) throw missing()
      },
    },
  },
} })
registerHooks({ resolve: (specifier, context, next) => specifier === 'rapp'
  ? { url: 'data:text/javascript,export const {compress,files,resources,storage}=globalThis.rappStub', shortCircuit: true }
  : next(specifier, context) })
const { importFromPhone, listEntries, loadTrack, removeTrack, saveTrack } = await import('../src/app/library.ts')
const { cinemaSpeed } = await import('../src/core/subtitle.ts')

const INDEX = '@tracks/index.json'
const put = (path: string, text: string) => { phone.disk.set(path, new TextEncoder().encode(text)) }
const built = { id: 'demo', title: 'Demo', durationMs: 9000, file: 'tracks/demo.json', cues: 1, hasZh: true, hasEn: true }
const track = (id: string) => ({ id, title: `Film ${id}`, durationMs: 2000, cues: [{ start: 0, end: 2000, en: 'Good night', zh: '晚安' }] })
const stamp = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
const srt = (texts: string[], startOf = (i: number) => i * 3000) =>
  texts.map((text, i) => `${i + 1}\n${stamp(startOf(i))} --> ${stamp(startOf(i) + 1500)}\n${text}`).join('\n\n')
const pick = (...contents: string[]) => {
  phone.picked = contents.map((_, i) => `film${i}.srt`)
  contents.forEach((text, i) => put(`film${i}.srt`, text))
}

beforeEach(() => {
  phone.disk.clear()
  Object.assign(phone, { stored: null, picked: [], log: [], refuse: null })
  for (const name of ['gb18030', 'big5']) phone.disk.set(`@codepages/${name}.bin`, new Uint8Array(readFileSync(new URL(`../res/codepages/${name}.bin`, import.meta.url))))
  put(INDEX, JSON.stringify({ tracks: [] }))
})

test('the film list survives a missing, corrupt or empty index and malformed stored entries', async () => {
  const entry = await saveTrack(track('a'))
  assert.deepEqual(await listEntries(), [entry])
  for (const text of ['', '{', 'null', '{"tracks":{}}', '[]']) {
    put(INDEX, text)
    assert.deepEqual(await listEntries(), [entry], text)
  }
  phone.disk.delete(INDEX)
  assert.deepEqual(await listEntries(), [entry])
  put(INDEX, JSON.stringify({ tracks: [built, null, { id: 'x' }] }))
  phone.stored = [null, 7, { id: 'broken' }, { ...entry, builtIn: true }, { ...built, title: 'Hidden copy' }]
  assert.deepEqual(await listEntries(), [{ ...built, builtIn: true }, entry])
  for (const stored of ['text', { a: 1 }, 5]) {
    phone.stored = stored
    assert.deepEqual(await listEntries(), [{ ...built, builtIn: true }])
  }
})

test('unfinished translations are marked until a finished save replaces them', async () => {
  assert.equal((await saveTrack({ ...track('a'), translated: [0] })).partial, true)
  assert.equal((await listEntries())[0].partial, true)
  assert.equal('partial' in await saveTrack(track('a')), false)
  assert.equal((await listEntries()).length, 1)
  assert.equal((await saveTrack({ ...track('a'), ownZh: true })).ownZh, true)
})

test('removing a film updates the list before deleting its file and tolerates a missing file', async () => {
  const a = await saveTrack(track('a')), b = await saveTrack(track('b'))
  assert.equal((await loadTrack(a)).title, 'Film a')
  phone.log = []
  await removeTrack(a)
  assert.deepEqual(phone.log, ['set', 'rm'])
  assert.equal(phone.disk.has(a.file), false)
  assert.deepEqual(await listEntries(), [b])
  phone.disk.delete(b.file)
  await removeTrack(b)
  assert.deepEqual(await listEntries(), [])
  phone.log = []
  await removeTrack({ ...built, builtIn: true })
  assert.deepEqual(phone.log, [])
})

test('saving and removing at the same time keeps every other film', async () => {
  const old = await saveTrack(track('old'))
  await Promise.all([saveTrack(track('a')), removeTrack(old), saveTrack(track('b'))])
  assert.deepEqual((await listEntries()).map(entry => entry.id).sort(), ['a', 'b'])
})

test('imports one file of either language, a bilingual file, or a bilingual file next to another', async () => {
  assert.equal(await importFromPhone(), null)
  pick(srt(['晚安', '船在哪里？']))
  assert.deepEqual((await importFromPhone())!.track.cues.map(cue => [cue.zh, cue.en]), [['晚安', undefined], ['船在哪里？', undefined]])
  pick(srt(['字幕：某某', 'Good night', 'Where is the boat?']))
  const english = (await importFromPhone())!
  assert.equal(english.track.cues[1].en, 'Good night')
  assert.equal(english.note, '')
  const bilingual = srt(['晚安\nGood night', 'Where is the boat?\n船在哪里？'])
  for (const contents of [[bilingual], [bilingual, srt(['Another line'])], [srt(['另一句']), bilingual]]) {
    pick(...contents)
    const { track, note } = (await importFromPhone())!
    assert.deepEqual(track.cues.map(cue => [cue.zh, cue.en]), [['晚安', 'Good night'], ['船在哪里？', 'Where is the boat?']])
    assert.equal(track.title, 'film0')
    assert.equal(note, '')
  }
})

test('two files in one language are joined when they follow each other, otherwise the fuller one is used', async () => {
  pick(srt(['晚安', '再见'], i => i * 3000), srt(['早安'], () => 60_000))
  const joined = (await importFromPhone())!
  assert.deepEqual(joined.track.cues.map(cue => cue.zh), ['晚安', '再见', '早安'])
  assert.equal(joined.note, '')
  pick(srt(['Good night']), srt(['Good night', 'See you', 'Mind the step']))
  const fuller = (await importFromPhone())!
  assert.equal(fuller.track.cues.length, 3)
  assert.equal(fuller.note, '选了几份英文，用了最完整的一份')
})

test('bilingual files are used whole, and joined only when both languages follow on', async () => {
  const cut = (count: number, tag: string, from = 0) => srt(Array.from({ length: count }, (_, i) => `自造${tag}${i}\nMade up ${tag}${i}`), i => from + i * 3000)
  const uneven = srt(['自造乙0\nMade up B0', '自造乙1\nMade up B1', '自造乙2\nMade up B2', 'Only English B3', 'Only English B4', 'Only English B5'], i => i * 3000 + 700)
  pick(cut(5, 'A'), uneven)
  const { track, note } = (await importFromPhone())!
  assert.deepEqual(track.cues.map(cue => [cue.zh, cue.en]), Array.from({ length: 5 }, (_, i) => [`自造A${i}`, `Made up A${i}`]))
  assert.equal(note, '选了几份双语，用了最完整的一份')
  pick(cut(3, 'B', 60_000), cut(2, 'A'))
  const joined = (await importFromPhone())!
  assert.deepEqual(joined.track.cues.map(cue => [cue.zh, cue.en]), ['A0', 'A1', 'B0', 'B1', 'B2'].map(n => [`自造${n}`, `Made up ${n}`]))
  assert.equal(joined.note, '')
})

test('a Chinese file timed by hand next to an English one still runs at the speed of the cinema', async () => {
  const frames = (i: number) => Math.round((240 + i * 97 + i * i % 7) * 1001 / 24)
  const zh = Array.from({ length: 200 }, (_, i) => `自造第${i}句`), en = zh.map((_, i) => `Made up line ${i}`)
  pick(srt(zh, i => frames(i) + 20 + i * 7919 % 211), srt(en, frames))
  const { track } = (await importFromPhone())!
  assert.equal(cinemaSpeed(track.cues), 1)
  assert.equal(cinemaSpeed(await loadTrack(await saveTrack(track))), 1.001)
})

/** Encodes text the way Chinese subtitle groups still do, with the table the app ships. */
function legacy(text: string, name: 'gb18030' | 'big5'): Uint8Array {
  const decoder = new TextDecoder(name), codes = new Map<string, number[]>()
  for (let lead = 0x81; lead < 0xff; lead++) for (let trail = 0x40; trail < 0xff; trail++) codes.set(decoder.decode(Uint8Array.of(lead, trail)), [lead, trail])
  return Uint8Array.from([...text].flatMap(char => char < '\x80' ? [char.charCodeAt(0)] : codes.get(char)!))
}
/** One stored or deflated entry per file, as the Files app writes them. */
function zip(entries: [name: string, data: Uint8Array, flags?: number, method?: number][]): Uint8Array {
  const local: Buffer[] = [], central: Buffer[] = []
  let at = 0
  for (const [name, data, flags = 0, method = 8] of entries) {
    const packed = deflateRawSync(data), head = Buffer.alloc(30), entry = Buffer.alloc(46), title = Buffer.from(name)
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(method, 8); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(title.length, 26)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(flags, 8); entry.writeUInt16LE(method, 10); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(title.length, 28); entry.writeUInt32LE(at, 42)
    local.push(head, title, packed); central.push(entry, title); at += 30 + title.length + packed.length
  }
  const end = Buffer.alloc(22), directory = Buffer.concat(central)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16)
  return new Uint8Array(Buffer.concat([...local, directory, end]))
}
const choose = (...items: [string, Uint8Array][]) => { phone.picked = items.map(([name]) => name); for (const [name, bytes] of items) phone.disk.set(name, bytes) }

test('imports the encodings Chinese subtitles really come in', async () => {
  const text = srt(['你在这里做什么？\nWhat are you doing here?', '我们没有时间了。\nWe are out of time.'])
  const traditional = srt(['你在這裡做什麼？\nWhat are you doing here?', '我們沒有時間了。\nWe are out of time.'])
  const wide = (bom: boolean) => new Uint8Array(Buffer.concat([Buffer.from(bom ? [0xff, 0xfe] : []), Buffer.from(text, 'utf16le')]))
  for (const [name, bytes, first] of [
    ['gbk', legacy(text, 'gb18030'), '你在这里做什么？'], ['big5', legacy(traditional, 'big5'), '你在這裡做什麼？'],
    ['utf-16 bom', wide(true), '你在这里做什么？'], ['utf-16', wide(false), '你在这里做什么？'],
  ] as [string, Uint8Array, string][]) {
    choose(['film.srt', bytes])
    const { track } = (await importFromPhone())!
    assert.deepEqual([track.cues.length, track.cues[0]!.zh, track.cues[0]!.en], [2, first, 'What are you doing here?'], name)
  }
})

test('imports ASS, and a zip made in the Files app', async () => {
  const ass = `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\an8}等一下，别走\\N{\\fs12}Wait, don't go
Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}`
  const bytes = new TextEncoder().encode(ass)
  choose(['film.ass', bytes])
  const cue = { start: 1000, end: 2500, zh: '等一下，别走', en: "Wait, don't go" }
  assert.deepEqual((await importFromPhone())!.track.cues, [cue])
  assert.equal(phone.disk.has('film.ass'), false, 'the picked copy is not kept')
  choose(['Harbour.zip', zip([['__MACOSX/._film.ass', Uint8Array.of(1)], ['subs/film.ass', bytes], ['readme.nfo', bytes]])])
  const { track } = (await importFromPhone())!
  assert.deepEqual(track.cues, [cue])
  assert.equal(track.title, 'Harbour')
  choose(['broken.zip', zip([['film.srt', bytes]]).fill(255, 40, 60)])
  await assert.rejects(importFromPhone(), { code: 'ZIP' })
})

test('a zip that cannot be read says why, unless something else in it can', async () => {
  const bytes = new TextEncoder().encode(srt(['Good night']))
  for (const [flags, method, message] of [[1, 8, /有密码/], [1, 99, /有密码/], [0, 12, /打不开/]] as const) {
    choose(['locked.zip', zip([['readme.nfo', bytes], ['film.srt', bytes, flags, method]])])
    await assert.rejects(importFromPhone(), { code: 'ZIP', message })
    choose(['mixed.zip', zip([['film.srt', bytes, flags, method], ['other.srt', bytes]])])
    assert.equal((await importFromPhone())!.track.cues.length, 1)
    choose(['locked.zip', zip([['film.srt', bytes, flags, method]])], ['film.srt', bytes])
    const { track, note } = (await importFromPhone())!
    assert.equal(track.cues.length, 1)
    assert.match(note, /locked\.zip/)
  }
  choose(['empty.zip', zip([['readme.nfo', bytes, 1]])])
  await assert.rejects(importFromPhone(), { code: 'EMPTY' })
})

test('one unreadable file does not spoil the others, and errors say what to do', async () => {
  choose(['notes.txt', new TextEncoder().encode('no timings here')], ['film.srt', new TextEncoder().encode(srt(['Good night']))])
  const { track, note } = (await importFromPhone())!
  assert.equal(track.cues.length, 1)
  assert.match(note, /notes\.txt/)
  choose(['notes.txt', new TextEncoder().encode('no timings here')])
  await assert.rejects(importFromPhone(), { code: 'EMPTY' })
  phone.refuse = { code: 'RESOURCE_LIMIT' }
  await assert.rejects(importFromPhone(), { code: 'TOO_BIG', message: /压缩.*已经是压缩包的，先解压/ })
  phone.refuse = { code: 'BRIDGE_ERROR', data: '{"code":"RESOURCE_LIMIT"}' }
  await assert.rejects(importFromPhone(), { code: 'TOO_BIG' })
  phone.refuse = { code: 'HOST_ERROR' }
  await assert.rejects(importFromPhone(), { code: 'PICK_FAILED', message: /HOST_ERROR/ })
  phone.refuse = { code: 'CANCELLED' }
  assert.equal(await importFromPhone(), null)
})

test('moves Chinese onto the English timeline and says so, or warns when the versions differ', async () => {
  const irregular = (seed: number) => {
    let at = 20_000
    const starts = Array.from({ length: 200 }, () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return at += 1600 + Math.round(seed / 2 ** 32 * 6000)
    })
    return (i: number) => starts[i]
  }
  const zh = Array.from({ length: 200 }, (_, i) => `自造第${i}句`), en = zh.map((_, i) => `Made up line ${i}`)
  const at = irregular(7)
  const notes: [number, string][] = [
    [-8000, '中文比英文早 8.0 秒，已自动调齐'], [3500, '中文比英文晚 3.5 秒，已自动调齐'], [0, ''],
  ]
  for (const [offset, expected] of notes) {
    pick(srt(zh, i => at(i) + offset), srt(en, at))
    const { track, note } = (await importFromPhone())!
    assert.equal(note, expected)
    assert.deepEqual(track.cues.map(cue => [cue.start, cue.zh, cue.en]), zh.map((text, i) => [at(i), text, en[i]]))
  }
  pick(srt(en, at), srt(zh, irregular(8)))
  assert.equal((await importFromPhone())!.warning, '两份字幕可能不是同一个版本，中文可能对不准')
})

test('the title survives a phone that replaces Chinese characters in file names', async () => {
  const zh = new TextEncoder().encode(srt(['晚安', '再见'])), en = new TextEncoder().encode(srt(['Good night', 'Goodbye']))
  const put = (name: string, bytes: Uint8Array) => { phone.picked = [name]; phone.disk.set(name, bytes) }
  put('___3.zip', zip([['灯塔3.zh.srt', zh], ['灯塔3.en.srt', en]]))
  assert.equal((await importFromPhone())!.track.title, '灯塔3')
  put('Harbour_Light__2026__-_x.zh-Hans.srt', zh)
  assert.equal((await importFromPhone())!.track.title, 'Harbour Light 2026 - x')
  put('____.srt', zh)
  assert.equal((await importFromPhone())!.track.title, '导入的字幕')
})

const PLACES = ['harbour', 'lighthouse', 'market', 'chapel', 'station', 'orchard', 'bridge', 'quarry', 'library', 'meadow']
const PEOPLE = ['captain', 'baker', 'painter', 'doctor', 'miller', 'sailor', 'teacher']
const spoken = Array.from({ length: 210 }, (_, i) => `The ${PEOPLE[i % 7]} left number ${i} lantern beside the old ${PLACES[i % 10]} before supper`)
/** Each listener mishears different lines. */
const heardBy = (n: number) => spoken.map((line, i) => i % 9 === n ? line.replace('lantern', ['lantana', 'landing', 'long turn', 'linen'][n]!) : line)

test('several transcripts of one film are compared, and lines only one of them misheard are put right', async () => {
  pick(...[0, 1, 2, 3].map(n => srt(heardBy(n))))
  const { track, note } = (await importFromPhone())!
  assert.deepEqual(track.cues.map(cue => cue.en), spoken)
  assert.match(note, /^比对了 4 份字幕，改正 \d+ 处$/)
})

test('a film in the language the viewer reads shows its own lines', async () => {
  pick(srt(spoken))
  const { track } = (await importFromPhone({ from: 'en', to: 'en' }))!
  assert.equal(track.to, 'en')
  assert.ok(track.cues.every(cue => cue.zh === cue.en && cue.en))
  const entry = await saveTrack(track)
  assert.deepEqual([entry.to, entry.hasZh, entry.hasEn], ['en', true, true])
})

test('a French file is a French film even when English was chosen', async () => {
  const french = Array.from({ length: 60 }, (_, i) => `Je ne sais pas où est la lanterne numéro ${i}, mais elle était dans la cuisine avec les autres.`)
  pick(srt(french))
  const { track } = (await importFromPhone())!
  assert.equal(track.from, 'fr')
  assert.equal(track.cues[3]!.en, french[3])
  pick(srt(spoken))
  const usual = (await importFromPhone())!.track
  assert.ok(!('from' in usual) && !('to' in usual), 'the usual pair is stored as before')
})

test('a film saved before music marks were dropped is tidied when opened, a half translated one is left alone', async () => {
  const cues = [{ start: 0, end: 900, en: 'MUSIC.', zh: '音乐。' }, { start: 1000, end: 2000, en: 'Good night', zh: '晚安' }]
  const track = { id: 'own1', title: 'Lamp', durationMs: 2000, cues }
  assert.deepEqual((await loadTrack(await saveTrack(track))).cues, [cues[1]])
  assert.deepEqual((await loadTrack(await saveTrack({ ...track, id: 'own2', translated: [0] }))).cues, cues)
})
