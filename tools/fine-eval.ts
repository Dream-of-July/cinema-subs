// 用整片真实音轨检验校准的最后一步：台词给的位置有误差，听 1 到 3 分钟后还差多少。
// 用法：node tools/fine-eval.ts 字幕轨.json 16k单声道.wav [影片速度] [每隔几秒一个起点]
import {openSync, readSync, readFileSync} from 'node:fs'
import {FineAligner} from '../src/core/fineAlign.ts'
const [trackFile, wav, rateArg = '1', every = '600'] = process.argv.slice(2)
const track = JSON.parse(readFileSync(trackFile!, 'utf8')), rate = Number(rateArg), fd = openSync(wav!, 'r')
const SR = 16000, N = 1600, errors: number[] = [], unsure: number[] = [], waits: number[] = []
let slow = 0
const buffer = Buffer.alloc(N * 2), pcm = new Int16Array(buffer.buffer, buffer.byteOffset, N)
for (let from = 120; from < track.durationMs / 1000 - 400; from += Number(every)) for (const off of [-500, 300]) {
  const fine = new FineAligner(track)
  let last: ReturnType<FineAligner['settle']> = null, done = 0
  for (let i = 1; i <= 1800 && !done; i++) {
    readSync(fd, buffer, 0, N * 2, Math.round((from + (i - 1) * .1 * rate) * SR) * 2 + 44)
    fine.push(pcm, SR, 1e6 + i * 100 + Math.random() * 40)
    if (i % 100 || i < 600) continue
    const now = 1e6 + i * 100, film = from * 1000 + i * 100 * rate, started = performance.now()
    const got = fine.settle(now, film - now + off); slow = Math.max(slow, performance.now() - started)
    if (got && last && Math.min(got.sure, last.sure) >= .9 && Math.abs(got.offsetMs - last.offsetMs) <= 120) done = i / 10
    if (done) { errors.push(got!.offsetMs + now - film); waits.push(done) } else if (i === 1800 && got) unsure.push(got.offsetMs + now - film)
    last = got
  }
}
const q = (a: number[], p: number) => { const s = a.map(Math.abs).sort((x, y) => x - y); return Math.round(s[Math.floor((s.length - 1) * p)] ?? NaN) }
const show = (a: number[]) => ({次数: a.length, 中位: q(a, .5), 九成: q(a, .9), 最大: q(a, 1)})
console.log(JSON.stringify({rate, 有把握: show(errors), 没把握: show(unsure), 听多久: [q(waits, .5), q(waits, .9)], 单次估计ms: slow.toFixed(1)}))
