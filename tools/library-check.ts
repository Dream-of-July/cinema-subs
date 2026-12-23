// 实际联网检查，搜法和应用一样。只打印条数和版本，不打印台词。用法：node tools/library-check.ts "片名 [年份]"
import {filmQueries} from '../src/core/filmQuery.ts'
import {autoPick} from '../src/core/subtitleCat.ts'
const t = Date.now(), typed = process.argv[2]!
let last = ''
for (const {title, year} of filmQueries(typed, new Date().getFullYear())) {
  try {
    const r = await autoPick(title, (u, i) => fetch(u, i as RequestInit) as any, undefined, {year})
    last = JSON.stringify({输入: typed, 选中: r.match.name, 年份: r.match.year, 原文: r.match.sourceLanguage, 英文: r.en.length, 中文: r.zh.length, 末条分钟: Math.round((r.en.at(-1)?.end ?? 0) / 60000), 互证: r.verified, 份数: r.agreeing, 说明: r.note, 备选: r.alternatives.length, 秒: (Date.now() - t) / 1000})
    break
  } catch (e) { last = `${typed} 失败 ${(e as Error).message} ${(Date.now() - t) / 1000}` }
}
console.log(last)
