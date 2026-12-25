import { quietAbort } from './requestDeadline.ts'
import { mergeVersions, type Merged } from './consensus.ts'
import { LANGUAGES, sameSpeech, SHOWN, SPOKEN, type Lang } from './language.ts'
import { estimateShift, parseSubtitles, shiftCues } from './subtitle.ts'
import { AppError, type FetchLike } from './types.ts'

type Subtitle = ReturnType<typeof parseSubtitles>[number]
type Subtitles = readonly Subtitle[]

export interface LibraryMatch {
  page: string
  name: string
  sourceLanguage: string
  sizeKb: number
  downloads: number
  likely: boolean
  year?: number
}

const rating = Symbol('SubtitleCat rating')
type RatedMatch = LibraryMatch & { [rating]?: number }

interface Links { en?: string; zh?: string; zhTw?: string }
interface Pair { en: Subtitle[]; zh: Subtitle[]; zhIsTraditional: boolean }

type SetTimer = (callback: () => void, ms: number) => () => void
interface Languages { from?: Lang; to?: Lang }
export interface AutoPickOptions extends Languages {
  /** Left out: the year in the query, or this year. An explicit undefined searches every year. */
  year?: number
  pause?: () => Promise<void>
  setTimer?: SetTimer
}

interface Selection {
  match: LibraryMatch
  en: Merged['cues']
  zh: Subtitle[]
  human: boolean
  independent: number
  fixed: number
  doubtful: number
  alternatives: LibraryMatch[]
  verified: boolean
  agreeing: number
  /** Most releases share this timeline. Otherwise recordings were cut and offsets can jump mid-film. */
  steady: boolean
  note: string
}

const origin = 'https://www.subtitlecat.com'
const requestMs = 15_000
const samplingMs = 28_000
const selectionMs = 40_000
const sampleLimit = 8
const frameRates = [1, 24 / 23.976, 23.976 / 24]
const segmentMs = 600_000
const toleranceMs = 1_500

const entities: Record<string, string> = {
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…',
  middot: '·', laquo: '«', raquo: '»', Aacute: 'Á', aacute: 'á', agrave: 'à', Auml: 'Ä', auml: 'ä',
  Ccedil: 'Ç', ccedil: 'ç', Eacute: 'É', eacute: 'é', egrave: 'è', Iacute: 'Í', iacute: 'í', Ntilde: 'Ñ', ntilde: 'ñ',
  Oacute: 'Ó', oacute: 'ó', Ouml: 'Ö', ouml: 'ö', Uacute: 'Ú', uacute: 'ú', Uuml: 'Ü', uuml: 'ü', szlig: 'ß',
}

function decodeHtml(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/gi, (entity, code: string) => {
    if (code[0] !== '#') return Object.prototype.hasOwnProperty.call(entities, code) ? entities[code] : entity
    const hex = code[1].toLowerCase() === 'x'
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10)
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : '\uFFFD'
  })
}

type HtmlToken = { text: string } | { tag: string; close: boolean; attrs: string }

function* htmlTokens(html: string): Generator<HtmlToken> {
  let cursor = 0
  while (cursor < html.length) {
    const start = html.indexOf('<', cursor)
    if (start < 0) {
      yield { text: decodeHtml(html.slice(cursor)) }
      return
    }
    if (start > cursor) yield { text: decodeHtml(html.slice(cursor, start)) }
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4)
      if (end < 0) return
      cursor = end + 3
      continue
    }
    let end = start + 1
    let quote = ''
    for (; end < html.length; end++) {
      const char = html[end]
      if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (char === '>' || char === '<') break
    }
    cursor = html[end] === '<' ? end : end + 1
    const tag = html.slice(start + 1, end).match(/^(\/?)([a-z][\w:-]*)(?=[\s/>]|$)/i)
    if (html[end] !== '>' || !tag) continue
    const name = tag[2].toLowerCase()
    yield { tag: name, close: !!tag[1], attrs: html.slice(start + 1 + tag[0].length, end) }
    if (!tag[1] && (name === 'script' || name === 'style' || name === 'textarea' || name === 'template')) {
      const closing = new RegExp(`</${name}\\s*>`, 'gi')
      closing.lastIndex = cursor
      const match = closing.exec(html)
      if (!match) return
      cursor = closing.lastIndex
    }
  }
}

