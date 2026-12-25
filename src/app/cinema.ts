import {audioCapture, type AudioSource, fetch, imageLoader, performance, speechRecognition, State, state, storage, Toast, WebSocket} from 'rapp'
import {AutoAligner} from '../core/align.ts'
import {PlaybackClock, type ClockSnapshot} from '../core/clock.ts'
import {CueCursor} from '../core/cursor.ts'
import {FineAligner, type Settled} from '../core/fineAlign.ts'
import {linesBefore, linesFrom, searchLines, type LineChoice} from '../core/findLine.ts'
import {errorDetail, ListenSession, type ListenStatus, type Recognizer} from '../core/listenSession.ts'
import {sureFilm, suggestFilms, type Film} from '../core/filmInfo.ts'
import {filmQueries, type FilmQuery} from '../core/filmQuery.ts'
import {requestDeadline} from '../core/requestDeadline.ts'
import {cinemaSpeed, cutAt25, isChinese, mergeBilingual, toTrack} from '../core/subtitle.ts'
import {autoPick, fetchPair, type LibraryMatch} from '../core/subtitleCat.ts'
import {properNames} from '../core/names.ts'
import {RealtimeRecognizer, type RealtimeSocket} from '../core/realtimeAsr.ts'
import {called, LANGUAGES, sameSpeech, SHOWN, SPOKEN, type Lang} from '../core/language.ts'
import {isMachineChinese, testTranslate, translateCues} from '../core/translate.ts'
import {AppError, type Cue, type FetchLike, type Heard, type Track, type TranslatorConfig} from '../core/types.ts'
import {blockTop, CANVAS, ENGLISH_SIZE, formatTime, holdForReading, LINE_RATIO, pageAt, paginate, usableLines} from './caption.ts'
import {importFromPhone, listEntries, loadTrack, removeTrack, savePoster, saveTrack, setPoster, spokenAndShown, type Entry} from './library.ts'
import {DEFAULTS, loadSettings, PROVIDERS, saveSettings, type Provider, type Settings} from './settings.ts'

export type PageName = 'home' | 'play' | 'display' | 'service' | 'check' | 'find' | 'language'
type Timer = ReturnType<typeof setTimeout>
/** 测试密钥和麦克风的一条结论 */
export interface Result {text: string; ok: boolean}
type Resume = {id: string; saved: number; locked?: boolean; sure?: boolean; shiftMs?: number; clock: {[K in keyof ClockSnapshot]: ClockSnapshot[K]}}

/** 到点才换字幕，另外至少每秒看一眼，免得哪次定时没来 */
const TICK_MS = 1000
/** 手机休眠时单调时钟可能停走，墙上时钟会一下多出这么多。比这少的是两个钟快慢不同，不管 */
const SLEPT_MS = 50
/** 听台词最多听这么久，没对上就先停 */
const LISTEN_LIMIT_MS = 3 * 60_000
/** 只靠波形找位置时，多久看一次 */
const LEVEL_EVERY_MS = 250
const FINE_EVERY_MS = 5000
/** 台词认出的位置有几百毫秒误差，再听一会儿把它收小。多久算一次，最多听多久 */
const SETTLE_EVERY_MS = 10_000
const SETTLE_LIMIT_MS = 5 * 60_000
/** 听到的声音少于这么久，偶尔会很有把握地认错 */
const SETTLE_SOUND_S = 90
/** 连着两次都有这么大把握，而且差不到这么多，才算校准好 */
const SETTLE_SURE = 0.9
const SETTLE_AGREE_MS = 120
/** 台词认出的位置差了多少。影片每秒都在走，记差值就和算的时刻无关 */
type Miss = Settled & {miss: number}
/** 听到最后也没有十足把握：过半就用它，不到一半就留着台词认出的位置 */
const SETTLE_HALF_SURE = 0.5
/** 重新校准时，台词认出的位置和现在差不到这么多，就等波形来定 */
const EAR_SURE_MS = 700
/** 字幕本来就在走，校准又没有把握，差出这么多才挪 */
const UNSURE_MS = 300
/** 从开始听到认出位置超过这么久，前面的声音就不要了 */
const FIRST_SOUND_MS = 60_000
/** 重新校准只靠波形时最多找这么久，找不到就照原来的走 */
const KEEP_LIMIT_MS = 5 * 60_000
/** 校准完要挪的那一下，等没有字幕的空当再挪。一直没有空当就不等了 */
const GAP_WAIT_MS = 10_000
/** 差得这么少看不出来，不动 */
const SAME_MS = 40
/** 看不出字幕按几帧做、或猜错了时，靠两次校准认。24 和 23.976 帧差千分之一 */
const SPEEDS = [1, 1.001, 1 / 1.001]
/** 两次校准之间的偏差，只和一种速度差在这以内，才改成那种速度 */
const SPEED_FIT_MS = 500
/** 欧洲 25 帧的光盘和影院差百分之四，一分钟就偏 2.4 秒。认错的代价太大，所以只有字幕本身按 25 帧做的才试 */
const PAL = 24 / 25
/** 要比别的速度都好出这么多才换 */
const FAR_MARGIN = 6
/** 整段式识别每段录多久。太短没几个词，太长等得久 */
const CLIP_MS = 8000
/** 两句话认出的位置差这么多以内算同一处 */
const EARLY_AGREE_MS = 1500
const TAIL_MS = 12_000
const GLASSES_WAIT_MS = 5000
const GLASSES_RETRY_MS = 5000
const MIC_TURN_MS = 6000
const MAX_LOSSES = 3
const EAR_RETRY_MS = 60_000
/** 一直没听出台词，多半还在放广告和预告。隔这么久再听一轮，总共听到约 45 分钟 */
const HUNT_AGAIN_MS = 90_000
const HUNTS = 10
/** 麦克风开了不到这么久就断，算它不稳 */
const MIC_STEADY_MS = 30_000
/** 边听边出字时，文字比声音大约晚这么久。之后由波形校准 */
const TEXT_LAG_MS = 700
/** 不用识别、只靠波形找位置时的把握门槛，两次结果一致才采纳 */
const SEEK_CONFIDENCE = 0.05
const SEEK_AGREE_MS = 1000
const SEEK_APART_MS = 15_000
/** 用户给过大概时间时先在附近找，这么久找不到再搜整部片 */
const SEEK_NEAR_MS = 120_000
const SEEK_HINT_MS = 10_000
const SEEK_HINT_CONFIDENCE = 0.04
/** 离用户给的时间越远越要有把握 */
const SEEK_FAR_CONFIDENCE = 0.09
const SEEK_NEAR_FOR_S = 240
/** 上一次收麦克风最多等这么久，宿主没回应也要往下走 */
const MIC_WAIT_MS = 4000
const MIC_SILENT_MS = 10_000
const MIC_RETRIES = 5
/** 识别这么久还没开始录音，就当它用不了 */
const EAR_WAIT_MS = 20_000
/** 听到开口到手指点下去 */
const TAP_LAG_MS = 300
/** 听完一句到开始打字 */
const TYPE_LAG_MS = 1500
const CHOICES = 8
const FIND_HINT = '听到哪句开口，就点哪句'
/** 翻译途中隔这么久存一次，应用被关掉也不白译 */
const SAVE_EVERY_MS = 15_000
const TRIM_MAX_MS = 3000
const TEST_NET_MS = 20_000
const TEST_MIC_MS = 15_000
const STATUS_MS = 2500
const NO_MIC = '没有麦克风权限'
const BY_RHYTHM = '改听说话的节奏，约 2 到 5 分钟'

/** state() 会把字面量放宽成 string，这里保留具体取值 */
const choice = <T extends string>(value: T) => state(value) as unknown as State<T>
let slept = 0, wallGap = Date.now() - performance.now()
const now = () => performance.now() + slept
/** 补上休眠的时间，返回补了多少毫秒。墙上时钟往回拨是系统在校时，不跟；往前跳的分不出是校时还是休眠，都补，漏掉休眠会越走越慢 */
function catchUp(): number {
  const before = performance.now(), wall = Date.now(), after = performance.now()
  // 两次读数中间被打断，这次不算
  if (after - before > 5) return 0
  const more = wall - after - wallGap
  wallGap += more
  if (more < SLEPT_MS) return 0
  slept += more
  return Math.round(more)
}
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
const netFetch: FetchLike = (url, init) => fetch(url, init as Parameters<typeof fetch>[1])

const posterBytes = async (url: string): Promise<ArrayBuffer> => {
  const response = await fetch(url)
  if (!response.ok) throw new Error('poster')
  return response.arrayBuffer()
}

const codeOf = (error: unknown): string => String((error as {code?: unknown} | null)?.code ?? '')

function reason(error: unknown): string {
  if (error instanceof AppError) return error.message
  const code = (error as {code?: unknown} | null)?.code
  return typeof code === 'string' ? `出错了（${code}）` : '出错了，请重试'
}

function within(work: Promise<void>, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    void work.then(() => { clearTimeout(timer); resolve() })
  })
}

/** 每次出字早晚不一，取中间的 */
const middle = (list: readonly number[]) => [...list].sort((a, b) => a - b)[list.length >> 1]!
const aheadBy = (ms: number) => `${ms > 0 ? '提前' : '推后'} ${(Math.abs(ms) / 1000).toFixed(1)} 秒`

const micKey = (s: AudioSource) => `${s.sourceId}/${s.channelId}`

/** 字幕库会标明译自哪种语言。原文不是这种语言的，都是网站逐行机翻的 */
function machineMade(match: LibraryMatch, zh: number, to: Lang): boolean { return zh > 0 && !LANGUAGES[to].source.test(match.sourceLanguage) }

/** 「更多」最下面那行：这份字幕是怎么来的 */
function sourceNote(found: {note: string; human: boolean; independent: number; fixed: number; doubtful: number; zh: readonly unknown[]}, to: Lang): string {
  return [
    found.note,
    found.independent > 1 && found.fixed ? `比对后改正 ${found.fixed} 处` : '',
    found.independent > 1 && found.doubtful ? `${found.doubtful} 处各版本说法不一` : '',
    found.human && found.zh.length ? `${called(to)}用的是现成的字幕` : '',
  ].filter(Boolean).join('。')
}

const spoken = (track: {from?: Lang} | null) => track?.from ?? SPOKEN
const shown = (track: {to?: Lang} | null) => track?.to ?? SHOWN

/** 零星几条没有中文不提示，大片缺失才提示翻译 */
function missingZh(track: Track): boolean {
  const en = track.cues.filter(c => c.en)
  return en.length > 0 && en.filter(c => !c.zh).length > en.length * 0.05
}

export type Tone = 'idle' | 'listen' | 'good' | 'warn'
/** 一根柱子是全片的七十二分之一，高低是这段里说话的多少；played 之前的已经放过 */
export interface Strip {key: string; bars: readonly number[]; played: number}
const BARS = 72

function dialogueBars(track: Track): number[] {
  const each = track.durationMs / BARS, said = Array<number>(BARS).fill(0)
  for (const {start, end} of track.cues) {
    for (let i = Math.max(0, Math.floor(start / each)); i < BARS && i * each < end; i++) said[i]! += Math.min(end, (i + 1) * each) - Math.max(start, i * each)
  }
  const most = Math.max(1, ...said)
  return said.map(ms => ms / most)
}

type OnFrame = (bytes: Uint8Array, rate: number, channels: number, offset: number) => void

/** 麦克风给的原始数据换成单声道，并留意中间有没有丢 */
function monoFrames(onPcm: (pcm: Int16Array, rate: number) => void, onGap: () => void): OnFrame {
  let expected = 0, odd = 0
  return (bytes, rate, channels, offset) => {
    const all = new Int16Array(bytes.slice().buffer, 0, bytes.byteLength >> 1)
    const length = Math.floor(all.length / channels)
    // 无线传输丢了一段，后面的声音要重新计时。连续对不上说明宿主的编号不是这个含义，就不再看它
    if (odd < 3 && expected > 0 && offset !== expected) { odd++; if (offset > expected) onGap() } else if (odd < 3) odd = 0
    expected = offset + length
    if (channels === 1) { onPcm(all, rate); return }
    const mono = new Int16Array(length)
    for (let i = 0; i < length; i++) mono[i] = all[i * channels]!
    onPcm(mono, rate)
  }
}

