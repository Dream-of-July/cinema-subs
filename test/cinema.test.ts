import test, { beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import type { Track } from '../src/core/types.ts'

/** The whole app on the desktop stand-in for the SDK. Real phones, glasses and services are not involved. */
const G = globalThis as any
const EPOCH = 1_800_000_000_000
let clock = 0
G.__now = () => clock
G.__read = async () => new TextEncoder().encode('{"tracks": []}')
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: EPOCH })
registerHooks({ resolve: (specifier, context, next) => specifier === 'rapp'
  ? { url: new URL('../tools/sim/rapp-shim.ts', import.meta.url).href, shortCircuit: true } : next(specifier, context) })
const { CinemaApp } = await import('../src/app/cinema.ts')
const { saveTrack } = await import('../src/app/library.ts')
const { upgrade } = await import('../src/app/settings.ts')

const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }
/** Runs the clock forward in small steps so that promises and timers interleave as they would live. */
async function pass(ms: number, each?: () => void) {
  for (let done = 0; done < ms; done += 100) { clock += 100; mock.timers.tick(100); each?.(); await settle() }
}
const LINES = 400
const film = (id: string, more: Partial<Track> = {}): Track => ({
  id, title: 'Harbour Lights', year: 2020, durationMs: LINES * 5000,
  cues: Array.from({ length: LINES }, (_, i) => ({ start: i * 5000, end: i * 5000 + 2000, en: `Marker number ${i} is on the pier`, zh: `码头上的第 ${i} 号标记` })), ...more,
})
const toasts: string[] = []
type App = InstanceType<typeof CinemaApp>
async function boot(...tracks: Track[]): Promise<App> {
  for (const track of tracks) await saveTrack(track)
  const app = new CinemaApp()
  await app.init()
  await settle()
  return app
}
const at = (app: App) => (app as any).clock.position() as number
const stored = (key: string) => JSON.parse(G.__store.get(key) ?? 'null')
const saved = async (id: string): Promise<Track> => {
  const { loadTrack } = await import('../src/app/library.ts')
  return loadTrack(stored('library').find((e: { id: string }) => e.id === id))
}

let last: App | undefined
beforeEach(async () => {
  last?.leave()
  await pass(5000)
  G.__store.clear()
  toasts.length = 0
  Object.assign(G, { __toast: (text: string) => toasts.push(text), __fetch: async () => { throw new Error('offline') },
    __asr: undefined, __stream: 1000, __words: undefined, __mic: undefined, __mics: undefined, __mics_used: [], __socket: undefined, __pick: undefined })
})
const open = async (...tracks: Track[]) => {
  const app = last = await boot(...tracks)
  await app.open(app.phone.entries.get()[0]!)
  await settle()
  return app
}

test('launching never opens a film or the microphone by itself; the home card does', async () => {
  const first = await open(film('a'))
  first.phone.jump.set('10:00')
  first.jump()
  await pass(3000)
  first.leave()
  first.phone.page.set('home')
  await pass(3000)

  const app = last = await boot()
  assert.equal(app.phone.page.get(), 'home')
  assert.equal(app.phone.playing.get(), false)
  assert.equal(app.phone.listening.get(), false)
  assert.match(app.phone.resume.get(), /Harbour Lights.*0:10:0/)
  await app.resume()
  assert.equal(app.phone.page.get(), 'play')
  assert.equal(app.phone.playing.get(), true)
})

test('a finished film starts over instead of resuming at the credits', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('33:10')
  app.jump()
  await pass(75_000)
  assert.equal(app.phone.sync.get(), '影片结束')
  app.leave()
  app.phone.page.set('home')
  await settle()
  assert.equal(app.phone.resume.get(), '')
  assert.equal(stored('resume'), null)
})

test('lines are still offered when the position is past the last one', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('33:30')
  app.jump()
  app.openFind()
  assert.ok(app.phone.choices.get().length > 0)
})

