import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

/** Stands in for the phone runtime: 'rapp' only exists inside the app. */
const phone = { disk: new Map<string, Uint8Array>(), stored: null as unknown, picked: [] as string[], log: [] as string[] }
const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
Object.assign(globalThis, { rappStub: {
  storage: {
    get: async () => structuredClone(phone.stored),
    set: async (_key: string, value: unknown) => { phone.log.push('set'); phone.stored = structuredClone(value) },
  },
  resources: { resolvePath: async (path: string) => path },
  files: {
    importFiles: async () => phone.picked.map(name => ({ name, path: name })),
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
  ? { url: 'data:text/javascript,export const {files,resources,storage}=globalThis.rappStub', shortCircuit: true }
  : next(specifier, context) })
const { importFromPhone, listEntries, loadTrack, removeTrack, saveTrack } = await import('../src/app/library.ts')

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
  Object.assign(phone, { stored: null, picked: [], log: [] })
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

test('rejects two files in the same language', async () => {
  pick(srt(['晚安']), srt(['早安']))
  await assert.rejects(importFromPhone(), { code: 'SAME_LANGUAGE', message: '两个文件都是中文，请选一份中文、一份英文' })
  pick(srt(['Good night']), srt(['Good morning']))
  await assert.rejects(importFromPhone(), { code: 'SAME_LANGUAGE', message: '两个文件都是英文，请选一份中文、一份英文' })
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
  assert.equal((await importFromPhone())!.note, '两份字幕可能不是同一个版本，中文可能对不准')
})