export class CinemaApp {
  settings: Settings = {...DEFAULTS}

  readonly view = {
    captionZh: state(''), captionEn: state(''), showEnglish: state(false),
    fontSize: state(28), zhHeight: state(76), captionTop: state(120),
    menuOpen: state(false), menuNote: state(''), menuTop: state(8), status: state(''),
  }
  readonly phone = {
    page: choice<PageName>('home'), dark: state(false), darkAsk: state(false), busy: state(''),
    translating: state(''), translated: state(0), error: state(''),
    /** 报错旁边给「去填密钥」 */
    errorKey: state(false),
    entries: state<Entry>([]), resume: state(''), resumeTime: state(''), resumeAt: state(0), title: state(''), mode: choice<'none' | 'track'>('none'),
    playing: state(false), begun: state(false), position: state('0:00:00'), total: state(''), heard: state(''),
    /** 状态行：一句短话，加一个说明好坏的图标 */
    sync: state(''), tone: choice<Tone>('idle'),
    /** 最近一次校准有十足把握。只有这时才显示绿勾 */
    sure: state(false),
    /** 麦克风现在的音量，和收尾录够了多少，都是 0 到 1 */
    level: state(0), heardFor: state(0),
    /** 雷鸟自带的识别不给音量，这时圈只表示还在听 */
    metered: state(false),
    /** 全片哪里有人说话，给进度条用；at 是放到哪里，0 到 1000 */
    strip: state<Strip>([]), at: state(0),
    from: choice<Lang>(SPOKEN), to: choice<Lang>(SHOWN), languages: state(''),
    /** 按钮上的「翻译成…」 */
    translateTo: state(''),
    /** 这部片的字幕不是现在选的语言，可以另译一份 */
    another: state(false),
    needsZh: state(false), machine: state(false), partial: state(false), removable: state(false), hasEn: state(false), listening: state(false),
    find: state(''), choices: state<LineChoice>([]), findNote: state(''),
    /** 选台词时翻到全片的哪里，0 到 1000 */
    browse: state(0), browseTime: state(''),
    trim: state(''), query: state(''), films: state<Film & {image?: string}>([]), matches: state<LibraryMatch>([]), source: state(''),
    fontSize: state(28), height: state(15), lines: state(2), showEnglish: state(false),
    apiKey: state(''), model: state(''), speechKey: state(''),
    provider: choice<Settings['provider']>('anthropic'), engine: choice<Settings['engine']>('host'), mic: choice<Settings['mic']>('phone'),
    results: state<Result>([]), micResults: state<Result>([]), steps: state(''), asrError: state(''), micError: state(''),
    /** 台词识别用不了，正在靠声音节奏慢慢找 */
    earDown: state(false), glassesOff: state(false),
    /** 校准好了，时间线不会再自己动 */
    locked: state(false), shift: state(''),
    /** 这份字幕按 23.976 帧做，影院里要走快一点 */
    paced: state(false), atHome: state(false),
    /** 识别能不能用：填没填密钥，在首页就要看得出来 */
    earReady: state(true),
  }

  private readonly clock = new PlaybackClock(now)
  private track: Track | null = null
  private bars: readonly number[] = []
  private testing = false
  /** 现在用的是搜到的哪一份，和换下来的那些。误点了要能原样换回去 */
  private used: LibraryMatch | null = null
  private spare = new Map<string, Track>()
  private entry: Entry | null = null
  private cursor: CueCursor | null = null
  private aligner: AutoAligner | null = null
  private session: ListenSession<Timer> | null = null
  private ticker: ReturnType<typeof setInterval> | undefined
  private due: Timer | undefined
  private dueAt = 0
  private latest = 0
  private limitTimer: Timer | undefined
  private menuTimer: Timer | undefined
  private previewTimer: Timer | undefined
  private previewing = false
  private lastSecond = -1
  private lastSaved = 0
  private fine: FineAligner | null = null
  private stopCapture: (() => Promise<void>) | null = null
  /** 上一次停录音的收尾。识别和录音共用麦克风，要等它结束才能开下一个 */
  private micIdle: Promise<void> = Promise.resolve()
  private fineTimer: ReturnType<typeof setInterval> | undefined
  /** 这次校准里已经认出影片放到哪里了 */
  private synced = false
  /** 校准时字幕已经在走：没听准之前不动它 */
  private keep = false
  /** 现在的位置是用户定的或认准过的。只听到一句相近的不算 */
  private trusted = false
  /** 这次校准的声音从什么时候录起 */
  private fineSince = 0
  private loudAt = 0
  private began = 0
  /** 波形从什么时候开始收尾，以及上一次的结果 */
  private settling: {since: number; asked: number; last: Miss | null; far: boolean} | null = null
  /** 第一次对上后波形不支持，可能是预告片里的话碰巧像。字幕先走着，再听一轮：同一处又对上才算数 */
  private doubt = false
  /** 隔了一轮，台词又认出同一处 */
  private twice = false
  /** 位置只是凭声音节奏找到的，没听出台词 */
  private byWave = false
  /** 字幕按 25 帧做 */
  private pal = false
  /** 台词认出的位置，波形最后没有把握时用它 */
  private heardAt: {offset: number; at: number} | null = null
  /** 校准完等空当再挪的目标位置，按 now() 的差值记 */
  private slide: {offset: number; at: number} | null = null
  /** 前一次校准的结果，和这一次比就知道影片速度 */
  private mark: {at: number; film: number; sure: boolean} | null = null
  /** 这部影片里手动提前或推后了多少。重新校准就清掉 */
  private shiftMs = 0
  private epoch = 0
  /** 语音识别在这台手机上用不了，只靠波形 */
  private earOut = false
  private retries = 0
  private earTimer: Timer | undefined
  private micTimer: Timer | undefined
  private micTries = 0
  private micNow: AudioSource | null = null
  /** 确实收到过声音的麦克风，之后优先用它 */
  private goodMic = ''
  private micTurn: Promise<void> = Promise.resolve()
  /** 听台词时麦克风连着断了几次 */
  private losses = 0
  private earRetry: Timer | undefined
  private earRetries = 0
  private glassesTimer: Timer | undefined
  private micOpened = 0
  /** 最近一次收到真实声音的时间；0 表示现在没有在录 */
  private lastSound = 0
  private seeking = false
  /** 波形找到的位置，等第二次印证 */
  private found: {offset: number; at: number} | null = null
  private cloudNote = ''
  private names: string[] = []
  private readonly tail = new Map<string, {text: string; at: number; words: number}>()
  private steps: string[] = []
  /** 听到半句时先认出的位置 */
  private early: {id: string; offset: number; all: number[]; words: number} | null = null
  /** 临时用不了的识别什么时候再试；0 表示要用户改了设置才行 */
  private earBackAt = 0
  private hunts = 0
  /** 刚开就断的次数 */
  private drops = 0
  /** 正在校准，用户也没有停掉它。回到前台时可以接着听 */
  private wanted = false
  /** 用户没给麦克风权限，不要每次操作都再问 */
  private micDenied = false
  private statusTimer: Timer | undefined
  private lastResume: Resume | null = null
  /** 同时只译一部。drop：影片已删或已换，译完也不能写回去 */
  private job: {id: string; stop: AbortController; drop: boolean; writing: Promise<void>} | null = null

  async init(): Promise<void> {
    this.settings = await loadSettings()
    this.pushSettings()
    this.pushFields()
    const p = this.phone
    p.find.subscribe(text => this.searchTyped(text))
    let from = p.page.get()
    p.page.subscribe(page => {
      if (from === 'service') { this.keepFields(); this.tryEar() }
      if (from === 'display') this.endPreview()
      from = page
      if (page === 'home') this.offerResume()
      if (page === 'display') this.preview({})
    })
    p.mode.subscribe(() => this.paintStatus())
    p.playing.subscribe(() => { this.paintStatus(); if (this.previewing) this.limitPreview() })
    p.hasEn.subscribe(() => this.paintStatus())
    p.listening.subscribe(() => this.paintStatus())
    await this.refresh()
    this.lastResume = (await storage.get('resume').catch(() => null)) as Resume | null
    this.offerResume()
    this.paintStatus()
    void this.fillPosters().catch(() => undefined)
  }

  private async refresh(): Promise<void> {
    try {
      this.phone.entries.set((await listEntries()).map(e => ({...e, ...this.pictured(e.poster)})))
      void this.showPosters()
    } catch (e) { this.fail('片单读取失败：' + reason(e)) }
  }

  /** 图片先载好再放进界面。载不出来就一直是占位图标 */
  private readonly pictures = new Map<string, Promise<string>>()
  private readonly ready = new Map<string, string>()
  private pictured(source: string | undefined): {image?: string} {
    const image = source && this.ready.get(source)
    return image ? {image} : {}
  }
  private picture(source: string): Promise<string> {
    let loading = this.pictures.get(source)
    if (!loading) {
      loading = (async () => imageLoader.load(source).result)().then(image => { this.ready.set(source, image); return image }, e => {
        this.trace('poster fail', errorDetail(e).slice(0, 80))
        this.pictures.delete(source)
        return ''
      })
      this.pictures.set(source, loading)
    }
    return loading
  }
  private async showPosters(): Promise<void> {
    const {entries, films} = this.phone
    const missing = [...entries.get(), ...films.get()].filter(x => x.poster && !x.image).map(x => x.poster!)
    if (!missing.length) return
    const images = await Promise.all(missing.map(source => this.picture(source)))
    if (!images.some(Boolean)) return
    entries.set(entries.get().map(e => ({...e, ...this.pictured(e.poster)})))
    if (films.get().length) films.set(films.get().map(f => ({...f, ...this.pictured(f.poster)})))
  }

  private say(tone: Tone, text: string): void { this.phone.tone.set(tone); this.phone.sync.set(text) }
  private fail(message: string, needsKey = false): void { this.phone.errorKey.set(needsKey); this.phone.error.set(message) }
  dismissError(): void { this.phone.error.set('') }

  /**
   * 编译器会在含有 Toast.show 的函数第一行取当前界面，等过网络再进这样的函数就会抛错。
   * 所以后面才发生的提示写进 notice，由点按时就开始的 busy 来弹
   */
  private notice = ''
  private async busy(label: string, work: () => Promise<void>): Promise<void> {
    const doing = this.phone.busy.get()
    if (doing) { Toast.show(doing.replace(/…$/, '') + '，请稍等', {replace: true}); return }
    this.phone.error.set('')
    this.phone.busy.set(label)
    try { await work() } catch (e) {
      // 没归类的错误，界面上只有一句「出错了」，原因要留在记录里
      if (!(e instanceof AppError)) this.trace('failed', `${label} ${errorDetail(e)}`.slice(0, 160))
      this.fail(reason(e), codeOf(e) === 'AUTH')
    } finally { this.phone.busy.set('') }
    const notice = this.notice
    this.notice = ''
    if (notice) Toast.show(notice)
  }

  // ---------- 选片 ----------

  open(entry: Entry): Promise<void> {
    return this.busy('正在打开字幕…', async () => {
      const track = await loadTrack(entry)
      this.leave()
      if (!this.left(entry)) this.inCinema()
      this.use(track, entry)
      this.phone.page.set('play')
      this.restore(entry)
    })
  }

  /** 首页「继续放映」 */
  resume(): Promise<void> {
    const entry = this.phone.entries.get().find(e => e.id === this.lastResume?.id)
    return entry ? this.open(entry) : Promise.resolve()
  }

  /** 删掉正在看的这一部 */
  remove(): Promise<void> {
    return this.busy('正在删除…', async () => {
      const entry = this.entry
      if (!entry || entry.builtIn) return
      this.entry = null
      this.leave()
      await this.abandon(entry.id)
      await removeTrack(entry)
      if (this.lastResume?.id === entry.id) this.forget()
      await this.refresh()
      this.phone.page.set('home')
    })
  }

