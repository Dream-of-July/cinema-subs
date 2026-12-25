import {compress, files, resources, storage} from 'rapp'
import {decodeSubtitleBytes, estimateShift, isChinese, mergeBilingual, parseSubtitles, shiftCues, splitLanguages, toTrack, withoutMusicMarks, type Subtitle} from '../core/subtitle.ts'
import {decodeSubtitle, unzipSubtitles, type CodePage} from '../core/subtitleFile.ts'
import type {Film} from '../core/filmInfo.ts'
import {mergeVersions} from '../core/consensus.ts'
import {detectLanguage} from '../core/detectLanguage.ts'
import {called, sameSpeech, SHOWN, SPOKEN, type Lang} from '../core/language.ts'
import {AppError, type Track, type TrackIndex} from '../core/types.ts'

/** partial：翻译到一半，还能接着译；ownZh 同 Track；poster 是存在手机里的海报，空串是找过没有；image 是这次运行里载好的图，不存 */
export type Entry = TrackIndex['tracks'][number] & {builtIn: boolean; partial?: true; ownZh?: true; poster?: string; image?: string}
const KEY = 'library'
const CHUNK = 96 * 1024

async function readAll(path: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of files.createReadStream(path) as AsyncIterable<Uint8Array>) {
    const copy = Uint8Array.from(chunk)
    parts.push(copy)
    size += copy.length
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const part of parts) { all.set(part, at); at += part.length }
  return all
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(decodeSubtitleBytes(await readAll(path))) as T
}

/** 索引坏了一条就丢一条，不连累整个片单 */
function usable(list: unknown): Entry[] {
  if (!Array.isArray(list)) return []
  return (list as (Partial<Entry> | null)[]).filter((e): e is Entry =>
    !!e && [e.id, e.title, e.file].every(v => typeof v === 'string' && v) && Number.isFinite(e.durationMs))
}

async function ownEntries(): Promise<Entry[]> {
  return usable(await storage.get(KEY)).map(({image: _, ...e}) => ({...e, builtIn: false}))
}

let writing: Promise<unknown> = Promise.resolve()
/** 后台翻译存盘时用户可能正在导入或删除，排队改，免得互相盖掉 */
function changeOwn(change: (own: Entry[]) => Entry[]): Promise<void> {
  const next = writing.then(async () => storage.set(KEY, change(await ownEntries())))
  writing = next.catch(() => undefined)
  return next
}

async function builtInEntries(): Promise<Entry[]> {
  try {
    const index = await readJson<Partial<TrackIndex> | null>(await resources.resolvePath('@tracks/index.json'))
    return usable(index?.tracks).map(e => ({...e, builtIn: true}))
  } catch { return [] }
}

export async function listEntries(): Promise<Entry[]> {
  const own = await ownEntries(), built = await builtInEntries()
  return [...built, ...own.filter(o => !built.some(t => t.id === o.id))]
}

export async function loadTrack(entry: Entry): Promise<Track> {
  const track = await readJson<Track>(entry.builtIn ? await resources.resolvePath('@' + entry.file) : entry.file)
  // 以前存下的也清掉配乐标记。译到一半的先不动，它按行号记着译到哪
  return track.translated ? track : {...track, cues: withoutMusicMarks(track.cues)}
}

export async function saveTrack(track: Track, poster?: string): Promise<Entry> {
  const file = `tracks/${track.id}.json`
  await files.promises.mkdir('tracks', {recursive: true})
  // 单次写入上限 128 KiB，按字节分块；先写临时文件，写完再替换
  const bytes = new TextEncoder().encode(JSON.stringify(track))
  await files.promises.writeFile(file + '.part', new Uint8Array(0))
  for (let at = 0; at < bytes.length; at += CHUNK) await files.promises.appendFile(file + '.part', bytes.slice(at, at + CHUNK))
  await files.promises.rename(file + '.part', file)
  const entry: Entry = {
    id: track.id, title: track.title, ...(track.year ? {year: track.year} : {}), durationMs: track.durationMs, file, cues: track.cues.length,
    hasZh: track.cues.some(c => c.zh), hasEn: track.cues.some(c => c.en), ...(track.zhMachine ? {zhMachine: true} : {}),
    ...(track.translated ? {partial: true as const} : {}), ...(track.ownZh ? {ownZh: true as const} : {}),
    ...(track.from ? {from: track.from} : {}), ...(track.to ? {to: track.to} : {}), builtIn: false,
  }
  await changeOwn(own => {
    // 译完、换字幕都会重存一遍，海报留着
    const kept = poster ?? own.find(o => o.id === entry.id)?.poster
    if (kept !== undefined) entry.poster = kept
    return [...own.filter(o => o.id !== entry.id), entry]
  })
  return entry
}

/** 海报存在手机里，影院没信号也看得到。拿不到不算错，返回空串 */
export async function savePoster(film: Film, get: (url: string) => Promise<ArrayBuffer>): Promise<string> {
  if (!film.poster) return ''
  try {
    const bytes = new Uint8Array(await get(film.poster))
    if (!bytes.length || bytes.length > CHUNK) return ''
    await files.promises.mkdir('posters', {recursive: true})
    await files.promises.writeFile(`posters/${film.id}.jpg`, bytes)
    return `posters/${film.id}.jpg`
  } catch { return '' }
}