function attributes(raw: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  for (const match of raw.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = match[1].toLowerCase()
    result[key] ??= decodeHtml(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return result
}

function siteUrl(raw: string | undefined, extension: 'html' | 'srt'): string | undefined {
  if (!raw || /[\\\x00-\x1f\x7f]/.test(raw)) return
  try {
    const url = new URL(raw.trim(), origin + '/')
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) return
    const parts = url.pathname.split('/').map(part => decodeURIComponent(part))
    if (parts[1] !== 'subs' || parts.length < 4 || !parts.at(-1)?.toLowerCase().endsWith('.' + extension)) return
    if (parts.slice(2).some(part => !part || part === '.' || part === '..' || /[/\\\x00-\x1f\x7f]/.test(part))) return
    return origin + parts.map(part => encodeURIComponent(part).replace(/[!'()*]/g, char =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/')
  } catch {
    return undefined
  }
}

const yearPattern = /\b(?:18|19|20)\d{2}\b/g

/** `except` is a number known to belong to the title. */
function namedYear(name: string, except?: number): { year: number; index: number } | undefined {
  const bracketed = /[([]\s*((?:18|19|20)\d{2})\s*[)\]]/.exec(name)
  const matches = bracketed ? [bracketed] : [...name.matchAll(yearPattern)]
  const match = matches.reverse().find(item => Number(bracketed ? item[1] : item[0]) !== except && /[a-z\d\u00c0-\uffff]/i.test(name.slice(0, item.index)))
  if (match) return { year: Number(bracketed ? match[1] : match[0]), index: match.index! }
}

interface SearchRow {
  page?: string
  name: string
  body: string
  sizeKb: number
  downloads: number
  rating: number
}

function readSearch(html: string): { matches: LibraryMatch[]; empty: boolean } {
  const matches: LibraryMatch[] = []
  const seen = new Set<string>()
  let row: SearchRow | undefined
  let cell = ''
  let inTitle = false
  let empty = false
  function finishCell() {
    if (!row) return
    const size = cell.match(/([\d,.]+)\s*(KB|MB|KiB|MiB)\b/i)
    const downloads = cell.match(/([\d,]+)\s*downloads?\b/i) ?? cell.match(/downloads?\s*([\d,]+)/i)
    if (size) row.sizeKb = Number(size[1].replace(/,/g, '')) * (/^m/i.test(size[2]) ? 1024 : 1)
    if (downloads) row.downloads = Number(downloads[1].replace(/,/g, ''))
    if (cell.includes('👍')) row.rating = 1
    if (cell.includes('👎')) row.rating = -1
    cell = ''
  }
  function finishRow() {
    finishCell()
    if (!row?.page || !row.name.trim() || seen.has(row.page)) return
    const name = row.name.trim().replace(/\s+/g, ' ')
    const source = row.body.match(/\btranslated\s+from\s+([^)]{1,60})/i)?.[1].trim()
    const sourceLanguage = source ?? (/\.(?:eng|en)\s*$/i.test(name) ? 'English' : '')
    const year = namedYear(name)?.year
    seen.add(row.page)
    const match: RatedMatch = { page: row.page, name, sourceLanguage, sizeKb: row.sizeKb, downloads: row.downloads,
      likely: likelyFeature(name, row.sizeKb), ...(year === undefined ? {} : { year }) }
    if (row.rating) Object.defineProperty(match, rating, { value: row.rating })
    matches.push(match)
  }
  for (const token of htmlTokens(html)) {
    if ('text' in token) {
      if (/\bno (?:subtitles?|(?:search )?results?)(?:\s+(?:found|available))?\b|\b0\s+(?:subtitles?|results?)\s+found\b/i.test(token.text)) empty = true
      if (!row) continue
      if (inTitle) row.name += token.text
      else row.body += token.text
      cell += token.text
      continue
    }
    if (token.tag === 'tr' || token.tag === 'table' && token.close) {
      finishRow()
      row = token.tag === 'tr' && !token.close ? { name: '', body: '', sizeKb: 0, downloads: 0, rating: 0 } : undefined
      inTitle = false
    } else if (row && (token.tag === 'td' || token.tag === 'th')) {
      finishCell()
      inTitle = false
    } else if (row && token.tag === 'a') {
      if (token.close) inTitle = false
      else if (!row.page) {
        row.page = siteUrl(attributes(token.attrs).href, 'html')
        inTitle = !!row.page
      }
    } else if (row && token.tag === 'span' && !token.close) {
      const title = attributes(token.attrs).title ?? ''
      if (/rated good\b/i.test(title)) row.rating = 1
      if (/rated (?:bad|poor)\b/i.test(title)) row.rating = -1
    }
  }
  finishRow()
  return { matches, empty }
}

export function parseSearch(html: string): LibraryMatch[] {
  return readSearch(html).matches
}

const numberWords = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ')
const tensWords = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const romanUnits = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix']
const romanTens = ['', 'x', 'xx', 'xxx', 'xl', 'l', 'lx', 'lxx', 'lxxx', 'xc']
const romanNumbers = romanTens.flatMap(tens => romanUnits.map(units => tens + units))
const nonFeature = /\b(?:trailers?|teasers?|featurettes?|behind (?:the )?scenes|reviews?|reactions?|soundtracks?)\b/
const releaseToken = /\s(?:\d{3,4}[pi]|[248]k|web dl|webrip|web hd|bluray|blu ray|brrip|dvdrip|hdtv|x26[45]|hevc|hdrip|hdcam|camrip|telesync|hc|s\d{1,2}e\d{1,3})\b/

function words(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\d\u00c0-\u1fff\u3040-\ud7ff\uf900-\ufdff]+/g, ' ').trim()
}

function likelyFeature(name: string, sizeKb: number): boolean {
  return sizeKb >= 25 && !nonFeature.test(words(name))
}

