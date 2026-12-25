import {readFileSync} from 'node:fs'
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
    __asr: undefined, __stream: 1000, __words: undefined, __mic: undefined, __mics: undefined, __mics_used: [], __socket: undefined, __pick: undefined, __image: undefined })
})
const open = async (...tracks: Track[]) => {
  const app = last = await boot(...tracks)
  await app.open(app.phone.entries.get()[0]!)
  await settle()
  return app
}

test('launching never opens a film or the microphone by itself; the home card does', async () => {
  const first = await open(film('a'))
  first.seekTo(600_000)
  await pass(3000)
  first.leave()
  first.phone.page.set('home')
  await pass(3000)

  const app = last = await boot()
  assert.equal(app.phone.page.get(), 'home')
  assert.equal(app.phone.playing.get(), false)
  assert.equal(app.phone.listening.get(), false)
  assert.equal(app.phone.resume.get(), 'Harbour Lights')
  assert.match(app.phone.resumeTime.get(), /^0:10:0/)
  assert.ok(app.phone.resumeAt.get() >= 300 && app.phone.resumeAt.get() <= 304, `${app.phone.resumeAt.get()}`)
  await app.resume()
  assert.equal(app.phone.page.get(), 'play')
  assert.equal(app.phone.playing.get(), true)
})

test('a finished film starts over instead of resuming at the credits', async () => {
  const app = await open(film('a'))
  app.seekTo(1_990_000)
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
  app.seekTo(2_010_000)
  app.openFind()
  assert.ok(app.phone.choices.get().length > 0)
})

test('nudges belong to this screening until the user asks to keep them', async () => {
  const app = await open(film('a'))
  app.seekTo(600_000)
  app.stopSync()
  for (let i = 0; i < 5; i++) app.nudge(200)
  assert.equal(app.settings.trimMs, 0)
  assert.equal(Math.round(at(app)), 601_000)
  await pass(12_000)
  assert.equal(Math.round(at(app)), 613_000)
  assert.equal(app.phone.shift.get(), '提前 1.0 秒')
  app.resetTrim()
  assert.equal(Math.round(at(app)), 612_000)
  assert.equal(app.phone.shift.get(), '')

  app.nudge(400)
  const before = at(app)
  app.keepShift()
  assert.equal(app.settings.trimMs, 400)
  assert.equal(app.phone.trim.get(), '每次都提前 0.4 秒')
  assert.equal(at(app), before, 'keeping it does not move anything')
  for (let i = 0; i < 20; i++) app.nudge(200)
  app.keepShift()
  assert.equal(app.settings.trimMs, 400, 'more than 3 s is a wrong position, not a display delay')
  app.resetTrim()
  app.forgetTrim()
  assert.equal(app.phone.trim.get(), '')
  assert.equal(Math.round(at(app)), Math.round(before - 400))
})

test('a typed search abandoned earlier does not add minutes to the next one', async () => {
  const app = await open(film('a'))
  app.seekTo(600_000)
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
  app.seekTo(1_200_000)
  app.openFind()
  app.phone.find.set('zebra')
  assert.equal(app.phone.choices.get().length, 0)
  app.phone.find.set('')
  assert.ok(Math.abs(app.phone.choices.get()[0]!.start - 1_200_000) < 10_000)
})

test('without dialogue during adverts it keeps coming back to listen', async () => {
  const app = await open(film('a'))
  app.calibrate()
  await pass(181_000)
  assert.match(app.phone.sync.get(), /还没到正片/)
  await pass(92_000)
  assert.equal(app.phone.sync.get(), '正在听台词')
  G.__words = () => 'marker number 200 is on the pier marker number 201 is on the pier'
  await pass(20_000)
  assert.equal(app.phone.playing.get(), true)
})

test('a temporary recognition failure is retried even if the user pauses in between', async () => {
  const app = await open(film('a'))
  app.seekTo(600_000)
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
  app.seekTo(600_000)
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
  app.calibrate()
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
  app.calibrate()
  let on = 0
  await pass(60_000, () => { if (!app.phone.earDown.get() && G.__listening() && ++on % 10 === 0) G.__micLost() })
  assert.equal(app.phone.earDown.get(), true)
})