export const setPoster = (id: string, poster: string): Promise<void> => changeOwn(own => own.map(o => o.id === id ? {...o, poster} : o))

/** 先从片单里去掉再删文件：中途断掉只会剩个没人用的文件，不会留下打不开的条目。内置影片删不掉。 */
export async function removeTrack(entry: Entry): Promise<void> {
  if (entry.builtIn) return
  await changeOwn(own => own.filter(o => o.id !== entry.id))
  await files.promises.rm(entry.file, {force: true})
}

/** note：导入时顺手处理了什么；warning：结果可能不对，要用户留意。没有就是空串 */
export interface Imported {track: Track; note: string; warning: string}
export interface Languages {from: Lang; to: Lang}
/** 和旧版一样的不写，存下的文件不变 */
export const spokenAndShown = ({from, to}: Languages): {from?: Lang; to?: Lang} => ({...(from === SPOKEN ? {} : {from}), ...(to === SHOWN ? {} : {to})})
type Part = ReturnType<typeof splitLanguages>

const loadCodePage = async (name: CodePage) => readAll(await resources.resolvePath(`@codepages/${name}.bin`))
const inflateRaw = async (data: Uint8Array): Promise<Uint8Array> => compress.decode(data, {format: 'raw', maxOutputBytes: 16 * 1024 * 1024})

/** 原生错误码有时在 error.code，有时在 error.data 的 JSON 里 */
export function nativeCode(error: unknown): string {
  const {code, data} = (error ?? {}) as {code?: unknown; data?: unknown}
  try {
    const inner = (typeof data === 'string' ? JSON.parse(data) : data) as {code?: unknown} | null | undefined
    if (typeof inner?.code === 'string') return inner.code
  } catch { /* data 不是 JSON */ }
  return typeof code === 'string' ? code : ''
}

const TOO_BIG = '文件超过 128 KB。在「文件」里长按它，点「压缩」再选；已经是压缩包的，先解压，只压缩要用的那一份。'
const PICKER: Record<string, string> = {
  RESOURCE_LIMIT: TOO_BIG,
  UNSUPPORTED: '这个版本的 RayNeo AI 不能选文件，请先更新。也可以直接搜片名。',
  METHOD_NOT_FOUND: '这个版本的 RayNeo AI 不能选文件，请先更新。也可以直接搜片名。',
}

/** 同类的选了几份：时间接得上就是拆开的上下集，接起来；接不上就是重复，整份留条数最多的一份。双语的两种语言都要接得上，拆开挑会把两个版本拼在一起 */
function join(parts: Part[], ...sides: ('zh' | 'en')[]): {zh: Subtitle[]; en: Subtitle[]; extra: boolean} {
  const inOrder = [...parts].sort((a, b) => a[sides[0]!][0]!.start - b[sides[0]!][0]!.start)
  if (inOrder.every((p, i) => !i || sides.every(s => p[s][0]!.start > inOrder[i - 1]![s].at(-1)!.start))) {
    return {zh: inOrder.flatMap(p => p.zh), en: inOrder.flatMap(p => p.en), extra: false}
  }
  const size = (p: Part) => p.zh.length + p.en.length
  return {...parts.reduce((a, b) => size(b) > size(a) ? b : a), extra: true}
}

const breathe = () => new Promise<void>(resolve => { setTimeout(resolve, 0) })
/** 同一部片选了几份原文，就互相比对，把各自听错的词改回来。比不出来返回 null */
async function compare(base: Subtitle[], others: Subtitle[][]): Promise<{en: Subtitle[]; note: string} | null> {
  const work = mergeVersions({cues: base}, others.map(cues => ({cues})))
  let step = work.next()
  while (!step.done) { await breathe(); step = work.next() }
  const {cues, independent, changed, added} = step.value
  return independent > 1 ? {en: cues, note: `比对了 ${independent} 份字幕${changed + added ? `，改正 ${changed + added} 处` : ''}`} : null
}