function titleTokens(text: string): string[] {
  const tokens = text.split(' ').filter(Boolean)
  const result: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]
    const roman = romanNumbers.indexOf(word)
    const number = numberWords.indexOf(word)
    const tens = tensWords.indexOf(word)
    if (/^\d+$/.test(word)) result.push(String(Number(word)))
    else if (roman > 0 && (word !== 'i' || tokens.length === 1 || i > 0)) result.push(String(roman))
    else if (tens >= 2) {
      const units = numberWords.indexOf(tokens[i + 1])
      const compound = units > 0 && units < 10
      result.push(String(tens * 10 + (compound ? units : 0)))
      if (compound) i++
    } else result.push(number >= 0 ? String(number) : word)
  }
  return result
}

/** Without a third argument the year comes from the query. An explicit undefined lifts the limit. */
export function rankMatches(query: string, matches: readonly LibraryMatch[], ...limit: [year?: number, from?: Lang]): LibraryMatch[] {
  const queryYear = namedYear(query)
  const year = limit.length ? limit[0] : queryYear?.year
  // A bare number other than the requested year is part of the title, as in "Blade Runner 2049".
  const dated = queryYear && (queryYear.year === year || /[([]/.test(query[queryYear.index]))
  const inTitle = dated ? undefined : queryYear?.year
  const wanted = titleTokens(words(dated ? query.slice(0, queryYear.index) : query))
  if (!wanted.length) return []
  return matches.flatMap(match => {
    const parsedYear = namedYear(match.name, inTitle)
    const releaseYear = match.year === inTitle ? parsedYear?.year : match.year ?? parsedYear?.year
    if (year !== undefined && releaseYear !== undefined && Math.abs(year - releaseYear) > 1) return []
    if (!likelyFeature(match.name, match.sizeKb)) return []
    const title = words(parsedYear ? match.name.slice(0, parsedYear.index) : match.name.replace(/\.(?:eng|en)\s*$/i, ''))
      .split(releaseToken, 1)[0]
    const tokens = titleTokens(title)
    if (!wanted.every(word => tokens.includes(word))) return []
    const anotherSequel = tokens.some(word => /^\d+$/.test(word) && !wanted.includes(word))
    const votes = (match as RatedMatch)[rating] ?? 0
    const score = (year === undefined ? 0 : releaseYear === year ? 50 : releaseYear === undefined ? 0 : 25)
      + (LANGUAGES[limit[1] ?? SPOKEN].source.test(match.sourceLanguage) ? 18 : 0)
      + Math.min(match.sizeKb, 160) / 12 + Math.log1p(match.downloads) + votes * 5
      - Math.max(0, tokens.length - wanted.length)
    const { year: _, ...rest } = match
    const ranked: LibraryMatch = { ...rest, likely: !anotherSequel, ...(releaseYear === undefined ? {} : { year: releaseYear }) }
    if (votes) Object.defineProperty(ranked, rating, { value: votes })
    return [{ match: ranked, score }]
  }).sort((a, b) => Number(b.match.likely) - Number(a.match.likely) || b.score - a.score).map(item => item.match)
}

const defaultTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms)
  return () => clearTimeout(timer)
}
const defaultPause = () => new Promise<void>(resolve => { setTimeout(resolve, 0) })
const networkError = () => new AppError('NETWORK', '字幕服务连接失败或超时')
const notFound = () => new AppError('NOT_FOUND', '未找到可用字幕')
const serviceError = () => new AppError('SERVICE', '字幕服务返回格式异常')

interface RequestScope { setTimer: SetTimer; signal?: AbortSignal }

async function requestText(url: string, fetch: FetchLike, { setTimer, signal }: RequestScope): Promise<string> {
  if (signal?.aborted) throw networkError()
  const controller = new AbortController()
  let cancelTimer = () => {}
  let abort = () => {}
  try {
    return await new Promise<string>((resolve, reject) => {
      abort = () => {
        reject(networkError())
        quietAbort(controller)
      }
      signal?.addEventListener('abort', abort)
      cancelTimer = setTimer(abort, requestMs)
      if (controller.signal.aborted) return
      const read = async () => {
        let response
        try {
          response = await fetch(url, { method: 'GET', signal: controller.signal })
        } catch {
          throw networkError()
        }
        if (controller.signal.aborted) throw networkError()
        if (!response.ok) throw response.status === 404 ? notFound() : networkError()
        try {
          return await response.text()
        } catch {
          throw networkError()
        }
      }
      read().then(resolve, reject)
    })
  } finally {
    cancelTimer()
    signal?.removeEventListener('abort', abort)
  }
}

async function search(query: string, fetch: FetchLike, scope: RequestScope): Promise<LibraryMatch[]> {
  if (!query.trim()) throw notFound()
  const params = new URLSearchParams()
  params.set('search', query.trim())
  const { matches, empty } = readSearch(await requestText(`${origin}/index.php?${params}`, fetch, scope))
  if (matches.length ? !matches.some(match => match.sizeKb > 0) : !empty) throw serviceError()
  return matches
}

export async function searchLibrary(query: string, fetch: FetchLike): Promise<LibraryMatch[]> {
  return rankMatches(query, await search(query, fetch, { setTimer: defaultTimer }))
}