test('small nudges become a lasting delay only after alignment, and can be reset', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('10:00')
  app.jump()
  for (let i = 0; i < 5; i++) app.nudge(200)
  assert.equal(app.settings.trimMs, 0)
  assert.equal(Math.round(at(app)), 601_000)
  await pass(12_000)
  assert.equal(Math.round(at(app)), 613_000, 'the correction survives the periodic follow-up')

  Object.assign(app, { synced: true, refined: true })
  app.nudge(200)
  assert.equal(app.settings.trimMs, 200)
  assert.equal(app.phone.trim.get(), '已提前 0.2 秒')
  for (let i = 0; i < 20; i++) app.nudge(200)
  assert.equal(app.settings.trimMs, 3000)
  const before = at(app)
  app.nudge(200)
  assert.equal(at(app), before, 'the clock stops at the same limit as the stored value')
  app.resetTrim()
  assert.equal(app.phone.trim.get(), '')
  assert.equal(at(app), before - 3000)
})

test('a typed search abandoned earlier does not add minutes to the next one', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('10:00')
  app.jump()
  app.openFind()
  app.phone.find.set('marker')
  app.phone.page.set('play')
  await pass(300_000)
  app.openFind()
  app.phone.find.set('number 180')
  const line = app.phone.choices.get().find(c => c.start === 900_000)!
  app.pickLine(line)
  assert.ok(Math.abs(at(app) - line.end) < 3000, `${at(app)}`)
})

test('clearing a search without hits brings back the lines near the current position', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('20:00')
  app.jump()
  app.openFind()
  app.phone.find.set('zebra')
  assert.equal(app.phone.choices.get().length, 0)
  app.phone.find.set('')
  assert.ok(Math.abs(app.phone.choices.get()[0]!.start - 1_200_000) < 10_000)
})

test('film speed keeps being corrected after automatic alignment is stopped', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('5:00')
  app.jump()
  ;(app as any).anchor.rate = 1.001
  app.stopSync()
  await pass(1000_000)
  assert.ok(Math.abs(at(app) - 1_301_000) < 100, `${at(app)}`)
})

test('without dialogue during adverts it keeps coming back to listen', async () => {
  const app = await open(film('a'))
  app.syncByEar()
  await pass(181_000)
  assert.match(app.phone.sync.get(), /还没到正片/)
  await pass(92_000)
  assert.equal(app.phone.sync.get(), '正在听台词，找影片放到哪里')
  G.__words = () => 'marker number 200 is on the pier marker number 201 is on the pier'
  await pass(20_000)
  assert.equal(app.phone.playing.get(), true)
})

test('a temporary recognition failure is retried even if the user pauses in between', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('10:00')
  app.jump()
  await pass(3000)
  ;(app as any).dropEar('ASR_NETWORK', true)
  await pass(2000)
  app.toggle()
  await pass(5000)
  app.toggle()
  assert.equal(app.phone.earDown.get(), true)
  await pass(65_000)
  assert.equal((app as any).earOut, false)
  G.__words = () => 'marker number 134 is on the pier'
  await pass(8000)
  assert.equal(app.phone.earDown.get(), false)
  assert.equal(app.phone.asrError.get(), '')
})

test('resuming after a long pause searches the whole film again', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('10:00')
  app.jump()
  Object.assign(app, { synced: true, refined: true })
  app.toggle()
  assert.equal(app.view.status.get(), '字幕已暂停')
  await pass(200_000)
  app.toggle()
  assert.equal((app as any).synced, false)
  assert.equal(app.view.status.get(), '')
})

test('a microphone that keeps cutting out leads to the other one, then to a message', async () => {
  G.__asr = 'none'
  G.__mics = [{ kind: 'glasses', sourceId: 'g', channelId: 'microphone.4mic' }, { kind: 'phone', sourceId: 'p', channelId: 'phone' }]
  const app = await open(film('a'))
  app.syncByEar()
  let on = 0
  await pass(120_000, () => { if (G.__listening() && ++on % 10 === 0) G.__micLost() })
  assert.deepEqual([...new Set(G.__mics_used)].sort(), ['microphone.4mic', 'phone'])
  assert.ok(G.__mics_used.length < 12, `${G.__mics_used.length}`)
  assert.match(app.phone.error.get(), /没有收到声音/)
  const opened = G.__mics_used.length
  app.wake()
  await pass(3000)
  assert.ok(G.__mics_used.length > opened, 'coming back to the foreground tries again')
})

