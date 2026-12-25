import {
  Color, Column, Custom, Dimension, ForEach, Image, phoneShell, Progress, Row, Scroll, scrollController, Slider, Space, Stack, State, state, Text, TextField, textFieldController, UIScene,
  type DesignTokenOverrides, type Size, type UI,
} from 'rapp'
import type {CinemaApp, PageName, Tone} from '../app/cinema.ts'
import {CANVAS, ENGLISH_SIZE, englishHeight, formatTime} from '../app/caption.ts'
import {PROVIDERS} from '../app/settings.ts'
import {called, LANGS, LANGUAGES} from '../core/language.ts'

/** 只有正在发生的东西用绿色：字幕、已放过的部分、校准 */
const C = {
  bg: 0x000000, group: 0x1c1c1e, raised: 0x2c2c2e, track: 0x48484a, line: 0x38383a,
  text: 0xffffff, dim: 0x98989f, green: 0x30d158, orange: 0xff9f0a, red: 0xff453a, caption: 0x44ff66, faint: 0x6b736d,
}
const PAD = 16, TAP = 44, NONE = Color.argb(0)
/** 进度条两端留出滑块的半径，柱子和滑块才对得齐 */
const EDGE = 14, STRIP = 40
/** 圈放大后也要装得下，外框会裁掉多出来的部分 */
const BIG = 96, RING = 132
let app: CinemaApp
export function bindPhone(model: CinemaApp): void { app = model }

const width = state(390), height = state(700), inner = state(358), row = state(326), half = state(177), third = state(118), quarter = state(88)
/** 一行里除去图标和按钮，文字能占多宽 */
const label = state(274), beside = state(262), mid = state(258), says = state(242), tag = state(198), under = state(290), wing = state(113)
/** 放映页各块高度固定，剩下的空当放在中间，三个圆钮就落在拇指底下 */
const slack = state(16)
const sheet = state(360), lift = state(-20), more = state(false), asking = state(false), translateAsk = state(false)
/** 语言页正在选哪一个 */
const shownSide = state(true)
const languages = state(LANGS)
const scroll = scrollController()
const field = textFieldController()
const TITLES: Record<PageName, string> = {home: '影院字幕', play: '', display: '字幕样式', service: '识别与翻译', check: '高级', find: '选台词', language: '语言'}
const BACK: Record<PageName, PageName> = {home: 'home', play: 'home', display: 'home', service: 'home', check: 'service', find: 'play', language: 'home'}
const TONES: Record<Tone, string> = {idle: '@icons/wave-s.png', listen: '@icons/wave-g.png', good: '@icons/check-g.png', warn: '@icons/warn-o.png'}

/** 眼镜画面按比例缩小画在手机上，读的是同一份文字 */
const mirror = {width: state(346), height: state(141), zhTop: state(80), zhHeight: state(50), font: state(18), enTop: state(130), enHeight: state(18), enFont: state(13)}
const toneIcon = state(TONES.idle), headX = state(EDGE), ringScale = state(1), knob = state(2), knobTrack = state(0x39393d)

function fit(): void {
  const v = app.view, w = inner.get() - 12, k = w / CANVAS.width
  mirror.width.set(w)
  mirror.height.set(Math.round(CANVAS.height * k))
  mirror.zhTop.set(Math.round(v.captionTop.get() * k))
  mirror.zhHeight.set(Math.round(v.zhHeight.get() * k))
  mirror.font.set(v.fontSize.get() * k)
  mirror.enTop.set(Math.round((v.captionTop.get() + v.zhHeight.get()) * k))
  mirror.enHeight.set(Math.round(englishHeight() * k))
  mirror.enFont.set(ENGLISH_SIZE * k)
  headX.set(Math.round(EDGE + app.phone.at.get() / 1000 * (inner.get() - EDGE * 2)) - 1)
  slack.set(Math.max(16, height.get() - PAD * 2 - (TAP + 4 + mirror.height.get() + 12 + 16 + STRIP + 18 + 56 + 16 + RING + 24) - 8))
}

/** 面板有多少行就多高，太多了才滚动 */
function openMore(): void {
  const p = app.phone, matches = p.matches.get().length
  const rows = [p.shift.get() && p.locked.get() && p.hasEn.get(), p.trim.get(), p.hasEn.get(), p.hasEn.get() && !p.playing.get() && p.begun.get(), true, !p.translating.get() && (p.needsZh.get() || p.partial.get() || p.machine.get() || p.another.get()), p.removable.get(), matches].filter(Boolean).length
  sheet.set(Math.min(height.get() - 160, rows * 52 + matches * TAP + (p.translating.get() ? 76 : 0) + (p.playing.get() && p.paced.get() ? 60 : 0) + (p.source.get() ? 48 : 0) + 28))
  more.set(true)
}

function go(page: PageName): void { app.phone.page.set(page) }
function search(): void {
  if (!app.phone.query.get().trim()) { void field.focus().catch(() => undefined); return }
  void field.blur().catch(() => undefined)
  void app.search()
}

export class PhoneScene extends UIScene {
  protected override designToken(): DesignTokenOverrides {
    return {colors: {primaryColor: C.green, textColor: C.text}}
  }

  protected override onCreate(): void {
    const p = app.phone, v = app.view
    const title = () => {
      const page = p.page.get()
      // 影院模式下标题栏也要暗下来
      void phoneShell.setPage(p.dark.get() ? ' ' : page === 'play' ? p.title.get() : TITLES[page], !p.dark.get() && page !== 'home')
    }
    title()
    let saving: ReturnType<typeof setTimeout> | undefined
    const save = () => { clearTimeout(saving); saving = setTimeout(() => app.keepFields(), 800) }
    const english = (on: boolean) => { knob.set(on ? 22 : 2); knobTrack.set(on ? C.green : 0x39393d) }
    english(p.showEnglish.get())
    const off = [
      p.page.subscribe(page => { lift.set(page === 'play' ? -(PAD + RING + 20 + 16 + 56 + 8) : -20); more.set(false); asking.set(false); translateAsk.set(false); title(); scroll.scrollTo(0) }),
      p.title.subscribe(title),
      p.dark.subscribe(dark => { title(); if (dark) peekDark() }),
      p.tone.subscribe(tone => toneIcon.set(TONES[tone])),
      p.level.subscribe(level => ringScale.set(1 + level * (RING / BIG - 1))),
      p.showEnglish.subscribe(english),
      // 粘贴完密钥直接切走，也要存得上
      ...[p.apiKey, p.model, p.speechKey].map(s => s.subscribe(save)),
      ...[v.fontSize, v.captionTop, v.zhHeight, p.at].map(s => s.subscribe(fit)),
      phoneShell.onBack(() => {
        if (p.dark.get()) { p.dark.set(false); return }
        if (p.darkAsk.get() || asking.get() || translateAsk.get() || more.get()) { p.darkAsk.set(false); asking.set(false); translateAsk.set(false); more.set(false); return }
        const from = p.page.get()
        if (from === 'play') app.leave()
        // 放映中去改样式或填密钥，返回时还回到放映
        go((from === 'display' || from === 'service') && p.mode.get() !== 'none' ? 'play' : BACK[from])
      }),
    ]
    this.container.registerSceneCleanup(() => { clearTimeout(saving); clearTimeout(peekTimer); off.forEach(f => f()) })
  }

