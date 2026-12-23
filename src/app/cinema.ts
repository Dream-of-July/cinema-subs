import {audioCapture, type AudioSource, fetch, performance, speechRecognition, State, state, storage, Toast, WebSocket} from 'rapp'
import {AutoAligner} from '../core/align.ts'
import {PlaybackClock, type ClockSnapshot} from '../core/clock.ts'
import {CueCursor} from '../core/cursor.ts'
import {FineAligner} from '../core/fineAlign.ts'
import {linesBefore, linesFrom, searchLines, type LineChoice} from '../core/findLine.ts'
import {errorDetail, ListenSession, type ListenStatus, type Recognizer} from '../core/listenSession.ts'
import {filmQueries} from '../core/filmQuery.ts'
import {requestDeadline} from '../core/requestDeadline.ts'
import {mergeBilingual, toTrack} from '../core/subtitle.ts'
import {autoPick, fetchPair, type LibraryMatch} from '../core/subtitleCat.ts'
import {properNames} from '../core/names.ts'
import {RealtimeRecognizer, type RealtimeSocket} from '../core/realtimeAsr.ts'
import {isMachineChinese, testTranslate, translateCues} from '../core/translate.ts'
import {AppError, type Cue, type FetchLike, type Heard, type Track, type TranslatorConfig} from '../core/types.ts'
import {blockTop, CANVAS, ENGLISH_SIZE, formatTime, LINE_RATIO, paginate, parseTime, usableLines} from './caption.ts'
import {importFromPhone, listEntries, loadTrack, removeTrack, saveTrack, type Entry} from './library.ts'
import {DEFAULTS, loadSettings, PROVIDERS, saveSettings, type Provider, type Settings} from './settings.ts'

export type PageName = 'home' | 'play' | 'display' | 'service' | 'check' | 'find'
type Timer = ReturnType<typeof setTimeout>
/** 测试密钥和麦克风的一条结论 */
export interface Result {text: string; ok: boolean}
type Resume = {id: string; saved: number; clock: {[K in keyof ClockSnapshot]: ClockSnapshot[K]}}

const TICK_MS = 50
/** 听台词最多听这么久，没对上就先停 */
const LISTEN_LIMIT_MS = 3 * 60_000
/** 波形精校多久算一次 */
const FINE_EVERY_MS = 10_000
/** 精校这么久没有把握，就重新听台词核对，例如字幕和影片剪辑不同 */
const FINE_LOST_MS = 4 * 60_000
const FINE_CONFIDENCE = 0.03
/** 波形看的是最近几分钟，剪断造成的突变它反应慢，要定期听台词核对 */
const CHECK_MS = 8 * 60_000
const CHECK_JUMPY_MS = 90_000
/** 核对用时上限，听不出来就先回去精校 */
const CHECK_LIMIT_MS = 60_000
const RADIUS_MS = 1500
/** 已经对准后，超过这个幅度的移动要持续印证一段时间才采纳 */
const SHIFT_MS = 350
const SHIFT_HOLD_MS = 60_000
const SHIFT_SURE = 0.08
/** 刚靠台词定位时误差还大，第一次精校放宽些 */
const FIRST_RADIUS_MS = 3000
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
/** 识别用不了时，靠最近这段声音发现剪断造成的突变 */
const WATCH_WINDOW_MS = 150_000
/** 已经对准时误跳比晚一点发现更糟，要求更高 */
const WATCH_CONFIDENCE = 0.08
const WATCH_APART_MS = 30_000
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
const FIND_HINT = '听到其中一句开口，就点那一句'
/** 翻译途中隔这么久存一次，应用被关掉也不白译 */
const SAVE_EVERY_MS = 15_000
const TRIM_MAX_MS = 3000
const TEST_NET_MS = 20_000
const TEST_MIC_MS = 15_000
const STATUS_MS = 2500
const NO_MIC = '没有麦克风权限，不能自动对轨。点「听到哪句，点哪句」也能对准'
const SAMPLE = '这是字幕的位置和大小'

/** state() 会把字面量放宽成 string，这里保留具体取值 */
const choice = <T extends string>(value: T) => state(value) as unknown as State<T>
const now = () => performance.now()
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
const netFetch: FetchLike = (url, init) => fetch(url, init as Parameters<typeof fetch>[1])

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

const micKey = (s: AudioSource) => `${s.sourceId}/${s.channelId}`

/** 字幕库会标明译自哪种语言。原文不是中文的，中文都是网站逐行机翻的 */
function machineMade(match: LibraryMatch, zh: number): boolean { return zh > 0 && !/chinese/i.test(match.sourceLanguage) }

/** 零星几条没有中文不提示，大片缺失才提示翻译 */
function missingZh(track: Track): boolean {
  const en = track.cues.filter(c => c.en)
  return en.length > 0 && en.filter(c => !c.zh).length > en.length * 0.05
}

export class CinemaApp {
  settings: Settings = {...DEFAULTS}