test('cloud listening gives up on a microphone that never stays on', async () => {
  G.__fetch = async () => ({ ok: true, status: 200, text: async () => '{"value":"short-lived"}' })
  G.__socket = () => {
    const socket: any = { readyState: 1, addEventListener() {}, send() {}, close() {} }
    setTimeout(() => socket.onopen?.({}), 50)
    return socket
  }
  const app = last = await boot(film('a'))
  app.update({ engine: 'cloud', speechKey: 'fixture' })
  await app.open(app.phone.entries.get()[0]!)
  app.syncByEar()
  let on = 0
  await pass(60_000, () => { if (!app.phone.earDown.get() && G.__listening() && ++on % 10 === 0) G.__micLost() })
  assert.equal(app.phone.earDown.get(), true)
})

test('a refused microphone is reported once, not after every action', async () => {
  G.__asr = 'none'
  G.__mic = 'denied'
  const app = await open(film('a'))
  app.syncByEar()
  await pass(3000)
  assert.match(app.phone.error.get(), /没有麦克风权限/)
  app.dismissError()
  app.phone.jump.set('10:00')
  app.jump()
  app.nudge(10_000)
  await pass(5000)
  assert.equal(app.phone.error.get(), '')
  assert.equal(app.phone.playing.get(), true)
})

