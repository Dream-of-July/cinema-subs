import {
  Button, Column, Dimension, ForEach, phoneShell, Row, Scroll, scrollController, Space, Stack, State, state, Text, TextField, UIScene,
  type DesignTokenOverrides, type Size, type UI,
} from 'rapp'
import type {CinemaApp, PageName} from '../app/cinema.ts'
import {formatTime} from '../app/caption.ts'
import {PROVIDERS} from '../app/settings.ts'

/** 取自雷鸟手机端设计规范 */
const C = {
  bg: 0x000000, card: 0x141414, raised: 0x323232, text: 0xffffff, soft: 0xcccccc, dim: 0x8c8c8c,
  main: 0x02a97b, warn: 0xff9c19, danger: 0x2b0d12, dangerText: 0xff6b78, faint: 0x6b736d,
}
const PAD = 16, GAP = 12
let app: CinemaApp
export function bindPhone(model: CinemaApp): void { app = model }

const width = state(360), height = state(700), inner = state(328), half = state(158), third = state(101)
/** 卡片内的可用宽度，以及和按钮并排的输入框 */
const card = state(296), beside = state(228)
const more = state(false), asking = state(false)
/** 所有页共用一个滚动容器，换页要回到顶上 */
const scroll = scrollController()
const TITLES: Record<PageName, string> = {home: '影院字幕', play: '放映', display: '字幕样式', service: '翻译与识别', check: '诊断记录', find: '听到哪句，点哪句'}
const BACK: Record<PageName, PageName> = {home: 'home', play: 'home', display: 'home', service: 'home', check: 'service', find: 'play'}

function go(page: PageName): void { app.phone.page.set(page) }

export class PhoneScene extends UIScene {
  protected override designToken(): DesignTokenOverrides {
    return {colors: {primaryColor: C.main, textColor: C.text}}
  }

  protected override onCreate(): void {
    const p = app.phone
    const title = () => {
      const page = p.page.get()
      // 影院模式下标题栏也要暗下来
      void phoneShell.setPage(p.dark.get() ? ' ' : TITLES[page], !p.dark.get() && page !== 'home')
    }
    title()
    const offPage = p.page.subscribe(page => { if (page === 'home') more.set(false); asking.set(false); title(); scroll.scrollTo(0) })
    const offDark = p.dark.subscribe(dark => { title(); if (dark) showHint(HINT_FIRST) })
    const offBack = phoneShell.onBack(() => {
      if (p.dark.get()) { p.dark.set(false); return }
      if (p.darkAsk.get() || asking.get()) { p.darkAsk.set(false); asking.set(false); return }
      const from = p.page.get()
      if (from === 'play') app.leave()
      // 放映中去改样式或填密钥，返回时还回到放映
      go((from === 'display' || from === 'service') && p.mode.get() !== 'none' ? 'play' : BACK[from])
    })
    this.container.registerSceneCleanup(() => { offPage(); offDark(); offBack() })
  }

  protected override onResize(size: Size): void {
    super.onResize(size)
    const w = size.width - PAD * 2
    width.set(size.width); height.set(size.height); inner.set(w); card.set(w - PAD * 2); beside.set(w - 88 - GAP)
    half.set(Math.floor((w - GAP) / 2)); third.set(Math.floor((w - GAP * 2) / 3))
  }

  protected override buildContent(): UI {
    const p = app.phone
    return Stack({gravity: 'topStart'}, [
      Scroll({axis: 'vertical', controller: scroll}, [
        Column({}, [
          p.page.get() === 'home' ? Home() : Space(0),
          p.page.get() === 'play' ? Play() : Space(0),
          p.page.get() === 'display' ? Display() : Space(0),
          p.page.get() === 'service' ? Service() : Space(0),
          p.page.get() === 'check' ? Check() : Space(0),
          p.page.get() === 'find' ? Find() : Space(0),
          Space(40),
          p.busy.get() || p.error.get() || p.translating.get() ? Space(150) : Space(0),
        ]).style({width, padding: PAD}),
      ]).style({width: Dimension.percent(1), height: Dimension.percent(1)}),
      p.busy.get() || p.error.get() || p.translating.get() ? Notice() : Space(0),
      p.darkAsk.get()
        ? Dialog('进入影院模式', '手机会变全黑，但不能锁屏，锁屏后就听不到影片的声音了。请先到系统设置的「显示与亮度」，把「自动锁定」改成「永不」，看完再改回来。', '已设好，进入', () => app.confirmDark(), () => p.darkAsk.set(false))
        : Space(0),
      asking.get()
        ? Dialog('删除这部影片的字幕？', '字幕和已经译好的中文都会删掉，不能恢复。', '删除', () => { asking.set(false); void app.remove() }, () => asking.set(false), true)
        : Space(0),
      p.dark.get() ? DarkCover() : Space(0),
    ]).style({width: Dimension.percent(1), height: Dimension.percent(1), backgroundColor: C.bg})
  }
}

