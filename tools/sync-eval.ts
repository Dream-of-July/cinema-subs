// 用真实识别结果检验自动对时。用法：node tools/sync-eval.ts 字幕轨.json 识别.json [丢词比例]
import {readFileSync} from 'node:fs'
import {AutoAligner} from '../src/core/align.ts'
import type {Track} from '../src/core/types.ts'

const track = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Track
const heard = JSON.parse(readFileSync(process.argv[3]!, 'utf8')) as {start: number; end: number; text: string}[]
const drop = Number(process.argv[4] ?? 0)
let seed = 7
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const damage = (t: string) => t.split(/\s+/).map(w => rand() < drop / 2 ? '' : rand() < drop / 2 ? 'mumble' : w).filter(Boolean).join(' ')

let t0 = performance.now()
const aligner = new AutoAligner(track)
const build = performance.now() - t0
const refined: number[] = [], refinedWrong: string[] = [], feeds: number[] = [], waits: number[] = [], errors: number[] = [], wrong: string[] = [], missed: number[] = []
const SPAN = 180
for (let from = 0; from < track.durationMs / 1000 - SPAN; from += 60) {
  aligner.reset()
  const shift = 5_000_000 + from * 1000  // 单调时钟与影片时间的差，任取
  let done = false, since = 0, last: number | null = null
  for (const h of heard) {
    if (h.start < from || h.end > from + SPAN) continue
    const at = h.end * 1000 + shift
    t0 = performance.now()
    const r = aligner.feed({id: `${from}:${h.start}`, text: drop ? damage(h.text) : h.text, isFinal: true, at})
    feeds.push(performance.now() - t0)
    if (r.status !== 'locked') continue
    const err = r.offsetMs! + shift
    if (done) {
      last = err
      if (r.samples! >= 6 || h.end - since > 90) break
      continue
    }
    since = h.end
    last = err
    waits.push(h.end - from)
    if (Math.abs(err) > 3000) wrong.push(`${from}s 误差 ${(err / 1000).toFixed(1)}s`)
    else errors.push(err)
    done = true
  }
  if (last !== null) (Math.abs(last) > 3000 ? refinedWrong.push(`${from}s 误差 ${(last / 1000).toFixed(1)}s`) : refined.push(last))
  if (!done) missed.push(from)
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * p)] ?? NaN
console.log({丢词: drop, 建索引ms: Math.round(build), 单次匹配ms最大: Math.round(Math.max(...feeds)), 起点数: waits.length + missed.length, 对上: errors.length, 对错: wrong, 三分钟没对上: missed.length,
  没对上的起点: missed.join(','), 等待秒: {中位: q(waits, .5).toFixed(0), p90: q(waits, .9).toFixed(0)}, 误差ms: {p5: Math.round(q(errors, .05)), 中位: Math.round(q(errors, .5)), p95: Math.round(q(errors, .95))},
  多听几句后: {对错: refinedWrong, p5: Math.round(q(refined, .05)), 中位: Math.round(q(refined, .5)), p95: Math.round(q(refined, .95))}})