const page = '<button onclick="translate_from_server_folder(1)"></button><a id="download_en" href="/subs/1/x-en.srt">Download</a><a id="download_zh-CN" href="/subs/1/x-zh-CN.srt">Download</a>'
const stamp = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
const srt = (text: (i: number) => string) => film('x').cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${text(i)}\n`).join('\n')
const site = async (url: string) => ({ ok: true, status: 200, text: async () => url.endsWith('.html') ? page : url.includes('zh') ? srt(i => `另一份第 ${i} 句`) : srt(i => `Marker number ${i} is on the pier`) })
const match = { page: 'https://www.subtitlecat.com/subs/1/x.html', name: 'Harbour.Lights.2020', sourceLanguage: 'english', sizeKb: 80, downloads: 9, likely: true, year: 2020 }

test('swapping subtitles mid-film keeps the position and does not pile up copies', async () => {
  const app = await open(film('lib1'))
  app.phone.jump.set('10:00')
  app.jump()
  await pass(2000)
  G.__fetch = site
  await app.swap(match)
  assert.equal(app.phone.error.get(), '')
  assert.equal(app.phone.playing.get(), true)
  assert.ok(Math.abs(at(app) - 602_000) < 300, `${at(app)}`)
  assert.equal(app.phone.entries.get().length, 1)
  assert.equal((await saved('lib1')).cues[3]!.zh, '另一份第 3 句')
})

test('swapping keeps a translation the user paid for, and never pulls the user back', async () => {
  const app = await open(film('lib1', { ownZh: true }))
  G.__fetch = site
  await app.swap(match)
  assert.equal(app.phone.entries.get().length, 2)

  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  G.__fetch = async (url: string) => { await wait; return site(url) }
  const swapping = app.swap(match)
  await settle()
  app.leave()
  app.phone.page.set('home')
  release()
  await swapping
  assert.equal(app.phone.page.get(), 'home')
  assert.equal(app.phone.mode.get(), 'none')
})

test('deleting removes the film, its progress and its file', async () => {
  const app = await open(film('a'), film('b'))
  app.phone.jump.set('10:00')
  app.jump()
  await app.remove()
  await settle()
  assert.equal(app.phone.page.get(), 'home')
  assert.deepEqual(app.phone.entries.get().map(e => e.id), ['b'])
  assert.equal(stored('resume'), null)
  assert.equal(app.phone.resume.get(), '')
})

/** Answers like the translation service; `gate` can hold replies back. */
const translator = (gate?: (n: number) => Promise<void> | void) => {
  let n = 0
  return async (_url: string, init: { body: string; signal?: AbortSignal }) => {
    const prompt: string = JSON.parse(init.body).messages.at(-1).content
    const ids = [...(prompt.split('待翻译字幕\n')[1] ?? '').matchAll(/^(\d+)\|/gm)].map(m => Number(m[1]))
    if (ids.length) await gate?.(++n)
    const text = ids.length ? ids.map(id => `${id}|自己译的第 ${id} 句`).join('\n') : '{}'
    return { ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }) }
  }
}
const english = (id: string) => film(id, { cues: film(id).cues.map(({ zh: _, ...cue }) => cue) })

test('translation is saved while it runs, can be stopped, and can be continued', async () => {
  const app = await open(english('a'))
  app.update({ keys: { ...app.settings.keys, anthropic: 'fixture' } })
  G.__fetch = translator(n => new Promise(resolve => { setTimeout(resolve, n < 9 ? 3000 : 1e9) }))
  const work = app.translateTrack()
  await pass(40_000)
  assert.match(app.phone.translating.get(), /正在翻译 \d+ \/ 400/)
  const half = await saved('a')
  assert.ok(half.translated!.length > 60, 'an app kill now would lose little')
  assert.equal(app.phone.busy.get(), '', 'the rest of the app stays usable')

  app.stopTranslate()
  await pass(1000)
  await work
  assert.equal(app.phone.translating.get(), '')
  assert.equal(app.phone.error.get(), '')
  assert.equal(app.phone.partial.get(), true)
  assert.equal(app.phone.entries.get()[0]!.partial, true)

  G.__fetch = translator()
  const rest = app.translateTrack()
  await pass(2000)
  await rest
  assert.equal(app.phone.partial.get(), false)
  assert.equal(app.phone.needsZh.get(), false)
  const done = await saved('a')
  assert.equal(done.translated, undefined)
  assert.ok(done.cues.every(c => c.zh))
})

test('a film deleted while it is being translated stays deleted', async () => {
  const app = await open(english('a'))
  app.update({ keys: { ...app.settings.keys, anthropic: 'fixture' } })
  G.__fetch = translator(() => new Promise(resolve => { setTimeout(resolve, 3000) }))
  const work = app.translateTrack()
  await pass(20_000)
  await app.remove()
  await pass(5000)
  await work
  assert.deepEqual(app.phone.entries.get(), [])
  assert.equal(app.phone.error.get(), '')
})

test('keys survive switching services and leaving the page without saving', async () => {
  const app = last = await boot()
  app.phone.page.set('service')
  app.phone.apiKey.set(' first ')
  app.chooseProvider('anthropic')
  assert.equal(app.phone.apiKey.get().trim(), 'first')
  app.chooseProvider('openai')
  assert.equal(app.phone.apiKey.get(), '')
  assert.notEqual(app.phone.model.get(), '')
  app.chooseProvider('anthropic')
  assert.equal(app.phone.apiKey.get(), 'first')
  app.phone.speechKey.set('second')
  app.phone.page.set('home')
  assert.equal(stored('settings').speechKey, 'second')
  assert.equal(stored('settings').engine, 'cloud', 'a recognition key means recognition through that key')
})

test('a rejected key is never shown as working', async () => {
  const app = last = await boot()
  app.phone.apiKey.set('wrong')
  app.phone.speechKey.set('wrong')
  G.__fetch = async () => ({ ok: false, status: 401, text: async () => '{}' })
  await app.saveKeys()
  assert.equal(app.phone.results.get().length, 2)
  assert.ok(app.phone.results.get().every(r => !r.ok))
})

test('settings of earlier versions keep their key and model', () => {
  const old = upgrade({ version: 2, provider: 'deepseek', apiKey: 'kept', model: 'custom', engine: 'cloud', mic: 'phone' })
  assert.equal(old.keys.deepseek, 'kept')
  assert.equal(old.models.deepseek, 'custom')
  assert.equal(old.models.anthropic, 'claude-sonnet-5-6')
  assert.equal(old.mic, 'phone')
  assert.equal('apiKey' in old, false)
  assert.equal(upgrade({ mic: 'phone' }).mic, 'glasses')
})

test('the style sample gives way as soon as the style page is left', async () => {
  const app = await open(film('a'))
  app.phone.jump.set('10:00')
  app.jump()
  await pass(300)
  app.phone.page.set('display')
  app.raise(10)
  await pass(200)
  assert.match(app.view.captionZh.get(), /这是字幕的位置和大小/)
  app.phone.page.set('play')
  assert.match(app.view.captionZh.get(), /第 120 号/)
})
