// 模拟“整段式识别”：每 10 秒录一段，识别完才给文本。用法：node tools/clip-eval.ts 字幕轨.json 识别.json [段长秒]
import {readFileSync} from 'node:fs'
import {AutoAligner} from '../src/core/align.ts'
const track = JSON.parse(readFileSync(process.argv[2]!, 'utf8'))
const heard = JSON.parse(readFileSync(process.argv[3]!, 'utf8')) as {start: number; end: number; text: string}[]
const clip = Number(process.argv[4] ?? 10), lag = 2
const words = heard.flatMap(h => { const w = h.text.split(/\s+/).filter(Boolean); return w.map((t, i) => ({t, at: h.start + (h.end - h.start) * (i + 1) / w.length})) })
const wait: number[] = [], err: number[] = [], bad: string[] = []; let miss = 0, slow = 0
const aligner = new AutoAligner(track)
for (let from = 0; from < track.durationMs / 1000 - 180; from += 60) {
  aligner.reset(); let hit = false
  for (let s = from; s < from + 180; s += clip + lag) {
    const text = words.filter(w => w.at > s + .3 && w.at <= s + clip).map(w => w.t).join(' ')
    if (!text) continue
    const t = performance.now()
    const r = aligner.feed({id: `${from}:${s}`, text, isFinal: true, at: (s + clip + lag) * 1000 + 5e6, clip: {start: s * 1000 + 5e6, end: (s + clip) * 1000 + 5e6}})
    slow = Math.max(slow, performance.now() - t)
    if (r.status !== 'locked') continue
    const e = r.offsetMs! + 5e6
    if (Math.abs(e) > 1500) bad.push(`${from}s ${(e / 1000).toFixed(1)}`); else err.push(e)
    wait.push(s + clip + lag - from); hit = true; break
  }
  if (!hit) miss++
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * p)]
console.log({段长: clip, 对上: err.length, 偏差超1点5秒: bad, 没对上: miss, 等待秒: [q(wait, .5), q(wait, .9)], 误差ms: [q(err, .05), q(err, .5), q(err, .95)].map(Math.round), 单次ms: slow.toFixed(1)})
