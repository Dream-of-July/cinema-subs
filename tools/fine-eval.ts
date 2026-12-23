// 用整片真实音轨检验波形精校。用法：node tools/fine-eval.ts 字幕轨.json 16k单声道.wav 影片速度 [room]
import {openSync, readSync} from 'node:fs'
import {readFileSync} from 'node:fs'
import {FineAligner} from '../src/core/fineAlign.ts'
const [trackFile, wav, rateArg = '1', cond = 'clean'] = process.argv.slice(2)
const track = JSON.parse(readFileSync(trackFile!, 'utf8')), rate = Number(rateArg), fd = openSync(wav!, 'r')
const SR = 16000, N = 1600, err: number[] = [], gated: number[] = [], conf: number[] = []; const rates: Record<string, number> = {}
let seed = 9; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 1073741824 - 1
const taps = [[1301, .5], [2903, .42], [5107, .33], [8009, .25], [12011, .18]] as const, line = new Float32Array(16384); let pos = 0
let early = 0, nulls = 0, slow = 0
for (const from of [300, 2700, 5100, 7900]) {
  const fine = new FineAligner(track); let guess = from * 1000 + 700
  for (let i = 0; i < 18000; i++) {
    const b = Buffer.alloc(N * 2)
    const at = Math.round((from + i * .1 * rate) * SR) * 2 + 44   // 影片以 rate 倍速播放
    readSync(fd, b, 0, N * 2, at)
    const pcm = new Int16Array(b.buffer, b.byteOffset, N)
    if (cond === 'room') for (let k = 0; k < N; k++) { let v = pcm[k]!; line[pos & 16383] = v; for (const [d, g] of taps) v += g * line[(pos - d) & 16383]!; pos++; pcm[k] = Math.max(-32768, Math.min(32767, v * .3 + rnd() * 120)) }
    const now = 1e6 + (i + 1) * 100
    fine.push(pcm, SR, now + Math.random() * 40)
    if (i % 100 || i < 600) continue
    const film = from * 1000 + (i + 1) * 100 * rate, t = performance.now()
    const r = fine.estimate(now, guess - 1e6 + (i + 1) * 100 * (rate - 1) , 1500); slow = Math.max(slow, performance.now() - t)
    if (!r) { nulls++; continue }
    const e = r.offsetMs + now - film
    if (r.confidence >= .03) { gated.push(e); if (i > 9000) { conf.push(e); rates[r.rate.toFixed(4)] = (rates[r.rate.toFixed(4)] ?? 0) + 1 } } else early++
  }
}
const q = (a: number[], p: number) => { const s = a.map(Math.abs).sort((x, y) => x - y); return Math.round(s[Math.floor((s.length - 1) * p)] ?? NaN) }
console.log(JSON.stringify({rate, cond, 可信次数: gated.length, 不够可信: early, 无法判断: nulls, 全部可信误差: [q(gated, .5), q(gated, .9), q(gated, 1)], 听满15分钟后: [q(conf, .5), q(conf, .9), q(conf, 1)], 平均偏向: Math.round(conf.reduce((a, b) => a + b, 0) / conf.length), rates, 单次估计ms: slow.toFixed(1)}))
