export interface FilmQuery { title: string; year?: number }

const tidy = (text: string) => text.trim().replace(/\s+/g, ' ')

/** Splits a typed film name into title and release year. "Blade Runner 2049" and "1917" keep their numbers. */
export function parseFilmQuery(text: string, thisYear: number): FilmQuery {
  const full = tidy(text)
  const match = /^(.*?)(?: ((?:19|20)\d{2})| ?[([（［【] ?((?:19|20)\d{2}) ?[)\]）］】])$/.exec(full)
  const title = match?.[1].trim()
  const year = Number(match?.[2] ?? match?.[3])
  return title && year <= thisYear + 1 ? { title, year } : { title: full }
}

/** Searches to try in order. An attempt without year means any year. */
export function filmQueries(text: string, thisYear: number): FilmQuery[] {
  const parsed = parseFilmQuery(text, thisYear)
  const title = tidy(text)
  return [...(parsed.year ? [parsed] : []), { title, year: thisYear }, { title }]
}