  private use(track: Track, entry: Entry): void {
    this.track = track
    this.names = properNames(track)
    this.entry = entry
    this.cursor = new CueCursor(holdForReading(track.cues))
    this.aligner = null
    this.startOver()
    this.mark = null
    this.trusted = false
    this.phone.locked.set(false)
    catchUp()
    this.clock.pause()
    this.clock.seek(0)
    const p = this.phone
    this.pal = cutAt25(track.cues)
    this.pace()
    p.hasEn.set(entry.hasEn)
    p.mode.set('track')
    p.title.set(track.title)
    p.total.set(formatTime(track.durationMs))
    this.bars = dialogueBars(track)
    p.sure.set(false)
    p.removable.set(!entry.builtIn)
    this.flags(track)
    this.hint()
    this.showPosition()
    this.startTicker()
  }

  /** 还没开始时，状态行说下一步该做什么 */
  private hint(): void {
    if (this.phone.needsZh.get()) this.say('warn', `还没有${called(shown(this.track))}`)
    else if (this.phone.hasEn.get()) this.say('idle', '有人说话时，点「校准」')
    else this.say('warn', `没有${called(spoken(this.track))}，不能自动校准`)
  }

  private flags(track: Track): void {
    const waited = this.phone.needsZh.get()
    const partial = track.translated !== undefined, missing = missingZh(track)
    this.phone.partial.set(partial)
    this.phone.needsZh.set(missing && !partial)
    this.phone.machine.set(track.zhMachine === true && !missing && !partial)
    this.phone.another.set(this.other(track))
    this.phone.translateTo.set(`翻译成${called(this.other(track) ? this.settings.to : shown(track))}`)
    if (waited && !this.phone.needsZh.get() && !this.phone.begun.get() && !this.phone.listening.get()) this.hint()
  }

  /** 现在选的语言和这部片存的不一样，而且有原文可译 */
  private other(track: Track): boolean {
    const to = this.settings.to
    return shown(track) !== to && !sameSpeech(spoken(track), to) && track.cues.some(c => c.en)
  }

  chooseLanguage(change: {from?: Lang; to?: Lang}): void {
    this.update(change)
    if (this.track) this.flags(this.track)
  }

  importFile(): Promise<void> {
    return this.busy('正在读取字幕…', async () => {
      let got: Awaited<ReturnType<typeof importFromPhone>>
      try { got = await importFromPhone({from: this.settings.from, to: this.settings.to}) } catch (e) { this.trace('import', codeOf(e)); throw e }
      if (!got) return
      const {track, note, warning} = got
      let opened: boolean
      try { opened = await this.adopt(sameSpeech(shown(track), SHOWN) && isMachineChinese(track.cues) ? {...track, zhMachine: true} : track) } catch (e) {
        throw codeOf(e) === 'RESOURCE_LIMIT' ? new AppError('FULL', '存不下这份字幕。删掉几部看过的影片再试。') : e
      }
      if (note) Toast.show(note)
      if (opened && warning) this.fail(warning)
    })
  }

  /** 影院每秒放 24 帧，网上的字幕多按 23.976 帧做，一小时差 3.6 秒。在家放的片子和字幕一样快 */
  private pace(): void {
    const speed = this.track ? cinemaSpeed(this.track) : 1
    this.phone.paced.set(speed !== 1)
    this.clock.setRate(this.settings.atHome ? 1 : speed)
  }

  /** 「家里」只管这一场。今晚在电脑上试过，明天去影院不能还按家里的速度走 */
  private inCinema(): void { if (this.settings.atHome) this.update({atHome: false}) }

  setAtHome(atHome: boolean): void {
    this.update({atHome})
    this.pace()
    this.persist(true)
  }

  /** 存下并打开。返回 false 表示用户已经去了别的页面，只存不打开 */
  private async adopt(track: Track, poster?: string): Promise<boolean> {
    await this.abandon(track.id)
    const entry = await saveTrack(track, poster)
    await this.refresh()
    void this.fillPosters().catch(() => undefined)
    if (this.phone.page.get() !== 'home') { this.notice = '字幕准备好了，在首页'; return false }
    this.leave()
    this.inCinema()
    this.use(track, entry)
    this.phone.page.set('play')
    return true
  }

  /** 先认出是哪部片，再去找字幕。拿不准是哪部时列出来让用户点 */
  search(): Promise<void> {
    return this.busy('正在搜索…', async () => {
      const query = this.phone.query.get().trim(), thisYear = new Date().getFullYear()
      if (!query) throw new AppError('INPUT', '先写片名')
      this.phone.films.set([])
      const films = await suggestFilms(query, netFetch, thisYear), film = sureFilm(query, films, thisYear)
      if (film) return this.fetchFilm(film)
      if (films.length) { this.phone.films.set(films); void this.showPosters(); return }
      if (isChinese(query) || !/[a-z\d]/i.test(query)) throw new AppError('NOT_FOUND', `没认出「${query}」。换个叫法，或者写英文片名，例如 Inception 2010。`)
      if (!await this.findSubtitles(filmQueries(query, thisYear))) throw new AppError('NOT_FOUND', `没找到「${query}」的字幕。检查英文片名，或在后面加上映年份，例如 Inception 2010。`)
    })
  }

  /** 点了候选里的一部 */
  choose(film: Film): Promise<void> {
    return this.busy('正在搜索…', () => this.fetchFilm(film))
  }

  private async fetchFilm(film: Film): Promise<void> {
    const {title, year} = film
    if (!await this.findSubtitles(year ? [{title, year}] : [{title}], film)) throw new AppError('NOT_FOUND', `字幕库里还没有《${title}》。刚上映的片子常要等几天，也可以点右上角加号导入。`)
  }

  /** 到字幕库里找，多份互相核对后自动选一份。返回 false 表示都没有 */
  private async findSubtitles(tries: FilmQuery[], film?: Film): Promise<boolean> {
    const {from, to} = this.settings, languages = {from, to}
    for (const {title, year} of tries) {
      let found: Awaited<ReturnType<typeof autoPick>>
      try { found = await autoPick(title, netFetch, text => this.phone.busy.set(text + '…'), {year, from, to}) } catch (e) {
        if (codeOf(e) === 'NOT_FOUND') continue
        throw e
      }
      const real = found.match.year ?? year
      // 同一部片再搜一次就更新原来那条，自己译过的留着
      const old = this.phone.entries.get().find(e => !e.builtIn && !e.ownZh && e.id.startsWith('lib') && e.title === title && e.year === real && spoken(e) === from && shown(e) === to)
      const track = toTrack({
        id: old?.id ?? `lib${Date.now()}`, title, ...(real ? {year: real} : {}), ...spokenAndShown(languages), zhMachine: found.zh.length > 0 && !found.human, jumpy: !found.steady,
      }, mergeBilingual(found.zh, found.en))
      const opened = await this.adopt(track, film ? await savePoster(film, posterBytes) : undefined)
      this.phone.films.set([])
      if (!opened) return true
      this.phone.source.set(sourceNote(found, to))
      this.phone.matches.set(found.alternatives.slice(0, 6))
      this.used = found.match
      return true
    }
    return false
  }

  /** 给还没有海报的影片补一张。只在认得准时补，配错海报比没有更糟 */
  private async fillPosters(): Promise<void> {
    const thisYear = new Date().getFullYear()
    for (const entry of this.phone.entries.get().filter(e => !e.builtIn && e.poster === undefined).slice(0, 8)) {
      const query = entry.year ? `${entry.title} ${entry.year}` : entry.title
      const films = await suggestFilms(query, netFetch, thisYear)
      // 一部也没有，可能只是没网，下次再试
      if (!films.length) continue
      const film = sureFilm(query, films, thisYear)
      const poster = film ? await savePoster(film, posterBytes) : ''
      if (film && !poster) continue
      await setPoster(entry.id, poster)
      this.phone.entries.set(this.phone.entries.get().map(e => e.id === entry.id ? {...e, poster} : e))
      void this.showPosters()
    }
  }

  /** 自动选的不合适时，换成列表里的另一份。放映中换，位置接着走 */
  swap(match: LibraryMatch): Promise<void> {
    return this.busy('正在换字幕…', async () => {
      const before = this.track, old = this.entry
      if (!before || !old) return
      const others = this.phone.matches.get().filter(m => m.page !== match.page)
      const kept = this.spare.get(match.page), pair = kept ? null : await fetchPair(match, netFetch, {from: spoken(before), to: shown(before)})
      // 影片说的就是想看的语言，原话直接当字幕
      if (pair && sameSpeech(spoken(before), shown(before))) pair.zh = pair.en
      const id = old.builtIn || (this.track ?? before).ownZh ? `lib${Date.now()}` : old.id
      const track = kept ? {...kept, id} : toTrack({
        id, title: before.title, ...(before.year ? {year: before.year} : {}), ...(before.from ? {from: before.from} : {}), ...(before.to ? {to: before.to} : {}),
        zhMachine: !sameSpeech(spoken(before), shown(before)) && machineMade(match, pair!.zh.length, shown(before)), jumpy: true,
      }, mergeBilingual(pair!.zh, pair!.en))
      // 等下载的时候用户已经离开这部片
      if (this.entry?.id !== old.id) return
      await this.abandon(id)
      const entry = await saveTrack(track)
      await this.refresh()
      if (this.entry?.id !== old.id) return
      this.slideNow()
      const at = this.clock.position(), running = this.clock.isRunning(), previous = this.used, spare = this.spare
      // 自己译过的那份还在首页，不用再留
      if (previous && id === old.id) spare.set(previous.page, before)
      this.leave()
      this.use(track, entry)
      this.phone.source.set('已换成：' + match.name)
      this.phone.matches.set(previous && id === old.id ? [previous, ...others] : others)
      this.used = match
      this.spare = spare
      if (at < 1000) return
      if (running) this.clock.start(at)
      else this.clock.seek(at)
      this.phone.playing.set(running)
      this.showPosition()
      if (running) this.fromHere()
    })
  }

  private translator(): TranslatorConfig {
    const s = this.settings, p = PROVIDERS[s.provider], apiKey = s.keys[s.provider]
    if (!apiKey) throw new AppError('AUTH', `翻译要用你自己的 ${p.label} 密钥。`)
    return {protocol: p.protocol, baseUrl: p.baseUrl, apiKey, model: s.models[s.provider] || p.model}
  }

  stopTranslate(): void { this.job?.stop.abort() }

  /** 这部片要删掉或换掉，正在进行的翻译作废 */
  private async abandon(id: string): Promise<void> {
    const job = this.job
    if (job?.id !== id) return
    job.drop = true
    job.stop.abort()
    await job.writing
  }

  /** 在后台翻译，期间可以照常用别的功能 */
  async translateTrack(): Promise<void> {
    const track = this.track
    if (!track) return
    if (this.job) { Toast.show('还有一部影片正在翻译', {replace: true}); return }
    this.phone.error.set('')
    let config: TranslatorConfig
    try { config = this.translator() } catch (e) { this.fail(reason(e), true); return }
    // 换一种语言就另存一份，原来译好的留着
    const from = spoken(track), another = this.other(track), to = another ? this.settings.to : shown(track)
    const id = this.entry?.builtIn || another && track.cues.some(c => c.zh) ? `own${Date.now()}` : track.id
    const job = this.job = {id, stop: new AbortController(), drop: false, writing: Promise.resolve()}
    const replaceZh = track.zhMachine === true && !another
    const source = another ? track.cues.filter(c => c.en).map(({zh: _, ...cue}) => cue) : track.cues
    let latest = source, done = new Set<number>(another ? [] : track.translated ?? []), changed = false, saving: Timer | undefined
    const write = async (finished: boolean): Promise<void> => {
      if (job.drop) return
      const {translated: _, to: _to, ...rest} = track
      const next: Track = {...rest, ...spokenAndShown({from, to}), id, cues: latest, ownZh: true, zhMachine: replaceZh && !finished, ...(finished ? {} : {translated: [...done]})}
      const entry = await saveTrack(next)
      if (job.drop || this.track !== track && this.entry?.id !== id) return
      // 只换字幕内容，不动时间
      this.track = next
      this.entry = entry
      this.cursor = new CueCursor(holdForReading(next.cues))
      this.phone.removable.set(true)
      this.flags(next)
    }
    const save = (finished: boolean): Promise<void> => {
      const writing = job.writing.then(() => write(finished))
      job.writing = writing.catch(() => undefined)
      return writing
    }
    this.phone.translated.set(0)
    this.phone.translating.set(`《${track.title}》先通读全片`)
    try {
      const all = await translateCues(source, {title: track.title}, config, {
        fetch: netFetch, signal: job.stop.signal,
        onProgress: (n, total) => { this.phone.translating.set(`《${track.title}》正在翻译`); this.phone.translated.set(Math.round(n / total * 1000)) },
        onBatch: (cues, ids) => {
          latest = cues; done = new Set(ids); changed = true
          saving ??= setTimeout(() => { saving = undefined; void save(false).catch(() => undefined) }, SAVE_EVERY_MS)
        },
      }, {replaceZh, done, from, to})
      latest = all
      clearTimeout(saving)
      // 漏得多就留着「接着翻译」，零星几条不再打扰
      await save(all.fallbackCount <= source.length * 0.02)
      Toast.show(`《${track.title}》译好了`)
    } catch (e) {
      clearTimeout(saving)
      // 中途失败也保留已译部分，下次接着译
      if (changed) await save(false).catch(() => undefined)
      if (job.drop) return
      if (job.stop.signal.aborted) Toast.show(changed ? '已停止，译好的部分留着，下次接着译' : '已停止翻译')
      else this.fail(reason(e) + (changed ? '。译好的部分已保存，可以接着译。' : ''), codeOf(e) === 'AUTH')
    } finally {
      this.job = null
      this.phone.translating.set('')
      await this.refresh()
    }
  }