async function buildTrack(title: string, parts: Part[], skipped: string[], languages: Languages): Promise<Imported> {
  const {from, to} = languages, spoken = called(from), shown = called(to)
  let warning = ''
  const notes = skipped.length ? [`「${skipped[0]}」${skipped.length > 1 ? `等 ${skipped.length} 个文件` : ''}里没有读到字幕，已跳过`] : []
  const finish = (zh: Subtitle[], en: Subtitle[]) => ({track: toTrack({id: `own${Date.now()}`, title, ...spokenAndShown(languages)}, mergeBilingual(zh, en)), note: notes.join('。'), warning})
  const of = (language: Part['language']) => parts.filter(p => p.language === language)
  // 双语文件自己就配好了对，不用另一份
  const both = join(of('both'), 'zh', 'en')
  const repeated = (kind: string) => notes.push(`选了几份${kind}，用了最完整的一份`)
  if (both.zh.length) {
    if (both.extra) repeated('双语')
    return finish(both.zh, both.en)
  }
  const {zh: found, extra: moreZh} = join(of('zh'), 'zh'), {en: fullest, extra: moreEn} = join(of('en'), 'en')
  const compared = moreEn ? await compare(fullest, of('en').map(p => p.en).filter(en => en !== fullest)) : null
  const en = compared?.en ?? fullest
  if (compared) notes.push(compared.note)
  if (moreZh || moreEn && !compared) repeated(moreZh ? shown : spoken)
  // 影片说的就是想看的语言，原话直接当字幕
  const zh = sameSpeech(from, to) && !found.length ? en.map(({start, end, text}) => ({start, end, text})) : found
  if (!zh.length || !en.length) return finish(zh, en)
  // 对时靠听原话，所以挪译文去就原话
  const {shiftMs, matched} = estimateShift(zh, en)
  if (!matched) warning = `两份字幕可能不是同一个版本，${shown}可能对不准`
  else if (shiftMs) notes.push(`${shown}比${spoken}${shiftMs > 0 ? '早' : '晚'} ${(Math.abs(shiftMs) / 1000).toFixed(1)} 秒，已自动调齐`)
  return finish(matched && shiftMs ? shiftCues(zh, shiftMs) : zh, en)
}

/** iPhone 交过来的文件名里，中文都变成了下划线；压缩包里面的名字是完好的。哪个有中文就用哪个 */
function titleFrom(names: string[]): string {
  const titles = names.map(name => name.replace(/^.*[\\/]/, '').replace(/\.(srt|vtt|ass|ssa|txt|zip)$/i, '')
    .replace(/[._ -](zh|en|chs|cht|eng|chi|ja|jpn|ko|kor|es|spa|fr|fre|fra|de|ger|deu|it|ita|pt|por)([-_](hans|hant|cn|tw|hk|zh|en|us|gb|br|419))?$/i, '').replace(/[_\s]+/g, ' ').trim())
    .filter(title => /[\p{L}\d]/u.test(title) && !title.includes('\ufffd'))
  return titles.find(isChinese) ?? titles[0] ?? '导入的字幕'
}

/** 可以一次选好几个：中英两份、压缩包、拆开的上下集。返回 null 表示用户取消。 */
export async function importFromPhone(wanted: Languages = {from: SPOKEN, to: SHOWN}): Promise<Imported | null> {
  let picked: Awaited<ReturnType<typeof files.importFiles>>
  // 不写 accept：.ass、.txt、大写后缀和没后缀的都能选，内容自己认
  try { picked = await files.importFiles({multiple: true, maxFiles: 8}) } catch (e) {
    const code = nativeCode(e)
    if (code === 'CANCELLED') return null
    throw new AppError(code === 'RESOURCE_LIMIT' ? 'TOO_BIG' : 'PICK_FAILED', PICKER[code] ?? `没能读到这个文件${code ? `（${code}）` : ''}。如果它在 iCloud 里，先在「文件」里点开下载，再选一次。`)
  }
  if (!picked.length) return null
  const found: {name: string; bytes: Uint8Array}[] = []
  const read: {name: string; cues: Subtitle[]}[] = [], skipped: string[] = []
  let archive = false, refused: AppError | undefined
  for (const p of picked) {
    const bytes = await readAll(p.path)
    // 字幕另存在 tracks/，导入的原件不留
    await files.promises.rm(p.path, {force: true}).catch(() => undefined)
    const magic = String.fromCharCode(...bytes.subarray(0, 4))
    if (magic === 'PK\x03\x04') {
      try { found.push(...await unzipSubtitles(bytes, inflateRaw)) } catch (e) {
        if (!(e instanceof AppError)) throw new AppError('ZIP', '这个压缩包打不开。在「文件」里点一下它解压，再重新压缩一次。')
        // 有密码的先记下，别的文件能用就照用
        refused = e
        skipped.push(p.name)
      }
    }
    else if (magic === 'Rar!' || magic.startsWith('7z')) archive = true
    else found.push({name: p.name, bytes})
  }
  for (const {name, bytes} of found) {
    const cues = parseSubtitles(await decodeSubtitle(bytes, loadCodePage))
    if (cues.length) read.push({name, cues})
    else skipped.push(name.replace(/^.*[\\/]/, ''))
  }
  if (!read.length) {
    if (refused) throw refused
    throw new AppError('EMPTY', archive ? 'RAR 和 7Z 打不开，请先解压，或换成 ZIP。'
      : found.length ? '这个文件里没有读到字幕。支持 SRT、VTT、ASS。' : '压缩包里没有字幕文件。')
  }
  // 设的是英文片，导入的却是法文字幕：按文件里的语言来，校准时才听得懂
  const seen = read.map(r => detectLanguage(r.cues)), known = seen.filter((l): l is Lang => l !== undefined && !sameSpeech(l, wanted.to))
  const from = known.length && !known.some(l => sameSpeech(l, wanted.from)) ? known[0]! : wanted.from
  const languages = {from, to: wanted.to}
  return buildTrack(titleFrom([...picked.length === 1 ? [picked[0]!.name] : [], ...read.map(r => r.name)]), read.map(r => splitLanguages(r.cues, languages)), skipped, languages)
}