  readonly view = {
    captionZh: state(''), captionEn: state(''), showEnglish: state(false),
    fontSize: state(28), zhHeight: state(76), captionTop: state(120),
    menuOpen: state(false), menuNote: state(''), menuTop: state(8), status: state(''),
  }
  readonly phone = {
    page: choice<PageName>('home'), dark: state(false), darkAsk: state(false), busy: state(''), translating: state(''), error: state(''),
    /** 报错旁边给「去填密钥」 */
    errorKey: state(false),
    entries: state<Entry>([]), resume: state(''), title: state(''), mode: choice<'none' | 'track'>('none'),
    playing: state(false), begun: state(false), position: state('0:00:00'), total: state(''), sync: state(''), heard: state(''),
    nowZh: state(''), nextZh: state(''), needsZh: state(false), machine: state(false), partial: state(false), removable: state(false), hasEn: state(false), listening: state(false),
    find: state(''), choices: state<LineChoice>([]), findNote: state(''),
    jump: state(''), trim: state(''), query: state(''), matches: state<LibraryMatch>([]), source: state(''),
    fontSize: state(28), height: state(15), lines: state(2), showEnglish: state(false),
    apiKey: state(''), model: state(''), speechKey: state(''),
    provider: choice<Settings['provider']>('anthropic'), engine: choice<Settings['engine']>('host'), mic: choice<Settings['mic']>('phone'),
    results: state<Result>([]), micResults: state<Result>([]), steps: state(''), asrError: state(''), micError: state(''),
    /** 台词识别用不了，正在靠声音节奏慢慢找 */
    earDown: state(false), glassesOff: state(false),
  }