  // ---------- 播放和对时 ----------

  toggle(): void {
    if (this.clock.isRunning()) {
      this.slideNow()
      this.clock.pause()
      this.wanted = false
      this.quiet()
      // 停过以后，之前的声音和位置都对不上后面的了
      this.fine = null
      this.mark = null
      this.say('idle', '已暂停')
    } else {
      if (this.track && this.clock.position() > this.track.durationMs) this.clock.seek(0)
      this.clock.resume()
      this.showPosition()
      // 影院里影片没有停，暂停多久就差多久，要重新找位置
      this.fromHere()
    }
    this.phone.playing.set(this.clock.isRunning())
    this.persist(true)
    this.tick()
  }

  /** 微调只动这一次放映。点了「以后都这样」才记下来 */
  nudge(ms: number): void {
    this.slideNow()
    this.clock.nudge(ms)
    if (Math.abs(ms) <= 1000) this.setShift(this.shiftMs + ms)
    // 差这么多说明位置本来就不对
    else if (this.clock.isRunning()) { this.startOver(); this.fromHere() }
    this.persist(true)
    this.tick()
    this.showPosition()
  }

  private setShift(ms: number): void {
    this.shiftMs = ms
    this.phone.shift.set(ms ? aheadBy(ms) : '')
  }

  /** 每次都差这么多，多半是眼镜显示慢，记下来以后都用 */
  keepShift(): void {
    const trimMs = this.settings.trimMs + this.shiftMs
    if (Math.abs(trimMs) > TRIM_MAX_MS) { Toast.show('最多记住 3 秒，差得更多请重新校准', {replace: true}); return }
    this.setShift(0)
    this.update({trimMs})
    this.persist(true)
  }

  /** 撤掉这次的微调 */
  resetTrim(): void {
    if (!this.shiftMs) return
    this.slideNow()
    this.clock.nudge(-this.shiftMs)
    this.setShift(0)
    this.persist(true)
    this.tick()
  }

  /** 撤掉一直记着的那份 */
  forgetTrim(): void {
    this.slideNow()
    this.clock.nudge(-this.settings.trimMs)
    this.update({trimMs: 0})
    this.persist(true)
    this.tick()
  }

  /** 第一次先说清楚不能锁屏 */
  enterDark(): void { (this.settings.darkTold ? this.phone.dark : this.phone.darkAsk).set(true) }
  confirmDark(): void {
    this.phone.darkAsk.set(false)
    this.update({darkTold: true})
    this.phone.dark.set(true)
  }

  // ---------- 听到哪句点哪句 ----------

  /** 打字时那句台词早就过去了，要补上打字花的时间 */
  private typedAt = 0

  openFind(): void {
    if (!this.track) return
    this.phone.find.set('')
    this.linesHere()
    this.phone.page.set('find')
  }

  /** 列出现在位置附近的台词 */
  linesHere(): void {
    if (!this.track) return
    this.typedAt = 0
    this.phone.findNote.set(FIND_HINT)
    this.linesAt(this.clock.position() - this.settings.trimMs - 3000)
  }

  private linesAt(ms: number): void {
    if (!this.track) return
    const {cues, durationMs} = this.track, list = linesFrom(cues, ms, CHOICES)
    this.phone.choices.set(list.length ? list : linesBefore(cues, Infinity, CHOICES))
    const at = Math.round(Math.min(1, Math.max(0, ms / durationMs)) * 1000)
    // 正在拖的时候不能回写，会作废这次拖动
    if (this.phone.browse.get() !== at) this.phone.browse.set(at)
    this.phone.browseTime.set(formatTime(Math.max(0, ms)))
  }

  /** 拖动只换下面的列表，点中一句才改时间 */
  browse(at: number): void {
    if (!this.track) return
    this.typedAt = 0
    this.phone.findNote.set(FIND_HINT)
    this.linesAt(at / 1000 * this.track.durationMs)
  }

  /** 列表不会自己滚动，免得手指落下时换了一句 */
  moreLines(later: boolean): void {
    const track = this.track, list = this.phone.choices.get()
    if (!track) return
    const next = later ? linesFrom(track.cues, (list[list.length - 1]?.end ?? -1) + 1, CHOICES) : linesBefore(track.cues, list[0]?.start ?? 0, CHOICES)
    if (!next.length) return
    this.phone.choices.set(next)
    this.phone.browse.set(Math.round(Math.min(1, next[0]!.start / track.durationMs) * 1000))
    this.phone.browseTime.set(formatTime(next[0]!.start))
  }

  private searchTyped(text: string): void {
    const track = this.track
    if (!track || this.phone.page.get() !== 'find') return
    if (!text.trim()) { if (this.typedAt) this.linesHere(); return }
    if (!this.typedAt) this.typedAt = now()
    const near = this.clock.isRunning() ? this.clock.position() - this.settings.trimMs : undefined
    const hits = searchLines(track.cues, text, CHOICES, near)
    this.phone.choices.set(hits)
    this.phone.findNote.set(hits.length ? '点刚才听到的那句' : '没找到，换两个词试试')
  }

  pickLine(line: LineChoice): void {
    const track = this.track
    if (!track) return
    const searched = this.typedAt > 0 && this.phone.find.get().trim() !== ''
    const film = searched ? line.end + TYPE_LAG_MS + now() - this.typedAt : line.start + TAP_LAG_MS
    this.quiet()
    this.phone.error.set('')
    this.clock.start(film + this.settings.trimMs)
    this.startOver()
    this.micTries = 0
    this.phone.playing.set(true)
    // 点的是正在说的那句，误差只有几百毫秒，用波形收一下就好；搜出来的只是大概位置
    if (searched || this.micDenied) this.fromHere()
    else {
      this.phone.locked.set(false)
      this.phone.sure.set(false)
      this.wanted = this.keep = true
      this.recognized(this.here())
    }
    this.persist(true)
    this.tick()
    if (searched) {
      this.typedAt = 0
      this.phone.find.set('')
      this.linesAt(film - 1000)
      this.phone.findNote.set('到附近了。再点一次刚开口的那句就准')
      return
    }
    this.phone.page.set('play')
  }

  /** 从这个影片时间开始走 */
  seekTo(ms: number): void {
    if (!this.track) return
    this.phone.error.set('')
    this.quiet()
    this.clock.start(ms + this.settings.trimMs)
    this.startOver()
    this.phone.playing.set(true)
    this.fromHere()
    this.persist(true)
    this.tick()
  }

  /** 识别用不了时去改了设置：回来就用新的接着听，不用先停再点 */
  private tryEar(): void {
    // 试听还占着麦克风，它结束时会自己接着校准
    if (this.testing || !this.wanted || this.synced || this.earOut || this.session || !this.phone.earDown.get()) return
    this.phone.earDown.set(false)
    this.calibrate(true)
  }

  /** 没有英文的字幕只能自己对：没在走的时候可以拖进度条 */
  drag(at: number): void {
    if (!this.track || this.clock.isRunning()) return
    this.clock.seek(at / 1000 * this.track.durationMs)
    this.startOver()
    if (this.clock.position() < 1000 && this.lastResume?.id === this.entry?.id) this.forget()
    this.persist(true)
    this.showPosition()
  }

  /** 拖到一半被系统打断：位置没动，显示也要回来 */
  dragEnd(): void { this.showPosition() }

  /** 手指还没抬起：先把时间给人看 */
  dragging(at: number): void {
    if (this.track && !this.clock.isRunning()) this.phone.position.set(formatTime(at / 1000 * this.track.durationMs))
  }

  /** 影片时间比 now() 多多少，不含显示延迟 */
  private here(): number { return this.clock.position() - this.settings.trimMs - now() }

  /** 位置是新定的：之前录下的声音和微调都不算数了 */
  private startOver(): void {
    this.fine = null
    this.synced = false
    this.early = this.found = this.heardAt = this.slide = this.settling = null
    this.doubt = this.twice = false
    this.setShift(0)
  }

  /** 字幕已经在走，但只是个大概位置：能听就自动校准一次，不能听就照它走 */
  private fromHere(): void {
    this.trusted = true
    if (this.phone.hasEn.get() && !this.micDenied) this.calibrate(true)
    else if (this.micDenied) this.lock('warn', NO_MIC)
    else this.lock('idle', '按时间线走')
  }

  /** 停掉麦克风和校准用的定时器，字幕照走 */
  private quiet(): void {
    clearTimeout(this.limitTimer)
    clearTimeout(this.earRetry)
    this.stopListening()
    this.stopFine()
    this.phone.level.set(0)
    this.phone.metered.set(false)
    this.phone.heardFor.set(0)
  }

  stopSync(): void {
    if (this.clock.isRunning()) { this.lock('idle', '已停止校准，字幕照走'); return }
    this.wanted = false
    this.quiet()
    this.say('idle', '已停止校准')
  }

  /** 手机回到前台。锁屏时麦克风会被系统停掉，还没校准完就接着来 */
  wake(): void {
    if (this.phone.mode.get() !== 'track' || !this.wanted || this.phone.listening.get()) return
    this.micTries = 0
    this.drops = 0
    // 多半是锁屏打断的，下次进影院模式再提醒一次
    if (this.settings.darkTold) this.update({darkTold: false})
    this.calibrate(true)
  }

  /** 识别恢复或该再听一轮了 */
  private listenAgain(): void {
    if (this.synced) return
    this.earOut = false
    this.calibrate(true)
  }

  /**
   * 校准一次：听几句台词认出位置，用波形收掉最后一点误差，然后关掉麦克风，之后只按时间线走。
   * 字幕已经在走的话，听准之前不动它。auto：不是用户点的，重试次数接着算。
   */
  calibrate(auto = false): void {
    const track = this.track
    if (!track || !this.phone.hasEn.get()) return
    this.quiet()
    this.phone.error.set('')
    if (!this.aligner) this.aligner = new AutoAligner(track)
    this.aligner.reset()
    this.trace('start', auto ? 'auto' : 'manual')
    this.slideNow()
    this.phone.locked.set(false)
    this.phone.sure.set(false)
    this.wanted = true
    const keep = this.clock.isRunning() && this.trusted
    // 自动重试接着算时间，不然没有信号时会一直听下去
    if (!auto || !keep || !this.keep) this.began = now()
    this.keep = keep
    this.synced = false
    this.early = this.found = this.heardAt = this.settling = null
    // 影院信号时好时坏，用户再点一次就再连一次
    if (!auto && this.settings.engine === 'cloud') this.earOut = false
    if (!auto) { this.fine = null; this.doubt = this.twice = false; this.hunts = 0; this.micTries = 0; this.drops = 0; this.goodMic = ''; this.losses = 0; this.micDenied = false; this.phone.earDown.set(false) }
    if (!this.fine) this.freshFine(track)
    if (this.earOut) { this.startFine(); this.waitEar(); return }
    this.retries = 0
    this.say('listen', this.keep ? '正在重新校准，字幕照走' : '正在听台词')
    this.limitTimer = setTimeout(() => this.coarseFailed(), LISTEN_LIMIT_MS)
    this.listen()
  }