// ---------- 小零件 ----------

type Str = string | State<string>
const side = {left: PAD, right: PAD, top: 0, bottom: 0}

function Line(str: Str, size = 16, color = C.text, w: State<number> = inner): UI {
  return Text({str}).style({width: w, fontSize: size, textColor: color})
}
function Head(str: Str): UI { return Line(str, 18) }
function Hint(str: Str, w: State<number> = inner): UI { return Line(str, 14, C.dim, w) }
/** 每页只有一个 */
function Main(label: string, action: () => void): UI {
  return Button({label}).design({kind: 'primary'}).style({width: inner, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: C.main, textColor: C.text}).onClick(action)
}
function Side(label: string, action: () => void, w: State<number> = inner): UI {
  return Button({label}).design({kind: 'secondary'}).style({width: w, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: C.raised, textColor: C.text}).onClick(action)
}
/** 几选一。选中的反白，和主按钮的绿色分开 */
function On(label: string, w: State<number>): UI {
  return Button({label}).design({kind: 'secondary'}).style({width: w, height: 44, fontSize: 16, borderRadius: 22, backgroundColor: C.text, textColor: C.bg})
}
function Off(label: string, action: () => void, w: State<number>): UI {
  return Button({label}).design({kind: 'secondary'}).style({width: w, height: 44, fontSize: 16, borderRadius: 22, backgroundColor: C.card, textColor: C.soft}).onClick(action)
}
function Field(bind: State<string>, placeholder: string, secret = false, w: State<number> = inner): UI {
  return TextField({bind, placeholder, obscureText: secret, autoCorrect: false, capitalization: 'none'}).design({}).style({width: w, height: 48, fontSize: 16})
}
function RowCard(title: string, note: string, action: () => void): UI {
  return Column({justify: 'center'}, [
    Text({str: title, maxLines: 1}).style({width: inner, fontSize: 16, textColor: C.text, padding: side}),
    Space(4),
    Text({str: note, maxLines: 1}).style({width: inner, fontSize: 14, textColor: C.dim, padding: side}),
  ]).style({width: inner, height: 72, backgroundColor: C.card, borderRadius: 16, focusable: true}).onClick(action)
}

/** 固定在底部，滚到哪里都看得见，也不会把内容往下推 */
function Notice(): UI {
  const p = app.phone
  return Column({}, [
    p.translating.get()
      ? Column({}, [Line(p.translating, 14, C.soft, card), Space(4), Hint('可以先做别的，请保持亮屏', card), Space(GAP), Small('停止翻译', () => app.stopTranslate())])
      : Space(0),
    p.translating.get() && (p.busy.get() || p.error.get()) ? Space(PAD) : Space(0),
    p.busy.get() ? Line(p.busy, 16, C.text, card) : Space(0),
    p.error.get() && !p.busy.get()
      ? Column({}, [
        Line(p.error, 16, C.warn, card), Space(GAP),
        Row({}, [
          p.errorKey.get() ? Small('去填密钥', () => { app.dismissError(); go('service') }) : Space(0),
          p.errorKey.get() ? Space(GAP) : Space(0),
          Small('知道了', () => app.dismissError()),
        ]),
      ])
      : Space(0),
  ]).style({width: inner, padding: PAD, backgroundColor: 0x1c1c1c, borderRadius: 16, translateX: 0, translateY: -20, layoutGravity: 'bottomCenter'})
}
function Small(label: string, action: () => void): UI {
  return Button({label}).design({kind: 'secondary'}).style({width: 112, height: 40, fontSize: 14, borderRadius: 20, backgroundColor: C.raised, textColor: C.text}).onClick(action)
}