  private readonly clock = new PlaybackClock(now)
  private track: Track | null = null
  private entry: Entry | null = null
  private cursor: CueCursor | null = null
  private aligner: AutoAligner | null = null
  private session: ListenSession<Timer> | null = null
  private ticker: ReturnType<typeof setInterval> | undefined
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
  private checkTimer: Timer | undefined
  /** 最近一次可信的对应关系：影片时间 = now + offset + (rate - 1) * (now - at) */
  private anchor: {offset: number; at: number; rate: number; good: number} | null = null
  private synced = false
  private refined = false
  /** 等待印证的大幅移动 */
  private shift: {by: number; since: number} | null = null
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
  /** 已经对准过、正在后台重新校准 */
  private recheck = false
  /** 临时用不了的识别什么时候再试；0 表示要用户改了设置才行 */
  private earBackAt = 0
  private hunts = 0
  /** 刚开就断的次数 */
  private drops = 0
  /** 用户亲手点的那一句，比第一次波形结果可信 */
  private picked = false
  /** 用户没有主动停掉自动对轨，回到前台时可以接着听 */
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
      if (from === 'service') this.keepFields()
      if (from === 'display') this.endPreview()
      from = page
      if (page === 'home') this.offerResume()
    })
    p.mode.subscribe(() => this.paintStatus())
    p.playing.subscribe(() => this.paintStatus())
    p.listening.subscribe(() => this.paintStatus())
    await this.refresh()
    this.lastResume = (await storage.get('resume').catch(() => null)) as Resume | null
    this.offerResume()
    this.paintStatus()
  }

  private async refresh(): Promise<void> {
    try { this.phone.entries.set(await listEntries()) } catch (e) { this.fail('片单读取失败：' + reason(e)) }
  }

  private fail(message: string, needsKey = false): void { this.phone.errorKey.set(needsKey); this.phone.error.set(message) }
  dismissError(): void { this.phone.error.set('') }

  private async busy(label: string, work: () => Promise<void>): Promise<void> {
    const doing = this.phone.busy.get()
    if (doing) { Toast.show(doing.replace(/…$/, '') + '，请稍等', {replace: true}); return }
    this.phone.error.set('')
    this.phone.busy.set(label)
    try { await work() } catch (e) { this.fail(reason(e), codeOf(e) === 'AUTH') } finally { this.phone.busy.set('') }
  }

  // ---------- 选片 ----------

  open(entry: Entry): Promise<void> {
    return this.busy('正在打开字幕…', async () => {
      const track = await loadTrack(entry)
      this.leave()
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
    this.cursor = new CueCursor(track.cues)
    this.aligner = null
    this.fine = null
    this.anchor = null
    this.synced = false
    this.found = null
    this.clock.pause()
    this.clock.seek(0)
    const p = this.phone
    p.mode.set('track')
    p.title.set(track.title)
    p.total.set('全长 ' + formatTime(track.durationMs))
    p.hasEn.set(entry.hasEn)
    p.removable.set(!entry.builtIn)
    this.flags(track)
    p.sync.set(entry.hasEn ? '等影片里有人说话，再点下面的按钮' : '这份字幕没有英文，不能自动对轨。填影片时间就能开始')
    this.showPosition()
    this.startTicker()
  }

  private flags(track: Track): void {
    const partial = track.translated !== undefined, missing = missingZh(track)
    this.phone.partial.set(partial)
    this.phone.needsZh.set(missing && !partial)
    this.phone.machine.set(track.zhMachine === true && !missing && !partial)
  }

  importFile(): Promise<void> {
    return this.busy('正在读取字幕…', async () => {
      let got: Awaited<ReturnType<typeof importFromPhone>>
      try { got = await importFromPhone() } catch (e) {
        if (codeOf(e) === 'RESOURCE_LIMIT') throw new AppError('TOO_BIG', '这个文件超过 128 KB，导入不了。可以把中文和英文拆成两个文件一起选，或者直接搜片名。')
        throw e
      }
      if (!got) return
      const {track, note} = got
      if (await this.adopt(isMachineChinese(track.cues) ? {...track, zhMachine: true} : track) && note) this.fail(note)
    })
  }

  /** 存下并打开。返回 false 表示用户已经去了别的页面，只存不打开 */
  private async adopt(track: Track): Promise<boolean> {
    await this.abandon(track.id)
    const entry = await saveTrack(track)
    await this.refresh()
    if (this.phone.page.get() !== 'home') { Toast.show('字幕准备好了，在「我的影片」里'); return false }
    this.leave()
    this.use(track, entry)
    this.phone.page.set('play')
    return true
  }

  /** 按片名到字幕库里找，多份互相核对后自动选一份 */
  search(): Promise<void> {
    return this.busy('正在搜索…', async () => {
      const query = this.phone.query.get().trim()
      if (!query) throw new AppError('INPUT', '先写片名')
      if (/[\u3400-\u9fff]/.test(query) || !/[a-z\d]/i.test(query)) throw new AppError('INPUT', '字幕库只认英文片名，例如 Inception 2010')
      for (const {title, year} of filmQueries(query, new Date().getFullYear())) {
        let found: Awaited<ReturnType<typeof autoPick>>
        try { found = await autoPick(title, netFetch, text => this.phone.busy.set(text + '…'), {year}) } catch (e) {
          if (codeOf(e) === 'NOT_FOUND') continue
          throw e
        }
        const real = found.match.year ?? year
        // 同一部片再搜一次就更新原来那条，自己译过的留着
        const old = this.phone.entries.get().find(e => !e.builtIn && !e.ownZh && e.id.startsWith('lib') && e.title === title && e.year === real)
        const track = toTrack({
          id: old?.id ?? `lib${Date.now()}`, title, ...(real ? {year: real} : {}), zhMachine: machineMade(found.match, found.zh.length), jumpy: !found.steady,
        }, mergeBilingual(found.zh, found.en))
        if (!await this.adopt(track)) return
        this.phone.source.set(found.note)
        this.phone.matches.set(found.alternatives.slice(0, 6))
        return
      }
      throw new AppError('NOT_FOUND', `没找到「${query}」的字幕。检查英文片名，或在后面加上映年份，例如 Inception 2010。`)
    })
  }

  /** 自动选的不合适时，换成列表里的另一份。放映中换，位置接着走 */
  swap(match: LibraryMatch): Promise<void> {
    return this.busy('正在换字幕…', async () => {
      const before = this.track, old = this.entry
      if (!before || !old) return
      const others = this.phone.matches.get().filter(m => m.page !== match.page)
      const pair = await fetchPair(match, netFetch)
      const id = old.builtIn || (this.track ?? before).ownZh ? `lib${Date.now()}` : old.id
      const track = toTrack({
        id, title: before.title, ...(before.year ? {year: before.year} : {}), zhMachine: machineMade(match, pair.zh.length), jumpy: true,
      }, mergeBilingual(pair.zh, pair.en))
      // 等下载的时候用户已经离开这部片
      if (this.entry?.id !== old.id) return
      await this.abandon(id)
      const entry = await saveTrack(track)
      await this.refresh()
      if (this.entry?.id !== old.id) return
      const at = this.clock.position(), running = this.clock.isRunning()
      this.leave()
      this.use(track, entry)
      this.phone.source.set('已换成：' + match.name)
      this.phone.matches.set(others)
      if (at < 1000) return
      if (running) this.clock.start(at)
      else this.clock.seek(at)
      this.phone.playing.set(running)
      this.anchorHere()
      this.showPosition()
      if (running) this.verify()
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
    const id = this.entry?.builtIn ? `own${Date.now()}` : track.id
    const job = this.job = {id, stop: new AbortController(), drop: false, writing: Promise.resolve()}
    const replaceZh = track.zhMachine === true
    let latest = track.cues, done = new Set<number>(track.translated ?? []), changed = false, saving: Timer | undefined
    const write = async (finished: boolean): Promise<void> => {
      if (job.drop) return
      const {translated: _, ...rest} = track
      const next: Track = {...rest, id, cues: latest, ownZh: true, zhMachine: replaceZh && !finished, ...(finished ? {} : {translated: [...done]})}
      const entry = await saveTrack(next)
      if (job.drop || this.track !== track && this.entry?.id !== id) return
      // 只换字幕内容，不动时间
      this.track = next
      this.entry = entry
      this.cursor = new CueCursor(next.cues)
      this.phone.removable.set(true)
      this.flags(next)
    }
    const save = (finished: boolean): Promise<void> => {
      const writing = job.writing.then(() => write(finished))
      job.writing = writing.catch(() => undefined)
      return writing
    }
    this.phone.translating.set(`《${track.title}》正在翻译，先通读全片`)
    try {
      const all = await translateCues(track.cues, {title: track.title}, config, {
        fetch: netFetch, signal: job.stop.signal,
        onProgress: (n, total) => this.phone.translating.set(`《${track.title}》正在翻译 ${n} / ${total}`),
        onBatch: (cues, ids) => {
          latest = cues; done = new Set(ids); changed = true
          saving ??= setTimeout(() => { saving = undefined; void save(false).catch(() => undefined) }, SAVE_EVERY_MS)
        },
      }, {replaceZh, done})
      latest = all
      clearTimeout(saving)
      // 漏得多就留着「接着翻译」，零星几条不再打扰
      await save(all.fallbackCount <= track.cues.length * 0.02)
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
      this.clock.pause()
      this.wanted = false
      this.quiet()
      this.phone.sync.set('已暂停')
    } else {
      if (this.track && this.clock.position() > this.track.durationMs) this.clock.seek(0)
      this.clock.resume()
      // 影院里影片没有停，暂停多久就差多久，要从头找位置
      this.synced = false
      this.anchorHere()
      this.verify()
    }
    this.phone.playing.set(this.clock.isRunning())
    this.persist(true)
    this.tick()
  }

  /** 对准以后的小幅微调记作设备延迟，以后一直沿用；没对准时只是在改位置。大幅移动要重新核对 */
  nudge(ms: number): void {
    if (Math.abs(ms) <= 1000 && !(this.synced && this.refined)) {
      this.clock.nudge(ms)
      if (this.anchor) this.anchor.offset += ms
    } else if (Math.abs(ms) <= 1000) {
      const trimMs = Math.max(-TRIM_MAX_MS, Math.min(TRIM_MAX_MS, this.settings.trimMs + ms))
      if (trimMs === this.settings.trimMs) { Toast.show('微调最多 3 秒，差得更多请用「10 秒」那两个', {replace: true}); return }
      this.clock.nudge(trimMs - this.settings.trimMs)
      this.update({trimMs})
    } else {
      this.quiet()
      this.clock.nudge(ms)
      this.synced = false
      this.anchorHere()
      if (this.clock.isRunning()) this.verify()
    }
    this.persist(true)
    this.tick()
    this.showPosition()
  }

  resetTrim(): void {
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
    const {cues} = this.track, list = linesFrom(cues, this.clock.position() - this.settings.trimMs - 3000, CHOICES)
    this.phone.choices.set(list.length ? list : linesBefore(cues, Infinity, CHOICES))
  }

  /** 列表不会自己滚动，免得手指落下时换了一句 */
  moreLines(later: boolean): void {
    const track = this.track, list = this.phone.choices.get()
    if (!track) return
    const next = later ? linesFrom(track.cues, (list[list.length - 1]?.end ?? -1) + 1, CHOICES) : linesBefore(track.cues, list[0]?.start ?? 0, CHOICES)
    if (next.length) this.phone.choices.set(next)
  }

  private searchTyped(text: string): void {
    const track = this.track
    if (!track || this.phone.page.get() !== 'find') return
    if (!text.trim()) { if (this.typedAt) this.linesHere(); return }
    if (!this.typedAt) this.typedAt = now()
    const near = this.clock.isRunning() ? this.clock.position() - this.settings.trimMs : undefined
    const hits = searchLines(track.cues, text, CHOICES, near)
    this.phone.choices.set(hits)
    this.phone.findNote.set(hits.length ? '点你刚才听到的那一句' : '没找到，换两个听得清的词试试')
  }

  pickLine(line: LineChoice): void {
    const track = this.track
    if (!track) return
    const searched = this.typedAt > 0 && this.phone.find.get().trim() !== ''
    const film = searched ? line.end + TYPE_LAG_MS + now() - this.typedAt : line.start + TAP_LAG_MS
    this.quiet()
    this.phone.error.set('')
    this.clock.start(film + this.settings.trimMs)
    // 点的是正在说的那句，误差只有几百毫秒；搜出来的只是大概位置
    this.synced = !searched
    this.anchorHere()
    this.picked = !searched
    this.micTries = 0
    this.phone.playing.set(true)
    this.verify()
    this.persist(true)
    this.tick()
    if (searched) {
      this.typedAt = 0
      this.phone.find.set('')
      this.phone.choices.set(linesFrom(track.cues, film - 1000, CHOICES))
      this.phone.findNote.set('已经跳到附近。听到下面哪一句开口，再点一次就准了')
      return
    }
    this.phone.page.set('play')
  }

  jump(): void {
    const at = parseTime(this.phone.jump.get())
    if (at === null) { this.fail('时间写成 1:23:45 这样'); return }
    this.phone.error.set('')
    this.quiet()
    this.clock.start(at + this.settings.trimMs)
    this.synced = false
    this.anchorHere()
    this.phone.playing.set(true)
    this.phone.sync.set('按你填的时间播放')
    this.verify()
    this.persist(true)
    this.tick()
  }

  private anchorHere(): void {
    const t = now()
    // 之前录下的声音对应的是旧位置，不能再拿来比对
    this.fine = null
    this.refined = false
    this.picked = false
    this.shift = null
    this.found = null
    this.early = null
    this.anchor = {offset: this.clock.position() - this.settings.trimMs - t, at: t, rate: this.anchor?.rate ?? 1, good: t}
  }

  /** 字幕已经在走，后台听台词核对位置 */
  private verify(): void {
    if (this.phone.hasEn.get() && !this.micDenied) this.syncByEar(true)
    else this.phone.sync.set(this.micDenied ? NO_MIC : '正在放映')
  }

  /** 停掉麦克风和对轨定时器，字幕照走 */
  private quiet(): void {
    clearTimeout(this.limitTimer)
    clearTimeout(this.earRetry)
    this.stopListening()
    this.stopFine()
  }

  stopSync(): void {
    this.wanted = false
    this.quiet()
    this.phone.sync.set(this.clock.isRunning() ? '已停止自动对轨，字幕照常走' : '已停止自动对轨')
  }

  /** 手机回到前台。锁屏时麦克风会被系统停掉，没恢复就再开一次 */
  wake(): void {
    if (this.phone.mode.get() !== 'track' || !this.wanted || this.phone.listening.get()) return
    this.micTries = 0
    this.drops = 0
    this.syncByEar(this.clock.isRunning(), true)
  }

  /** 识别恢复或该再听一轮了 */
  private listenAgain(): void {
    this.earOut = false
    if (this.synced) this.verify()
    else this.syncByEar(false, true)
  }

  /** 第一步：听几句台词，找到影片放到哪里。auto：不是用户点的，重试次数接着算 */
  syncByEar(recheck = false, auto = recheck): void {
    const track = this.track
    if (!track || !this.phone.hasEn.get()) return
    this.quiet()
    this.phone.error.set('')
    if (!this.aligner) this.aligner = new AutoAligner(track)
    this.aligner.reset()
    this.recheck = recheck
    this.early = null
    this.trace('start', recheck ? 'recheck' : 'manual')
    // 用户主动点了重新对轨，说明现在的位置不可信
    // 影院信号时好时坏，用户再点一次就再连一次
    this.wanted = true
    if (!auto && this.settings.engine === 'cloud') this.earOut = false
    if (!auto) { this.hunts = 0; this.micTries = 0; this.drops = 0; this.goodMic = ''; this.losses = 0; this.micDenied = false; this.phone.earDown.set(false) }
    if (!recheck) { this.synced = false; this.refined = false; this.found = null }
    if (this.earOut) { this.startFine(); this.waitEar(); return }
    this.retries = 0
    this.phone.sync.set(recheck ? '正在核对位置' : '正在听台词，找影片放到哪里')
    this.limitTimer = setTimeout(() => this.coarseFailed('这一段对白太少，没听出来'), this.recheck && this.refined ? CHECK_LIMIT_MS : LISTEN_LIMIT_MS)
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
      if (result.status === 'candidate' && !this.early) this.phone.sync.set('听到相近的台词，再确认一句')
      return
    }
    const samples = result.samples ?? 1
    // 字幕已经在走时，要几句互相印证才动它，免得听错一句就跳开
    if (this.recheck && samples < (heard.clip ? 2 : 3)) return
    const a = this.anchor
    const off = a ? Math.abs(result.offsetMs - a.offset - (a.rate - 1) * (now() - a.at)) : Infinity
    if (this.recheck && this.synced && off < FIRST_RADIUS_MS) {
      // 听台词只准到一两秒，说明位置没错就够了，不拿它覆盖更准的波形结果
      this.stopListening()
      clearTimeout(this.limitTimer)
      this.startFine()
      return
    }
    if (off > FIRST_RADIUS_MS) this.fine = null
    // 整句的文字到得更晚，和半句认出的是同一处就不拿它覆盖
    if (!this.early || off > FIRST_RADIUS_MS) this.place(result.offsetMs, a?.rate ?? 1)
    this.phone.playing.set(true)
    this.persist(true)
    this.showPosition()
    if (!this.recheck && samples < 2) { this.phone.sync.set('已对上，再听一句确认'); return }
    this.synced = true
    this.refined = false
    this.shift = null
    this.stopListening()
    clearTimeout(this.limitTimer)
    this.startFine()
    if (!this.recheck) this.flash('已对上')
  }

  /** 一句话没说完就先定位，换一句再认出同一个位置才算对上。返回 true 表示已经对上 */
  private peek(heard: Heard): boolean {
    // 声音积压后才识别出来的，到得有多晚说不准，等整句带着录音时间再说
    if (this.recheck || this.synced || heard.delayed) return false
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
      this.fine = null
      this.place(p.offsetMs, 1)
      this.phone.playing.set(true)
      this.persist(true)
      this.showPosition()
      this.phone.sync.set('已对上，再听一句确认')
      return false
    }
    // 每次出字早晚不一，取中间值最稳
    this.place(seen.all.sort((x, y) => x - y)[seen.all.length >> 1]!, 1)
    this.synced = true
    this.refined = false
    this.shift = null
    this.stopListening()
    clearTimeout(this.limitTimer)
    this.startFine()
    this.flash('已对上')
    return true
  }

  private coarseFailed(note: string): void {
    this.stopListening()
    this.startFine()
    if (this.synced) return
    if (this.earOut || ++this.hunts > HUNTS) { this.phone.sync.set(note + '。正在换一种办法找，要 2 到 5 分钟'); return }
    this.phone.sync.set(note + '。可能还没到正片，会接着找')
    clearTimeout(this.earRetry)
    this.earRetry = setTimeout(() => this.listenAgain(), HUNT_AGAIN_MS)
  }

  /** 最近一次对轨的时刻，查真机问题用。只记时间和字数，不记台词 */
  private trace(...what: (string | number)[]): void {
    this.steps = [...(what[0] === 'start' ? [] : this.steps), [Date.now(), ...what].join(' ')].slice(-80)
    this.phone.steps.set(this.steps.join('\n'))
  }

  /** 把字幕放到指定位置。差得很少就不动，避免闪动 */
  private place(offset: number, rate: number): void {
    const t = now()
    this.anchor = {offset, at: t, rate, good: t}
    this.follow()
    this.trace('place', Math.round(offset + t))
  }

  private follow(): void {
    const a = this.anchor
    if (!a) return
    const t = now()
    const target = t + a.offset + (a.rate - 1) * (t - a.at) + this.settings.trimMs
    if (!this.clock.isRunning() || Math.abs(target - this.clock.position()) > 40) this.clock.start(target)
    this.tick()
  }

  // ---------- 第二步：波形精校 ----------

  /** 只在本机比对“什么时候有人说话”，不识别也不上传 */
  private startFine(): void {
    if (!this.track) return
    this.stopFine()
    if (!this.fine) this.fine = new FineAligner(this.track)
    else this.fine.gap()
    const fine = this.fine, epoch = ++this.epoch
    if (this.anchor) this.anchor.good = now()
    this.phone.listening.set(true)
    this.phone.sync.set(this.synced ? '已对上' : '正在听影片的声音找位置')
    // 开和关都排队：整个应用只有一路录音，前一次没收完就开会互相打断
    const opening = within(this.micIdle, MIC_WAIT_MS).then(async () => {
      if (epoch !== this.epoch) return
      const stop = await this.capture((pcm, rate) => {
        if (epoch !== this.epoch) return
        if (pcm.some(v => v !== 0)) { this.lastSound = now(); this.micTries = 0; if (this.micNow) this.goodMic = micKey(this.micNow) }
        fine.push(pcm, rate, now())
      }, () => { if (epoch === this.epoch) fine.gap() }, () => { if (epoch === this.epoch) this.fineLost() })
      if (epoch !== this.epoch) { await stop().catch(() => undefined); return }
      this.stopCapture = stop
      this.micOpened = this.lastSound = now()
    })
    this.micIdle = opening.catch(() => undefined)
    opening.catch((e: unknown) => { if (epoch === this.epoch) this.micFailed(errorDetail(e)) })
    this.fineTimer = setInterval(() => this.refine(), FINE_EVERY_MS)
    if (!this.earOut && this.synced) this.checkTimer = setTimeout(() => this.verify(), this.track.jumpy ? CHECK_JUMPY_MS : CHECK_MS)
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
    this.phone.sync.set(NO_MIC)
    this.fail('没有麦克风权限。请在系统设置里允许 RayNeo AI 使用麦克风，再点「自动对轨」。')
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
      this.phone.sync.set('录不到声音，自动对轨停了。点「听到哪句，点哪句」也能对准')
      this.fail(`没有收到声音（${detail || '原因不明'}）。确认眼镜已连接，并关掉其他正在录音或识别的功能，再点「自动对轨」。`)
      return
    }
    this.phone.sync.set(`没录到声音，正在重试（第 ${this.micTries} 次）`)
    this.micTimer = setTimeout(() => this.startFine(), 1500 * this.micTries)
  }

  private refine(): void {
    const a = this.anchor
    if (!this.fine) return
    if (!this.lastSound) { this.follow(); return }
    if (now() - this.lastSound > MIC_SILENT_MS) {
      const epoch = this.epoch
      void audioCapture.status().then(s => s.terminal?.reason ?? (s.deliveryFailed ? '声音传输失败' : s.streaming ? '只收到静音' : '录音已停'), () => '没有声音')
        .then(why => { if (epoch === this.epoch) this.micFailed(why) })
      return
    }
    if (!this.synced || this.earOut) void this.seek()
    if (!a || !this.clock.isRunning()) return
    const t = now()
    const expected = a.offset + (a.rate - 1) * (t - a.at)
    if (!this.synced) { this.follow(); return }
    const sure = this.refined || this.picked
    const r = this.fine.estimate(t, expected, sure ? RADIUS_MS : FIRST_RADIUS_MS)
    if (r && r.confidence >= FINE_CONFIDENCE) {
      const by = r.offsetMs - expected
      if (sure && Math.abs(by) > SHIFT_MS && r.confidence < SHIFT_SURE) {
        if (!this.shift || Math.abs(by - this.shift.by) > SHIFT_MS) this.shift = {by, since: t}
        if (t - this.shift.since < (this.refined ? SHIFT_HOLD_MS : SHIFT_HOLD_MS / 3)) { this.follow(); return }
      }
      this.shift = null
      this.synced = true
      this.refined = true
      this.picked = false
      this.place(r.offsetMs, r.rate)
      this.phone.sync.set('已对准，会自动保持')
      return
    }
    this.follow()
    if (this.synced && !this.earOut && t - a.good > FINE_LOST_MS) this.verify()
  }

  /** 不靠识别，用“什么时候有人说话”在片子里找位置；已对准时用来发现突变 */
  private async seek(): Promise<void> {
    const fine = this.fine, track = this.track, epoch = this.epoch, watching = this.synced
    if (!fine || !track || this.seeking) return
    const here = () => { const a = this.anchor, t = now(); return a && this.clock.isRunning() ? t + a.offset + (a.rate - 1) * (t - a.at) : null }
    const at = here()
    this.seeking = true
    try {
      const stale = () => epoch !== this.epoch || fine !== this.fine || watching !== this.synced
      const around = (ms: number, windowMs?: number) => fine.locate(now(), {
        ...(at === null ? {} : {fromMs: at - ms, toMs: at + ms}), ...(windowMs ? {windowMs} : {}),
      })
      let need = SEEK_CONFIDENCE
      let r
      if (watching) { need = WATCH_CONFIDENCE; r = await around(SEEK_NEAR_MS, WATCH_WINDOW_MS) }
      else if (at === null) r = await fine.locate(now())
      else {
        need = SEEK_HINT_CONFIDENCE
        r = await around(SEEK_HINT_MS)
        if (stale()) return
        if (r && r.confidence < need) { need = SEEK_FAR_CONFIDENCE; r = await around(SEEK_NEAR_MS) }
        if (stale()) return
        if (r && r.seconds > SEEK_NEAR_FOR_S && r.confidence < need) { need = SEEK_CONFIDENCE; r = await fine.locate(now()) }
      }
      if (stale()) return
      if (!watching) this.phone.sync.set(r ? `正在找位置，已听 ${Math.round(r.seconds)} 秒，通常要 2 到 5 分钟` : `${this.micLabel()}正在听，已录 ${Math.round((now() - this.micOpened) / 1000)} 秒，请让影片继续放`)
      if (!r || r.confidence < need) return
      const t = now(), current = here()
      if (watching && current !== null && Math.abs(t + r.offsetMs - current) < RADIUS_MS) { this.found = null; return }
      const last = this.found
      if (!last || Math.abs(last.offset - r.offsetMs) > SEEK_AGREE_MS) { this.found = {offset: r.offsetMs, at: t}; return }
      if (t - last.at < (watching ? WATCH_APART_MS : SEEK_APART_MS)) return
      this.found = null
      // 突变之前的声音对应旧位置，会拖累之后的精校
      if (watching) fine.reset()
      this.synced = true
      this.refined = false
      this.shift = null
      this.place(r.offsetMs, watching ? this.anchor?.rate ?? 1 : 1)
      this.phone.playing.set(true)
      this.phone.sync.set('已对上')
      if (!watching) {
        this.flash('已对上')
        clearTimeout(this.checkTimer)
        if (!this.earOut) this.checkTimer = setTimeout(() => this.verify(), track.jumpy ? CHECK_JUMPY_MS : CHECK_MS)
      }
      this.persist(true)
      this.showPosition()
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
    clearTimeout(this.checkTimer)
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
    let expected = 0, odd = 0
    return this.openMic((bytes, rate, channels, offset) => {
      const all = new Int16Array(bytes.slice().buffer, 0, bytes.byteLength >> 1)
      const length = Math.floor(all.length / channels)
      // 无线传输丢了一段，后面的声音要重新计时。连续对不上说明宿主的编号不是这个含义，就不再看它
      if (odd < 3 && expected > 0 && offset !== expected) { odd++; if (offset > expected) onGap() } else if (odd < 3) odd = 0
      expected = offset + length
      if (channels === 1) { onPcm(all, rate); return }
      const mono = new Int16Array(length)
      for (let i = 0; i < length; i++) mono[i] = all[i * channels]!
      onPcm(mono, rate)
    }, onLost)
  }

  /** 由 main 接上：把画面放到眼镜上 */
  openGlasses: (() => Promise<void>) | null = null
  private glassesOpen: Promise<boolean> | null = null

  /** 眼镜画面在不在。没起来过就再试一次，同时只试一次 */
  glassesUp(): Promise<boolean> {
    if (!this.openGlasses) return Promise.resolve(true)
    return this.glassesOpen ??= this.openGlasses().then(() => {
      this.trace('glasses on')
      this.phone.glassesOff.set(false)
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
  private async openMic(onFrame: (bytes: Uint8Array, rate: number, channels: number, offset: number) => void, onLost: () => void): Promise<() => Promise<void>> {
    const before = this.micTurn
    let done!: () => void
    this.micTurn = new Promise(resolve => { done = resolve })
    await within(before, MIC_TURN_MS)
    try {
      const stop = await this.startMic(onFrame, onLost)
      return async () => { try { await stop() } finally { done() } }
    } catch (e) { done(); throw e }
  }

  private async startMic(onFrame: (bytes: Uint8Array, rate: number, channels: number, offset: number) => void, onLost: () => void): Promise<() => Promise<void>> {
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
    try { recognizer = this.recognizer() } catch (e) { this.dropEar(reason(e)); this.fail(reason(e), true); return }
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
      if (epoch === this.epoch) await session.start({source: from ?? this.settings.mic, language: 'en-US'})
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

  private recognizer(): Recognizer {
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
        baseUrl: PROVIDERS.openai.baseUrl, apiKey: this.settings.speechKey,
        // 导入的文件名会当片名，去掉引号和换行再放进提示词
        prompt: `Dialogue from the film "${(this.track?.title ?? '').replace(/["\s]+/g, ' ').trim().slice(0, 80)}", heard in a cinema with music and sound effects.`,
        keywords: this.names,
      },
      openSocket: (url, protocols) => this.openSocket(url, protocols),
      // 切得太碎，识别没有上下文就容易听错
      pauseMs: 900,
      startPcm: cb => {
        const epoch = this.epoch
        return this.openMic(cb, () => {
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

  private lines(): number { return usableLines(this.settings) }

  private tick(): void {
    if (this.previewing) return
    if (!this.cursor) return
    const at = this.clock.position()
    const cue = this.clock.isRunning() ? this.cursor.at(at) : null
    this.paintCue(cue, at)
    const second = Math.floor(at / 1000)
    if (second !== this.lastSecond) {
      this.lastSecond = second
      this.showPosition()
      this.persist(false)
      // 影院帧率和字幕不同时要一直补片速，停了自动对轨也一样
      if (this.anchor && this.clock.isRunning() && second % 10 === 0) this.follow()
      if (this.track && at > this.track.durationMs + 60_000 && this.clock.isRunning()) this.finish()
    }
  }

  private paintCue(cue: Cue | null, at: number): void {
    let zh = ''
    if (cue?.zh) {
      const pages = paginate(cue.zh, this.settings.fontSize, this.lines())
      zh = pages[Math.min(pages.length - 1, Math.floor((at - cue.start) / Math.max(1, cue.end - cue.start) * pages.length))]!
    }
    this.paint(zh, cue?.en?.replace(/\s+/g, ' ') ?? '')
  }

  private paint(zh: string, en: string): void {
    const v = this.view
    if (v.captionZh.get() !== zh) { v.captionZh.set(zh); this.phone.nowZh.set(zh) }
    if (this.settings.showEnglish && v.captionEn.get() !== en) v.captionEn.set(en)
  }

  private showPosition(): void {
    const at = this.clock.position()
    this.phone.position.set(formatTime(at))
    this.phone.begun.set(at >= 1000)
    this.phone.nextZh.set(this.cursor?.next(at)?.zh?.replace(/\n/g, ' ') ?? '')
  }

  private finish(): void {
    this.clock.pause()
    this.phone.playing.set(false)
    this.wanted = false
    this.quiet()
    this.phone.sync.set('影片结束')
    this.forget()
  }

  /** 眼镜上只在字幕没走的时候说一句现在是什么情况，放映中不打扰 */
  private paintStatus(): void {
    const p = this.phone
    clearTimeout(this.statusTimer)
    this.view.status.set(p.mode.get() === 'none' ? '在手机上选一部影片'
      : p.playing.get() ? ''
      : p.listening.get() ? '正在听影片的声音…'
      : p.begun.get() ? '字幕已暂停' : '在手机上点「自动对轨」开始')
  }

  private flash(text: string): void {
    this.view.status.set(text)
    clearTimeout(this.statusTimer)
    this.statusTimer = setTimeout(() => this.paintStatus(), STATUS_MS)
  }

  /** 离开当前影片，释放麦克风和定时器 */
  leave(): void {
    this.closeMenu()
    this.persist(true)
    this.quiet()
    clearInterval(this.ticker)
    this.ticker = undefined
    this.clock.pause()
    this.phone.playing.set(false)
    this.phone.mode.set('none')
    this.phone.heard.set('')
    this.track = null; this.entry = null; this.cursor = null; this.aligner = null
    this.fine = null; this.anchor = null
    this.phone.source.set('')
    this.phone.matches.set([])
    this.phone.jump.set('')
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
    this.lastResume = {id: this.entry.id, saved: Date.now(), clock: {...this.clock.snapshot(Date.now())}}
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
    this.phone.playing.set(this.clock.isRunning())
    this.phone.sync.set('已接上刚才的进度')
    this.showPosition()
    this.anchorHere()
    if (this.clock.isRunning()) this.verify()
  }

  /** 只在首页给一张卡片，点了才打开。自己打开就会开麦克风，得由用户决定 */
  private offerResume(): void {
    const entry = this.phone.entries.get().find(e => e.id === this.lastResume?.id)
    const left = entry && this.left(entry)
    this.phone.resume.set(entry && left ? `${entry.title}　${formatTime(left.position())}` : '')
  }

  // ---------- 眼镜旋钮 ----------

  glassesKey(code: number, key?: string): void {
    this.trace('knob', code, key ?? '')
    if (this.phone.mode.get() === 'none') return
    if (!this.view.menuOpen.get()) {
      this.view.menuNote.set(this.phone.mode.get() === 'track' ? '字幕和声音对不上时调这里' : '')
      this.view.menuOpen.set(true)
    }
    this.holdMenu()
  }
  nudgeFromGlasses(ms: number): void {
    if (this.phone.mode.get() === 'track') {
      this.nudge(ms)
      this.view.menuNote.set(this.phone.trim.get() || '已恢复原样')
    }
    this.holdMenu()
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
    this.view.captionZh.set(paginate(SAMPLE + '，长一点的句子会这样换行', this.settings.fontSize, this.lines())[0]!)
    this.view.captionEn.set('English line looks like this')
    clearTimeout(this.previewTimer)
    this.previewTimer = setTimeout(() => this.endPreview(), 5000)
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

  raise(step: number): void {
    const height = Math.min(100, Math.max(0, this.settings.height + step))
    if (height === this.settings.height) Toast.show(step > 0 ? '已经最高了' : '已经最低了', {replace: true})
    this.preview({height})
  }
  resize(step: number): void {
    const fontSize = Math.min(44, Math.max(20, this.settings.fontSize + step))
    if (fontSize === this.settings.fontSize) Toast.show(step > 0 ? '已经最大了' : '已经最小了', {replace: true})
    this.preview({fontSize})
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
    p.trim.set(s.trimMs ? `已${s.trimMs > 0 ? '提前' : '推后'} ${(Math.abs(s.trimMs) / 1000).toFixed(1)} 秒` : '')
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
  private keepFields(): void {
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
      const zh = await requestDeadline(signal => testTranslate('The lights are going down.', this.translator(), {fetch: netFetch, signal}), TEST_NET_MS, {})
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
    return this.busy('正在听，请放一段英文，或说几句英文…', async () => {
      this.quiet()
      this.phone.micResults.set([])
      await within(this.micIdle, MIC_WAIT_MS)
      let session: ListenSession<Timer> | undefined
      const result = await Promise.race([
        pause(TEST_MIC_MS).then((): Result => ({ok: false, text: '没听出英文。靠近一点再试，或者换一种识别方式。'})),
        new Promise<Result>(resolve => {
          const bad = (text: string) => resolve({ok: false, text})
          try {
            session = this.newSession(this.recognizer(), h => {
              if (h.text.trim().split(/\s+/).length > 2) resolve({ok: true, text: `听得清，可以自动对轨。刚才听到：${h.text}`})
            }, s => {
              if (s.code?.startsWith('PERMISSION')) bad('没有麦克风权限。请在系统设置里允许 RayNeo AI 使用麦克风。')
              else if (s.code === 'ASR_SILENT') bad('没有声音。请确认眼镜已连接，并且没有别的功能在录音。')
              else if (s.state === 'error' || s.state === 'retrying') bad(`识别用不了（${s.code || s.detail || '原因不明'}）。${this.settings.engine === 'host' ? '可以换成 OpenAI 识别。' : ''}`)
            })
            session.start({source: this.settings.mic, language: 'en-US'}).catch((e: unknown) => bad(reason(e)))
          } catch (e) { bad(reason(e)) }
        }),
      ])
      const old = session?.stop().catch(() => undefined)
      if (old) this.micIdle = old.then(() => undefined)
      this.phone.micResults.set([result])
      if (this.clock.isRunning()) this.verify()
    })
  }
}
