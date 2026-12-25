/** 影片说的语言和字幕显示的语言。代码里沿用旧名字：Cue.en 是影片里说的那句，Cue.zh 是显示给人看的那句，和实际语言无关 */
export type Lang = 'zh-Hans' | 'zh-Hant' | 'en' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'it' | 'pt'

export interface Language {
  /** 界面上的名字，用这种语言自己的写法 */
  label: string
  /** 写进提示词和提示语的中文名 */
  name: string
  /** 字幕库下载链接的编号，按优先顺序 */
  site: readonly string[]
  /** 字幕库里「translated from」后面的写法 */
  source: RegExp
  /** 雷鸟自带识别要的写法 */
  host: string
  /** OpenAI 识别要的写法 */
  asr: string
  /** 调字号时在眼镜上看的样子。要长到会换行 */
  sample: string
}

export const LANGUAGES: Record<Lang, Language> = {
  'zh-Hans': {label: '简体中文', name: '简体中文', site: ['zh-CN', 'zh-TW'], source: /^chinese\b/i, host: 'zh-CN', asr: 'zh', sample: '这是字幕的位置和大小，长一点的句子会这样换行'},
  'zh-Hant': {label: '繁體中文', name: '繁体中文', site: ['zh-TW', 'zh-CN'], source: /^chinese\b/i, host: 'zh-TW', asr: 'zh', sample: '這是字幕的位置和大小，長一點的句子會這樣換行'},
  en: {label: 'English', name: '英文', site: ['en'], source: /^(?:english|eng?)\b/i, host: 'en-US', asr: 'en', sample: 'This is where subtitles appear, and longer lines wrap like this'},
  ja: {label: '日本語', name: '日文', site: ['ja'], source: /^japanese\b/i, host: 'ja-JP', asr: 'ja', sample: '字幕はこの位置と大きさで出ます。長い文はこのように折り返します'},
  ko: {label: '한국어', name: '韩文', site: ['ko'], source: /^korean\b/i, host: 'ko-KR', asr: 'ko', sample: '자막은 이 위치와 크기로 나오고, 긴 문장은 이렇게 줄이 바뀝니다'},
  es: {label: 'Español', name: '西班牙文', site: ['es', 'es-419'], source: /^spanish\b/i, host: 'es-ES', asr: 'es', sample: 'Los subtítulos aparecen aquí y las frases largas se dividen así'},
  fr: {label: 'Français', name: '法文', site: ['fr', 'fr-CA'], source: /^french\b/i, host: 'fr-FR', asr: 'fr', sample: 'Les sous-titres s’affichent ici et les phrases longues passent à la ligne'},
  de: {label: 'Deutsch', name: '德文', site: ['de'], source: /^german\b/i, host: 'de-DE', asr: 'de', sample: 'Hier erscheinen die Untertitel, und längere Sätze brechen so um'},
  it: {label: 'Italiano', name: '意大利文', site: ['it'], source: /^italian\b/i, host: 'it-IT', asr: 'it', sample: 'I sottotitoli appaiono qui e le frasi lunghe vanno a capo così'},
  pt: {label: 'Português', name: '葡萄牙文', site: ['pt', 'pt-BR', 'pt-PT'], source: /^portuguese\b/i, host: 'pt-PT', asr: 'pt', sample: 'As legendas aparecem aqui e as frases longas mudam de linha assim'},
}

export const LANGS = Object.keys(LANGUAGES) as Lang[]
/** 旧版存下的影片没写语言，都是英文片配简体中文 */
export const SPOKEN: Lang = 'en'
export const SHOWN: Lang = 'zh-Hans'
export const isLang = (value: unknown): value is Lang => typeof value === 'string' && Object.hasOwn(LANGUAGES, value)
/** 界面上顺口的叫法 */
export const called = (lang: Lang = SHOWN): string => lang === 'zh-Hans' ? '中文' : LANGUAGES[lang].name
/** 简繁只是写法不同，算同一种话 */
export const sameSpeech = (a: Lang, b: Lang): boolean => LANGUAGES[a].asr === LANGUAGES[b].asr