function downloads(html: string) {
  const urls = new Map<string, string>()
  let recognized = false
  for (const token of htmlTokens(html)) {
    if ('text' in token || token.close || token.tag !== 'a' && token.tag !== 'button') continue
    const attrs = attributes(token.attrs)
    if (token.tag === 'button') {
      if (attrs.onclick?.includes('translate_from_server_folder(')) recognized = true
      continue
    }
    const id = attrs.id?.toLowerCase()
    if (id?.startsWith('download_')) {
      recognized = true
      const url = siteUrl(attrs.href, 'srt')
      const code = id.slice('download_'.length)
      if (url && !urls.has(code)) urls.set(code, url)
    }
  }
  return { urls, recognized }
}

function readLinks(html: string, { from = SPOKEN, to = SHOWN }: Languages = {}) {
  const { urls, recognized } = downloads(html)
  const first = (lang: Lang) => LANGUAGES[lang].site.map(code => urls.get(code.toLowerCase())).find(Boolean)
  const en = first(from)
  const zh = first(to)
  const traditional = urls.get(LANGUAGES['zh-Hant'].site[0].toLowerCase())
  return { en, zh, traditional, recognized }
}

export function parseLinks(html: string): Links {
  const { urls } = downloads(html)
  const links: Links = {}
  const en = urls.get(LANGUAGES[SPOKEN].site[0].toLowerCase())
  const [zh, zhTw] = LANGUAGES[SHOWN].site.map(code => urls.get(code.toLowerCase()))
  if (en) links.en = en
  if (zh) links.zh = zh
  if (zhTw) links.zhTw = zhTw
  return links
}

async function getLinks(match: LibraryMatch, fetch: FetchLike, scope: RequestScope, languages: Languages) {
  const url = siteUrl(match.page, 'html')
  if (!url) throw notFound()
  const links = readLinks(await requestText(url, fetch, scope), languages)
  if (!links.recognized) throw serviceError()
  return links
}

async function download(url: string, fetch: FetchLike, scope: RequestScope): Promise<Subtitle[]> {
  const raw = await requestText(url, fetch, scope)
  const subtitles = parseSubtitles(raw)
  if (!subtitles.length) throw serviceError()
  return subtitles
}

export async function fetchPair(match: LibraryMatch, fetch: FetchLike, languages: Languages = {}): Promise<Pair> {
  const scope = { setTimer: defaultTimer }
  const links = await getLinks(match, fetch, scope, languages)
  if (!links.en) throw notFound()
  if (sameSpeech(languages.from ?? SPOKEN, languages.to ?? SHOWN)) {
    const en = await download(links.en, fetch, scope)
    return { en, zh: en.map(cue => ({ ...cue })), zhIsTraditional: links.en === links.traditional }
  }
  const zhUrl = links.zh
  const [en, zh] = await Promise.all([download(links.en, fetch, scope), zhUrl ? download(zhUrl, fetch, scope) : []])
  return { en, zh, zhIsTraditional: !!zhUrl && zhUrl === links.traditional }
}

function quality(subs: Subtitles) {
  let lastMs = 0
  let previousStart = -1
  let previousText = ''
  let run = 0
  let stuck = false
  let duplicates = 0
  let anomalies = 0
  const seen = new Set<string>()
  for (const cue of subs) {
    const text = words(cue.text)
    if (seen.has(text)) duplicates++
    seen.add(text)
    run = text === previousText ? run + 1 : 1
    // Stuck recognition repeats one line. A short word shouted a few times over is real dialogue.
    if (run > (text.length <= 12 ? 10 : 5)) stuck = true
    previousText = text
    if (cue.start < previousStart || cue.start < 0 || cue.end <= cue.start
      || Math.min(cue.end, lastMs) - cue.start > toleranceMs) anomalies++
    previousStart = cue.start
    lastMs = Math.max(lastMs, cue.end)
  }
  const repeated = duplicates / Math.max(1, subs.length)
  const degraded = stuck || repeated > 0.35 || anomalies / Math.max(1, subs.length) > 0.12
  return { cues: subs.length, lastMs, repeated, degraded }
}

export function inspect(subs: Subtitles): { cues: number; lastMs: number; repeated: number } {
  const { cues, lastMs, repeated } = quality(subs)
  return { cues, lastMs, repeated }
}

type Steps<T> = Generator<void, T>

function finish<T>(steps: Steps<T>): T {
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value
  }
}

async function finishAsync<T>(steps: Steps<T>, pause: () => Promise<void>): Promise<T> {
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value
    await pause()
  }
}

interface DialogueIndex {
  grams: Map<string, number>
  signature: string
}