  private onHeard(heard: Heard): void {
    this.phone.heard.set(heard.text)
    this.phone.earDown.set(false)
    this.phone.asrError.set('')
    this.earRetries = 0
    this.losses = 0
    this.trace(heard.isFinal ? 'final' : 'part', heard.text.split(/\s+/).length)
    this.retries = 0
    if (!this.aligner) return
    if (this.peek(heard) || !heard.isFinal) return
    const result = this.aligner.feed(heard)
    if (result.status !== 'locked' || result.offsetMs === undefined) {
      if (result.status === 'candidate' && !this.early) this.say('listen', '听到相近的，再等一句')
      return
    }
    // 整句的文字到得更晚，和半句认出的是同一处就不拿它覆盖
    const same = !!this.early && Math.abs(this.early.offset - result.offsetMs) < EARLY_AGREE_MS
    const offset = same ? middle(this.early!.all) : result.offsetMs
    const samples = result.samples ?? 1
    // 字幕已经在走时，要几句互相印证才动它，免得听错一句就跳开
    if (samples >= (this.keep && !heard.clip ? 3 : 2)) { this.recognized(offset); return }
    if (this.keep || this.doubt) return
    this.place(offset)
    this.phone.playing.set(true)
    this.say('listen', '对上了，再确认一句')
  }

  /** 一句话没说完就先定位，换一句再认出同一个位置才算对上。返回 true 表示已经对上 */
  private peek(heard: Heard): boolean {
    // 声音积压后才识别出来的，到得有多晚说不准，等整句带着录音时间再说
    if (this.synced || heard.delayed) return false
    // 对白常常一句只有三五个词，连着前几句一起认才够独特
    const old = this.tail.get(heard.id), words = heard.text.split(/\s+/).length
    // 记住最后一个词是什么时候冒出来的：整句的录音止点会把后面的配乐也算进去
    const grew = old && words <= old.words ? old.at : heard.at
    this.tail.set(heard.id, {text: heard.text, at: grew, words})
    for (const [id, t] of this.tail) if (heard.at - t.at > TAIL_MS) this.tail.delete(id)
    // 已经用来定位的那一句不能再拿来给自己作证
    const before = [...this.tail].filter(([id]) => id !== heard.id && id !== this.early?.id).map(([, t]) => t.text)
    // 整段识别的结果来得晚，要按录音时间算
    const at = Math.min(heard.clip?.end ?? Infinity, grew - TEXT_LAG_MS)
    // 前面听错的话会拖累这一句，所以从只看这一句开始，一句一句往前加
    let p: ReturnType<AutoAligner['peek']>
    for (let i = before.length; !p && i >= 0; i--) p = this.aligner?.peek(heard.text, at, before.slice(i).join(' '))
    if (!p) return false
    const seen = this.early
    const same = !!seen && Math.abs(seen.offset - p.offsetMs) < EARLY_AGREE_MS
    if (seen && same) seen.all.push(p.offsetMs)
    // 还是同一句：只看定位之后新说出的词，它们单独也认到这里才算确认
    if (seen && same && seen.id === heard.id) {
      const more = this.aligner?.peek(heard.text.split(/\s+/).slice(seen.words).join(' '), at)
      if (!more || Math.abs(more.offsetMs - seen.offset) >= EARLY_AGREE_MS) return false
    }
    if (!seen || !same) {
      this.early = {id: heard.id, offset: p.offsetMs, all: [p.offsetMs], words}
      // 确认要靠新听到的话，不能拿同样的词再认一遍
      this.tail.clear()
      // 前后两次认的不一样，先不动，等下一句来定
      if (this.keep || this.doubt || seen) return false
      this.place(p.offsetMs)
      this.phone.playing.set(true)
      this.say('listen', '对上了，再确认一句')
      return false
    }
    this.recognized(middle(seen.all))
    return true
  }

  private coarseFailed(): void {
    this.stopListening()
    // 只有一句相近，后面再没对上：多半是预告片里的话，把字幕收起来接着找
    if (this.clock.isRunning() && !this.trusted && !this.doubt) this.withdraw()
    this.startFine()
    if (this.keep) { this.say('listen', '还没听准，接着听，字幕照走'); return }
    if (this.earOut || ++this.hunts > HUNTS) { this.say('listen', BY_RHYTHM); return }
    this.say('listen', '好像还没到正片，会接着听')
    clearTimeout(this.earRetry)
    this.earRetry = setTimeout(() => this.listenAgain(), HUNT_AGAIN_MS)
  }

  /** 最近一次校准的时刻，查真机问题用。只记时间和字数，不记台词 */
  private trace(...what: (string | number)[]): void {
    this.steps = [...(what[0] === 'start' ? [] : this.steps), [Date.now(), ...what].join(' ')].slice(-80)
    this.phone.steps.set(this.steps.join('\n'))
  }

  /** 认出影片放到哪里了。差得多就先挪过去，剩下几百毫秒交给波形 */
  private recognized(offset: number): void {
    this.synced = this.trusted = true
    this.stopListening()
    clearTimeout(this.limitTimer)
    const off = Math.abs(offset - this.here())
    this.twice = this.doubt && off < EARLY_AGREE_MS
    if (!(this.keep || this.twice) || off > EAR_SURE_MS) this.place(offset)
    this.doubt = false
    this.phone.playing.set(true)
    this.say('listen', '已对上，再听一会儿就校准好')
    this.heardAt = {offset, at: now()}
    this.byWave = false
    // 开始听得太早的话，前面多半是广告，不能拿来比
    if (now() - this.fineSince > FIRST_SOUND_MS) this.fine = null
    this.settling = {since: now(), asked: 0, last: null, far: false}
    this.startFine()
    if (!this.keep) this.flash('已对上')
  }

  /** 只在校准途中用：把字幕放到指定位置 */
  private place(offset: number): void {
    const target = now() + offset + this.settings.trimMs
    if (!this.clock.isRunning() || Math.abs(target - this.clock.position()) > SAME_MS) this.clock.start(target)
    this.setShift(0)
    this.trace('place', Math.round(target))
    this.persist(true)
    this.showPosition()
    this.tick()
  }

  /** 台词认出的位置，换算到 t 这一刻 */
  private heardOffset(t: number, speed = this.clock.rate()): number {
    const heard = this.heardAt
    return heard ? heard.offset + (speed - 1) * (t - heard.at) : this.here()
  }

  /** 校准有了结果。got 为空是没录够声音；sure：前后两次都有十足把握，而且一致 */
  private conclude(got: Miss | null, sure = false): void {
    if (this.byWave && !(got && got.sure >= SETTLE_HALF_SURE)) {
      if (this.keep) { this.notHeard(); return }
      // 预告片里也有人说话，节奏碰巧像就会认错。把字幕收起来接着找
      if (++this.hunts <= HUNTS) { this.withdraw(); this.calibrate(true); return }
    } else if (!this.keep && !this.twice && !(got && got.sure >= SETTLE_HALF_SURE) && ++this.hunts <= HUNTS) {
      this.trusted = false
      this.doubt = true
      this.fine = null
      this.calibrate(true)
      return
    }
    const t = now(), known = this.heardOffset(t) + (got && got.sure >= SETTLE_HALF_SURE ? got.miss : 0)
    this.trace('settle', Math.round(known - this.here()), (got?.sure ?? 0).toFixed(2), Math.round(got?.seconds ?? 0))
    // 没把握时记台词被认出的那一刻：之后的位置是按现在的速度推的，不能拿来测速度
    const heard = this.heardAt
    if (sure) this.remember(t, t + known, true)
    else if (heard) this.remember(heard.at, heard.at + heard.offset, false)
    if (Math.abs(known - this.here()) > (this.keep && !sure ? UNSURE_MS : SAME_MS)) this.slide = {offset: known, at: t}
    if (sure) this.lock('good', '已校准')
    else this.lock('warn', '大概对上了，可能差半秒')
    this.flash(sure ? '已校准' : '大概对上了')
  }

  /** 位置认错了：把已经走起来的字幕收掉，声音也从头录 */
  private withdraw(): void {
    this.clock.pause()
    this.clock.seek(0)
    this.forget()
    this.phone.playing.set(false)
    this.synced = false
    this.early = this.found = this.heardAt = this.settling = this.fine = null
    this.doubt = false
    this.tick()
  }

  private notHeard(): void {
    this.lock('warn', '没听准，照原来的走')
    this.flash('没听准，照原来的走')
  }

  /** 校准到此为止：关掉麦克风。从这里起，只有用户的操作能动时间线 */
  private lock(tone: Tone, note: string): void {
    this.quiet()
    this.wanted = this.keep = false
    this.trusted = true
    this.settling = null
    this.doubt = this.twice = false
    this.phone.earDown.set(false)
    this.phone.locked.set(true)
    this.phone.sure.set(tone === 'good')
    this.say(tone, note)
    this.trace('lock', Math.round(this.clock.position()))
    this.persist(true)
    this.tick()
  }

  /** 挪的那一下放在没有字幕的空当里，看不出来 */
  private slideNow(whenClear = false): void {
    const s = this.slide
    if (!s) return
    const t = now(), at = this.clock.position()
    const target = t + s.offset + (this.clock.rate() - 1) * (t - s.at) + this.settings.trimMs
    if (whenClear && t - s.at < GAP_WAIT_MS && (this.cursor?.at(at) || this.cursor?.at(target))) return
    this.slide = null
    this.clock.seek(target)
    this.setShift(0)
    this.trace('slide', Math.round(target - at))
    this.persist(true)
  }

  /** 和上一次校准比，隔得够久就能看出影片到底放得多快。全对不上，说明中间停过或换过位置 */
  private learnSpeed(at: number, film: number, sure: boolean): boolean {
    const m = this.mark
    if (!m) return false
    const fits = SPEEDS.filter(speed => Math.abs(film - m.film - speed * (at - m.at)) <= SPEED_FIT_MS)
    // 有一次没十足把握，差出来的就可能是认错了位置，不能拿来改速度
    if (sure && m.sure && fits.length === 1 && fits[0] !== this.clock.rate() && this.clock.rate() !== PAL) {
      this.clock.setRate(fits[0]!)
      this.trace('speed', fits[0]!.toFixed(4))
    }
    return fits.length > 0
  }

  /** 记下这次校准的位置，留给下一次比。隔得越久看得越清，所以早先那次可靠就一直留着 */
  private remember(at: number, film: number, sure: boolean): void {
    const known = this.learnSpeed(at, film, sure)
    if (!known || !this.mark?.sure && sure) this.mark = {at, film, sure}
  }

  // ---------- 第二步：波形精校 ----------

  private freshFine(track: Track): FineAligner {
    this.fineSince = now()
    return this.fine = new FineAligner(track)
  }

  /** 界面上的圈跟着真实音量动：没收到声音，它就不动 */
  private loud(pcm: Int16Array): void {
    const t = now()
    if (t - this.loudAt < LEVEL_EVERY_MS || !pcm.length) return
    this.loudAt = t
    let sum = 0
    for (const v of pcm) sum += v * v
    // 影院里大约在 -60 到 -20 分贝之间
    const db = 10 * Math.log10(sum / pcm.length / 32768 ** 2 + 1e-10)
    this.phone.metered.set(true)
    this.phone.level.set(Math.round(Math.min(1, Math.max(0, (db + 60) / 40)) * 10) / 10)
  }