  protected override onResize(size: Size): void {
    super.onResize(size)
    const w = size.width - PAD * 2
    width.set(size.width); height.set(size.height); inner.set(w); row.set(w - PAD * 2); label.set(w - 84); beside.set(w - 96); mid.set(w - 100); says.set(w - 116); tag.set(w - 160); under.set(w - 68); wing.set(Math.floor((w - RING) / 2))
    half.set(Math.floor((w - 4) / 2)); third.set(Math.floor((w - 4) / 3)); quarter.set(Math.floor((w - 4) / 4))
    fit()
  }

  protected override buildContent(): UI {
    const p = app.phone
    return Stack({gravity: 'topStart'}, [
      // 黑屏时把页面拆掉，底下不留东西在动
      p.dark.get() ? Space(0) : Scroll({axis: 'vertical', controller: scroll}, [
        Column({}, [
          p.page.get() === 'home' ? Home() : Space(0),
          p.page.get() === 'play' ? Play() : Space(0),
          p.page.get() === 'display' ? Display() : Space(0),
          p.page.get() === 'service' ? Service() : Space(0),
          p.page.get() === 'check' ? Check() : Space(0),
          p.page.get() === 'find' ? Find() : Space(0),
          p.page.get() === 'language' ? Languages() : Space(0),
          p.busy.get() || p.error.get() ? Space(110) : Space(0),
        ]).style({width, padding: PAD}),
      ]).style({width: Dimension.percent(1), height: Dimension.percent(1)}),
      // 各自占自己的地方，不套一层整屏的透明容器，免得挡住底下的按钮
      more.get() && !p.dark.get() ? More() : Space(0),
      !p.dark.get() && (p.busy.get() || p.error.get()) ? Notice() : Space(0),
      p.darkAsk.get() ? Ask('@icons/lock-w.png', '别让手机锁屏', '锁屏后听不到影片，字幕也可能停住。先到「设置 › 显示与亮度 › 自动锁定」，选「永不」。', '进入影院模式', () => app.confirmDark(), () => p.darkAsk.set(false)) : Space(0),
      translateAsk.get() ? Ask('@icons/translate-w.png', p.translateTo, '要几分钟，进场前译好。费用记在你自己的翻译账户上，译好的部分不会重译。', '开始翻译', () => { translateAsk.set(false); void app.translateTrack() }, () => translateAsk.set(false)) : Space(0),
      asking.get() ? Ask('@icons/trash-w.png', '删除这部影片？', '字幕和译文都会删掉，不能恢复。', '删除', () => { asking.set(false); void app.remove() }, () => asking.set(false), C.red, C.text) : Space(0),
      p.dark.get() ? DarkCover() : Space(0),
    ]).style({width: Dimension.percent(1), height: Dimension.percent(1), backgroundColor: C.bg})
  }
}

// ---------- 小零件 ----------

type Str = string | State<string>
const side = {left: PAD, right: PAD, top: 0, bottom: 0}

function Icon(res: Str, size = 24): UI { return Image({res, fit: 'fit'}).style({width: size, height: size}) }
function Words(str: Str, size: number, color: number, w: State<number> = inner, lines = 9): UI {
  return Text({str, maxLines: lines}).style({width: w, fontSize: size, textColor: color})
}
function Note(str: Str): UI { return Column({}, [Words(str, 13, C.dim, row)]).style({width: inner, padding: {left: PAD, right: PAD, top: 8, bottom: 0}}) }
/** 分隔线从文字开头画起。用内边距缩进：横排里的 Space 可能连高度一起占 */
function Rule(from = 52): UI {
  return Column({}, [Column({}, []).style({width: from === PAD ? row : under, height: 1, backgroundColor: C.line})]).style({height: 1, padding: {left: from, right: 0, top: 0, bottom: 0}})
}
/** 只有图标的按钮：图标 24，手指能点到的是 44 */
function Tap(res: string, action: () => void, back: number | typeof NONE = NONE): UI {
  return Stack({gravity: 'center'}, [Icon(res)]).style({width: TAP, height: TAP, borderRadius: TAP / 2, backgroundColor: back, focusable: true}).onClick(action)
}
function Item(res: string, text: Str, action: () => void, color = C.text): UI {
  return Row({align: 'center'}, [Icon(res), Space(12), Words(text, 17, color, label, 1)]).style({width: inner, height: 52, padding: side, focusable: true}).onClick(action)
}
function Link(res: string, text: Str, action: () => void): UI {
  return Row({align: 'center'}, [Icon(res), Space(12), Words(text, 17, C.text, label, 1), Icon('@icons/forward-s.png', 16)]).style({width: inner, height: 52, padding: side, focusable: true}).onClick(action)
}
/** 分段选择。选中的一块浮起来 */
function On(text: string, w: State<number>): UI {
  return Text({str: text, align: 'center', gravity: 'center', maxLines: 1}).style({width: w, height: 40, fontSize: 15, textColor: C.bg, backgroundColor: C.text, borderRadius: 10})
}
function Off(text: string, action: () => void, w: State<number>): UI {
  return Text({str: text, align: 'center', gravity: 'center', maxLines: 1}).style({width: w, height: 40, fontSize: 15, textColor: C.text, borderRadius: 10, focusable: true}).onClick(action)
}
const bar = {width: inner, height: TAP, padding: 2, borderRadius: 12, backgroundColor: C.group}