function* indexDialogue(subs: Subtitles): Steps<DialogueIndex> {
  const grams = new Map<string, number>()
  const signature: string[] = []
  const recent: { word: string; at: number }[] = []
  let previousEnd = 0
  let processed = 0
  for (const { text, start, end } of subs) {
    const line = words(text.replace(/['’]/g, '').replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])/gu, ' $1 '))
    signature.push(`${start},${end},${line}`)
    if (start - previousEnd > 10_000) recent.length = 0
    previousEnd = end
    for (const word of line.split(' ')) {
      if (!word) continue
      recent.push({ word, at: start })
      if (recent.length === 5) {
        const key = recent.map(item => item.word).join(' ')
        grams.set(key, grams.has(key) ? -1 : recent[0].at)
        recent.shift()
      }
      if (++processed % 384 === 0) yield
    }
  }
  for (const [key, at] of grams) {
    if (at < 0) grams.delete(key)
    if (++processed % 384 === 0) yield
  }
  return { grams, signature: signature.join('\n') }
}

interface Anchor { from: number; to: number }

function* matchDialogue(a: DialogueIndex, b: DialogueIndex): Steps<Anchor[]> {
  const anchors: Anchor[] = []
  const shorter = a.grams.size <= b.grams.size ? a : b
  const longer = shorter === a ? b : a
  let processed = 0
  for (const [key, at] of shorter.grams) {
    const other = longer.grams.get(key)
    if (other !== undefined) anchors.push(shorter === a ? { from: at, to: other } : { from: other, to: at })
    if (++processed % 512 === 0) yield
  }
  return anchors
}

function median(values: number[]): number {
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

interface TimelineComparison {
  sameFilm: boolean
  sameTimeline: boolean
  overlap: number
  offsetMs?: number
  rate?: number
}

function dialogueOverlap(a: DialogueIndex, b: DialogueIndex, shared: number) {
  const smaller = Math.min(a.grams.size, b.grams.size)
  const larger = Math.max(a.grams.size, b.grams.size)
  const overlap = shared / Math.max(1, smaller)
  const sameFilm = shared >= Math.max(5, Math.min(25, smaller * 0.6)) && overlap >= 0.22 && shared >= larger * 0.12
  return { overlap, sameFilm }
}

function* compareIndexed(a: DialogueIndex, b: DialogueIndex): Steps<TimelineComparison> {
  const anchors = yield* matchDialogue(a, b)
  const { overlap, sameFilm } = dialogueOverlap(a, b, anchors.length)
  const result = { sameFilm, sameTimeline: false, overlap }
  if (!sameFilm) return result

  const segments = new Map<number, Anchor[]>()
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]
    const segment = Math.floor(anchor.from / segmentMs)
    const bucket = segments.get(segment)
    if (bucket) bucket.push(anchor)
    else segments.set(segment, [anchor])
    if (i % 512 === 511) yield
  }

  // Releases split lines differently, which moves single anchors by seconds. The middle half shows the real offset.
  for (const rate of frameRates) {
    const offsets: { middle: number; lower: number; upper: number }[] = []
    for (const bucket of segments.values()) {
      if (bucket.length < 5) continue
      const values = bucket.map(({ from, to }) => to - from * rate)
      const middle = median(values)
      offsets.push({ middle, lower: values[Math.floor((values.length - 1) * 0.25)],
        upper: values[Math.ceil((values.length - 1) * 0.75)] })
      yield
    }
    if (!offsets.length) continue
    const offsetMs = median(offsets.map(value => value.middle))
    if (offsets.every(({ lower, upper }) => lower >= offsetMs - toleranceMs && upper <= offsetMs + toleranceMs)) {
      return { ...result, sameTimeline: true, offsetMs, rate }
    }
  }
  return result
}

/** Compare dialogue and test for a constant offset after correcting supported frame rates. */
export function compareTimelines(a: Subtitles, b: Subtitles): TimelineComparison {
  return finish(compareIndexed(finish(indexDialogue(a)), finish(indexDialogue(b))))
}

interface TimelineTrack { en: Subtitles }
interface TimelineChoice<T> { group: T[]; candidates: T[] }

function duration(subs: Subtitles, lastMs: number): number {
  return subs.length ? lastMs - subs[0].start : 0
}

function selectGroups<T>(list: readonly T[], comparisons: TimelineComparison[][], lengths: number[], eligible: (item: T) => boolean = () => true): TimelineChoice<T> {
  const visited = new Set<number>()
  let film: number[] = []
  let timeline: number[] = []
  const length = (indices: number[]) => Math.max(0, ...indices.map(index => lengths[index]))
  const compare = (a: number, b: number) => comparisons[Math.max(a, b)][Math.min(a, b)]
  for (let i = 0; i < list.length; i++) {
    if (visited.has(i)) continue
    const group = [i]
    visited.add(i)
    for (const index of group) {
      for (let j = 0; j < list.length; j++) {
        if (visited.has(j) || !compare(index, j).sameFilm) continue
        visited.add(j)
        group.push(j)
      }
    }
    if (!group.some(index => eligible(list[index]))) continue
    if (group.length > film.length || group.length === film.length && length(group) > length(film)) film = group
  }

  // The chosen members must agree pairwise. A chain of small differences can drift beyond tolerance.
  function findTimeline(group: number[], remaining: number[]) {
    if (group.length + remaining.length < timeline.length) return
    if ((group.length > timeline.length || group.length === timeline.length && length(group) > length(timeline))
      && group.some(index => eligible(list[index]))) timeline = group
    for (let i = 0; i < remaining.length; i++) {
      const next = remaining[i]
      findTimeline([...group, next], remaining.slice(i + 1).filter(index => compare(next, index).sameTimeline))
    }
  }
  findTimeline([], film)
  return { group: timeline.map(index => list[index]), candidates: film.map(index => list[index]) }
}

/** Select the largest dialogue component and the largest set with mutually consistent timing. */
export function chooseTimeline<T extends TimelineTrack>(list: readonly T[]): TimelineChoice<T> {
  const indexed = list.map(track => finish(indexDialogue(track.en)))
  const comparisons = indexed.map((item, i) => indexed.slice(0, i).map(other => finish(compareIndexed(other, item))))
  return selectGroups(list, comparisons, list.map(track => duration(track.en, inspect(track.en).lastMs)))
}

function* transfer(from: DialogueIndex, to: DialogueIndex, zh: Subtitles): Steps<Subtitle[]> {
  const anchors = yield* matchDialogue(from, to)
  if (!dialogueOverlap(from, to, anchors.length).sameFilm) return []
  const grouped = new Map<number, number[]>()
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]
    const values = grouped.get(anchor.from)
    if (values) values.push(anchor.to)
    else grouped.set(anchor.from, [anchor.to])
    if (i % 512 === 511) yield
  }
  const points: Anchor[] = []
  for (const [from, values] of grouped) {
    points.push({ from, to: median(values) })
    if (points.length % 128 === 0) yield
  }
  points.sort((a, b) => a.from - b.from)
  const mapped: Subtitle[] = []
  let next = 0
  let processed = 0
  for (const cue of zh) {
    if (++processed % 128 === 0) yield
    while (next < points.length && points[next].from < cue.start) next++
    const before = points[next - 1]
    const after = points[next]
    const left = before ? cue.start - before.from : Infinity
    const right = after ? after.from - cue.start : Infinity
    let offset: number
    if (left <= 12_000 && right <= 12_000 && Math.abs((after.to - before.to) - (after.from - before.from)) <= 2 * toleranceMs) {
      offset = before.to - before.from + ((after.to - after.from) - (before.to - before.from)) * left / (left + right)
    } else {
      const closest = left < right ? before : after
      if (!closest || Math.min(left, right) > toleranceMs) continue
      offset = closest.to - closest.from
    }
    const start = Math.max(0, Math.round(cue.start + offset))
    const end = Math.round(cue.end + offset)
    if (end > start && (mapped.length === 0 || start >= mapped[mapped.length - 1].start)) {
      mapped.push({ start, end, text: cue.text })
    }
  }
  return mapped.length >= 0.7 * zh.length ? mapped : []
}

