// 用真实控制层代码和真实音轨模拟放映。只代表电脑上的算法表现，不代表真机。
// 用法：TRACK=字幕.json node tools/sim/cinema-run.mjs 识别.json 16k单声道.wav [影片速度=1] [开始秒=0] [放多少秒=3000] [动作=none|pause|jump]
import {build} from 'esbuild'
import {existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync} from 'node:fs'
import {mock} from 'node:test'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const [heardFile, wav, rate = '1', from = '0', length = '3000', action = 'none'] = process.argv.slice(2)
const words = JSON.parse(readFileSync(heardFile, 'utf8')).flatMap(h => { const w = h.text.split(/\s+/).filter(Boolean); return w.map((x, i) => ({x, at: (h.start + (h.end - h.start) * (i + 1) / w.length) * 1000})) })
const fd = openSync(wav, 'r'), dir = mkdtempSync(join(tmpdir(), 'cinema-sim-')), out = join(dir, 'app.mjs')
const stub = {name: 'stub', setup(b) { if (!existsSync('src/core/subtitleCat.ts')) { b.onResolve({filter: /subtitleCat/}, () => ({path: 'cat', namespace: 'stub'})); b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({contents: 'export const autoPick=0,fetchPair=0'})) } }}
await build({entryPoints: ['src/app/cinema.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: {rapp: './tools/sim/rapp-shim.ts'}, logLevel: 'error', plugins: [stub]})
let t = 1_000_000
// MICS=glasses：和真机一样只有眼镜麦克风；DEAD=某通道只给静音；LOSS=每个 100ms 包的丢失概率
if (process.env.MICS) globalThis.__mics = [{kind: 'glasses', sourceId: 'g', channelId: 'microphone.24h', label: '全天智记'}, {kind: 'glasses', sourceId: 'g', channelId: 'microphone.4mic', label: '四麦全向'}]
globalThis.__deadMic = process.env.DEAD; globalThis.__loss = Number(process.env.LOSS ?? 0)
globalThis.__mic = process.env.MIC // denied、busy（前两次占用）、dead（开了但没声音）
globalThis.__stream = Number(process.env.STREAM ?? 0)
globalThis.__asr = process.env.ASR // broken：一开就报错；none：没有配置
globalThis.__now = () => t
// 仓库里不带任何影片，要用哪份字幕由 TRACK 指定（tools/prepare.mjs 生成的格式）
const film = JSON.parse(readFileSync(process.env.TRACK, 'utf8'))
const index = {tracks: [{id: film.id, title: film.title, durationMs: film.durationMs, file: 'tracks/film.json', cues: film.cues.length, hasZh: true, hasEn: true}]}
globalThis.__read = async p => new TextEncoder().encode(JSON.stringify(p.endsWith('index.json') ? index : film))
mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000})
const {CinemaApp} = await import(out)
rmSync(dir, {recursive: true})
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
const app = new CinemaApp()
await app.init()
const opening = app.open(app.phone.entries.get()[0])
for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r))
await opening
const speed = Number(rate), track = app.track
if (action === 'cut-jumpy') track.jumpy = true
let recovered = null
let filmAt = Number(from) * 1000, moving = true
const log = []  // 每 100ms 的影片位置，用来还原某段录音里的台词
globalThis.__words = (a, b) => { const i = log.findIndex(p => p[0] >= a + 300), j = log.findLastIndex(p => p[0] <= b); return i < 0 || j <= i ? '' : words.filter(w => w.at > log[i][1] && w.at <= log[j][1]).map(w => w.x).join(' ') }
// HINT=秒：先手动填一个差这么多秒的时间
if (process.env.HINT) { app.phone.jump.set(new Date(filmAt + Number(process.env.HINT) * 1000).toISOString().slice(11, 19)); app.jump() } else app.syncByEar()
await flush()
if (process.env.TRACE) {
  const refine = app.refine.bind(app)
  app.refine = () => { const f = app.fine, e = f?.estimate.bind(f); if (f) f.estimate = (...a) => { const r = e(...a); if (r) console.log(Math.round(filmAt / 1000), '误差', Math.round(r.offsetMs + t - filmAt), '把握', r.confidence.toFixed(3), '听了', Math.round(r.seconds), '速率', r.rate.toFixed(4), '当前', Math.round(app.clock.position() - filmAt)); return r }; refine(); if (f) delete f.estimate }
}
let first = null, steps = 0, right = 0, due = 0, changed = 0, last = null
const errs = [], late = [], jumps = [], N = 1600, silent = new Uint8Array(N * 2)
const total = Number(length) * 10, mid = Math.floor(total / 2)
while (steps < total && filmAt < track.durationMs - 5000) {
  // NUDGE=秒：第 20 秒时手动调错这么多，看核对能不能改回来
  if (process.env.NUDGE && steps === 200) app.nudge(Number(process.env.NUDGE) * 1000)
  // TAP=秒：这时起听到下一句就点，比开口晚 0.1–0.6 秒；FIND=1 时先打三个词搜出来，再点一句
  if (process.env.TAP && steps === Number(process.env.TAP) * 10) {
    const line = track.cues.find(c => (c.en ?? '').split(/\s+/).length > 3 && c.start > filmAt)
    globalThis.__tap = {line, at: process.env.FIND ? line.end + 1500 : line.start + 100 + 500 * ((from % 97) / 97), typed: !process.env.FIND}
  }
  const tap = globalThis.__tap
  if (tap && filmAt >= tap.at) {
    if (!tap.typed) {
      app.openFind(); app.phone.find.set(tap.line.en.split(/\s+/)[0])
      tap.typed = true; tap.at += 6000; tap.search = true
    } else if (tap.search) {
      app.phone.find.set(tap.line.en.split(/\s+/).slice(0, 3).join(' '))
      const hits = app.phone.choices.get(); globalThis.__rank = hits.findIndex(h => h.start === tap.line.start) + 1
      app.pickLine(hits[globalThis.__rank - 1] ?? hits[0])
      globalThis.__afterSearch = Math.round(app.clock.position() - filmAt)
      const next = app.phone.choices.get().find(c => c.start > filmAt + 1000)
      globalThis.__tap = {line: next, at: next.start + 300, typed: true}
    } else { if (app.phone.page.get() !== 'find') app.openFind(); app.pickLine({...tap.line, index: 0}); globalThis.__tapErr = Math.round(app.clock.position() - filmAt); globalThis.__tap = null }
  }
  // 连点三下，前一次录音还没开好
  if (action === 'taps' && steps >= mid && steps < mid + 3) app.nudge(10_000 * (steps === mid + 1 ? -1 : .5))
  if (action === 'pause' && steps === mid) { moving = false; app.toggle() }
  if (action === 'pause' && steps === mid + 1200) { moving = true; app.toggle(); changed = t }
  // 影片往后跳 10 分钟，用户手动填了一个差 2 秒的时间
  if (action === 'jump' && steps === mid) { filmAt += 600_000; app.phone.jump.set(new Date(filmAt + 2000).toISOString().slice(11, 19)); app.jump(); changed = t }
  // 影片突然多出或少了一段，应用并不知情
  if (action.startsWith('cut') && steps === mid) { filmAt += 30_000; changed = t }
  if (globalThis.__listening()) {
    let bytes = silent
    if (moving) { bytes = Buffer.alloc(N * 2); readSync(fd, bytes, 0, N * 2, Math.round(filmAt * 16) * 2 + 44) }
    t += 100; if (moving) filmAt += 100 * speed
    globalThis.__pcm(new Uint8Array(bytes))
  } else { t += 100; if (moving) filmAt += 100 * speed }
  log.push([t, filmAt]); if (log.length > 400) log.shift()
  mock.timers.tick(100); steps++
  await flush()
  if (steps % 100 === 0) for (let i = 0; app.seeking && i < 5000; i++) { mock.timers.tick(0); await flush() }
  if (steps % 5 || !app.phone.playing.get() || !moving) continue
  first ??= steps / 10
  const err = app.clock.position() - filmAt
  errs.push(err)
  if (action.startsWith('cut') && changed && recovered === null && Math.abs(err) < 1000) recovered = (t - changed) / 1000
  if (steps / 10 > first + 300 && t - changed > 300_000) late.push(err)
  if (last !== null && Math.abs(err - last) > 1000) jumps.push(`${Math.round(filmAt / 1000)}s: ${(last / 1000).toFixed(1)} → ${(err / 1000).toFixed(1)}`)
  last = err
  const cue = track.cues.find(c => c.zh && c.start <= filmAt && filmAt < c.end)
  if (cue) { due++; if (app.cursor.at(app.clock.position()) === cue) right++ }
}
const q = (a, p) => !a.length ? null : Math.round([...a].map(Math.abs).sort((x, y) => x - y)[Math.floor((a.length - 1) * p)])
console.log(JSON.stringify({识别: process.env.ASR ?? '正常', 速度: speed, 从: Number(from), 动作: action, 首次对上秒: first, '全程误差ms(中位/九成/最大)': [.5, .9, 1].map(p => q(errs, p)), '稳定后误差ms': [.5, .9, 1].map(p => q(late, p)), 大跳动: jumps, 突变后几秒找回: recovered, 字幕正确: (right / due * 100).toFixed(1) + '%', 麦克风冲突: globalThis.__conflicts ?? 0, 状态: app.phone.sync.get(), 报错: app.phone.error.get(), 录音报错: app.phone.micError.get(), 用的麦克风: globalThis.__used, 点完误差: globalThis.__tapErr, 搜索排第几: globalThis.__rank, 搜索后误差: globalThis.__afterSearch}))
process.exit(0)
