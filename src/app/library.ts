import {files, resources, storage} from 'rapp'
import {decodeSubtitleBytes, estimateShift, mergeBilingual, parseSubtitles, shiftCues, splitLanguages, toTrack} from '../core/subtitle.ts'
import {AppError, type Track, type TrackIndex} from '../core/types.ts'

/** partial：翻译到一半，还能接着译；ownZh 同 Track */
export type Entry = TrackIndex['tracks'][number] & {builtIn: boolean; partial?: true; ownZh?: true}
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
  return usable(await storage.get(KEY)).map(e => ({...e, builtIn: false}))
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
  return readJson<Track>(entry.builtIn ? await resources.resolvePath('@' + entry.file) : entry.file)
}

export async function saveTrack(track: Track): Promise<Entry> {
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
    ...(track.translated ? {partial: true as const} : {}), ...(track.ownZh ? {ownZh: true as const} : {}), builtIn: false,
  }
  await changeOwn(own => [...own.filter(o => o.id !== entry.id), entry])
  return entry
}

/** 先从片单里去掉再删文件：中途断掉只会剩个没人用的文件，不会留下打不开的条目。内置影片删不掉。 */
export async function removeTrack(entry: Entry): Promise<void> {
  if (entry.builtIn) return
  await changeOwn(own => own.filter(o => o.id !== entry.id))
  await files.promises.rm(entry.file, {force: true})
}

/** note 是导入后要告诉用户的话，没有就是空串 */
export interface Imported {track: Track; note: string}

function buildTrack(title: string, raws: string[]): Imported {
  const parts = raws.map(raw => {
    const cues = parseSubtitles(raw)
    if (!cues.length) throw new AppError('EMPTY', '这个文件里没有读到字幕')
    return splitLanguages(cues)
  })
  const finish = (zh: Parameters<typeof mergeBilingual>[0], en: Parameters<typeof mergeBilingual>[1], note = '') =>
    ({track: toTrack({id: `own${Date.now()}`, title}, mergeBilingual(zh, en)), note})
  // 双语文件自己就配好了对，不用另一份
  const alone = parts.find(p => p.language === 'both') ?? (parts.length === 1 ? parts[0] : undefined)
  if (alone) return finish(alone.zh, alone.en)
  const zh = parts.find(p => p.language === 'zh')?.zh, en = parts.find(p => p.language === 'en')?.en
  if (!zh || !en) throw new AppError('SAME_LANGUAGE', `两个文件都是${zh ? '中文' : '英文'}，请选一份中文、一份英文`)
  // 对时靠听英文台词，所以挪中文去就英文
  const {shiftMs, matched} = estimateShift(zh, en)
  if (!matched) return finish(zh, en, '两份字幕可能不是同一个版本，中文可能对不准')
  if (!shiftMs) return finish(zh, en)
  return finish(shiftCues(zh, shiftMs), en, `中文比英文${shiftMs > 0 ? '早' : '晚'} ${(Math.abs(shiftMs) / 1000).toFixed(1)} 秒，已自动调齐`)
}

/** 可以一次选中英两个文件。返回 null 表示用户取消。 */
export async function importFromPhone(): Promise<Imported | null> {
  const picked = await files.importFiles({accept: ['srt', 'vtt'], multiple: true, maxFiles: 2})
  if (!picked.length) return null
  const raws: string[] = []
  for (const p of picked) raws.push(decodeSubtitleBytes(await readAll(p.path)))
  return buildTrack(picked[0]!.name.replace(/\.(srt|vtt)$/i, ''), raws)
}