function Dialog(title: string, body: string, yes: string, act: () => void, close: () => void, danger = false): UI {
  return Stack({gravity: 'center'}, [
    Column({}, []).style({width, height, backgroundColor: C.bg, opacity: 0.7}).onClick(close),
    Column({}, [
      Line(title, 18, C.text, card),
      Space(8),
      Line(body, 14, C.soft, card),
      Space(24),
      Button({label: yes}).design({kind: danger ? 'danger' : 'primary'})
        .style({width: card, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: danger ? C.danger : C.main, textColor: danger ? C.dangerText : C.text}).onClick(act),
      Space(GAP),
      Side('取消', close, card),
    ]).style({width: inner, padding: PAD, backgroundColor: 0x1c1c1c, borderRadius: 16}),
  ]).style({width, height})
}

// ---------- 选片 ----------

function Home(): UI {
  const p = app.phone
  return Column({}, [
    Row({}, [
      Field(p.query, '英文片名，如 Inception 2010', false, beside),
      Space(GAP),
      Button({label: '搜索'}).design({kind: 'primary'}).style({width: 88, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: C.main, textColor: C.text}).onClick(() => { void app.search() }),
    ]),
    Space(8),
    Hint('自动比对几份字幕，挑时间最准的一份。字幕来自第三方网站 SubtitleCat，仅供个人观影时参考。'),
    p.resume.get() ? Column({}, [Space(24), Head('继续放映'), Space(GAP), ResumeCard()]) : Space(0),
    Space(24),
    Head('我的影片'),
    Space(GAP),
    ForEach(p.entries, e => {
      Column({}, [
        RowCard(e.year ? `${e.title}（${e.year}）` : e.title, `${formatTime(e.durationMs)}　${e.partial ? '翻译未完成' : e.zhMachine ? '机翻中文' : e.hasZh ? '中文' : '只有英文，待翻译'}${e.hasEn ? '' : '　不能自动对轨'}`, () => { void app.open(e) }),
        Space(8),
      ])
    }, e => `${e.id}:${e.title}:${e.durationMs}:${e.hasZh}:${e.hasEn}:${e.zhMachine === true}:${e.partial === true}`),
    p.entries.get().length === 0 ? Column({}, [Hint('还没有影片。先搜片名，或者导入自己的字幕文件。'), Space(GAP)]) : Space(0),
    Space(4),
    Side('导入字幕文件', () => { void app.importFile() }),
    Space(8),
    Hint('SRT 或 VTT，每个不超过 128 KB。中文和英文可以一次选两个，有英文才能自动对轨。'),
    Space(24),
    Head('设置'),
    Space(GAP),
    RowCard('翻译与识别', '填好密钥，自动对轨只要几秒', () => go('service')),
    Space(8),
    RowCard('字幕样式', '字号、高度、行数、英文原句', () => go('display')),
  ])
}

function ResumeCard(): UI {
  return Column({justify: 'center'}, [
    Text({str: app.phone.resume, maxLines: 1}).style({width: inner, fontSize: 16, textColor: C.text, padding: side}),
    Space(4),
    Text({str: '点一下接着走，会用麦克风核对位置', maxLines: 1}).style({width: inner, fontSize: 14, textColor: C.dim, padding: side}),
  ]).style({width: inner, height: 72, backgroundColor: C.card, borderRadius: 16, focusable: true}).onClick(() => { void app.resume() })
}

// ---------- 放映 ----------

function Play(): UI {
  const p = app.phone
  return Column({}, [
    Column({}, [
      Text({str: p.title, maxLines: 2}).style({width: card, fontSize: 18, textColor: C.text}),
      Space(4),
      Line(p.sync, 14, C.soft, card),
      Space(GAP),
      Text({str: p.position}).style({width: card, fontSize: 44, textColor: C.text}),
      Hint(p.total, card),
      p.playing.get() ? Column({}, [
        Space(GAP),
        Text({str: p.nowZh, maxLines: 2}).style({width: card, height: 50, fontSize: 18, textColor: C.text}),
        Text({str: p.nextZh, maxLines: 1}).style({width: card, height: 22, fontSize: 14, textColor: C.dim}),
      ]) : Space(0),
    ]).style({width: inner, padding: PAD, backgroundColor: C.card, borderRadius: 16}),
    p.glassesOff.get() ? Column({}, [Space(GAP), Hint('眼镜没连上，连好后字幕会自动出现。')]) : Space(0),
    p.earDown.get() ? EarHelp() : Space(0),
    Space(24),
    p.playing.get() ? Playing() : Waiting(),
    p.playing.get() || p.begun.get() ? Nudge() : Space(0),
    Space(24),
    more.get() ? More() : Side('更多', () => more.set(true)),
  ])
}