/** 报错和等待一次只说一件事。放映页上要让开三个圆钮和微调，出错时正要用它们 */
function Notice(): UI {
  const p = app.phone
  return Row({align: 'center'}, [
    p.busy.get() ? Icon('@icons/clock-s.png') : Icon('@icons/warn-o.png'),
    Space(12),
    Column({}, [
      p.busy.get() ? Words(p.busy, 15, C.text, mid) : Words(p.error, 15, C.text, mid),
      p.errorKey.get() && !p.busy.get()
        ? Text({str: '去填密钥', gravity: 'centerStart'}).style({width: 96, height: TAP, fontSize: 15, textColor: C.green, focusable: true}).onClick(() => { app.dismissError(); go('service') })
        : Space(0),
    ]),
    p.busy.get() ? Space(TAP) : Tap('@icons/close-s.png', () => app.dismissError()),
  ]).style({width: inner, padding: {left: PAD, right: 4, top: 12, bottom: 12}, backgroundColor: C.raised, borderRadius: 14, layoutGravity: 'bottomCenter', translateY: lift})
}

/** 只有不能撤销、要花钱、或者会让校准断掉的事才问一句 */
function Ask(res: string, title: Str, body: string, yes: string, act: () => void, close: () => void, back = C.text, ink = C.bg): UI {
  return Stack({gravity: 'bottomCenter'}, [
    Column({}, []).style({width, height, backgroundColor: C.bg, opacity: 0.7}).onClick(close),
    Column({align: 'center'}, [
      Row({justify: 'end'}, [Tap('@icons/close-s.png', close)]).style({width: inner}),
      Icon(res, 40),
      Space(12),
      Text({str: title, align: 'center', gravity: 'center'}).style({width: row, fontSize: 22, textColor: C.text}),
      Space(8),
      Text({str: body, align: 'center', gravity: 'center'}).style({width: row, fontSize: 15, textColor: C.dim}),
      Space(24),
      Text({str: yes, align: 'center', gravity: 'center'}).style({width: row, height: 50, fontSize: 17, textColor: ink, backgroundColor: back, borderRadius: 25, focusable: true}).onClick(act),
      Space(28),
    ]).style({width, padding: {left: PAD, right: PAD, top: 8, bottom: 0}, backgroundColor: C.group, borderRadius: {topLeft: 20, topRight: 20}}),
  ]).style({width, height})
}

// ---------- 首页 ----------

