// 生成 res/icons。图标在 24 格里用 2 点圆头线条画，和文字一样重；[路径] 描线，{fill} 填实。
// 跑法：node tools/make-icons.mjs
import {deflateSync, crc32} from 'node:zlib'
import {mkdirSync, rmSync, writeFileSync} from 'node:fs'

const COLORS = {w: 0xffffff, k: 0x000000, s: 0x98989f, g: 0x30d158, o: 0xff9f0a, r: 0xff453a}
const circle = (x, y, r) => `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}`
const round = (x, y, w, h, r) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}`
const wave = ['M3 10.5V13.5', 'M7.5 7V17', 'M12 3.5V20.5', 'M16.5 7V17', 'M21 10.5V13.5']
const glasses = [circle(6.3, 14, 3.6), circle(17.7, 14, 3.6), 'M9.9 13.2C11 12 13 12 14.1 13.2', 'M2.7 13.5L4.6 7', 'M21.3 13.5L19.4 7']
const ICONS = {
  search: [circle(10.5, 10.5, 6.5), 'M15.4 15.4L20.5 20.5'],
  plus: ['M12 4.5V19.5', 'M4.5 12H19.5'],
  close: ['M6 6L18 18', 'M18 6L6 18'],
  more: [{fill: circle(5, 12, 1.1)}, {fill: circle(12, 12, 1.1)}, {fill: circle(19, 12, 1.1)}],
  forward: ['M9 5L16 12L9 19'],
  back: ['M15 5L8 12L15 19'],
  up: ['M5 15L12 8L19 15'],
  down: ['M5 9L12 16L19 9'],
  play: [{fill: 'M8 5L19 12L8 19Z'}],
  restart: ['M6 5.5V18.5', {fill: 'M9.5 12L19 5.5V18.5Z'}],
  pause: ['M8.5 6V18', 'M15.5 6V18'],
  stop: [{fill: round(7, 7, 10, 10, 1)}],
  wave,
  moon: ['M19.8 14.6A8.3 8.3 0 1 1 9.4 4.2A6.6 6.6 0 0 0 19.8 14.6Z'],
  // 对白气泡：听到哪句，点哪句
  line: ['M6 4H18A3 3 0 0 1 21 7V13.5A3 3 0 0 1 18 16.5H11.5L7 20.5V16.5H6A3 3 0 0 1 3 13.5V7A3 3 0 0 1 6 4Z', 'M7.5 8.4H16.5', 'M7.5 12.1H13'],
  check: [circle(12, 12, 9), 'M8 12.4L10.9 15.2L16.2 9.2'],
  tick: ['M5 12.5L10 17.5L19.5 7'],
  warn: [circle(12, 12, 9), 'M12 7.4V12.8', {fill: circle(12, 16.4, .5)}],
  trash: ['M4 6.5H20', 'M9 6.5V4H15V6.5', 'M6.2 6.5L7 18.4A1.8 1.8 0 0 0 8.8 20H15.2A1.8 1.8 0 0 0 17 18.4L17.8 6.5', 'M10 10.5V16', 'M14 10.5V16'],
  // 两根推子：识别与翻译的设置
  tune: ['M3 8H11', 'M17 8H21', circle(14, 8, 2.6), 'M3 16H7', 'M13 16H21', circle(10, 16, 2.6)],
  // 大小两个 A
  type: ['M2.5 18L6 9L9.5 18', 'M3.7 15H8.3', 'M11 18L16.2 5L21.4 18', 'M12.7 14H19.7'],
  small: ['M7 18L12 6.5L17 18', 'M8.8 14.2H15.2'],
  film: [round(3, 5, 18, 14, 2), 'M8 5V19', 'M16 5V19', 'M3 9.7H8', 'M3 14.3H8', 'M16 9.7H21', 'M16 14.3H21'],
  // 语言
  globe: [circle(12, 12, 9), 'M3 12H21', 'M12 3C8 7.5 8 16.5 12 21', 'M12 3C16 7.5 16 16.5 12 21'],
  house: ['M3.5 11.5L12 4L20.5 11.5', 'M6 9.7V20H18V9.7', 'M10 20V14.5H14V20'],
  clock: [circle(12, 12, 9), 'M12 7V12L15.5 14'],
  // 「文」和 A
  translate: ['M2.5 6H12', 'M7.2 3.5V6', 'M10 6C9.3 9.6 6.5 12.6 2.8 14', 'M4.6 8.6C6 11.2 8 12.9 10.6 13.8', 'M12 20.5L16.7 9.5L21.4 20.5', 'M13.6 16.8H19.8'],
  glasses,
  noglasses: [...glasses, 'M3.5 3.5L20.5 20.5'],
  nowave: [...wave, 'M4 4L20 20'],
  phone: [round(6.5, 2.5, 11, 19, 2.6), 'M10.8 18.3H13.2'],
  key: [circle(8, 15.5, 4.3), 'M11.2 12.4L19.5 4', 'M16.4 7.2L19.4 10.2'],
  swap: ['M4 8.5H19', 'M15.5 5L19 8.5L15.5 12', 'M20 15.5H5', 'M8.5 12L5 15.5L8.5 19'],
  here: [circle(12, 12, 6.5), {fill: circle(12, 12, 1.4)}, 'M12 2.5V5.5', 'M12 18.5V21.5', 'M2.5 12H5.5', 'M18.5 12H21.5'],
  lock: [round(5, 10.5, 14, 10, 2.4), 'M8 10.5V7.5A4 4 0 0 1 16 7.5V10.5'],
  rows1: ['M4.5 12H19.5'],
  rows2: ['M4.5 9H19.5', 'M7 15H17'],
  rows3: ['M4.5 6.5H19.5', 'M4.5 12H19.5', 'M7 17.5H17'],
  // 字幕在画面里的高低
  low: [round(3, 4.5, 18, 15, 2.4), 'M7.5 15.8H16.5'],
  high: [round(3, 4.5, 18, 15, 2.4), 'M7.5 8.4H16.5'],
  back10: ['M8.6 3.2L5.2 6L8.6 8.8', 'M5.6 6H13A7.2 7.2 0 1 1 5.8 13.2', 'M9.6 11.3L11 10.4V16', round(13, 10.4, 3, 5.6, 1.5)],
  ahead10: ['M15.4 3.2L18.8 6L15.4 8.8', 'M18.4 6H11A7.2 7.2 0 1 0 18.2 13.2', 'M8 11.3L9.4 10.4V16', round(11.4, 10.4, 3, 5.6, 1.5)],
}
/** 哪些图标要哪几种颜色、多大（点） */
const USE = {
  w: 'plus more play restart pause moon line trash tune type translate key swap clock lock up down back10 ahead10 globe',
  k: 'play moon translate',
  s: 'search forward clock small type low high glasses noglasses key close line translate wave',
  g: 'wave check tick', o: 'warn translate nowave', r: 'trash',
}
const BIG = {k: 'wave play pause', g: 'wave', s: 'film', w: 'wave'}

/** 只认这里用到的绝对命令：M L H V C A Z */
function flatten(d) {
  const lines = []; let at = [0, 0], pts = null
  const to = p => { pts.push(p); at = p }
  for (const [, op, rest] of d.matchAll(/([MLHVCAZ])([^MLHVCAZ]*)/g)) {
    const n = (rest.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    if (op === 'M') { pts = [n.slice(0, 2)]; lines.push(pts); at = pts[0] }
    else if (op === 'L') to(n)
    else if (op === 'H') to([n[0], at[1]])
    else if (op === 'V') to([at[0], n[0]])
    else if (op === 'Z') to(pts[0])
    else if (op === 'C') { const [a, b, c, e] = [at, n.slice(0, 2), n.slice(2, 4), n.slice(4)]; for (let i = 1; i <= 24; i++) { const t = i / 24, u = 1 - t; to([0, 1].map(k => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * e[k])) } }
    else {
      const [r, , , large, sweep, x, y] = n, [x0, y0] = at, dx = x - x0, dy = y - y0, q = Math.hypot(dx, dy), rr = Math.max(r, q / 2)
      const h = Math.sqrt(Math.max(0, rr * rr - q * q / 4)) * (large === sweep ? -1 : 1)
      const cx = (x0 + x) / 2 - h * dy / q, cy = (y0 + y) / 2 + h * dx / q
      let a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y - cy, x - cx)
      if (sweep && a1 <= a0) a1 += 2 * Math.PI; if (!sweep && a1 >= a0) a1 -= 2 * Math.PI
      for (let i = 1; i <= 48; i++) to([cx + rr * Math.cos(a0 + (a1 - a0) * i / 48), cy + rr * Math.sin(a0 + (a1 - a0) * i / 48)])
    }
  }
  return lines
}
function near(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}
function draw(parts, size, cut) {
  const k = size / 24, alpha = new Uint8Array(size * size)
  const shapes = parts.map(p => ({fill: typeof p !== 'string', lines: flatten(typeof p === 'string' ? p : p.fill)}))
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const px = (x + .5) / k, py = (y + .5) / k; let best = 0
    shapes.forEach(({fill, lines}, i) => {
      let d = Infinity, inside = false
      for (const l of lines) for (let j = 1; j < l.length; j++) {
        const [a, b] = [l[j - 1], l[j]]; d = Math.min(d, near(px, py, a, b))
        if (fill && a[1] > py !== b[1] > py && px < (b[0] - a[0]) * (py - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside
      }
      // 斜杠两边留一道空，划掉的东西才看得清
      if (cut && i === shapes.length - 1) best = Math.min(best, Math.max(0, Math.min(1, (d - 2.2) * k + .5)))
      best = Math.max(best, inside ? 1 : Math.max(0, Math.min(1, ((fill ? .9 : 1) - d) * k + .5)))
    })
    alpha[y * size + x] = Math.round(best * 255)
  }
  return alpha
}
function png(alpha, size, color) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const o = y * (size * 4 + 1) + 1 + x * 4; raw.writeUInt32BE((color << 8 | alpha[y * size + x]) >>> 0, o) }
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(b.length + 8); out.writeUInt32BE(data.length); b.copy(out, 4); out.writeUInt32BE(crc32(b), b.length + 4); return out }
  const head = Buffer.alloc(13); head.writeUInt32BE(size); head.writeUInt32BE(size, 4); head.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, {level: 9})), chunk('IEND', Buffer.alloc(0))])
}

const out = new URL('../res/icons/', import.meta.url)
rmSync(out, {recursive: true, force: true}); mkdirSync(out, {recursive: true})
let bytes = 0, count = 0
for (const [set, size, tail] of [[USE, 72, ''], [BIG, 132, '-big']]) for (const color in set) for (const name of set[color].split(' ')) {
  const data = png(draw(ICONS[name], size, name.startsWith('no')), size, COLORS[color])
  writeFileSync(new URL(`${name}-${color}${tail}.png`, out), data); bytes += data.length; count++
}
console.log(`${count} 个图标，${bytes} 字节`)