function Nudge(): UI {
  return Column({}, [
    Space(24),
    Head('字幕和声音对不上'),
    Space(GAP),
    Row({}, [Side('提前 0.2 秒', () => app.nudge(200), half), Space(GAP), Side('推后 0.2 秒', () => app.nudge(-200), half)]),
    app.phone.trim.get() ? Trimmed() : Space(0),
    Space(GAP),
    Row({}, [Side('提前 10 秒', () => app.nudge(10_000), half), Space(GAP), Side('推后 10 秒', () => app.nudge(-10_000), half)]),
  ])
}

function Trimmed(): UI {
  return Column({}, [
    Space(8),
    Row({align: 'center'}, [
      Column({}, [Line(app.phone.trim, 14, C.soft, beside), Hint('之后的影片也会这样', beside)]),
      Space(GAP),
      Button({label: '归零'}).design({kind: 'secondary'}).style({width: 88, height: 40, fontSize: 14, borderRadius: 20, backgroundColor: C.card, textColor: C.text}).onClick(() => app.resetTrim()),
    ]),
  ])
}

function EarHelp(): UI {
  return Column({}, [
    Space(GAP),
    Hint('没能识别台词，正在靠声音的节奏找位置，要 2 到 5 分钟。想马上对上，点「听到哪句，点哪句」。'),
    app.phone.engine.get() === 'host' ? Column({}, [Space(GAP), Side('换用 OpenAI 识别', () => go('service'))]) : Space(0),
  ])
}

/** 还没开始走：先把中文准备好，再对位置 */
function Waiting(): UI {
  const p = app.phone
  return Column({}, [
    p.needsZh.get() && !p.translating.get() ? Prepare('这份字幕没有中文。翻译要几分钟，费用记在你自己的翻译账户上，请在进场前完成。', '翻译成中文') : Space(0),
    p.partial.get() && !p.translating.get() ? Prepare('上次没有译完，已经译好的部分不会重译。', '接着翻译') : Space(0),
    p.machine.get() && !p.translating.get() ? Prepare('现在的中文是网站逐行机翻的。重译会先通读全片，要几分钟，费用记在你自己的翻译账户上，请在进场前完成。', '重新翻译') : Space(0),
    !p.hasEn.get() ? Jump() : Space(0),
    p.hasEn.get() ? (p.listening.get() ? Hunting() : Main('自动对轨', () => app.syncByEar())) : Space(0),
    p.hasEn.get() ? Column({}, [Space(GAP), Side('听到哪句，点哪句', () => app.openFind())]) : Space(0),
    Space(GAP),
    p.begun.get() ? Side('继续放映', () => app.toggle()) : Side('影片刚开始，从头放', () => app.toggle()),
  ])
}

/** 正片前常有二十分钟广告，等的时候手机也要能暗下来 */
function Hunting(): UI {
  return Column({}, [Main('进入影院模式', () => app.enterDark()), Space(GAP), Side('停止对轨', () => app.stopSync())])
}

function Prepare(note: string, label: string): UI {
  return Column({}, [
    Column({}, [Line(note, 14, C.soft, card), Space(GAP), Side(label, () => { void app.translateTrack() }, card)])
      .style({width: inner, padding: PAD, backgroundColor: C.card, borderRadius: 16}),
    Space(24),
  ])
}

function Playing(): UI {
  const p = app.phone
  return Column({}, [
    Main('进入影院模式', () => app.enterDark()),
    Space(GAP),
    p.hasEn.get()
      ? Row({}, [
        p.listening.get() ? Side('停止对轨', () => app.stopSync(), half) : Side('自动对轨', () => app.syncByEar(), half),
        Space(GAP),
        Side('暂停字幕', () => app.toggle(), half),
      ])
      : Side('暂停字幕', () => app.toggle()),
    p.hasEn.get() ? Column({}, [Space(GAP), Side('听到哪句，点哪句', () => app.openFind())]) : Space(0),
  ])
}

function Jump(): UI {
  return Column({}, [
    Head('跳到影片时间'),
    Space(GAP),
    Row({}, [Field(app.phone.jump, '例如 1:23:45', false, beside), Space(GAP), Button({label: '跳转'}).design({kind: 'secondary'})
      .style({width: 88, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: C.raised, textColor: C.text}).onClick(() => app.jump())]),
    Space(24),
  ])
}