  /** 只在本机比对“什么时候有人说话”，不识别也不上传 */
  private startFine(): void {
    if (!this.track) return
    this.stopFine()
    if (this.fine) this.fine.gap()
    const fine = this.fine ?? this.freshFine(this.track), epoch = ++this.epoch
    this.phone.listening.set(true)
    if (!this.synced) this.say('listen', this.keep ? '正在重新校准，字幕照走' : this.earOut ? BY_RHYTHM : '正在听影片的声音')
    // 开和关都排队：整个应用只有一路录音，前一次没收完就开会互相打断
    const opening = within(this.micIdle, MIC_WAIT_MS).then(async () => {
      if (epoch !== this.epoch) return
      const stop = await this.capture((pcm, rate) => {
        if (epoch !== this.epoch) return
        this.loud(pcm)
        if (pcm.some(v => v !== 0)) {
          if (this.micTries && this.synced) this.say('listen', this.keep ? '正在重新校准，字幕照走' : '已对上，再听一会儿就校准好')
          this.lastSound = now()
          this.micTries = 0
          if (this.micNow) this.goodMic = micKey(this.micNow) }
        fine.push(pcm, rate, now())
      }, () => { if (epoch === this.epoch) fine.gap() }, () => { if (epoch === this.epoch) this.fineLost() })
      if (epoch !== this.epoch) { await stop().catch(() => undefined); return }
      this.stopCapture = stop
      this.micOpened = this.lastSound = now()
    })
    this.micIdle = opening.catch(() => undefined)
    opening.catch((e: unknown) => { if (epoch === this.epoch) this.micFailed(errorDetail(e)) })
    this.fineTimer = setInterval(() => this.refine(), FINE_EVERY_MS)
  }

  /** 录着录着断了。偶尔一次就原样再开，刚开就断的要换一个 */
  private fineLost(): void {
    this.drops = now() - this.micOpened < MIC_STEADY_MS ? this.drops + 1 : 1
    if (this.drops === 1) { this.startFine(); return }
    this.micTries = Math.max(this.micTries, this.drops - 2)
    this.micFailed('录音总是中断')
  }

  private denied(): void {
    this.micDenied = true
    this.wanted = false
    if (this.clock.isRunning()) this.lock('warn', NO_MIC)
    else this.say('warn', NO_MIC)
    this.fail('没有麦克风权限。到「设置」里允许 RayNeo AI 用麦克风，再点「校准」。')
  }

  /** 录不到声音：先重试几次，还不行就明说，不让人干等 */
  private micFailed(detail: string): void {
    this.stopFine()
    this.phone.micError.set(detail)
    if (/PERMISSION/.test(detail)) {
      this.denied()
      return
    }
    if (++this.micTries > MIC_RETRIES) {
      const last = this.settling?.last ?? null
      if (this.byWave && this.settling && !this.keep && !(last && last.sure >= SETTLE_HALF_SURE)) this.withdraw()
      if (this.settling) this.conclude(last)
      else if (this.clock.isRunning()) this.lock('warn', '录不到声音，字幕照走')
      else this.say('warn', '录不到声音，校准停了')
      this.fail('没有收到声音。看看眼镜连上没有，再关掉别的录音功能。也可以点「选台词」对准。')
      return
    }
    this.say('warn', `没有声音，正在重试（${this.micTries}/${MIC_RETRIES}）`)
    this.micTimer = setTimeout(() => this.startFine(), 1500 * this.micTries)
  }

  private refine(): void {
    const s = this.settling, t = now()
    if (!this.fine) return
    if (s && t - s.since > SETTLE_LIMIT_MS) { this.conclude(s.last); return }
    if (this.keep && !this.synced && t - this.began > KEEP_LIMIT_MS) {
      this.notHeard()
      return
    }
    if (!this.lastSound) return
    if (t - this.lastSound > MIC_SILENT_MS) {
      const epoch = this.epoch
      void audioCapture.status().then(s => s.terminal?.reason ?? (s.deliveryFailed ? '声音传输失败' : s.streaming ? '只收到静音' : '录音已停'), () => '没有声音')
        .then(why => { if (epoch === this.epoch) this.micFailed(why) })
      return
    }
    if (!s) { void this.seek(); return }
    if (t - s.asked < SETTLE_EVERY_MS) return
    s.asked = t
    const at = (speed: number): Miss | null => {
      const heard = this.heardOffset(t, speed), found = this.fine!.settle(t, heard, speed)
      return found && {...found, miss: found.offsetMs - heard}
    }
    const got = at(this.clock.rate()), last = s.last
    if (!got) return
    this.phone.heardFor.set(Math.min(1, got.seconds / SETTLE_SOUND_S))
    if (this.pal && got.sure < SETTLE_SURE && got.seconds >= SETTLE_SOUND_S) {
      const other = this.clock.rate() === PAL ? 1 : PAL, found = at(other)
      if (found && found.sure >= SETTLE_SURE && found.fit > got.fit + FAR_MARGIN) {
        // 对白少的地方分数忽高忽低，连着两次胜出才换
        if (!s.far) { s.far = true; return }
        this.clock.setRate(other)
        this.mark = null
        this.trace('speed', other.toFixed(4))
        s.last = found
        s.far = false
        return
      }
    }
    s.far = false
    s.last = got
    if (last && last.seconds >= SETTLE_SOUND_S && Math.min(last.sure, got.sure) >= SETTLE_SURE && Math.abs(got.miss - last.miss) <= SETTLE_AGREE_MS) this.conclude(got, true)
  }

  /** 不靠识别，用“什么时候有人说话”在片子里找位置 */
  private async seek(): Promise<void> {
    const fine = this.fine, epoch = this.epoch
    if (!fine || this.seeking) return
    const at = this.clock.isRunning() ? now() + this.here() : null
    this.seeking = true
    try {
      const stale = () => epoch !== this.epoch || fine !== this.fine || this.synced
      const around = (at: number, ms: number) => fine.locate(now(), {fromMs: at - ms, toMs: at + ms})
      let need = SEEK_CONFIDENCE
      let r
      if (at === null) r = await fine.locate(now())
      else {
        need = SEEK_HINT_CONFIDENCE
        r = await around(at, SEEK_HINT_MS)
        if (stale()) return
        if (r && r.confidence < need) { need = SEEK_FAR_CONFIDENCE; r = await around(at, SEEK_NEAR_MS) }
        if (stale()) return
        if (r && r.seconds > SEEK_NEAR_FOR_S && r.confidence < need) { need = SEEK_CONFIDENCE; r = await fine.locate(now()) }
      }
      if (stale()) return
      this.say('listen', this.keep ? '正在重新校准，字幕照走' : `听节奏找位置，已听 ${Math.round(r?.seconds ?? (now() - this.micOpened) / 1000)} 秒`)
      if (!r || r.confidence < need) return
      const t = now(), last = this.found
      if (!last || Math.abs(last.offset - r.offsetMs) > SEEK_AGREE_MS) { this.found = {offset: r.offsetMs, at: t}; return }
      if (t - last.at < SEEK_APART_MS) return
      this.synced = true
      this.heardAt = {offset: r.offsetMs, at: t}
      this.byWave = true
      this.settling = {since: t, asked: 0, last: null, far: false}
      // 只凭声音节奏找到的会认错，字幕本来就在走时，等收尾有把握了再挪
      if (this.keep) { this.say('listen', '找到了，再听一会儿确认'); return }
      this.place(r.offsetMs)
      this.phone.playing.set(true)
      this.say('listen', '已对上，再听一会儿就校准好')
      this.flash('已对上')
    } finally { this.seeking = false }
  }

  /** 识别不可用，改用波形。later：不是设置有问题，过一会再试 */
  private dropEar(detail: string, later = false): void {
    this.earOut = true
    this.earBackAt = later ? now() + EAR_RETRY_MS * 2 ** Math.min(2, this.earRetries++) : 0
    this.phone.asrError.set(detail)
    this.phone.earDown.set(true)
    clearTimeout(this.limitTimer)
    this.stopListening()
    this.startFine()
    this.waitEar()
  }

  /** 暂停、跳转都会清掉定时器，所以记的是时刻，回来再排 */
  private waitEar(): void {
    clearTimeout(this.earRetry)
    if (this.earBackAt) this.earRetry = setTimeout(() => this.listenAgain(), Math.max(0, this.earBackAt - now()))
  }

  private stopFine(): void {
    clearInterval(this.fineTimer)
    clearTimeout(this.micTimer)
    this.lastSound = 0
    this.fineTimer = undefined
    this.epoch++
    const stop = this.stopCapture
    this.stopCapture = null
    this.phone.listening.set(false)
    if (stop) this.micIdle = this.micIdle.then(stop).catch(() => undefined)
  }

  private async capture(onPcm: (pcm: Int16Array, rate: number) => void, onGap: () => void, onLost: () => void): Promise<() => Promise<void>> {
    return this.openMic(monoFrames(onPcm, onGap), onLost)
  }

  /** 由 main 接上：把画面放到眼镜上 */
  openGlasses: (() => Promise<void>) | null = null
  private glassesOpen: Promise<boolean> | null = null

  /** 眼镜画面在不在。没起来过就再试一次，同时只试一次 */
  /** 放映中眼镜断开，手机上要看得出来 */
  glassesSeen(visible: boolean): void { this.phone.glassesOff.set(!visible) }

  glassesUp(): Promise<boolean> {
    if (!this.openGlasses) return Promise.resolve(true)
    return this.glassesOpen ??= this.openGlasses().then(() => {
      this.trace('glasses on')
      return true
    }, e => {
      this.trace('glasses fail', errorDetail(e).slice(0, 80))
      this.glassesOpen = null
      this.phone.glassesOff.set(true)
      clearTimeout(this.glassesTimer)
      this.glassesTimer = setTimeout(() => { void this.glassesUp() }, GLASSES_RETRY_MS)
      return false
    })
  }

  /** 按优先顺序列出能用的麦克风。眼镜的四麦模式收周围的声音，比只收佩戴者说话的模式合适 */
  private async mics(): Promise<AudioSource[]> {
    if (this.settings.mic === 'glasses') await within(this.glassesUp().then(() => undefined), GLASSES_WAIT_MS)
    // 先看是不是选的那一侧，再看哪个收到过声音：眼镜断过一次，不能从此就一直用手机
    const rank = (s: AudioSource) => (micKey(s) === this.goodMic ? -2 : 0)
      + ((s.kind === 'glasses') === (this.settings.mic === 'glasses') ? 0 : 5) + (s.channelId === 'microphone.4mic' ? 0 : 1)
    this.trace('mics ask')
    const found = await audioCapture.sources().catch(e => { this.trace('mics fail', errorDetail(e).slice(0, 80)); throw e })
    this.trace('mics', found.map(s => s.channelId ?? s.kind).join(' '))
    const list = [...found].sort((a, b) => rank(a) - rank(b))
    if (!list.length) throw new AppError('UNAVAILABLE', '没有可用的麦克风，请确认眼镜已连接')
    // 上一个开了却没声音，这次从下一个开始
    const skip = this.micTries % list.length
    return [...list.slice(skip), ...list.slice(0, skip)]
  }

  /** 整个应用只有一路录音，后一次等前一次关掉再开，否则前一次收尾时会把后一次也停掉 */
  private async openMic(onFrame: OnFrame, onLost: () => void): Promise<() => Promise<void>> {
    const before = this.micTurn
    let done!: () => void
    this.micTurn = new Promise(resolve => { done = resolve })
    await within(before, MIC_TURN_MS)
    try {
      const stop = await this.startMic(onFrame, onLost)
      return async () => { try { await stop() } finally { done() } }
    } catch (e) { done(); throw e }
  }

  private async startMic(onFrame: OnFrame, onLost: () => void): Promise<() => Promise<void>> {
    let failure: unknown
    for (const source of await this.mics()) {
      let open = true
      const lost = () => { if (open) { open = false; setTimeout(onLost, 2000) } }
      const offs = [
        audioCapture.onBinaryData(f => { if (open) onFrame(f.bytes, f.sampleRate, f.channels, f.sampleOffset) }),
        audioCapture.onSourceChanged(e => { if (e.stopped) lost() }),
        audioCapture.onError(lost),
      ]
      const close = () => { open = false; for (const off of offs) off() }
      let first = true
      offs.push(audioCapture.onBinaryData(() => { if (first && open) { first = false; this.trace('sound', source.kind) } }))
      try {
        this.trace('mic try', source.kind)
        await audioCapture.startStream({sources: [source], mode: 'independent', onSourceLoss: 'stopAll', delivery: 'binary'})
        this.trace('mic on', source.kind)
        this.micNow = source
        return async () => { close(); await audioCapture.stopStream(); this.trace('mic off') }
      } catch (e) { close(); failure = e; this.trace('mic fail', source.kind, errorDetail(e).slice(0, 60)) }
      // 没有权限换哪个都一样
      if (/PERMISSION/.test(errorDetail(failure))) break
      // 眼镜上的画面没了，马上放回去
      if (/No live Scene/i.test(errorDetail(failure))) { this.glassesOpen = null; void this.glassesUp() }
    }
    throw failure
  }

