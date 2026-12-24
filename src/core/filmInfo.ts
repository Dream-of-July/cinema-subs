import {parseFilmQuery} from './filmQuery.ts'
import type {FetchLike} from './types.ts'

/** 一部影片。title 是英文片名，字幕库只认它 */
export interface Film { id: string; title: string; year?: number; poster?: string }

const ORIGIN = 'https://v3.sg.media-imdb.com/suggestion/x/'
const POSTERS = 'https://m.media-amazon.com/images/'
const WAIT_MS = 6000
export const FILMS_SHOWN = 6

/** 只比字母数字，标点、空格、大小写都不算 */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

export function readFilms(text: string): Film[] {
  const list = (JSON.parse(text) as {d?: unknown} | null)?.d
  if (!Array.isArray(list)) return []
  const films: Film[] = []
  for (const item of list as ({id?: unknown; l?: unknown; y?: unknown; qid?: unknown; i?: {imageUrl?: unknown}} | null)[]) {
    if (item?.qid !== 'movie' || typeof item.id !== 'string' || !/^tt\d+$/.test(item.id) || typeof item.l !== 'string' || !item.l.trim()) continue
    const image = item.i?.imageUrl
    films.push({
      id: item.id, title: item.l.trim(), ...(typeof item.y === 'number' ? {year: item.y} : {}),
      // 原图有几兆，要一张 180 宽的就够
      ...(typeof image === 'string' && image.startsWith(POSTERS) && image.endsWith('._V1_.jpg') ? {poster: image.replace(/\._V1_\.jpg$/, '._V1_UX180_.jpg')} : {}),
    })
  }
  return films
}

/** 按打的字猜是哪部。中文名、拼错一两个字母、「沙丘3」这种叫法都认。连不上就当没猜到，不耽误按原文搜 */
export async function suggestFilms(query: string, fetch: FetchLike, thisYear: number): Promise<Film[]> {
  const {title, year} = parseFilmQuery(query, thisYear)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const films = await Promise.race([
      fetch(`${ORIGIN}${encodeURIComponent(title)}.json`, {method: 'GET'}).then(async r => r.ok ? readFilms(await r.text()) : []),
      new Promise<Film[]>(resolve => { timer = setTimeout(() => resolve([]), WAIT_MS) }),
    ])
    return [...films.filter(f => f.year === year), ...films.filter(f => f.year !== year)].slice(0, FILMS_SHOWN)
  } catch { return [] } finally { clearTimeout(timer) }
}

/** 只有一种可能时直接用，不多问一次。同名的有好几部，或者是猜出来的，就让用户看着海报点 */
export function sureFilm(query: string, films: readonly Film[], thisYear: number): Film | undefined {
  if (films.length === 1) return films[0]
  const {title, year} = parseFilmQuery(query, thisYear)
  const same = films.filter(f => plain(f.title) === plain(title) && (!year || f.year === year))
  return same.length === 1 ? same[0] : undefined
}