function More(): UI {
  const p = app.phone
  return Column({}, [
    p.hasEn.get() || p.playing.get() ? Jump() : Space(0),
    p.playing.get() && (p.needsZh.get() || p.partial.get() || p.machine.get()) && !p.translating.get()
      ? Column({}, [Side(p.partial.get() ? '接着翻译' : '翻译成自然的中文', () => { void app.translateTrack() }), Space(GAP)])
      : Space(0),
    Side('字幕样式', () => go('display')),
    p.source.get() ? Column({}, [Space(24), Head('字幕来源'), Space(8), Hint(p.source)]) : Space(0),
    p.matches.get().length ? Column({}, [
      Space(24),
      Head('换一份字幕'),
      Space(8),
      Hint('台词明显和影片不一样时再换，位置会接着走。'),
      Space(GAP),
      ForEach(p.matches, m => {
        Column({}, [
          Column({justify: 'center'}, [
            Text({str: m.name, maxLines: 1}).style({width: inner, fontSize: 14, textColor: C.text, padding: side}),
          ]).style({width: inner, height: 48, backgroundColor: C.card, borderRadius: 16, focusable: true}).onClick(() => { void app.swap(m) }),
          Space(8),
        ])
      }, m => m.page),
    ]) : Space(0),
    p.removable.get() ? Column({}, [
      Space(24),
      Button({label: '从我的影片删除'}).design({kind: 'danger'}).style({width: inner, height: 48, fontSize: 16, borderRadius: 24, backgroundColor: C.danger, textColor: C.dangerText}).onClick(() => asking.set(true)),
    ]) : Space(0),
  ])
}

function Find(): UI {
  const p = app.phone
  return Column({}, [
    Field(p.find, '或输入听到的两三个英文词'),
    Space(GAP),
    Line(p.findNote, 14, C.soft),
    Space(GAP),
    ForEach(p.choices, l => {
      Column({}, [
        Column({justify: 'center'}, [
          Text({str: l.en, maxLines: 2}).style({width: inner, fontSize: 16, textColor: C.text, padding: side}),
          Space(4),
          Text({str: `${formatTime(l.start)}　${l.zh}`, maxLines: 1}).style({width: inner, fontSize: 14, textColor: C.dim, padding: side}),
        ]).style({width: inner, height: 86, backgroundColor: C.card, borderRadius: 16, focusable: true}).onClick(() => app.pickLine(l)),
        Space(8),
      ])
    }, l => `${l.index}`),
    Space(4),
    p.choices.get().length
      ? Row({}, [Side('前面几句', () => app.moreLines(false), half), Space(GAP), Side('后面几句', () => app.moreLines(true), half)])
      : Side('回到现在的位置', () => { p.find.set(''); app.linesHere() }),
  ])
}

let lastTap = 0
let hintTimer: ReturnType<typeof setTimeout> | undefined
const hintShown = state(true)
const HINT_FIRST = '连点两下退出影院模式'
const hint = state(HINT_FIRST)
function showHint(text: string): void {
  hint.set(text)
  hintShown.set(true)
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => hintShown.set(false), 4000)
}
function DarkCover(): UI {
  return Stack({gravity: 'center'}, [
    hintShown.get() ? Text({str: hint, align: 'center'}).style({fontSize: 16, textColor: C.faint}) : Space(0),
  ]).style({width, height, backgroundColor: 0x000000})
    .onClick(() => {
      const t = Date.now()
      if (t - lastTap < 600) app.phone.dark.set(false)
      else showHint('再快一点连点两下，退出影院模式')
      lastTap = t
    })
    .onDispose(() => clearTimeout(hintTimer))
}

// ---------- 样式 ----------

function Display(): UI {
  const p = app.phone
  return Column({}, [
    Hint('改动会马上显示在眼镜上，看 5 秒后自动消失。'),
    Space(24),
    Head('字号'),
    Space(GAP),
    Row({}, [Side('小一点', () => app.resize(-2), half), Space(GAP), Side('大一点', () => app.resize(2), half)]),
    Space(24),
    Head('高度'),
    Space(GAP),
    Row({}, [Side('往上移', () => app.raise(10), half), Space(GAP), Side('往下移', () => app.raise(-10), half)]),
    Space(24),
    Head('最多几行'),
    Space(GAP),
    Row({}, [
      p.lines.get() === 1 ? On('1 行', third) : Off('1 行', () => app.preview({lines: 1}), third), Space(GAP),
      p.lines.get() === 2 ? On('2 行', third) : Off('2 行', () => app.preview({lines: 2}), third), Space(GAP),
      p.lines.get() === 3 ? On('3 行', third) : Off('3 行', () => app.preview({lines: 3}), third),
    ]),
    Space(24),
    Head('英文原句'),
    Space(GAP),
    Row({}, [
      !p.showEnglish.get() ? On('不显示', half) : Off('不显示', () => app.preview({showEnglish: false}), half), Space(GAP),
      p.showEnglish.get() ? On('显示在下方', half) : Off('显示在下方', () => app.preview({showEnglish: true}), half),
    ]),
    Space(24),
    Head('远近'),
    Space(8),
    Hint('由眼镜统一控制。到 RayNeo AI 的「眼镜」页，点上方预览里的「调整」。'),
  ])
}