test('a refused microphone is reported once, not after every action', async () => {
  G.__asr = 'none'
  G.__mic = 'denied'
  const app = await open(film('a'))
  app.calibrate()
  await pass(3000)
  assert.match(app.phone.error.get(), /没有麦克风权限/)
  app.dismissError()
  app.seekTo(600_000)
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
  app.seekTo(600_000)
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
  app.seekTo(600_000)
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
  assert.equal(app.phone.translating.get(), '《Harbour Lights》正在翻译')
  assert.ok(app.phone.translated.get() > 0 && app.phone.translated.get() < 1000, `${app.phone.translated.get()}`)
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

test('delays saved by earlier versions are dropped, because stray key presses were saved too', () => {
  assert.equal(upgrade({ version: 3, trimMs: 600 }).trimMs, 0)
  assert.equal(upgrade({ version: 4, trimMs: 600 }).trimMs, 600)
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
  app.seekTo(600_000)
  await pass(300)
  app.phone.page.set('display')
  app.preview({ height: 40 })
  await pass(200)
  assert.match(app.view.captionZh.get(), /这是字幕的位置和大小/)
  app.phone.page.set('play')
  assert.match(app.view.captionZh.get(), /第 120 号/)
})

// ---------- one calibration, then a straight timeline ----------

const { FineAligner } = await import('../src/core/fineAlign.ts')
/** A cinema: the film runs from `start` whatever the app does, and every line is spoken on time. */
function screen(start: number, speed = 1) {
  const began = clock
  const at = (t = clock) => start + (t - began) * speed
  G.__words = (from: number, to: number) => Array.from({ length: LINES }, (_, i) => i)
    .filter(i => i * 5000 + 1500 > at(from) && i * 5000 + 1500 <= at(to)).map(i => `marker number ${i} is on the pier`).join(' ')
  return { at }
}
/** The waveform estimate wanders by 0.2 s either way, as it does in a reverberant room. */
function wander(t: { mock: typeof mock }, truth: () => number, by = 200) {
  let n = 0
  // the app's clock is ahead of this one by any sleep it has made up for
  t.mock.method(FineAligner.prototype, 'settle', (now: number) => ({ offsetMs: truth() + clock - now + (n++ % 2 ? by : -by), sure: 0.95, fit: 0, seconds: 120 }))
}
const SOUND = new Uint8Array(3200).fill(7)
const play = () => { if (G.__listening()) G.__pcm(SOUND) }

test('after calibration the subtitles never move by themselves again', async t => {
  const app = await open(film('a'))
  const cinema = screen(300_000)
  wander(t, () => cinema.at() - clock)
  app.calibrate()
  await pass(330_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.equal(G.__listening(), false, 'the microphone is off once calibrated')
  const error = at(app) - cinema.at()
  let moved = 0
  await pass(20 * 60_000, () => { play(); moved = Math.max(moved, Math.abs(at(app) - cinema.at() - error)) })
  assert.ok(moved < 1, `moved by ${moved} ms`)
})

/** Calibrates in a cinema whose waveform result settles on the true position. */
async function calibrated(t: { mock: typeof mock }, start = 300_000, speed = 1) {
  const app = await open(film('a'))
  const cinema = screen(start, speed)
  wander(t, () => cinema.at() - clock, 20)
  app.calibrate()
  await pass(60_000, play)
  assert.equal(app.phone.locked.get(), true)
  return { app, cinema, error: () => at(app) - cinema.at() }
}

test('a failed recalibration leaves the subtitles exactly where they were', async t => {
  const { app, error } = await calibrated(t)
  app.nudge(200)
  const before = error()
  G.__words = () => ''
  t.mock.method(FineAligner.prototype, 'settle', () => null)
  app.calibrate()
  assert.equal(app.phone.locked.get(), false)
  let moved = 0
  await pass(6 * 60_000, () => { play(); moved = Math.max(moved, Math.abs(error() - before)) })
  assert.ok(moved < 1, `moved by ${moved} ms`)
  assert.equal(app.phone.locked.get(), true)
  assert.equal(G.__listening(), false)
  assert.match(app.phone.sync.get(), /没听准/)
})

test('an unsure recalibration does not disturb subtitles that are already close', async t => {
  const { app, cinema, error } = await calibrated(t)
  for (const [off, moves] of [[250, false], [600, true]] as const) {
    t.mock.method(FineAligner.prototype, 'settle', () => ({ offsetMs: cinema.at() - clock + off, sure: 0.7, fit: 0, seconds: 200 }))
    const before = error()
    app.calibrate()
    await pass(330_000, play)
    assert.equal(app.phone.locked.get(), true)
    assert.match(app.phone.sync.get(), /大概对上/)
    assert.equal(Math.abs(error() - before) > 100, moves, `${off}: ${before} to ${error()}`)
  }
})

test('recalibrating after a drift moves once, between two lines, and drops the nudges', async t => {
  const { app, cinema, error } = await calibrated(t)
  ;(app as any).clock.nudge(-600)
  app.nudge(200)
  app.calibrate()
  const seen = new Set<number>()
  let visible = false, last = error()
  await pass(60_000, () => {
    play()
    const e = error()
    if (Math.abs(e - last) > 5) visible ||= app.view.captionZh.get() !== ''
    last = e
    seen.add(Math.round(e / 10))
  })
  assert.ok(Math.abs(error()) <= 40, `${error()}`)
  assert.equal(seen.size, 2, [...seen].join(' '))
  assert.equal(visible, false, 'no line is on screen when it moves')
  assert.equal(app.phone.shift.get(), '')
  assert.ok(cinema.at() > 0)
})

test('two calibrations far apart reveal the film speed, two close together do not', async t => {
  const { app, error } = await calibrated(t, 300_000, 1.001)
  await pass(120_000, play)
  app.calibrate()
  await pass(60_000, play)
  assert.equal((app as any).clock.rate(), 1)
  await pass(20 * 60_000, play)
  assert.ok(error() < -1000, 'a 24 fps projection runs ahead of 23.976 fps subtitles')
  app.calibrate()
  await pass(60_000, play)
  assert.equal((app as any).clock.rate(), 1.001)
  const before = error()
  await pass(2 * 60_000, play)
  assert.ok(Math.abs(error() - before) < 5)
})

test('subtitles made for 23.976 fps stay on time for a whole film in a cinema after one calibration', async t => {
  const onFrames = film('a')
  onFrames.cues.forEach(cue => { cue.start = Math.round(Math.round(cue.start * 24 / 1001) * 1001 / 24) })
  const app = await open(onFrames)
  assert.equal(app.phone.paced.get(), true)
  const cinema = screen(300_000, 1.001)
  wander(t, () => cinema.at() - clock, 20)
  app.calibrate()
  await pass(60_000, play)
  assert.equal(app.phone.locked.get(), true)
  await pass(25 * 60_000)
  assert.ok(Math.abs(at(app) - cinema.at()) < 60, `${at(app) - cinema.at()}`)
  // at home the same film runs at the speed of its subtitles
  app.setAtHome(true)
  const before = at(app)
  await pass(60_000)
  assert.equal(Math.round(at(app) - before), 60_000)
  app.leave()
  await app.open(app.phone.entries.get()[0]!)
  assert.equal((app as any).clock.rate(), 1)
})

test('subtitles made for 25 fps are recognised during the first calibration', async t => {
  const onFrames = film('a')
  onFrames.cues.forEach((cue, i) => { cue.start += i % 5 * 40 })
  const app = await open(onFrames)
  const cinema = screen(300_000, 0.96)
  t.mock.method(FineAligner.prototype, 'settle', (now: number, _heard: number, rate = 1) =>
    rate === 0.96 ? { offsetMs: cinema.at(now) - now, sure: 0.99, fit: 30, seconds: 120 } : { offsetMs: _heard, sure: 0.3, fit: 1, seconds: 120 })
  app.calibrate()
  await pass(60_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.match(app.phone.sync.get(), /已校准/)
  await pass(20 * 60_000)
  assert.ok(Math.abs(at(app) - cinema.at()) < 60, `${at(app) - cinema.at()}`)
})

test('a badly placed line is corrected without being mistaken for another film speed', async t => {
  const app = await open(film('a'))
  const cinema = screen(300_000)
  // the recognised words arrive 2.6 s later than usual, so the first position is that far off
  const words = G.__words
  G.__words = (from: number, to: number) => words(from - 2600, to - 2600)
  wander(t, () => cinema.at() - clock, 20)
  app.calibrate()
  await pass(90_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.equal((app as any).clock.rate(), 1)
  assert.ok(Math.abs(at(app) - cinema.at()) <= 40, `${at(app) - cinema.at()}`)
})

test('a pause or another cut of the film is never mistaken for another film speed', async t => {
  for (const missing of [12_000, -12_000]) {
    const { app } = await calibrated(t)
    await pass(4 * 60_000, play)
    const cinema = screen(at(app) + missing)
    wander(t, () => cinema.at() - clock, 20)
    app.calibrate()
    await pass(90_000, play)
    assert.equal(app.phone.locked.get(), true)
    assert.equal((app as any).clock.rate(), 1)
    await pass(10 * 60_000)
    assert.ok(Math.abs(at(app) - cinema.at()) < 60, `${at(app) - cinema.at()}`)
    app.leave()
    G.__store.delete('resume')
    await pass(1000)
  }
})

test('sleeping on the home page does not put the subtitles ahead', async t => {
  const { app, error } = await calibrated(t)
  const before = error()
  app.leave()
  app.phone.page.set('home')
  await pass(1000)
  // the monotonic clock stops while the phone sleeps; the film does not
  mock.timers.tick(300_000)
  await app.resume()
  await pass(3000)
  assert.ok(Math.abs(error() - 300_000 - before) < 50, `${error() - 300_000 - before}`)
})

test('the home speed is for this screening only', async () => {
  const onFrames = film('a')
  onFrames.cues.forEach(cue => { cue.start = Math.round(Math.round(cue.start * 24 / 1001) * 1001 / 24) })
  const app = await open(onFrames, { ...onFrames, id: 'b', title: 'Other Harbour' })
  app.setAtHome(true)
  app.leave()
  await app.open(app.phone.entries.get().find(e => e.title === 'Other Harbour')!)
  assert.equal(app.phone.atHome.get(), false)
  assert.equal((app as any).clock.rate(), 1.001)
})

test('without a signal a recalibration gives up after five minutes and closes the microphone', async t => {
  const { app, error } = await calibrated(t)
  app.update({ engine: 'cloud', speechKey: 'test' })
  const before = error()
  G.__words = () => ''
  t.mock.method(FineAligner.prototype, 'locate', async () => null)
  app.calibrate()
  await pass(7 * 60_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.equal(G.__listening(), false)
  assert.match(app.phone.sync.get(), /没听准/)
  assert.ok(Math.abs(error() - before) < 1)
  assert.equal(app.phone.earDown.get(), false)
  await pass(20 * 60_000, play)
  assert.ok(Math.abs(error() - before) < 1)
})

test('a doubtful place found by rhythm alone does not move running subtitles', async t => {
  const { app, cinema, error } = await calibrated(t)
  const before = error()
  G.__asr = 'none'
  G.__words = () => ''
  t.mock.method(FineAligner.prototype, 'locate', async (now: number) => ({ offsetMs: cinema.at() - now + 15_000, confidence: 0.2, seconds: 120 }))
  t.mock.method(FineAligner.prototype, 'settle', (now: number, heard: number) => ({ offsetMs: heard, sure: 0.3, fit: 0, seconds: 200 }))
  app.calibrate()
  await pass(8 * 60_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.ok(Math.abs(error() - before) < 1, `${error() - before}`)
  assert.match(app.phone.sync.get(), /没听准/)
})

test('a doubtful place found by rhythm in the trailers is taken back and the search goes on', async t => {
  const app = await open(film('a'))
  const cinema = screen(-15 * 60_000)
  let near = true, first = 0, placed = false, taken = false
  t.mock.method(FineAligner.prototype, 'locate', async (now: number) => near ? { offsetMs: 600_000 - (first ||= now), confidence: 0.2, seconds: 120 } : null)
  t.mock.method(FineAligner.prototype, 'settle', (now: number, heard: number) =>
    cinema.at() > 0 ? { offsetMs: cinema.at() - now, sure: 0.95, fit: 0, seconds: 120 } : { offsetMs: heard, sure: 0.3, fit: 0, seconds: 200 })
  app.calibrate()
  await pass(14 * 60_000, () => { play(); if (app.phone.playing.get()) placed = true; else taken ||= placed })
  assert.equal(placed, true, 'the wrong place was tried')
  assert.equal(taken, true, 'and taken back')
  assert.equal(app.phone.locked.get(), false)
  assert.equal((app as any).wanted, true, 'still looking for the film')
  near = false
  await pass(8 * 60_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.ok(Math.abs(at(app) - cinema.at()) < 300, `${at(app) - cinema.at()}`)
})

test('two familiar lines in a trailer do not end the search', async t => {
  const app = await open(film('a'))
  const cinema = screen(-12 * 60_000)
  const words = G.__words, began = clock
  G.__words = (from: number, to: number) => {
    const s = from - began, e = to - began
    if (e > 720_000) return words(from, to)
    return [[2000, 134], [7000, 135]].filter(([at]) => at! > s && at! <= e).map(([, i]) => `marker number ${i} is on the pier`).join(' ')
  }
  t.mock.method(FineAligner.prototype, 'locate', async () => null)
  t.mock.method(FineAligner.prototype, 'settle', (now: number, heard: number) =>
    cinema.at() > 90_000 ? { offsetMs: cinema.at() - now, sure: 0.95, fit: 0, seconds: 120 } : { offsetMs: heard, sure: 0.3, fit: 0, seconds: 200 })
  app.calibrate()
  await pass(11 * 60_000, play)
  assert.equal(app.phone.locked.get(), false)
  await pass(9 * 60_000, play)
  assert.equal(app.phone.locked.get(), true)
  assert.ok(Math.abs(at(app) - cinema.at()) < 300, `${at(app) - cinema.at()}`)
})

test('one familiar line in a trailer does not leave wrong subtitles running', async () => {
  const app = await open(film('a'))
  let said = false
  G.__words = () => { if (said) return ''; said = true; return 'marker number 134 is on the pier' }
  app.calibrate()
  await pass(4 * 60_000, play)
  assert.equal(app.phone.locked.get(), false)
  assert.equal(app.phone.playing.get(), false)
  assert.equal((app as any).wanted, true, 'still looking for the film')
})

test('a stray key press on the glasses never shifts the subtitles', async t => {
  const { app, error } = await calibrated(t)
  const before = error()
  app.glassesKey(13)
  await pass(11_000)
  assert.equal(app.view.menuOpen.get(), false)
  assert.ok(Math.abs(error() - before) < 1)
  app.glassesKey(13)
  app.calibrateFromGlasses()
  assert.equal(app.view.menuOpen.get(), false)
  await pass(3000, play)
  assert.ok(Math.abs(error() - before) < 1)
  assert.equal(app.settings.trimMs, 0)
})

test('reopening a calibrated film continues on the timeline without the microphone', async t => {
  const { app, cinema } = await calibrated(t)
  app.leave()
  await pass(90_000)
  const again = last = await boot()
  await again.resume()
  await pass(5000)
  assert.equal(again.phone.locked.get(), true)
  assert.equal(G.__listening(), false)
  assert.ok(Math.abs(at(again) - cinema.at()) <= 60, `${at(again) - cinema.at()}`)
})

test('the line changes exactly when it starts or ends', async () => {
  const app = await open(film('a'))
  app.seekTo(600_000)
  app.stopSync()
  ;(app as any).clock.nudge(37)
  let wrong = 0
  for (let i = 0; i < 30_000; i += 5) {
    clock += 5
    mock.timers.tick(5)
    const position = at(app), due = position % 5000 < 2000 ? `码头上的第 ${Math.floor(position / 5000)} 号标记` : ''
    if (app.view.captionZh.get() !== due) wrong++
  }
  assert.ok(wrong <= 12, `late for ${wrong * 5} ms over 12 changes`)
})

// ---------- what the screens promise ----------

const chinese = (id: string): Track => ({ ...film(id), cues: film(id).cues.map(({ start, end, zh }) => ({ start, end, zh })) })

test('the style sample gives way when the film is found while the style page is open', async t => {
  const app = await open(film('a'))
  t.mock.method(FineAligner.prototype, 'settle', () => null)
  app.calibrate()
  app.phone.page.set('display')
  await pass(2000)
  assert.match(app.view.captionZh.get(), /这是字幕的位置和大小/)
  screen(300_000)
  await pass(60_000, play)
  assert.equal(app.phone.playing.get(), true)
  let shown = 0
  await pass(20_000, () => { play(); if (/号标记/.test(app.view.captionZh.get())) shown++ })
  assert.ok(shown > 40, `real lines were up for ${shown / 10} s of 20`)
})

/** Lines without a gap between them, so that a correction has to wait. */
const crowded = (id: string) => film(id, { cues: film(id).cues.map(c => ({ ...c, end: c.start + 5000 })) })

test('leaving or pausing right after calibration does not lose the final correction', async t => {
  for (const act of ['leave', 'pause', 'kill', 'swap'] as const) {
    G.__store.clear()
    const app = await open(crowded('a'))
    const cinema = screen(300_000)
    t.mock.method(FineAligner.prototype, 'settle', (now: number) => ({ offsetMs: cinema.at() + 500 - now, sure: 0.95, fit: 0, seconds: 120 }))
    app.calibrate()
    for (let i = 0; i < 1200 && !app.phone.locked.get(); i++) await pass(100, play)
    assert.equal(app.phone.locked.get(), true)
    assert.ok((app as any).slide, 'the correction is still waiting for a gap')
    const off = () => at(app) - cinema.at() - 500
    assert.ok(Math.abs(off()) > 1000)
    if (act === 'pause') { app.toggle(); assert.ok(Math.abs(off()) < 100, `${off()}`) }
    if (act === 'leave') {
      app.leave()
      await app.open(app.phone.entries.get()[0]!)
      await settle()
      assert.ok(Math.abs(off()) < 150, `${off()}`)
    }
    if (act === 'swap') {
      G.__fetch = site
      t.mock.method(FineAligner.prototype, 'settle', () => null)
      await app.swap(match)
      assert.equal(app.phone.error.get(), '')
      assert.ok(Math.abs(off()) < 150, `${off()}`)
    }
    if (act === 'kill') assert.equal(stored('resume').locked, false, 'a restart now has to calibrate again')
    app.leave()
    await pass(1000)
  }
})

test('the no-sound warning goes away once sound arrives', async t => {
  const app = await open(film('a'))
  const cinema = screen(300_000)
  t.mock.method(FineAligner.prototype, 'settle', () => null)
  app.calibrate()
  for (let i = 0; i < 600 && !(app as any).synced; i++) await pass(100, play)
  assert.equal((app as any).synced, true)
  ;(app as any).micFailed('BUSY')
  assert.match(app.phone.sync.get(), /没有声音，正在重试/)
  await pass(20_000, play)
  assert.equal(app.phone.tone.get(), 'listen')
  assert.doesNotMatch(app.phone.sync.get(), /没有声音/)
  assert.ok(cinema.at() > 0)
})

test('a film without English is placed by dragging, with the time shown on the way', async () => {
  const app = await open(chinese('a'))
  assert.equal(app.view.status.get(), '在手机上点「开始」')
  app.dragging(500)
  assert.equal(app.phone.position.get(), '0:16:40')
  assert.equal(at(app), 0, 'nothing moves until the finger is lifted')
  app.drag(500)
  app.toggle()
  await pass(1000)
  for (let i = 0; i < 5; i++) app.nudge(200)
  assert.equal(app.phone.shift.get(), '提前 1.0 秒')
  app.toggle()
  app.drag(250)
  assert.equal(app.phone.shift.get(), '', 'the nudges belonged to the old place')
  assert.ok(Math.abs(at(app) - 500_000) < 1)
  app.drag(0)
  await settle()
  assert.equal(stored('resume'), null)
  await app.open(app.phone.entries.get()[0]!)
})

test('the line list keeps its slider, time and hint in step', async () => {
  const ending = film('a')
  ending.cues.push({ start: ending.durationMs - 1000, end: ending.durationMs, en: '♪', zh: '（音乐）' })
  const app = await open(ending)
  app.openFind()
  app.phone.find.set('zebra')
  assert.match(app.phone.findNote.get(), /没找到/)
  app.browse(1000)
  assert.equal(app.phone.choices.get().length, 8)
  assert.equal(app.phone.findNote.get(), '听到哪句开口，就点哪句')
  app.moreLines(false)
  assert.ok(app.phone.choices.get()[0]!.start > 1_800_000)

  app.phone.find.set('')
  app.phone.find.set('marker number 300')
  await pass(1000)
  app.pickLine(app.phone.choices.get()[0]!)
  assert.ok(Math.abs(app.phone.browse.get() - 752) <= 2, `${app.phone.browse.get()}`)
  assert.match(app.phone.browseTime.get(), /^0:25:0/)
})

test('picking a line starts a fresh calibration on screen', async t => {
  const { app } = await calibrated(t)
  assert.equal(app.phone.sure.get(), true)
  t.mock.method(FineAligner.prototype, 'settle', () => null)
  app.openFind()
  app.pickLine(app.phone.choices.get()[0]!)
  assert.equal(app.phone.sure.get(), false)
  assert.equal(app.phone.heardFor.get(), 0)
  assert.equal(app.phone.level.get(), 0)
})

test('choosing another recogniser during a calibration takes effect on the way back', async () => {
  const app = await open(film('a'))
  G.__asr = 'none'
  app.calibrate()
  await pass(30_000, play)
  assert.equal(app.phone.earDown.get(), true)
  app.phone.page.set('service')
  app.chooseEngine('cloud')
  app.phone.speechKey.set('fixture')
  app.phone.page.set('play')
  await pass(5000, play)
  assert.match(app.phone.asrError.get(), /ASR_NETWORK/, 'the new recogniser was asked, and this test has no network')
})

test('going back before the listening test is over does not open the microphone twice', async () => {
  const app = await open(film('a'))
  app.chooseEngine('cloud')
  app.phone.speechKey.set('fixture')
  app.keepFields()
  app.calibrate()
  await pass(30_000, play)
  assert.equal(app.phone.earDown.get(), true)
  app.phone.page.set('service')
  app.chooseEngine('host')
  G.__conflicts = 0
  const over = app.testMic()
  await pass(3000)
  app.phone.page.set('play')
  await pass(20_000)
  await over
  assert.equal(G.__conflicts, 0)
  assert.equal((app as any).earOut, false)
  assert.equal(app.phone.earDown.get(), false)
  screen(300_000)
  await pass(20_000, play)
  assert.equal(app.phone.playing.get(), true)
})

test('starting from the beginning keeps a remembered delay', async () => {
  const app = await open(film('a'))
  app.update({ trimMs: -1000 })
  app.seekTo(0)
  await pass(5000)
  assert.ok(Math.abs(at(app) - 4000) <= 100, `${at(app)}`)
})

test('an interrupted drag puts the true time back', async () => {
  const app = await open(chinese('a'))
  app.drag(100)
  const was = app.phone.position.get()
  app.phone.at.set(500)
  app.dragging(500)
  app.dragEnd()
  assert.equal(app.phone.position.get(), was)
  assert.equal(app.phone.at.get(), 100)
})

test('a place taken back in the trailers leaves the film at its beginning', async t => {
  G.__asr = 'none'
  const app = await open(film('a'))
  let first = 0
  t.mock.method(FineAligner.prototype, 'locate', async (now: number) => ({ offsetMs: 1_200_000 - (first ||= now), confidence: 0.2, seconds: 120 }))
  t.mock.method(FineAligner.prototype, 'settle', (now: number, heard: number) => ({ offsetMs: heard, sure: 0.3, fit: 0, seconds: 200 }))
  let ran = false
  app.calibrate()
  for (let i = 0; i < 9000 && !(ran && !app.phone.playing.get()); i++) { await pass(100, play); ran ||= app.phone.playing.get() }
  assert.equal(ran, true)
  assert.equal(app.phone.playing.get(), false)
  assert.equal(at(app), 0)
  assert.equal(app.phone.begun.get(), false)
  assert.equal(stored('resume'), null)
})

test('a subtitle that was swapped out can be taken back, exactly as it was', async () => {
  const app = await open(film('lib1'))
  const other = { ...match, page: 'https://www.subtitlecat.com/subs/2/y.html', name: 'Second' }
  ;(app as any).used = match
  app.phone.matches.set([other])
  G.__fetch = site
  await app.swap(other)
  assert.deepEqual(app.phone.matches.get().map(m => m.name), [match.name])
  assert.equal((await saved('lib1')).cues[3]!.zh, '另一份第 3 句')
  G.__fetch = async () => { throw new Error('offline') }
  await app.swap(match)
  assert.equal(app.phone.error.get(), '')
  assert.equal((await saved('lib1')).cues[3]!.zh, '码头上的第 3 号标记')
  assert.deepEqual(app.phone.matches.get().map(m => m.name), ['Second'])
})

// ---------- sleep ----------

test('a phone that sleeps with the screen locked does not fall behind the film', async () => {
  const app = await open(film('a'))
  app.seekTo(600_000)
  app.stopSync()
  await pass(5000)
  // the monotonic clock stood still for 7 s while the wall clock went on
  mock.timers.tick(7000)
  await pass(1000)
  assert.ok(Math.abs(at(app) - 613_000) < 150, `${at(app)}`)
  // clocks that merely run at slightly different speeds cause no steps
  const before = at(app)
  for (let i = 0; i < 600; i++) { clock += 1000; mock.timers.tick(1000 + (i % 50 === 0 ? 1 : 0)) }
  assert.equal(Math.round(at(app) - before), 600_000)
})

const IMDB = 'https://v3.sg.media-imdb.com/'
const lights = { id: 'tt1', l: 'Harbour Lights', y: 2020, qid: 'movie', i: { imageUrl: 'https://m.media-amazon.com/images/M/a._V1_.jpg' } }
const other = { id: 'tt2', l: 'Harbour Nights', y: 2021, qid: 'movie' }
/** Guesses, posters and a subtitle site with several copies. Requests past the first few never answer, so some are always running when the choice is made. */
const internet = (guesses: unknown[], copies = 12) => {
  const asked: string[] = []
  let details = 0
  const fetch = async (url: string) => {
    asked.push(url)
    if (url.startsWith(IMDB)) return { ok: true, status: 200, text: async () => JSON.stringify({ d: guesses }) }
    if (url.includes('/images/')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
    if (url.includes('index.php')) return { ok: true, status: 200, text: async () => copies
      ? `<table><tr><th>Name</th></tr>${Array.from({ length: copies }, (_, i) => `<tr><td><a href="subs/${i + 1}/Harbour.Lights.2020.html">Harbour Lights (2020) ${i}</a> (translated from English)<td>&nbsp;<td>95 KB<td>${90 - i} downloads<td>3 languages</tr>`).join('')}</table>`
      : '<p>No subtitles found.</p>' }
    if (url.endsWith('.html') && ++details > 5) return new Promise(() => {})
    return site(url)
  }
  return { asked, fetch }
}

test('a search still opens the film on a phone that throws while cancelling requests', async t => {
  const abort = AbortController.prototype.abort
  const touchy = t.mock.method(AbortController.prototype, 'abort', function (this: AbortController) { abort.call(this); throw new Error('[BuildContext:requireCurrent]') })
  const app = last = await boot(), net = internet([lights])
  G.__fetch = net.fetch
  app.phone.query.set('Harbour Lightss')
  const searching = app.search()
  await pass(30_000)
  // The test runner cancels things of its own when a test ends
  touchy.mock.restore()
  await searching
  assert.equal(app.phone.error.get(), '')
  assert.equal(app.phone.page.get(), 'play')
  assert.equal(app.phone.title.get(), 'Harbour Lights')
  assert.equal(stored('library')[0].poster, 'posters/tt1.jpg')
})

test('an uncertain name lists films to choose from; a Chinese name works too', async () => {
  G.__image = async () => 'network:1'
  const app = last = await boot(), net = internet([lights, other])
  G.__fetch = net.fetch
  app.phone.query.set('港口')
  await app.search()
  assert.deepEqual(app.phone.films.get().map(f => f.title), ['Harbour Lights', 'Harbour Nights'])
  await settle()
  assert.deepEqual(app.phone.films.get().map(f => f.image), ['network:1', undefined], 'a poster shows only once it has loaded')
  assert.equal(app.phone.page.get(), 'home')
  assert.ok(net.asked.every(url => url.startsWith(IMDB)))
  const choosing = app.choose(app.phone.films.get()[0]!)
  await pass(30_000)
  await choosing
  assert.equal(app.phone.page.get(), 'play')
  assert.deepEqual(app.phone.films.get(), [])
})

test('a film without subtitles is named in the message, and an unknown Chinese name asks for English', async () => {
  const app = last = await boot()
  G.__fetch = internet([lights], 0).fetch
  app.phone.query.set('港口之光')
  await app.search()
  assert.match(app.phone.error.get(), /还没有《Harbour Lights》/)
  G.__fetch = internet([], 0).fetch
  await app.search()
  assert.match(app.phone.error.get(), /没认出「港口之光」/)
})

test('the poster stays when the film is saved again, and a missing one is filled in only for a sure match', async () => {
  const net = internet([lights, other])
  G.__fetch = net.fetch
  const app = last = await boot(film('a'), film('b', { title: 'Harbour', year: undefined }))
  await pass(1000)
  const posters = () => Object.fromEntries(stored('library').map((e: { id: string; poster?: string }) => [e.id, e.poster]))
  assert.deepEqual(posters(), { a: 'posters/tt1.jpg', b: '' })
  await saveTrack(film('a'))
  assert.equal(posters().a, 'posters/tt1.jpg')
  assert.ok(stored('library').every((e: object) => !('image' in e)), 'a loaded picture is only good for this run')
  assert.equal(app.phone.entries.get().find(e => e.id === 'a')!.poster, 'posters/tt1.jpg')
})

test('only functions a tap starts may show a toast', () => {
  // The compiler makes any function that contains Toast.show ask for the current screen on its first line,
  // which throws on the phone once that function runs after an await
  const lines = readFileSync(new URL('../src/app/cinema.ts', import.meta.url), 'utf8').split('\n'), owners = new Set<string>()
  let method = ''
  for (const line of lines) {
    method = /^  (?:private )?(?:async )?(\w+)\(.*\{$/.exec(line)?.[1] ?? method
    if (line.includes('Toast.show(')) owners.add(method)
  }
  assert.deepEqual([...owners].sort(), ['busy', 'importFile', 'keepShift', 'translateTrack'])
})

// ---------- languages ----------

test('another subtitle language is translated into a copy, the first translation stays', async () => {
  const app = await open(film('a'))
  assert.equal(app.phone.another.get(), false)
  app.chooseLanguage({ to: 'ja' })
  assert.equal(app.phone.another.get(), true)
  assert.equal(app.phone.translateTo.get(), '翻译成日文')
  app.update({ keys: { ...app.settings.keys, anthropic: 'fixture' } })
  const systems: string[] = [], reply = translator()
  G.__fetch = async (url: string, init: { body: string }) => { systems.push(JSON.parse(init.body).system); return reply(url, init) }
  const work = app.translateTrack()
  await pass(3000)
  await work
  assert.equal(app.phone.error.get(), '')
  assert.ok(systems.length > 2 && systems.every(system => system.includes('日文')))
  const list = app.phone.entries.get()
  assert.deepEqual(list.map(e => e.to), [undefined, 'ja'])
  assert.equal((await saved('a')).cues[3]!.zh, '码头上的第 3 号标记')
  const copy = await saved(list[1]!.id)
  assert.ok(copy.ownZh && copy.cues.every(c => c.zh && c.en && !c.zh.includes('码头')))
  assert.equal(app.phone.another.get(), false, 'the copy is now on screen')
})

test('the recogniser listens for the language of the film, not the one chosen for the next', async () => {
  const app = await open(film('a', { from: 'fr' }))
  app.calibrate()
  await pass(500)
  assert.equal(G.__asr_options.language, 'fr-FR')
})

test('saved settings with an unknown language fall back to the usual pair', () => {
  const { from, to } = upgrade({ from: 'xx', to: 7 } as never)
  assert.deepEqual([from, to], ['en', 'zh-Hans'])
})