/** Map Chinese cues by dialogue anchors from the paired English version. */
export function transferTiming(from: { en: Subtitles; zh: Subtitles }, to: Subtitles): Subtitle[] {
  return finish(transfer(finish(indexDialogue(from.en)), finish(indexDialogue(to)), from.zh))
}

interface Candidate {
  match: LibraryMatch
  rank: number
  original: boolean
  en: Subtitle[]
  zhUrl?: string
  index: DialogueIndex
  quality: ReturnType<typeof quality>
}

function betterCandidate(a: Candidate, b: Candidate): number {
  return Number(a.quality.degraded) - Number(b.quality.degraded) || b.quality.cues - a.quality.cues
    || duration(b.en, b.quality.lastMs) - duration(a.en, a.quality.lastMs)
    || a.quality.repeated - b.quality.repeated || a.rank - b.rank
}

interface Translation {
  zh: Subtitle[]
  paired?: Candidate
}

function* matchTranslation({ zh, paired }: Translation, base: Candidate): Steps<Subtitle[]> {
  if (zh.length * 2 < base.en.length) return []
  if (paired) {
    const mapped = yield* transfer(paired.index, base.index, zh)
    if (mapped.length && mapped.length * 2 >= base.en.length) return mapped
  }

  // An ambiguous zero offset also reports matched. Require a distinct peak
  // on the whole film and in each third on the same corrected clock.
  const first = base.en[0].start
  const span = base.quality.lastMs - first
  for (const rate of frameRates) {
    yield
    const scaled = rate === 1 ? zh : zh.map(cue => ({ ...cue,
      start: Math.round(cue.start * rate), end: Math.round(cue.end * rate) }))
    const peak = estimateShift(scaled, base.en)
    if (!peak.clear) continue
    const mapped = shiftCues(scaled, peak.shiftMs)
    if (mapped.length * 2 < base.en.length) continue
    let consistent = true
    for (let i = 0; i < 3; i++) {
      yield
      const inThird = (cue: Subtitle) => cue.start >= first + span * i / 3 && cue.start < first + span * (i + 1) / 3
      const local = estimateShift(mapped.filter(inThird), base.en.filter(inThird))
      if (!local.clear || Math.abs(local.shiftMs) > toleranceMs) { consistent = false; break }
    }
    if (consistent) return mapped
  }
  return []
}