function Home(): UI {
  const p = app.phone
  return Column({}, [
    Row({align: 'center'}, [
      Row({align: 'center'}, [
        Tap('@icons/search-s.png', search),
        TextField({bind: p.query, controller: field, placeholder: '片名', imeAction: 'search', autoCorrect: false, capitalization: 'words'})
          .style({width: beside, height: TAP, padding: {top: 11, bottom: 11}, fontSize: 17, textColor: C.text, placeholderColor: C.dim, cursorColor: C.green, backgroundColor: NONE})
          .onEvent('submit', search),
      ]).style({height: TAP, borderRadius: 12, backgroundColor: C.group}),
      Space(8),
      Tap('@icons/plus-w.png', () => { void app.importFile() }, C.raised),
    ]),
    p.films.get().length ? Guesses() : Space(0),
    p.translating.get() ? Translating() : Space(0),
    p.resume.get() ? Column({}, [Space(20), Resume()]) : Space(0),
    Space(20),
    p.entries.get().length ? Films() : Empty(),
    Space(20),
    Column({}, [
      Link('@icons/globe-w.png', p.languages, () => go('language')),
      Rule(),
      Link('@icons/type-w.png', '字幕样式', () => go('display')),
      Rule(),
      p.earReady.get()
        ? Link('@icons/tune-w.png', '识别与翻译', () => go('service'))
        : Row({align: 'center'}, [Icon('@icons/tune-w.png'), Space(12), Words('识别与翻译', 17, C.text, tag, 1), Icon('@icons/warn-o.png', 20), Space(6), Words('没填密钥', 15, C.orange, state(66), 1)])
          .style({width: inner, height: 52, padding: side, focusable: true}).onClick(() => go('service')),
    ]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
  ])
}

/** 影片说什么、字幕看什么。两份名单一样，用同一张表切着选 */
function Languages(): UI {
  const p = app.phone
  return Column({}, [
    Row({}, [
      shownSide.get() ? On('字幕', half) : Off('字幕', () => shownSide.set(true), half),
      shownSide.get() ? Off('影片', () => shownSide.set(false), half) : On('影片', half),
    ]).style(bar),
    Space(12),
    Column({}, [ForEach(languages, (lang, i) => {
      Column({}, [
      i ? Rule(PAD) : Space(0),
      Row({align: 'center'}, [
        Words(LANGUAGES[lang].label, 17, C.text, label, 1), Space(12),
        (shownSide.get() ? p.to.get() : p.from.get()) === lang ? Icon('@icons/tick-g.png') : Space(24),
      ]).style({width: inner, height: 52, padding: side, focusable: true}).onClick(() => app.chooseLanguage(shownSide.get() ? {to: lang} : {from: lang})),
      ])
    }, lang => lang)]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
    Note('之后找的、导入的影片按这里来。已有的影片可以在「更多」里另译一份。'),
  ])
}

/** 海报。没有时放一个片子图标占住位置，各行的文字才对得齐 */
function Poster(res: string | undefined): UI {
  return res
    ? Image({res, fit: 'crop'}).style({width: 40, height: 60, borderRadius: 6, backgroundColor: C.raised})
    : Stack({gravity: 'center'}, [Icon('@icons/film-s-big.png', 20)]).style({width: 40, height: 60, borderRadius: 6, backgroundColor: C.raised})
}

/** 拿不准是哪部时，看着海报点 */
function Guesses(): UI {
  return Column({}, [
    Space(20),
    Row({align: 'center'}, [Words('是哪一部？', 15, C.dim, beside, 1), Space(36), Tap('@icons/close-s.png', () => app.phone.films.set([]))]).style({width: inner, padding: {left: PAD, right: 0, top: 0, bottom: 0}}),
    Column({}, [
      ForEach(app.phone.films, (f, i) => {
        Column({}, [
          i ? Rule(PAD) : Space(0),
          Row({align: 'center'}, [
            Poster(f.image), Space(12),
            Column({justify: 'center'}, [
              Words(f.title, 17, C.text, says, 2),
              f.year ? Column({}, [Space(4), Words(`${f.year}`, 13, C.dim, says, 1)]) : Space(0),
            ]),
          ]).style({width: inner, height: 80, padding: side, focusable: true}).onClick(() => { void app.choose(f) }),
        ])
      }, (f, i) => `${i}:${f.id}:${f.image ?? ''}`),
    ]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
  ])
}

function Translating(): UI {
  const p = app.phone
  return Column({}, [
    Space(12),
    Row({align: 'center'}, [
      Icon('@icons/translate-w.png'), Space(12),
      Column({}, [
        Words(p.translating, 15, C.text, mid, 1),
        Space(8),
        Progress({value: p.translated, min: 0, max: 1000}).style({width: mid, height: 4, trackColor: C.track, fillColor: C.green, borderRadius: 2}),
      ]),
      Tap('@icons/close-s.png', () => app.stopTranslate()),
    ]).style({width: inner, height: 64, padding: {left: PAD, right: 4, top: 0, bottom: 0}, backgroundColor: C.group, borderRadius: 12}),
  ])
}

function Resume(): UI {
  const p = app.phone
  return Row({align: 'center'}, [
    Stack({gravity: 'center'}, [Icon('@icons/play-k.png')]).style({width: TAP, height: TAP, borderRadius: TAP / 2, backgroundColor: C.green}),
    Space(12),
    Column({}, [
      Words(p.resume, 17, C.text, beside, 1),
      Space(8),
      Progress({value: p.resumeAt, min: 0, max: 1000}).style({width: beside, height: 4, trackColor: C.track, fillColor: C.green, borderRadius: 2}),
      Space(6),
      Words(p.resumeTime, 13, C.dim, beside, 1),
    ]),
  ]).style({width: inner, height: 88, padding: side, backgroundColor: C.group, borderRadius: 12, focusable: true}).onClick(() => { void app.resume() })
}

function long(ms: number): string {
  const m = Math.round(ms / 60_000)
  return m < 60 ? `${m} 分` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}
/** 能直接看的片子只写时长。少了什么才说，明天能不能看就看这一行 */
function Films(): UI {
  return Column({}, [
    ForEach(app.phone.entries, (e, i) => {
      Column({}, [
        i ? Rule(PAD) : Space(0),
        Row({align: 'center'}, [
          Poster(e.image), Space(12),
          Column({justify: 'center'}, [
            Words(e.year ? `${e.title}（${e.year}）` : e.title, 17, C.text, says, 1),
            Space(4),
            Row({align: 'center'}, [
              Text({str: e.to ? `${long(e.durationMs)}　${LANGUAGES[e.to].label}` : long(e.durationMs)}).style({fontSize: 13, textColor: C.dim}),
              e.partial || !e.hasZh || e.zhMachine
                ? Row({align: 'center'}, [Space(10), Icon('@icons/translate-o.png', 16), Space(4), Text({str: e.partial ? '没译完' : e.hasZh ? '机翻' : `没有${called(e.to)}`}).style({fontSize: 13, textColor: C.orange})])
                : Space(0),
              e.hasEn ? Space(0) : Row({align: 'center'}, [Space(10), Icon('@icons/nowave-o.png', 16), Space(4), Text({str: '不能校准'}).style({fontSize: 13, textColor: C.orange})]),
            ]),
          ]),
          Space(16),
          Icon('@icons/forward-s.png', 16),
        ]).style({width: inner, height: 80, padding: side, focusable: true}).onClick(() => { void app.open(e) }),
      ])
    }, (e, i) => `${i}:${e.id}:${e.title}:${e.durationMs}:${e.hasZh}:${e.hasEn}:${e.zhMachine === true}:${e.partial === true}:${e.to ?? ''}:${e.image ?? ''}`),
  ]).style({width: inner, backgroundColor: C.group, borderRadius: 12})
}

function Empty(): UI {
  return Column({align: 'center'}, [
    Space(56),
    Icon('@icons/film-s-big.png', 44),
    Space(12),
    Text({str: '搜片名，或点 + 导入字幕', align: 'center', gravity: 'center'}).style({width: inner, fontSize: 15, textColor: C.dim}),
    Space(56),
  ])
}

// ---------- 放映 ----------

function Play(): UI {
  const p = app.phone
  return Column({}, [
    Row({align: 'center'}, [
      Icon(toneIcon, 20), Space(8),
      Words(p.sync, 15, C.text, says, 1),
      p.listening.get() ? Tap('@icons/close-s.png', () => app.stopSync()) : Space(0),
      p.listening.get() ? Space(0) : p.hasEn.get() ? Space(TAP) : Tap('@icons/moon-w.png', () => app.enterDark()),
      Tap('@icons/more-w.png', openMore),
    ]).style({width: inner, height: TAP}),
    p.listening.get()
      ? Progress({value: p.heardFor, min: 0, max: 1}).style({width: inner, height: 2, trackColor: C.bg, fillColor: C.green, borderRadius: 1})
      : Space(2),
    Space(2),
    Glasses(),
    Space(16),
    Film(),
    Space(slack),
    Adjust(),
    Space(16),
    p.hasEn.get()
      ? Row({}, [
        Round('@icons/line-w.png', '选台词', () => app.openFind()),
        p.listening.get() ? Listening()
          : p.sure.get() || p.needsZh.get() ? Big('@icons/wave-w-big.png', p.locked, C.raised, () => app.calibrate())
          : Big('@icons/wave-k-big.png', p.locked, C.green, () => app.calibrate()),
        p.sure.get() || p.listening.get()
          ? Round('@icons/moon-k.png', '影院模式', () => app.enterDark(), C.green)
          : Round('@icons/moon-w.png', '影院模式', () => app.enterDark()),
      ])
      : Row({}, [
        Round('@icons/back10-w.png', '后退', () => app.nudge(-10_000)),
        p.playing.get() ? Play10('@icons/pause-k-big.png', '暂停') : Play10('@icons/play-k-big.png', '开始'),
        Round('@icons/ahead10-w.png', '前进', () => app.nudge(10_000)),
      ]),
  ])
}

/** 和眼镜上看到的一样大小、一样位置，外面垫一圈灰当边框 */
function Glasses(): UI {
  const p = app.phone, v = app.view
  return Stack({gravity: 'center'}, [
    Stack({gravity: 'topStart'}, [
      Text({str: v.captionZh, align: 'center', gravity: 'bottomCenter'}).style({width: mirror.width, height: mirror.zhHeight, fontSize: mirror.font, textColor: C.caption, translateY: mirror.zhTop}),
      v.showEnglish.get()
        ? Text({str: v.captionEn, align: 'center', gravity: 'center', maxLines: 1}).style({width: mirror.width, height: mirror.enHeight, fontSize: mirror.enFont, textColor: C.caption, opacity: 0.5, translateY: mirror.enTop})
        : Space(0),
      p.glassesOff.get()
        ? Row({align: 'center'}, [Space(10), Icon('@icons/noglasses-s.png', 20), Space(6), Text({str: '没显示'}).style({fontSize: 13, textColor: C.dim})]).style({height: 36})
        : Space(0),
      p.page.get() === 'play' && !p.playing.get() && !p.needsZh.get() && !p.translating.get()
        ? Stack({gravity: 'center'}, [Icon('@icons/glasses-s.png', 32)]).style({width: mirror.width, height: mirror.height})
        : Space(0),
      p.page.get() === 'play' && !p.needsZh.get() && !p.translating.get() && (p.partial.get() || p.machine.get())
        ? Row({justify: 'end'}, [Tap('@icons/translate-o.png', () => translateAsk.set(true))]).style({width: mirror.width})
        : Space(0),
      p.page.get() === 'play' && p.translating.get() && !p.playing.get()
        ? Column({align: 'center', justify: 'center'}, [
          Text({str: p.translating, align: 'center', gravity: 'center', maxLines: 1}).style({width: mirror.width, fontSize: 15, textColor: C.text}),
          Space(12),
          Progress({value: p.translated, min: 0, max: 1000}).style({width: half, height: 4, trackColor: C.track, fillColor: C.green, borderRadius: 2}),
          Space(4),
          Tap('@icons/close-s.png', () => app.stopTranslate()),
        ]).style({width: mirror.width, height: mirror.height})
        : Space(0),
      p.page.get() === 'play' && p.needsZh.get() && !p.translating.get()
        ? Stack({gravity: 'center'}, [
          Row({align: 'center', justify: 'center'}, [Icon('@icons/translate-k.png'), Space(8), Text({str: p.translateTo, maxLines: 1}).style({fontSize: 17, textColor: C.bg})])
            .style({width: 196, height: 48, borderRadius: 24, backgroundColor: C.green, focusable: true}).onClick(() => translateAsk.set(true)),
        ]).style({width: mirror.width, height: mirror.height})
        : Space(0),
    ]).style({width: mirror.width, height: mirror.height, backgroundColor: C.bg, borderRadius: 10}),
  ]).style({width: inner, padding: 6, backgroundColor: C.group, borderRadius: 16})
}

/** 这部片的对白：柱子越高，那一段说话越多 */
function Bars(): UI {
  return Column({}, [
    ForEach(app.phone.strip, s => {
      Custom({draw: ({canvas, rect}) => {
        if (!rect) return
        const step = (rect.width - EDGE * 2) / s.bars.length
        s.bars.forEach((v, i) => {
          const h = Math.max(3, Math.round(v * STRIP))
          canvas.drawRect({color: i < s.played ? C.green : C.track, style: 'fill'}, rect.x + EDGE + i * step, rect.y + (STRIP - h) / 2, Math.max(1, step - 2), h, 1)
        })
      }}).style({width: inner, height: STRIP})
    }, s => s.key),
  ]).style({width: inner, height: STRIP})
}

function Film(): UI {
  const p = app.phone
  return Column({}, [
    Stack({gravity: 'topStart'}, [
      Bars(),
      p.hasEn.get() || p.playing.get()
        ? Column({}, []).style({width: 2, height: STRIP, borderRadius: 1, backgroundColor: C.text, translateX: headX})
        : Slider({bind: p.at, min: 0, max: 1000, step: 1})
          .style({width: inner, height: STRIP, trackColor: NONE, fillColor: NONE, thumbColor: C.text, thumbSize: EDGE * 2})
          .onEvent('valueChange', () => app.dragging(p.at.get()))
          .onEvent('valueCancel', () => app.dragEnd())
          .onEvent('valueCommit', () => app.drag(p.at.get())),
    ]).style({width: inner, height: STRIP}),
    Row({justify: 'between'}, [
      Text({str: p.position}).style({fontSize: 13, textColor: C.dim}),
      p.hasEn.get() ? Space(0) : Text({str: p.shift, maxLines: 1}).style({fontSize: 13, textColor: C.green}),
      Text({str: p.total}).style({fontSize: 13, textColor: C.dim}),
    ]).style({width: inner, height: 18, padding: {left: EDGE, right: EDGE, top: 0, bottom: 0}}),
  ])
}

/** 走起来以后是微调，还没走时选在哪里看。同一个位置，下面的按钮不会跳 */
function Adjust(): UI {
  const p = app.phone
  return Column({justify: 'center'}, [
    p.playing.get() && !p.hasEn.get()
      ? Row({align: 'center'}, [
        Off('提前 1 秒', () => app.nudge(1000), quarter),
        Off('提前 0.2', () => app.nudge(200), quarter),
        Off('推后 0.2', () => app.nudge(-200), quarter),
        Off('推后 1 秒', () => app.nudge(-1000), quarter),
      ]).style(bar)
      : Space(0),
    p.playing.get() && !p.hasEn.get() ? Space(0) : p.playing.get()
      ? Row({align: 'center'}, [
        Off('提前', () => app.nudge(200), third),
        p.shift.get()
          ? Row({align: 'center', justify: 'center'}, [Text({str: p.shift, maxLines: 1}).style({fontSize: 15, textColor: C.green}), Space(4), Icon('@icons/close-s.png', 16)]).style({width: third, height: 40, focusable: true}).onClick(() => app.resetTrim())
          : Text({str: '0.2 秒', align: 'center', gravity: 'center', maxLines: 1}).style({width: third, height: 40, fontSize: 15, textColor: C.dim}),
        Off('推后', () => app.nudge(-200), third),
      ]).style(bar)
      : p.earDown.get() && p.engine.get() === 'host'
        ? Row({align: 'center'}, [Off('换成 OpenAI 识别，几秒就能对上', () => go('service'), inner)]).style(bar)
        : p.paced.get() ? Place() : Space(0),
  ]).style({width: inner, height: 56})
}

/** 影院比家里放得快千分之一，看不出来，但一小时会差 3.6 秒 */
function Place(): UI {
  const p = app.phone
  return Column({}, [
    p.atHome.get()
      ? Row({}, [Off('电影院', () => app.setAtHome(false), half), On('家里', half)]).style(bar)
      : Row({}, [On('电影院', half), Off('家里', () => app.setAtHome(true), half)]).style(bar),
  ])
}

function Round(res: string, text: string, action: () => void, back = C.raised): UI {
  return Column({align: 'center'}, [
    Space((RING - 64) / 2),
    Stack({gravity: 'center'}, [Icon(res, 28)]).style({width: 64, height: 64, borderRadius: 32, backgroundColor: back}),
    Space((RING - 64) / 2),
    Text({str: text, align: 'center', gravity: 'center', maxLines: 1}).style({width: wing, height: 20, fontSize: 13, textColor: C.dim}),
  ]).style({width: wing, height: RING + 20, focusable: true}).onClick(action)
}
function Big(res: string, again: State<boolean>, back: number, action: () => void): UI {
  return Column({align: 'center'}, [
    Stack({gravity: 'center'}, [
      Stack({gravity: 'center'}, [Icon(res, 44)]).style({width: BIG, height: BIG, borderRadius: BIG / 2, backgroundColor: back}),
    ]).style({width: RING, height: RING}),
    again.get()
      ? Text({str: '重新校准', align: 'center', gravity: 'center', maxLines: 1}).style({width: RING, height: 20, fontSize: 13, textColor: C.dim})
      : Text({str: '校准', align: 'center', gravity: 'center', maxLines: 1}).style({width: RING, height: 20, fontSize: 13, textColor: C.dim}),
  ]).style({width: RING, height: RING + 20, focusable: true}).onClick(action)
}
/** 圈的大小跟着真实音量走；拿不到音量时只慢慢呼吸，表示还在听。这时点它没有反应：广告要放二十分钟，以为没点上再点一次，不能变成停掉 */
function Listening(): UI {
  return Column({align: 'center'}, [
    Stack({gravity: 'center'}, [
      app.phone.metered.get()
        ? Stack({}, []).style({width: BIG, height: BIG, borderRadius: BIG / 2, backgroundColor: C.green, opacity: 0.3}).animate({scaleX: ringScale, scaleY: ringScale}, {duration: 250, easing: 'easeOut'})
        : Stack({}, []).style({width: BIG, height: BIG, borderRadius: BIG / 2, backgroundColor: C.green, opacity: 0.2})
          .animate({scaleX: {from: 1, to: 1.15}, scaleY: {from: 1, to: 1.15}}, {duration: 1400, easing: 'easeInOut', iterations: 'infinite', alternate: true}),
      Stack({gravity: 'center'}, [Icon('@icons/wave-g-big.png', 44)]).style({width: BIG, height: BIG, borderRadius: BIG / 2, backgroundColor: 0x0b2a14}),
    ]).style({width: RING, height: RING}),
    Text({str: '正在听', align: 'center', gravity: 'center', maxLines: 1}).style({width: RING, height: 20, fontSize: 13, textColor: C.green}),
  ]).style({width: RING, height: RING + 20})
}
function Play10(res: string, text: string): UI {
  return Column({align: 'center'}, [
    Stack({gravity: 'center'}, [
      Stack({gravity: 'center'}, [Icon(res, 44)]).style({width: BIG, height: BIG, borderRadius: BIG / 2, backgroundColor: C.green}),
    ]).style({width: RING, height: RING}),
    Text({str: text, align: 'center', gravity: 'center', maxLines: 1}).style({width: RING, height: 20, fontSize: 13, textColor: C.dim}),
  ]).style({width: RING, height: RING + 20, focusable: true}).onClick(() => app.toggle())
}

function More(): UI {
  const p = app.phone
  const close = () => more.set(false)
  return Stack({gravity: 'bottomCenter'}, [
    Column({}, []).style({width, height, backgroundColor: C.bg, opacity: 0.6}).onClick(close),
    Column({}, [
      Row({justify: 'end'}, [Tap('@icons/close-s.png', close)]).style({width: inner}),
      Scroll({axis: 'vertical'}, [
        Column({}, [
          p.shift.get() && p.locked.get() && p.hasEn.get() ? Item('@icons/tick-g.png', '以后都这样微调', () => { app.keepShift(); close() }) : Space(0),
          p.trim.get()
            ? Row({align: 'center'}, [Icon('@icons/clock-w.png'), Space(12), Words(p.trim, 17, C.text, mid, 1), Tap('@icons/close-s.png', () => app.forgetTrim())]).style({width: inner, height: 52, padding: {left: PAD, right: 0, top: 0, bottom: 0}})
            : Space(0),
          p.hasEn.get()
            ? Column({}, [
              p.playing.get() ? Item('@icons/pause-w.png', '暂停字幕', () => { app.toggle(); close() }) : Space(0),
              !p.playing.get() && p.begun.get() ? Item('@icons/play-w.png', '接着放', () => { app.toggle(); close() }) : Space(0),
              p.playing.get() ? Space(0) : Item('@icons/restart-w.png', '影片刚开始，从头放', () => { app.seekTo(0); close() }),
            ])
            : Space(0),
          Link('@icons/type-w.png', '字幕样式', () => go('display')),
          p.translating.get() ? Translating() : p.needsZh.get() || p.partial.get() || p.machine.get() || p.another.get() ? Item('@icons/translate-w.png', p.translateTo, () => { close(); translateAsk.set(true) }) : Space(0),
          p.playing.get() && p.paced.get() ? Column({}, [Space(8), Place(), Space(8)]) : Space(0),
          p.matches.get().length ? Swaps() : Space(0),
          p.removable.get() ? Item('@icons/trash-r.png', '删除', () => { close(); asking.set(true) }, C.red) : Space(0),
          p.source.get() ? Note(p.source) : Space(0),
          Space(28),
        ]),
      ]).style({width: inner, height: sheet}),
    ]).style({width, padding: {left: PAD, right: PAD, top: 8, bottom: 0}, backgroundColor: C.group, borderRadius: {topLeft: 20, topRight: 20}})
      .animate({translateY: {from: 420, to: 0}}, {duration: 220, easing: 'easeOut'}),
  ]).style({width, height})
}

function Swaps(): UI {
  return Column({}, [
    Row({align: 'center'}, [Icon('@icons/swap-w.png'), Space(12), Words('换一份字幕', 17, C.text, label, 1)]).style({width: inner, height: 52, padding: side}),
    ForEach(app.phone.matches, m => {
      Row({align: 'center'}, [Space(36), Words(m.name, 15, C.dim, label, 1)]).style({width: inner, height: TAP, padding: side, focusable: true}).onClick(() => { more.set(false); void app.swap(m) })
    }, m => m.page),
  ])
}

// ---------- 选台词 ----------

function Find(): UI {
  const p = app.phone
  return Column({}, [
    Row({align: 'center'}, [
      Stack({gravity: 'center'}, [Icon('@icons/search-s.png')]).style({width: TAP, height: TAP}),
      TextField({bind: p.find, placeholder: '听到的词', autoCorrect: false, capitalization: 'none'})
        .style({width: beside, height: TAP, padding: {top: 11, bottom: 11}, fontSize: 17, textColor: C.text, placeholderColor: C.dim, cursorColor: C.green, backgroundColor: NONE}),
    ]).style({width: inner, height: TAP, borderRadius: 12, backgroundColor: C.group}),
    Space(12),
    Stack({gravity: 'topStart'}, [
      Bars(),
      Slider({bind: p.browse, min: 0, max: 1000, step: 1})
        .style({width: inner, height: STRIP, trackColor: NONE, fillColor: NONE, thumbColor: C.text, thumbSize: EDGE * 2})
        .onEvent('valueChange', () => app.browse(p.browse.get())),
    ]).style({width: inner, height: STRIP}),
    Row({justify: 'between'}, [
      Text({str: p.findNote}).style({fontSize: 13, textColor: C.dim}),
      Text({str: p.browseTime}).style({fontSize: 13, textColor: C.dim}),
    ]).style({width: inner, height: 24, padding: {left: EDGE, right: EDGE, top: 4, bottom: 0}}),
    Turn('@icons/up-w.png', () => app.moreLines(false)),
    Column({}, [
      ForEach(p.choices, (l, i) => {
        Column({}, [
          i ? Rule(PAD) : Space(0),
          Column({justify: 'center'}, [
            Words(l.en, 17, C.text, row, 2),
            Space(2),
            Words(`${formatTime(l.start)}　${l.zh}`, 13, C.dim, row, 1),
          ]).style({width: inner, height: 76, padding: side, focusable: true}).onClick(() => app.pickLine(l)),
        ])
      }, (l, i) => `${i}:${l.index}`),
    ]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
    Turn('@icons/down-w.png', () => app.moreLines(true)),
  ])
}
function Turn(res: string, action: () => void): UI {
  return Stack({gravity: 'center'}, [Icon(res)]).style({width: inner, height: TAP, focusable: true}).onClick(action)
}

// ---------- 影院模式 ----------

let lastTap = 0
let peekTimer: ReturnType<typeof setTimeout> | undefined
/** 刚进来和轻点一下时，暗暗地显示四秒现在的情况和退出键 */
const peeking = state(true)
function peekDark(): void {
  peeking.set(true)
  clearTimeout(peekTimer)
  peekTimer = setTimeout(() => peeking.set(false), 4000)
}
function DarkCover(): UI {
  const p = app.phone
  return Stack({gravity: 'center'}, [
    peeking.get()
      ? Column({align: 'center'}, [
        Row({align: 'center'}, [Icon(toneIcon, 20), Space(8), Text({str: p.sync}).style({fontSize: 15, textColor: C.faint})]),
        p.glassesOff.get() ? Row({align: 'center'}, [Icon('@icons/noglasses-s.png', 20), Space(8), Text({str: '眼镜没显示'}).style({fontSize: 15, textColor: C.faint})]) : Space(0),
        Space(40),
        Stack({gravity: 'center'}, [Icon('@icons/close-s.png')]).style({width: 64, height: 64, borderRadius: 32, backgroundColor: 0x141414, focusable: true}).onClick(() => p.dark.set(false)),
      ]).style({opacity: 0.6})
      : Space(0),
  ]).style({width, height, backgroundColor: C.bg})
    .onClick(() => {
      const t = Date.now()
      if (t - lastTap < 600) p.dark.set(false)
      else peekDark()
      lastTap = t
    })
}

// ---------- 字幕样式 ----------

function Display(): UI {
  const p = app.phone
  return Column({}, [
    Glasses(),
    Space(28),
    Row({align: 'center', justify: 'between'}, [
      Icon('@icons/small-s.png'),
      Slider({bind: p.fontSize, min: 20, max: 44, step: 2}).style({width: beside, height: TAP, trackColor: C.track, fillColor: C.text, thumbColor: C.text, thumbSize: 28})
        .onEvent('valueChange', () => app.preview({fontSize: p.fontSize.get()})),
      Icon('@icons/type-s.png', 28),
    ]).style({width: inner}),
    Space(12),
    Row({align: 'center', justify: 'between'}, [
      Icon('@icons/low-s.png'),
      Slider({bind: p.height, min: 0, max: 100, step: 5}).style({width: beside, height: TAP, trackColor: C.track, fillColor: C.text, thumbColor: C.text, thumbSize: 28})
        .onEvent('valueChange', () => app.preview({height: p.height.get()})),
      Icon('@icons/high-s.png', 28),
    ]).style({width: inner}),
    Space(24),
    Row({}, [
      p.lines.get() === 1 ? On('1 行', third) : Off('1 行', () => app.preview({lines: 1}), third),
      p.lines.get() === 2 ? On('2 行', third) : Off('2 行', () => app.preview({lines: 2}), third),
      p.lines.get() === 3 ? On('3 行', third) : Off('3 行', () => app.preview({lines: 3}), third),
    ]).style(bar),
    Space(20),
    Row({align: 'center', justify: 'between'}, [
      Text({str: '原文'}).style({fontSize: 17, textColor: C.text}),
      Stack({gravity: 'centerStart'}, [
        Column({}, []).style({width: 27, height: 27, borderRadius: 14, backgroundColor: C.text}).animate({translateX: knob}, {duration: 200, easing: 'easeOut'}),
      ]).style({width: 51, height: 31, borderRadius: 16, backgroundColor: knobTrack}),
    ]).style({width: inner, height: 52, padding: side, backgroundColor: C.group, borderRadius: 12, focusable: true}).onClick(() => app.preview({showEnglish: !p.showEnglish.get()})),
    Note('远近在 RayNeo AI 的「眼镜」页里调。'),
  ])
}

// ---------- 识别与翻译 ----------

function Head(res: string, text: string): UI {
  return Row({align: 'center'}, [Icon(res, 20), Space(8), Text({str: text}).style({fontSize: 15, textColor: C.dim})]).style({width: inner, height: 36, padding: side})
}

function Service(): UI {
  const p = app.phone
  return Column({}, [
    Head('@icons/line-s.png', '听台词'),
    Row({}, [
      p.engine.get() === 'cloud' ? On('OpenAI', half) : Off('OpenAI', () => app.chooseEngine('cloud'), half),
      p.engine.get() === 'host' ? On('雷鸟自带', half) : Off('雷鸟自带', () => app.chooseEngine('host'), half),
    ]).style(bar),
    p.engine.get() === 'cloud'
      ? Column({}, [
        Space(8),
        Row({align: 'center'}, [
          Stack({gravity: 'center'}, [Icon('@icons/key-s.png')]).style({width: TAP, height: TAP}),
          TextField({bind: p.speechKey, placeholder: 'OpenAI 密钥', obscureText: true, autoCorrect: false, capitalization: 'none'})
            .style({width: beside, height: TAP, padding: {top: 11, bottom: 11}, fontSize: 17, textColor: C.text, placeholderColor: C.dim, cursorColor: C.green, backgroundColor: NONE}),
        ]).style({width: inner, height: TAP, borderRadius: 12, backgroundColor: C.group}),
        Note('校准时，声音会实时传给 OpenAI，费用记在你的账户上。应用不保存录音。'),
      ])
      : Note('有些手机用不了，会改听说话的节奏，要 2 到 5 分钟。'),
    Space(20),
    Head('@icons/wave-s.png', '麦克风'),
    Row({}, [
      p.mic.get() === 'glasses' ? On('眼镜', half) : Off('眼镜', () => app.chooseMic('glasses'), half),
      p.mic.get() === 'phone' ? On('手机', half) : Off('手机', () => app.chooseMic('phone'), half),
    ]).style(bar),
    Space(8),
    Column({}, [
      Item('@icons/play-w.png', '试听', () => { void app.testMic() }),
      ForEach(p.micResults, r => { Result(r.ok, r.text) }, r => r.text),
    ]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
    Space(20),
    Head('@icons/translate-s.png', '翻译'),
    Row({}, [
      p.provider.get() === 'anthropic' ? On(PROVIDERS.anthropic.label, third) : Off(PROVIDERS.anthropic.label, () => app.chooseProvider('anthropic'), third),
      p.provider.get() === 'openai' ? On(PROVIDERS.openai.label, third) : Off(PROVIDERS.openai.label, () => app.chooseProvider('openai'), third),
      p.provider.get() === 'deepseek' ? On(PROVIDERS.deepseek.label, third) : Off(PROVIDERS.deepseek.label, () => app.chooseProvider('deepseek'), third),
    ]).style(bar),
    Space(8),
    Row({align: 'center'}, [
      Stack({gravity: 'center'}, [Icon('@icons/key-s.png')]).style({width: TAP, height: TAP}),
      TextField({bind: p.apiKey, placeholder: '翻译密钥', obscureText: true, autoCorrect: false, capitalization: 'none'})
        .style({width: beside, height: TAP, padding: {top: 11, bottom: 11}, fontSize: 17, textColor: C.text, placeholderColor: C.dim, cursorColor: C.green, backgroundColor: NONE}),
    ]).style({width: inner, height: TAP, borderRadius: 12, backgroundColor: C.group}),
    Note('没有现成的译文时才用。翻译时，原文字幕会发给它。'),
    Space(20),
    Column({}, [
      Item('@icons/key-w.png', '测试密钥', () => { void app.saveKeys() }),
      ForEach(p.results, r => { Result(r.ok, r.text) }, r => r.text),
      Rule(),
      Link('@icons/tune-w.png', '高级', () => go('check')),
    ]).style({width: inner, backgroundColor: C.group, borderRadius: 12}),
    Note('密钥只存在这台手机里。片名和海报来自 IMDb，字幕来自 SubtitleCat，仅供个人观影参考。'),
  ])
}
function Result(ok: boolean, text: string): UI {
  return Row({}, [ok ? Icon('@icons/check-g.png') : Icon('@icons/warn-o.png'), Space(12), Words(text, 15, C.dim, label)]).style({width: inner, padding: {left: PAD, right: PAD, top: 0, bottom: 14}})
}

function Check(): UI {
  const p = app.phone
  return Column({}, [
    Head('@icons/translate-s.png', '翻译模型'),
    Row({align: 'center'}, [
      Space(PAD),
      TextField({bind: p.model, placeholder: '模型名称', autoCorrect: false, capitalization: 'none'})
        .style({width: label, height: TAP, padding: {top: 11, bottom: 11}, fontSize: 17, textColor: C.text, placeholderColor: C.dim, cursorColor: C.green, backgroundColor: NONE}),
    ]).style({width: inner, height: TAP, borderRadius: 12, backgroundColor: C.group}),
    Note('一般不用改。'),
    Space(20),
    Head('@icons/clock-s.png', '最近一次校准'),
    Column({}, [
      p.asrError.get() ? Column({}, [Words(p.asrError, 13, C.orange, row), Space(8)]) : Space(0),
      p.micError.get() ? Column({}, [Words(p.micError, 13, C.orange, row), Space(8)]) : Space(0),
      p.steps.get() ? Text({str: p.steps}).style({width: row, fontSize: 13, textColor: C.dim}) : Words('还没有记录', 13, C.dim, row),
    ]).style({width: inner, padding: PAD, backgroundColor: C.group, borderRadius: 12}),
    Note('反馈问题时截图这一页。里面只有时间和错误码，没有台词和密钥。'),
  ])
}