  private micLabel(): string { return this.micNow?.kind === 'glasses' ? '眼镜麦克风' : '手机麦克风' }

  // ---------- 听台词 ----------

  private listen(): void {
    this.stopListening()
    this.tail.clear()
    this.cloudNote = ''
    const epoch = ++this.epoch
    let recognizer: Recognizer
    try { recognizer = this.recognizer(spoken(this.track)) } catch (e) { this.dropEar(reason(e)); this.fail(reason(e), true); return }
    const mine = <T>(f: (v: T) => void) => (v: T) => { if (epoch === this.epoch) f(v) }
    const session = this.newSession(recognizer, mine((h: Heard) => this.onHeard(h)), mine((s: ListenStatus) => this.onStatus(s)))
    this.session = session
    this.phone.listening.set(true)
    this.earTimer = setTimeout(mine(() => this.dropEar('识别没有响应', this.settings.engine === 'cloud')), EAR_WAIT_MS)
    void within(this.micIdle, MIC_WAIT_MS).then(async () => {
      let from: Settings['mic'] | undefined = this.settings.mic
      if (this.settings.engine === 'host') {
        const c = await speechRecognition.capabilities()
        if (epoch !== this.epoch) return
        if (!c.sources.includes(this.settings.mic)) from = c.sources[0]
        if (!c.available || !from) { this.dropEar('手机上没有配置识别服务'); return }
      }
      if (epoch === this.epoch) await session.start({source: from ?? this.settings.mic, language: LANGUAGES[spoken(this.track)].host})
    })
      .catch(mine((e: unknown) => this.dropEar(reason(e), this.settings.engine === 'cloud')))
  }

  private newSession(recognizer: Recognizer, onHeard: (h: Heard) => void, onStatus: (s: ListenStatus) => void): ListenSession<Timer> {
    return new ListenSession<Timer>({
      recognizer, now, clipMs: this.settings.engine === 'cloud' ? LISTEN_LIMIT_MS : CLIP_MS, setTimer: (f, ms) => setTimeout(f, ms), clearTimer: t => clearTimeout(t),
      onHeard, onStatus,
    })
  }

  private stopListening(): void {
    clearTimeout(this.earTimer)
    this.epoch++
    const old = this.session
    this.session = null
    this.phone.listening.set(false)
    if (old) { const before = this.micIdle; this.micIdle = Promise.all([before, old.stop().catch(() => undefined)]).then(() => undefined) }
  }

  private recognizer(from: Lang): Recognizer {
    if (this.settings.engine === 'host') return speechRecognition as unknown as Recognizer
    if (!this.settings.speechKey) throw new AppError('AUTH', '用 OpenAI 识别台词，要先填你自己的密钥。')
    return new RealtimeRecognizer({
      fetch: async (url, init) => {
        const r = await netFetch(url, init)
        this.trace('key', r.status)
        if (!r.ok) this.cloudNote = `OpenAI 返回 ${r.status}`
        return r
      },
      now, setTimer: (f, ms) => setTimeout(f, ms), clearTimer: t => clearTimeout(t as Timer),
      config: {
        baseUrl: PROVIDERS.openai.baseUrl, apiKey: this.settings.speechKey, language: LANGUAGES[from].asr,
        // 导入的文件名会当片名，去掉引号和换行再放进提示词
        prompt: `Dialogue from the film "${(this.track?.title ?? '').replace(/["\s]+/g, ' ').trim().slice(0, 80)}", heard in a cinema with music and sound effects.`,
        keywords: this.names,
      },
      openSocket: (url, protocols) => this.openSocket(url, protocols),
      // 切得太碎，识别没有上下文就容易听错
      pauseMs: 900,
      startPcm: cb => {
        const epoch = this.epoch
        // 识别的同时波形也开始攒，认出位置后很快就能收尾
        this.fine?.gap()
        const wave = monoFrames((pcm, rate) => { this.loud(pcm); this.fine?.push(pcm, rate, now()) }, () => { this.fine?.gap() })
        return this.openMic((bytes, rate, channels, offset) => { cb(bytes, rate, channels, offset); if (epoch === this.epoch) wave(bytes, rate, channels, offset) }, () => {
          if (epoch !== this.epoch) return
          // 不经过 syncByEar：那会把次数和三分钟的上限都清掉，一直断就一直重来
          if (++this.losses > MAX_LOSSES) { this.dropEar('麦克风一直断开', true); return }
          if (this.losses > 1) this.micTries++
          this.listen()
        })
      },
    })
  }

  /** 识别模块对外只报固定文案，这里留下服务端的错误码，真机上才查得出原因 */
  private openSocket(url: string, protocols: string[]): RealtimeSocket {
    const ws = new WebSocket(url, protocols)
    ws.addEventListener('open', () => this.trace('ws open'))
    ws.addEventListener('message', e => {
      if (typeof e.data !== 'string' || !e.data.includes('"error"')) return
      try {
        const {type, error} = JSON.parse(e.data) as {type?: string; error?: {code?: string; type?: string; param?: string}}
        if (type === 'error') this.cloudNote = [error?.type, error?.code, error?.param].filter(Boolean).join(' ')
      } catch { /* 不是 JSON 就没有错误码 */ }
    })
    ws.addEventListener('close', e => { this.trace('ws close', e.code); if (e.code !== 1000 && e.code !== 1005 && !this.cloudNote) this.cloudNote = `连接断开 ${e.code}` })
    return ws
  }

  private onStatus(s: ListenStatus): void {
    if (s.state === 'listening') clearTimeout(this.earTimer)
    this.trace('ear', s.state, s.code ?? '', this.cloudNote)
    if (s.state !== 'error' && s.state !== 'retrying') return
    const detail = [s.detail || s.code || '未知错误', this.cloudNote].filter(Boolean).join('，')
    this.cloudNote = ''
    if (s.code?.startsWith('PERMISSION')) {
      clearTimeout(this.limitTimer)
      this.stopListening()
      this.denied()
      return
    }
    // 后台重试时又遇到同样的问题就不再弹
    if (s.code === 'ASR_QUOTA' && !this.earRetries) this.fail('OpenAI 账户额度不足，或请求太频繁。')
    if (s.code === 'ASR_AUTH') this.fail('OpenAI 不接受这个密钥，或不支持现在的网络所在地区。', true)
    // 偶尔断一次就重连，一直连不上就换波形
    // 雷鸟识别一整段都没认出来，再等也是白等
    // 这个麦克风没声音，下次换一个开
    if (s.code === 'ASR_SILENT') this.micTries++
    const dead = s.code === 'ASR_FAILED' || s.code === 'ASR_FINISH_TIMEOUT'
    if (s.state === 'error' || dead || ++this.retries >= 2) this.dropEar(detail, this.settings.engine === 'cloud' && s.code !== 'ASR_AUTH' && s.code !== 'ASR_UNCONFIGURED')
  }

  // ---------- 画面 ----------

  private startTicker(): void { if (!this.ticker) this.ticker = setInterval(() => this.tick(), TICK_MS) }

  /** 定在下一次画面要变的那一刻：句首、句尾、翻页，或者整秒 */
  private plan(at: number, cue: Cue | null): void {
    clearTimeout(this.due)
    this.due = undefined
    if (!this.clock.isRunning() || !this.cursor) return
    const edges = [(Math.floor(at / 1000) + 1) * 1000, this.cursor.next(at)?.start ?? Infinity]
    if (cue) edges.push(pageAt(cue, this.pages(cue), at).until)
    const wait = this.slide ? 100 : Math.max(1, Math.ceil((Math.min(...edges) - at) / this.clock.rate()))
    this.dueAt = now() + wait
    this.due = setTimeout(() => {
      // 定时晚到会让字幕跟着晚，记下最严重的一次，方便查真机
      const late = Math.round(now() - this.dueAt)
      if (late > Math.max(100, this.latest * 1.5)) { this.latest = late; this.trace('late', late) }
      this.tick()
    }, wait)
  }

  private lines(): number { return usableLines(this.settings) }

  private tick(): void {
    const woke = catchUp()
    // 之前录下的声音和现在的时间对不上了
    if (woke) { this.trace('slept', woke); this.fine?.reset() }
    this.slideNow(true)
    if (!this.cursor) return
    const at = this.clock.position(), running = this.clock.isRunning()
    const cue = running ? this.cursor.at(at) : null
    if (!this.previewing) this.paintCue(cue, at)
    this.plan(at, cue)
    const second = Math.floor(at / 1000)
    if (second === this.lastSecond) return
    this.lastSecond = second
    this.showPosition()
    this.persist(false)
    if (this.track && at > this.track.durationMs + 60_000 && running) this.finish()
  }

  private pages(cue: Cue): string[] { return cue.zh ? paginate(cue.zh, this.settings.fontSize, this.lines()) : [''] }

  private paintCue(cue: Cue | null, at: number): void {
    let zh = ''
    if (cue) {
      const pages = this.pages(cue)
      zh = pages[pageAt(cue, pages, at).index]!
    }
    this.paint(zh, cue?.en?.replace(/\s+/g, ' ') ?? '')
  }

  /** 手机上的镜像读的也是这两个状态，所以两边总是同一句 */
  private paint(zh: string, en: string): void {
    const v = this.view
    if (v.captionZh.get() !== zh) v.captionZh.set(zh)
    if (this.settings.showEnglish && v.captionEn.get() !== en) v.captionEn.set(en)
  }

  private showPosition(): void {
    const at = this.clock.position()
    this.phone.position.set(formatTime(at))
    this.phone.begun.set(at >= 1000)
    const {track} = this
    if (!track) return
    this.phone.at.set(Math.round(Math.min(1, Math.max(0, at / track.durationMs)) * 1000))
    const played = at < 1000 ? 0 : Math.min(BARS, Math.floor(at / track.durationMs * BARS) + 1), key = `${track.id}:${track.cues.length}:${played}`
    if (this.phone.strip.get()[0]?.key !== key) this.phone.strip.set([{key, bars: this.bars, played}])
  }

  private finish(): void {
    this.clock.pause()
    this.phone.playing.set(false)
    this.wanted = false
    this.quiet()
    this.say('idle', '影片结束')
    this.forget()
  }

  /** 眼镜上只在字幕没走的时候说一句现在是什么情况，放映中不打扰 */
  private paintStatus(): void {
    const p = this.phone
    clearTimeout(this.statusTimer)
    this.view.status.set(p.mode.get() === 'none' ? '在手机上选一部影片'
      : p.playing.get() ? ''
      : p.listening.get() ? '正在听影片的声音…'
      : p.begun.get() ? '字幕已暂停' : p.hasEn.get() ? '在手机上点「校准」' : '在手机上点「开始」')
  }

  private flash(text: string): void {
    this.view.status.set(text)
    clearTimeout(this.statusTimer)
    this.statusTimer = setTimeout(() => this.paintStatus(), STATUS_MS)
  }

  /** 离开当前影片，释放麦克风和定时器 */
  leave(): void {
    this.closeMenu()
    this.slideNow()
    this.persist(true)
    this.quiet()
    clearInterval(this.ticker)
    clearTimeout(this.due)
    this.ticker = undefined
    this.clock.pause()
    this.phone.playing.set(false)
    this.phone.mode.set('none')
    this.phone.heard.set('')
    this.track = null; this.entry = null; this.cursor = null; this.aligner = null
    this.startOver()
    this.phone.locked.set(false)
    this.phone.source.set('')
    this.phone.matches.set([])
    this.used = null
    this.spare = new Map()
    this.phone.sure.set(false)
    this.bars = []
    this.phone.strip.set([])
    this.phone.earDown.set(false)
    this.phone.asrError.set('')
    this.phone.error.set('')
    this.micDenied = false
    this.wanted = false
    this.earOut = false
    this.earBackAt = 0
    this.earRetries = 0
    this.paint('', '')
    this.view.captionEn.set('')
  }