export async function autoPick(
  query: string, fetch: FetchLike, onProgress?: (text: string) => void, options: AutoPickOptions | number = {},
): Promise<Selection> {
  const chosen: AutoPickOptions = typeof options === 'number' ? { year: options } : options
  const { pause = defaultPause, setTimer = defaultTimer, from = SPOKEN, to = SHOWN } = chosen
  const same = sameSpeech(from, to)
  const original = (match: LibraryMatch) => LANGUAGES[from].source.test(match.sourceLanguage)
  const year = 'year' in chosen ? chosen.year : namedYear(query)?.year ?? new Date().getFullYear()
  const deadline = new AbortController()
  const sampling = new AbortController()
  const cancelDeadline = setTimer(() => { quietAbort(deadline); quietAbort(sampling) }, selectionMs)
  const cancelSampling = setTimer(() => quietAbort(sampling), samplingMs)
  const scope = { setTimer, signal: deadline.signal }
  const sampleScope = { setTimer, signal: sampling.signal }
  const candidates: Candidate[] = []
  const comparisons: TimelineComparison[][] = []
  const failures = new Set<string>()
  let choice: TimelineChoice<Candidate> = { group: [], candidates: [] }

  try {
    onProgress?.('正在搜索字幕')
    const matches = rankMatches(query, await search(query, fetch, scope), year, from).filter(match => match.likely)
    if (!matches.length) throw notFound()
    const target = (match: LibraryMatch) => !same && LANGUAGES[to].source.test(match.sourceLanguage)
    const originals = matches.filter(target).slice(0, 3)
    const ranked = matches.filter(match => !target(match)).sort((a, b) => Number(original(b)) - Number(original(a)))
    onProgress?.('正在比对字幕')
    const files = new Map<string, Promise<Pick<Candidate, 'en' | 'index' | 'quality'>>>()
    async function readTrack(match: LibraryMatch, rank: number, url: string, request: RequestScope, zhUrl?: string): Promise<Candidate> {
      let file = files.get(url)
      if (!file) {
        file = (async () => {
          const en = await download(url, fetch, request)
          const index = await finishAsync(indexDialogue(en), pause)
          return { en, index, quality: quality(en) }
        })()
        files.set(url, file)
      }
      return { match, rank, original: original(match), zhUrl, ...await file }
    }
    function failed(error: unknown) {
      if (!(error instanceof AppError)) throw error
      failures.add(error.code)
    }

    const translations: Translation[] = []
    const fallback: Candidate[] = []
    async function readTranslation(match: LibraryMatch) {
      try {
        const links = await getLinks(match, fetch, scope, chosen)
        let paired: Candidate | undefined
        if (links.en) {
          try {
            paired = await readTrack(match, matches.indexOf(match), links.en, scope)
            fallback.push(paired)
          } catch (error) { failed(error) }
        }
        if (!links.zh) return
        const zh = await download(links.zh, fetch, scope)
        if (!quality(zh).degraded) translations.push({ zh, paired })
      } catch (error) { failed(error) }
    }
    const checked = new Map<Candidate, Map<Translation, Subtitle[]>>()
    async function humanFor(base: Candidate) {
      let results = checked.get(base)
      if (!results) checked.set(base, results = new Map())
      for (const item of translations) {
        let mapped = results.get(item)
        if (!mapped) {
          if (deadline.signal.aborted) continue
          mapped = await finishAsync(matchTranslation(item, base), pause)
          results.set(item, mapped)
        }
        if (mapped.length) return mapped
      }
      return []
    }

    // Members of one timeline group share a clock, so a translation timed to any of them fits the
    // film. The one with the most lines is often cut too finely to be compared by starts alone.
    async function humanAmong(items: readonly Candidate[]) {
      const sound = items.filter(item => !item.quality.degraded)
      for (const item of sound.length ? sound : items) {
        const zh = await humanFor(item)
        if (zh.length) return { item, zh }
      }
    }

    const deferred: { match: LibraryMatch; rank: number; en: string; zh?: string }[] = []
    let next = 0
    async function nextDetails(preferTranslation: boolean) {
      let lookAhead = preferTranslation ? 4 : 0
      while (!sampling.signal.aborted) {
        if ((!lookAhead && deferred.length) || next >= ranked.length) return deferred.shift()
        const rank = next++
        const match = ranked[rank]
        try {
          const links = await getLinks(match, fetch, sampleScope, chosen)
          if (!links.en) throw notFound()
          // Automatic simplified machine translations have always excluded TW-only pages.
          const zh = same || to === 'zh-Hans' && links.zh === links.traditional ? undefined : links.zh
          const details = { match, rank, en: links.en, zh }
          if (!lookAhead || zh) return details
          deferred.push(details)
          lookAhead--
        } catch (error) { failed(error) }
      }
    }
    async function addCandidate(candidate: Candidate) {
      const duplicate = candidates.find(item => item.index.signature === candidate.index.signature)
      if (duplicate) {
        if (candidate.original && !duplicate.original || candidate.original === duplicate.original && !duplicate.zhUrl && candidate.zhUrl) {
          Object.assign(duplicate, candidate)
        }
      } else {
        const row: TimelineComparison[] = []
        for (const other of candidates) row.push(await finishAsync(compareIndexed(other.index, candidate.index), pause))
        comparisons.push(row)
        candidates.push(candidate)
      }
      const requireOriginal = candidates.some(item => item.original)
      choice = selectGroups(candidates, comparisons, candidates.map(item => duration(item.en, item.quality.lastMs)),
        item => !requireOriginal || item.original)
    }

    // Share the two download slots. Target-language originals have their own
    // quota and can finish under the selection deadline after sampling stops.
    const pending = new Map<number, Promise<{ slot: number; candidate?: Candidate }>>()
    let targetIndex = 0
    let targetPending = false
    let hasTranslation = false
    function start(slot: number) {
      if (pending.has(slot)) return
      if (slot === 1 && targetIndex < originals.length && !hasTranslation && !deadline.signal.aborted) {
        if (translations.length && !choice.group.length && pending.size) return
        targetPending = true
        pending.set(slot, readTranslation(originals[targetIndex++]).then(() => ({ slot })))
        return
      }
      const reserved = candidates.length + pending.size - Number(targetPending)
      if (reserved >= sampleLimit || sampling.signal.aborted
        || next >= ranked.length && !deferred.length) return
      const preferTranslation = !same && !hasTranslation && reserved >= sampleLimit - 2
        && !choice.candidates.some(item => item.zhUrl)
      const read = async (): Promise<Candidate | undefined> => {
        try {
          const details = await nextDetails(preferTranslation)
          if (details) return await readTrack(details.match, details.rank, details.en, sampleScope, details.zh)
        } catch (error) { failed(error) }
      }
      pending.set(slot, read().then(candidate => ({ slot, candidate })))
    }
    start(0)
    start(1)
    while (pending.size) {
      const { slot, candidate } = await Promise.race(pending.values())
      pending.delete(slot)
      if (slot === 1) targetPending = false
      if (candidate && !sampling.signal.aborted) await addCandidate(candidate)
      const votes = choice.group.filter(item => item.original).sort(betterCandidate)
      hasTranslation = translations.length > 0
        && !!await humanAmong(votes.length ? votes : [...choice.group].sort(betterCandidate))
      if (candidates.length === sampleLimit || votes.length >= 4 && (same || hasTranslation
        || choice.candidates.some(item => item.zhUrl))) quietAbort(sampling)
      start(slot)
      start(1 - slot)
    }
    quietAbort(sampling)
    if (!candidates.some(item => item.original)) {
      for (const item of fallback) await addCandidate(item)
    }
    if (!choice.group.length) {
      if (failures.has('SERVICE')) throw serviceError()
      if (failures.has('NETWORK')) throw networkError()
      throw notFound()
    }

    onProgress?.('正在配对译文')
    const group = [...choice.group].sort(betterCandidate)
    const originalsInGroup = group.filter(item => item.original)
    const ready = same ? undefined : await humanAmong(originalsInGroup.length ? originalsInGroup : group)
    let selected = ready?.item ?? originalsInGroup[0] ?? group[0]
    let zh = ready?.zh ?? []
    const human = same || !!ready
    const sources = [...group, ...choice.candidates.filter(item => !group.includes(item)).sort(betterCandidate)]
      .filter(item => item.zhUrl)
    for (let start = 0; !human && start < sources.length && !zh.length && !deadline.signal.aborted; start += 2) {
      const results = await Promise.all(sources.slice(start, start + 2).map(async item => {
        let chinese: Subtitle[]
        try {
          chinese = await download(item.zhUrl!, fetch, scope)
        } catch (error) {
          if (error instanceof AppError) return undefined
          throw error
        }
        if (quality(chinese).degraded) return undefined
        if (group.includes(item) && (!selected.original || item.original)
          && (selected.quality.degraded || !item.quality.degraded)) return { item, chinese }
        return { item: selected, chinese: await finishAsync(transfer(item.index, selected.index, chinese), pause) }
      }))
      const usable = results.find(result => result?.chinese.length)
      if (usable) ({ item: selected, chinese: zh } = usable)
    }
    const witnesses = choice.candidates.filter(item => item !== selected && item.original)
    // The pure generator yields frequently even on a fast device. Coalesce
    // cheap steps so hundreds of timer callbacks don't eat the selection budget.
    const steps = mergeVersions({ cues: selected.en }, witnesses.map(item => ({ cues: item.en })))
    let merged: Merged = { cues: selected.en, independent: 1, changed: 0, added: 0, doubtful: 0 }
    let lastPause = Date.now()
    while (!deadline.signal.aborted) {
      const step = steps.next()
      if (step.done) { merged = step.value; break }
      if (Date.now() - lastPause >= 5) {
        await pause()
        lastPause = Date.now()
      }
    }
    if (same) zh = merged.cues.map(cue => ({ ...cue, ...(cue.alt && { alt: [...cue.alt] }) }))
    const agreeing = choice.group.length
    const steady = agreeing > 1 && agreeing * 2 >= choice.candidates.length
    const note = steady ? `${agreeing} 份字幕互相吻合`
      : agreeing > 1 ? '各版本有剪断，放映中会经常听台词核对'
      : choice.candidates.length > 1 ? '未找到时间轴一致的字幕' : '只找到 1 份，未能核对'
    return { match: selected.match, en: merged.cues, zh, human, independent: merged.independent,
      fixed: merged.changed + merged.added, doubtful: merged.doubtful, alternatives: choice.candidates
      .filter(item => item !== selected).map(item => item.match), verified: agreeing > 1, agreeing, steady, note }
  } finally {
    quietAbort(sampling)
    quietAbort(deadline)
    cancelSampling()
    cancelDeadline()
  }
}
