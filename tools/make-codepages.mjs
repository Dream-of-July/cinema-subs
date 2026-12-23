// 生成 res/codepages/*.bin：node make-codepages.mjs <输出目录>。用 Node 自带 ICU，不联网
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
const dir = process.argv[2]; mkdirSync(dir, {recursive: true})
const range = (a, b) => Array.from({length: b - a + 1}, (_, i) => a + i)
for (const [name, trails] of [['gb18030', [...range(0x40, 0x7e), ...range(0x80, 0xfe)]], ['big5', [...range(0x40, 0x7e), ...range(0xa1, 0xfe)]]]) {
  const d = new TextDecoder(name, {fatal: true}), out = []
  let last = 0
  for (const l of range(0x81, 0xfe)) for (const t of trails) {
    let c = 0
    // 用户自定义区（私有码位）当作未定义，解错编码时更容易露馅
    try { const s = d.decode(Uint8Array.of(l, t)); if (s.length === 1 && !/[\ue000-\uf8ff]/.test(s)) c = s.charCodeAt(0) } catch {}
    const delta = (c - last - 1) & 0xffff; out.push(delta & 255, delta >> 8); last = c
  }
  writeFileSync(join(dir, name + '.bin'), Uint8Array.from(out))
  console.log(name, out.length, '字节')
}
