/** 读字幕文件：判断编码、解码、从 zip 里取出字幕。码表和解压由调用方给。 */
import { AppError } from './types.ts'

export type CodePage = 'gb18030' | 'big5'
/** 返回 res/codepages/<name>.bin 的字节 */
export type LoadCodePage = (name: CodePage) => Promise<Uint8Array>

// ---------- 编码 ----------

const TRAILS = { gb18030: 190, big5: 157 }
const tables = new Map<CodePage, Uint16Array>()

/** 码表按「首字节 0x81–0xFE × 尾字节」排列，存的是与前一格的差，未定义的格是 0。这样整包压缩后每张约 16 KB */
async function table(name: CodePage, load: LoadCodePage): Promise<Uint16Array> {
  const known = tables.get(name)
  if (known) return known
  const bytes = await load(name)
  const chars = new Uint16Array(bytes.length >> 1)
  for (let i = 0, last = 0; i < chars.length; i++) last = chars[i] = last + 1 + (bytes[2 * i] | bytes[2 * i + 1] << 8)
  tables.set(name, chars)
  return chars
}

function decodeDouble(bytes: Uint8Array, name: CodePage, chars: Uint16Array): string {
  const out = new Uint16Array(bytes.length)
  let size = 0
  for (let i = 0; i < bytes.length; i++) {
    const lead = bytes[i], trail = bytes[i + 1] ?? 0
    if (lead < 0x80) { out[size++] = lead; continue }
    if (name === 'gb18030' && trail >= 0x30 && trail <= 0x39 && lead >= 0x81 && (bytes[i + 3] ?? 0) >= 0x30) {
      // 四字节区：增补平面按公式算，其余极少见，显示成 �
      const point = (((lead - 0x81) * 10 + trail - 0x30) * 126 + bytes[i + 2] - 0x81) * 10 + bytes[i + 3] - 0x30 - 189_000
      if (point >= 0 && point < 0x100000) { out[size++] = 0xd800 | point >> 10; out[size++] = 0xdc00 | point & 0x3ff } else out[size++] = 0xfffd
      i += 3
      continue
    }
    const column = trail === 0x7f || trail < 0x40 || trail === 0xff ? -1
      : name === 'gb18030' ? trail - (trail > 0x7f ? 0x41 : 0x40)
      : trail < 0x7f ? trail - 0x40 : trail > 0xa0 ? trail - 0x62 : -1
    const char = lead > 0x80 && lead < 0xff && column >= 0 ? chars[(lead - 0x81) * TRAILS[name] + column] : 0
    out[size++] = char || 0xfffd
    if (char || trail >= 0x80) i++
  }
  return new TextDecoder('utf-16le').decode(out.subarray(0, size))
}

/** 台词里最常见的字和标点，简繁都有。解对了占两成以上，解错了接近零。有标点是因为英文字幕也会存成 GBK，只有引号是双字节 */
const COMMON = new Set('，。？！、‘’“”…—的一是不了我你他她在有这那就来们说要么吧会到好没去人把什都知道这這來們說麼會沒個為嗎')

function commonShare(text: string): number {
  let han = 0, common = 0, broken = 0
  for (const char of text) {
    if (char < '\x80') continue
    if (char === '\ufffd') broken++
    else { han++; if (COMMON.has(char)) common++ }
  }
  return han && broken <= han * 0.05 ? common / han : 0
}

/** 总能返回文字，不抛错：认不出来的按西文处理 */
export async function decodeSubtitle(bytes: Uint8Array, load: LoadCodePage): Promise<string> {
  const as = (label: string) => new TextDecoder(label).decode(bytes)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return as('utf-16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return as('utf-16be')
  // 没有 BOM 的 UTF-16：时间轴全是 ASCII，零字节集中在单数位（LE）或双数位（BE）
  const zeros = [0, 0]
  for (let i = 0; i < bytes.length; i++) if (!bytes[i]) zeros[i & 1]++
  if (zeros[0] + zeros[1] > bytes.length * 0.05) return as(zeros[1] > zeros[0] ? 'utf-16le' : 'utf-16be')
  // 坏了几个字节的 UTF-8 也认
  const utf8 = as('utf-8')
  let good = 0, broken = 0
  for (const char of utf8) if (char === '\ufffd') broken++; else if (char >= '\x80') good++
  if (broken <= good * 0.1) return utf8
  const [best] = (await Promise.all((['gb18030', 'big5'] as const).map(async name => {
    const text = decodeDouble(bytes, name, await table(name, load))
    return { text, share: commonShare(text) }
  }))).sort((a, b) => b.share - a.share)
  return best.share >= 0.05 ? best.text : as('windows-1252')
}

// ---------- 压缩包 ----------

/** 取出 zip 里的字幕文件。自己读目录，不用 archive.unpack：它遇到文件名含反斜杠或冒号会拒绝整包 */
export async function unzipSubtitles(bytes: Uint8Array, inflateRaw: (data: Uint8Array) => Promise<Uint8Array>): Promise<{ name: string; bytes: Uint8Array }[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0) return []
  const files: { name: string; bytes: Uint8Array }[] = []
  let refused = ''
  let at = view.getUint32(end + 16, true)
  for (let left = view.getUint16(end + 10, true); left > 0 && at + 46 <= bytes.length && view.getUint32(at, true) === 0x02014b50; left--) {
    const flags = view.getUint16(at + 8, true), method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true)
    const nameLength = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true)
    // 名字只用来看后缀和判断系统垃圾文件，GBK 文件名乱码不影响
    const name = new TextDecoder('utf-8').decode(bytes.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    if (!/\.(srt|ass|ssa|vtt|txt)$/i.test(name) || /(^|[\\/])(__MACOSX|\.)/.test(name)) continue
    // 99 是 AES 加密；其余是「文件」App 不会用的压缩方式
    if (flags & 1 || method === 99) { refused = '有密码'; continue }
    if (method !== 0 && method !== 8) { refused ||= '打不开'; continue }
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
    const data = bytes.slice(from, from + size)
    files.push({ name, bytes: method ? await inflateRaw(data) : data })
  }
  if (!files.length && refused) throw new AppError('ZIP', `这个压缩包${refused}。先在「文件」里解压，再选里面的字幕。`)
  return files
}