  // ---------- 断点恢复 ----------

  private persist(force: boolean): void {
    if (this.phone.mode.get() !== 'track' || !this.entry || !this.track || this.clock.position() < 1000 || (!force && now() - this.lastSaved < 15_000)) return
    this.lastSaved = now()
    // 放完了就不用再接着看
    if (this.clock.position() > this.track.durationMs) { this.forget(); return }
    // 还有一下没挪，存的就是旧位置：这时被系统关掉，回来要重新校准
    this.lastResume = {id: this.entry.id, saved: Date.now(), locked: this.phone.locked.get() && !this.slide, sure: this.phone.sure.get(), shiftMs: this.shiftMs, clock: {...this.clock.snapshot(Date.now())}}
    void storage.set('resume', this.lastResume).catch(() => undefined)
  }

  private forget(): void {
    this.lastResume = null
    void storage.remove('resume').catch(() => undefined)
  }

  /** 上次离开时的进度。隔太久或已经过了片尾就不算 */
  private left(entry: Entry): PlaybackClock | null {
    const saved = this.lastResume
    if (saved?.id !== entry.id || !(Date.now() - saved.saved < 4 * 3600_000)) return null
    const clock = new PlaybackClock(now)
    clock.restore(saved.clock, Date.now())
    return clock.position() < entry.durationMs ? clock : null
  }

  /** 误退或应用被杀后，重新打开同一部片时接着走 */
  private restore(entry: Entry): void {
    const left = this.left(entry)
    if (!left || !this.lastResume) return
    this.clock.restore(this.lastResume.clock, Date.now())
    if (!this.pal && Math.abs(this.clock.rate() - 1) > 0.01) this.pace()
    this.phone.playing.set(this.clock.isRunning())
    this.setShift(this.lastResume.shiftMs ?? 0)
    this.showPosition()
    if (!this.clock.isRunning()) this.say('idle', '已接上刚才的进度')
    // 离开前已经校准好的，时间线照样是准的，不用再听
    else if (this.lastResume.locked) this.lock(this.lastResume.sure ? 'good' : 'idle', '已接上刚才的进度')
    else this.fromHere()
  }

  /** 只在首页给一张卡片，点了才打开。自己打开就会开麦克风，得由用户决定 */
  private offerResume(): void {
    const entry = this.phone.entries.get().find(e => e.id === this.lastResume?.id)
    const left = entry && this.left(entry)
    this.phone.resume.set(entry && left ? entry.title : '')
    this.phone.resumeTime.set(left ? formatTime(left.position()) : '')
    this.phone.resumeAt.set(entry && left ? Math.round(left.position() / entry.durationMs * 1000) : 0)
  }

  // ---------- 眼镜旋钮 ----------

  glassesKey(code: number, key?: string): void {
    this.trace('knob', code, key ?? '')
    if (this.phone.mode.get() === 'none') return
    if (!this.view.menuOpen.get()) {
      this.view.menuNote.set(this.phone.mode.get() === 'track' ? '字幕慢了点「提前」，快了点「推后」' : '')
      this.view.menuOpen.set(true)
    }
    this.holdMenu()
  }
  nudgeFromGlasses(ms: number): void {
    if (this.phone.mode.get() === 'track') {
      this.nudge(ms)
      this.view.menuNote.set(this.phone.shift.get() ? '已' + this.phone.shift.get() : '已恢复原样')
    }
    this.holdMenu()
  }
  calibrateFromGlasses(): void {
    this.closeMenu()
    this.calibrate()
    if (this.keep) this.flash('正在校准，字幕先照走')
  }
  closeMenu(): void { clearTimeout(this.menuTimer); this.view.menuOpen.set(false) }
  private holdMenu(): void {
    clearTimeout(this.menuTimer)
    this.menuTimer = setTimeout(() => this.view.menuOpen.set(false), 10_000)
  }

  // ---------- 设置 ----------

  update(change: Partial<Settings>): void {
    this.settings = {...this.settings, ...change}
    this.pushSettings()
    void saveSettings(this.settings).catch(() => this.fail('设置没有保存成功'))
  }

  /** 改字号和高度时在眼镜上直接看效果 */
  preview(change: Partial<Settings>): void {
    this.update(change)
    this.closeMenu()
    this.previewing = true
    this.view.captionZh.set(paginate(LANGUAGES[this.settings.to].sample, this.settings.fontSize, this.lines())[0]!)
    this.view.captionEn.set(this.settings.from === 'en' ? 'English line looks like this' : LANGUAGES[this.settings.from].sample)
    this.limitPreview()
  }

  /** 正在放片就只占用五秒，不然一直开着给人看。听着听着对上了，也要让出来 */
  private limitPreview(): void {
    clearTimeout(this.previewTimer)
    if (this.phone.playing.get()) this.previewTimer = setTimeout(() => this.endPreview(), 5000)
  }
  /** 示例字幕占着正片字幕的位置，离开样式页就要让开 */
  private endPreview(): void {
    if (!this.previewing) return
    clearTimeout(this.previewTimer)
    this.previewing = false
    this.view.captionZh.set('')
    this.view.captionEn.set('')
    this.tick()
  }

  private pushSettings(): void {
    const s = this.settings, v = this.view, p = this.phone
    v.fontSize.set(s.fontSize)
    v.showEnglish.set(s.showEnglish)
    v.zhHeight.set(Math.ceil(this.lines() * s.fontSize * LINE_RATIO))
    const top = blockTop(s, s.height)
    v.captionTop.set(top)
    // 菜单放在离字幕远的一侧
    v.menuTop.set(top > CANVAS.height / 2 - ENGLISH_SIZE ? CANVAS.padY : CANVAS.height - CANVAS.padY - 84)
    p.fontSize.set(s.fontSize); p.height.set(s.height); p.lines.set(s.lines); p.showEnglish.set(s.showEnglish)
    p.provider.set(s.provider); p.engine.set(s.engine); p.mic.set(s.mic)
    p.trim.set(s.trimMs ? `每次都${aheadBy(s.trimMs)}` : '')
    p.earReady.set(s.engine === 'host' || s.speechKey !== '')
    p.atHome.set(s.atHome)
    p.from.set(s.from); p.to.set(s.to)
    p.languages.set(`${LANGUAGES[s.from].label} → ${LANGUAGES[s.to].label}`)
  }

  /** 输入框单独回填，免得改别的设置时冲掉还没保存的内容 */
  private pushFields(): void {
    const s = this.settings, p = this.phone
    p.apiKey.set(s.keys[s.provider]); p.model.set(s.models[s.provider]); p.speechKey.set(s.speechKey)
  }

  chooseEngine(engine: Settings['engine']): void { this.earOut = false; this.update({engine}) }
  chooseMic(mic: Settings['mic']): void { this.earOut = false; this.goodMic = ''; this.micTries = 0; this.update({mic}) }

  chooseProvider(provider: Provider): void {
    this.keepFields()
    if (provider === this.settings.provider) return
    this.update({provider})
    this.pushFields()
    this.phone.results.set([])
  }

  /** 离开页面、切换服务、点测试时都把输入框存下来，不会看着像填了其实没存 */
  keepFields(): void {
    const s = this.settings, p = this.phone
    const apiKey = p.apiKey.get().trim(), model = p.model.get().trim() || PROVIDERS[s.provider].model, speechKey = p.speechKey.get().trim()
    if (apiKey === s.keys[s.provider] && model === s.models[s.provider] && speechKey === s.speechKey) return
    this.earOut = false
    this.update({
      keys: {...s.keys, [s.provider]: apiKey}, models: {...s.models, [s.provider]: model}, speechKey,
      // 特地填了识别密钥，就是想用它
      ...(speechKey && !s.speechKey ? {engine: 'cloud' as const} : {}),
    })
  }

  saveKeys(): Promise<void> {
    return this.busy('正在测试…', async () => {
      this.keepFields()
      const {results} = this.phone, s = this.settings
      const work: Promise<Result>[] = []
      if (s.speechKey) work.push(this.testSpeechKey())
      if (s.keys[s.provider]) work.push(this.testTranslator())
      results.set(work.length ? await Promise.all(work) : [{ok: false, text: '还没填密钥'}])
    })
  }

  private async testTranslator(): Promise<Result> {
    try {
      const zh = await requestDeadline(signal => testTranslate('The lights are going down.', this.translator(), {fetch: netFetch, signal}, this.settings.to), TEST_NET_MS, {})
      return {ok: true, text: `翻译可以用。试译：${zh}`}
    } catch (e) { return {ok: false, text: '翻译用不了：' + reason(e)} }
  }

  /** 只换一个短时凭证，不传声音、不计费 */
  private async testSpeechKey(): Promise<Result> {
    try {
      const r = await requestDeadline(signal => netFetch(`${PROVIDERS.openai.baseUrl}/v1/realtime/client_secrets`, {
        method: 'POST', headers: {Authorization: `Bearer ${this.settings.speechKey}`, 'Content-Type': 'application/json'}, signal,
        body: JSON.stringify({session: {type: 'transcription', audio: {input: {transcription: {model: 'gpt-live-transcribe'}}}}}),
      }), TEST_NET_MS, {})
      if (r.ok) return {ok: true, text: 'OpenAI 识别可以用。'}
      if (r.status === 401) return {ok: false, text: 'OpenAI 不接受识别用的密钥，请检查有没有复制完整。'}
      if (r.status === 403) return {ok: false, text: 'OpenAI 拒绝了请求。可能是密钥没有权限，或不支持现在的网络所在地区。'}
      if (r.status === 429) return {ok: false, text: 'OpenAI 账户额度不足，或请求太频繁。'}
      return {ok: false, text: `OpenAI 返回 ${r.status}，识别可能用不了。`}
    } catch { return {ok: false, text: '现在连不上 OpenAI，请检查网络。'} }
  }

  /** 按现在选的麦克风和识别方式真的听一小段 */
  testMic(): Promise<void> {
    const from = this.settings.from, name = called(from)
    return this.busy(`正在听，请放一段${name}，或说几句${name}…`, async () => {
      this.testing = true
      this.quiet()
      this.fine = null
      this.phone.micResults.set([])
      await within(this.micIdle, MIC_WAIT_MS)
      let session: ListenSession<Timer> | undefined
      const result = await Promise.race([
        pause(TEST_MIC_MS).then((): Result => ({ok: false, text: `没听出${name}。靠近一点再试，或者换一种识别方式。`})),
        new Promise<Result>(resolve => {
          const bad = (text: string) => resolve({ok: false, text})
          try {
            session = this.newSession(this.recognizer(from), h => {
              // 日文、中文不写空格，看字数
              if (h.text.trim().split(/\s+/).length > 2 || /[\u3040-\u9fff]/.test(h.text) && h.text.trim().length > 5) resolve({ok: true, text: `听得清，可以校准。刚才听到：${h.text}`})
            }, s => {
              if (s.code?.startsWith('PERMISSION')) bad('没有麦克风权限。请在系统设置里允许 RayNeo AI 使用麦克风。')
              else if (s.code === 'ASR_SILENT') bad('没有声音。请确认眼镜已连接，并且没有别的功能在录音。')
              else if (s.state === 'error' || s.state === 'retrying') bad(`识别用不了（${s.code || s.detail || '原因不明'}）。${this.settings.engine === 'host' ? '可以换成 OpenAI 识别。' : ''}`)
            })
            session.start({source: this.settings.mic, language: LANGUAGES[from].host}).catch((e: unknown) => bad(reason(e)))
          } catch (e) { bad(reason(e)) }
        }),
      ])
      const old = session?.stop().catch(() => undefined)
      if (old) this.micIdle = old.then(() => undefined)
      this.testing = false
      this.phone.micResults.set([result])
      // 试麦克风打断了校准，接着来
      if (this.wanted) {
        this.fine = null
        if (!this.earOut) this.phone.earDown.set(false)
        this.calibrate(true)
      }
    })
  }
}