// ---------- 服务 ----------

function Service(): UI {
  const p = app.phone
  return Column({}, [
    Head('自动对轨怎么听台词'),
    Space(GAP),
    Row({}, [
      p.engine.get() === 'cloud' ? On('OpenAI', half) : Off('OpenAI', () => app.chooseEngine('cloud'), half), Space(GAP),
      p.engine.get() === 'host' ? On('雷鸟自带', half) : Off('雷鸟自带', () => app.chooseEngine('host'), half),
    ]),
    Space(GAP),
    p.engine.get() === 'cloud'
      ? Column({}, [
        Field(p.speechKey, '你的 OpenAI 密钥', true), Space(8),
        Hint('对轨时，麦克风听到的声音会实时传给 OpenAI 识别，费用记在你的 OpenAI 账户上。对上后每隔几分钟会再听一小段核对。其余时间只在手机上比对，应用不保存录音。'),
      ])
      : Hint('不用密钥，但有些手机上用不了。用不了时会改成靠声音的节奏找位置，要 2 到 5 分钟。'),
    Space(24),
    Head('用哪个麦克风'),
    Space(GAP),
    Row({}, [
      p.mic.get() === 'glasses' ? On('眼镜', half) : Off('眼镜', () => app.chooseMic('glasses'), half), Space(GAP),
      p.mic.get() === 'phone' ? On('手机', half) : Off('手机', () => app.chooseMic('phone'), half),
    ]),
    Space(8),
    Hint('选中的用不了时会自动换另一个。'),
    Space(GAP),
    Side('试听一下', () => { void app.testMic() }),
    ForEach(p.micResults, r => { Column({}, [Space(8), Line(r.text, 14, r.ok ? C.main : C.warn)]) }, r => r.text),
    Space(24),
    Head('翻译'),
    Space(GAP),
    Row({}, [
      p.provider.get() === 'anthropic' ? On(PROVIDERS.anthropic.label, third) : Off(PROVIDERS.anthropic.label, () => app.chooseProvider('anthropic'), third), Space(GAP),
      p.provider.get() === 'openai' ? On(PROVIDERS.openai.label, third) : Off(PROVIDERS.openai.label, () => app.chooseProvider('openai'), third), Space(GAP),
      p.provider.get() === 'deepseek' ? On(PROVIDERS.deepseek.label, third) : Off(PROVIDERS.deepseek.label, () => app.chooseProvider('deepseek'), third),
    ]),
    Space(GAP),
    Field(p.apiKey, '你的翻译密钥', true),
    Space(8),
    Field(p.model, '模型名称'),
    Space(8),
    Hint('只在没有中文或中文太差时才用得到。翻译时，英文字幕会发给选中的服务。'),
    Space(24),
    Main('保存并测试', () => { void app.saveKeys() }),
    ForEach(p.results, r => { Column({}, [Space(8), Line(r.text, 14, r.ok ? C.main : C.warn)]) }, r => r.text),
    Space(8),
    Hint('密钥只存在这台手机的应用数据里。'),
    Space(24),
    Side('诊断记录', () => go('check')),
  ])
}

function Check(): UI {
  const p = app.phone
  return Column({}, [
    Hint('反馈问题时可以截图这一页。里面只有时间和错误码，没有台词和密钥。'),
    p.asrError.get() ? Column({}, [Space(24), Head('最近一次识别报错'), Space(8), Hint(p.asrError)]) : Space(0),
    p.micError.get() ? Column({}, [Space(24), Head('最近一次录音报错'), Space(8), Hint(p.micError)]) : Space(0),
    Space(24),
    Head('最近一次对轨'),
    Space(8),
    p.steps.get() ? Hint(p.steps) : Hint('还没有记录'),
  ])
}
