// 电脑上的 SDK 替身，只用于预览界面和模拟放映，不进安装包，也不代表真机表现。
type Sub<T> = (v: T) => void
const G = globalThis as any
export class State<T> {
  subs = new Set<Sub<T>>()
  v: T
  constructor(v: T) { this.v = v }
  get(): T { return this.v }
  set(v: T): void { if (v === this.v) return; this.v = v; for (const s of [...this.subs]) s(v); G.__dirty?.() }
  subscribe(s: Sub<T>) { this.subs.add(s); return () => { this.subs.delete(s) } }
}
export const state = <T>(v: T) => new State(v) as any
const val = (x: any) => x instanceof State ? x.get() : x

export const performance = {now: () => G.__now()}
export const appContext = {isSceneVisible: () => true, runScene: async (Scene: any, opts: any) => { const s = new Scene(); G.__scene?.(s, opts.on) }, onSceneVisibilityChanged: (f: any) => { G.__visible = f; return () => {} }}
export const Toast = {show: (text: string) => { G.__toast?.(text) }, clear() {}}
export const phoneShell = {setPage: async (title: string, back: boolean) => { G.__title?.(title, back) }, onBack: (f: () => void) => { G.__back = f; return () => {} }}

const store = new Map<string, string>()
G.__store = store
export const storage = {
  get: async (k: string) => store.has(k) ? JSON.parse(store.get(k)!) : null,
  set: async (k: string, v: unknown) => { store.set(k, JSON.stringify(v)) },
  remove: async (k: string) => { store.delete(k) },
}
const disk = new Map<string, Uint8Array>()
export const resources = {resolvePath: async (id: string) => '/app/res/' + id.slice(1)}
export const files = {
  createReadStream: async function* (path: string) {
    const all: Uint8Array = disk.get(path) ?? await G.__read(path)
    for (let i = 0; i < all.length; i += 65536) yield all.slice(i, i + 65536)
  },
  importFiles: async () => G.__pick?.() ?? [],
  promises: {
    mkdir: async () => {}, rm: async (p: string) => { disk.delete(p) },
    writeFile: async (p: string, b: Uint8Array) => { disk.set(p, b) },
    appendFile: async (p: string, b: Uint8Array) => { const a = disk.get(p)!, n = new Uint8Array(a.length + b.length); n.set(a); n.set(b, a.length); disk.set(p, n) },
    rename: async (a: string, b: string) => { disk.set(b, disk.get(a)!); disk.delete(a) },
  },
}
export const imageLoader = {load: (source: string) => ({result: G.__image ? G.__image(source) : Promise.reject(new Error('sim')), dispose() {}})}
export const compress = {decode: async (data: Uint8Array) => G.__inflate(data)}
export const http = {downloadFile: () => ({done: Promise.reject(new Error('sim'))})}
export const fetch = async (url: string, init: any) => G.__fetch(url, init)

/** 模拟系统识别：录一段，finish 后过一会才给整段文字，没有逐句结果。文字由 G.__words(录音起, 录音止) 提供 */
const on = {result: new Set<any>(), state: new Set<any>(), error: new Set<any>()}
const heardFrame = new Set<any>(), lostMic = new Set<any>()
G.__micLost = () => { streaming = false; emit(lostMic, {stopped: true}) }
let current: string | null = null, began = 0, n = 0, streaming = false, offset = 0
const sub = (s: Set<any>) => (f: any) => { s.add(f); return () => { s.delete(f) } }
const emit = (s: Set<any>, v: any) => { for (const f of [...s]) f(v) }
G.__listening = () => current !== null || streaming
G.__pcm = (bytes: Uint8Array) => { {
  const at = offset; offset += bytes.length / 2
  // 丢包：编号照走，数据不到
  if (G.__loss && Math.random() < G.__loss) return
  if (streaming && G.__mic !== 'dead') emit(heardFrame, {bytes: G.__used === G.__deadMic ? new Uint8Array(bytes.length) : bytes, sampleRate: 16000, channels: 1, sampleOffset: at})
} }
export const speechRecognition = {
  capabilities: async () => ({available: G.__asr !== 'none', streaming: !!G.__stream, maxDurationMs: 20000, defaultSource: 'phone', sources: ['phone', 'glasses']}),
  start: async (options?: unknown) => {
    G.__asr_options = options
    if (G.__asr === 'broken') throw new Error('host refused')
    if (G.__asr === 'hang') await new Promise(() => {})
    if (current || streaming) { G.__conflicts = (G.__conflicts ?? 0) + 1; throw {code: 'BUSY'} }
    current = 's' + ++n; began = G.__now()
    // STREAM=毫秒：边听边出字，落后这么久；每 6 秒算一句
    if (G.__stream) {
      const id = current, from = began
      const timer = setInterval(() => {
        if (current !== id) { clearInterval(timer); return }
        const upTo = G.__now() - G.__stream, k = Math.floor((upTo - from) / 6000)
        for (const [seg, isFinal] of [[k - 1, true], [k, false]] as const) {
          const text = seg < 0 ? '' : G.__words?.(from + seg * 6000 - 300, isFinal ? from + (seg + 1) * 6000 : upTo) ?? ''
          if (text) on.result.forEach((f: any) => f({sessionId: id, source: 'glasses', segmentId: 'k' + seg, revision: G.__now(), text, isFinal,
            // 和云端识别一样，整句带上录音起止
            ...(isFinal ? {clip: {start: from + seg * 6000 - 300, end: from + (seg + 1) * 6000}} : {})}))
        }
      }, 200)
    }
    return {sessionId: current, source: 'phone', state: 'recording'}
  },
  finish: async (id: string) => {
    const end = G.__now()
    await new Promise(r => setTimeout(r, G.__latency ?? 1500))
    if (current !== id) throw {code: 'ASR_CANCELLED'}
    current = null
    const text = G.__words?.(began, end) ?? ''
    if (!text) throw {code: 'ASR_NO_SPEECH'}
    return {sessionId: id, source: 'phone', state: 'completed', text}
  },
  cancel: async (id: string) => { if (current === id) current = null; return {sessionId: id, state: 'cancelled'} },
  onResult: sub(on.result), onState: sub(on.state), onError: sub(on.error),
}
export const audioCapture = {
  capabilities: async () => ({available: true, sources: [{label: '手机麦克风'}]}),
  sources: async () => G.__mics ?? [{kind: 'phone', channelId: 'phone', label: '手机麦克风'}],
  status: async () => ({streaming, deliveryFailed: false, terminal: null}),
  startStream: async (o: any) => {
    G.__used = o.sources[0].channelId
    G.__mics_used?.push(G.__used)
    await new Promise(r => setTimeout(r, 300))
    if (G.__mic === 'denied') throw {code: 'PERMISSION_DENIED', message: 'denied'}
    if (G.__mic === 'busy' && (G.__busy = (G.__busy ?? 0) + 1) < 3) throw {code: 'BUSY'}
    if (current || streaming) { G.__conflicts = (G.__conflicts ?? 0) + 1; throw {code: 'BUSY'} } streaming = true },
  stopStream: async () => { streaming = false },
  onBinaryData: sub(heardFrame), onSourceChanged: sub(lostMic), onError: sub(new Set()),
}

// ---------- 只求近似的界面 ----------
export class KeyEvent { code: number; key?: string; constructor(code: number, key?: string) { this.code = code; this.key = key } }
export const Dimension = {percent: (p: number) => `${p * 100}%`}
export const Color = {argb: (n: number) => ({argb: n})}
export const textFieldController = () => ({focus: async () => {}, blur: async () => { (document.activeElement as any)?.blur?.() }})
export class UIScene {
  container = {registerSceneCleanup() {}}
  setFocusWrapEnabled() {} onCreate() {} onResize(_: any) {} buildContent(): any {} onInputEvent(_: any) {} designToken(): any { return {} }
}
let made: Node_[] = []
const css = (c: any) => typeof c === 'object' ? '#' + (c.argb & 0xffffff).toString(16).padStart(6, '0') + (c.argb >>> 24).toString(16).padStart(2, '0') : '#' + c.toString(16).padStart(6, '0')
const place: Record<string, string> = {top: 'start', bottom: 'end', center: 'center'}
/** topStart 这类写法换成网格的两个方向 */
const spot = (g: string) => { const [, y, x] = /^(top|center|bottom)(Start|Center|End)?$/.exec(g)!; return `${place[y!]} ${(x ?? 'Center').toLowerCase()}` }
const px = (v: any) => typeof v === 'number' ? v + 'px' : v
export class Node_ {
  s: any = {}; d: any = {}; h: Record<string, any> = {}
  kind: string; p: any; kids: Node_[]
  constructor(kind: string, p: any = {}, kids: Node_[] = []) { this.kind = kind; this.p = p; this.kids = kids; made = made.filter(m => !kids.includes(m)); made.push(this) }
  style(s: any) { Object.assign(this.s, s); return this }
  design(d: any) { this.d = d; return this }
  onClick(f: any) { this.h.click = f; return this }
  onEvent(e: string, f: any) { this.h[e] = f; return this }
  onDispose() { return this }
  animate(a: any) { for (const k in a) this.s[k] = a[k] instanceof State ? a[k] : typeof a[k] === 'object' ? a[k].to : a[k]; return this }
  dom(doc: any): any {
    const {kind, p, d, h} = this
    const e = doc.createElement(kind === 'Button' ? 'button' : kind === 'TextField' || kind === 'Slider' ? 'input' : kind === 'Image' ? 'img' : kind === 'Custom' ? 'canvas' : 'div')
    const c = e.style, s: any = {}
    for (const k in this.s) s[k] = val(this.s[k])
    c.boxSizing = 'border-box'; c.flexShrink = '0'
    if (kind === 'Column' || kind === 'Row' || kind === 'ForEach') { c.display = 'flex'; c.flexDirection = kind === 'Row' ? 'row' : 'column'; if (p.justify) c.justifyContent = p.justify === 'between' ? 'space-between' : p.justify; if (p.align) c.alignItems = p.align }
    if (kind === 'Stack') { c.position = 'relative'; c.display = 'grid'; c.placeItems = spot(p.gravity ?? 'center'); c.overflow = 'hidden' }
    if (kind === 'Image') e.src = val(p.res).replace('@', '/res/')
    if (kind === 'Progress') { const f = doc.createElement('div'); f.style.cssText = `height:100%;width:${100 * (val(p.value) - p.min) / (p.max - p.min)}%;background:${css(val(this.s.fillColor))}`; c.background = css(val(this.s.trackColor)); c.overflow = 'hidden'; e.append(f) }
    if (kind === 'Custom') {
      const w = s.width, high = s.height, g = e.getContext('2d'); e.width = w * 2; e.height = high * 2; g.scale(2, 2)
      p.draw({rect: {x: 0, y: 0, width: w, height: high}, canvas: {drawRect: (paint: any, x: number, y: number, a: number, b: number, r = 0) => { g.fillStyle = css(paint.color); g.beginPath(); g.roundRect(x, y, a, b, r); g.fill() }}})
    }
    if (kind === 'Scroll') { c.overflowY = 'auto'; e.dataset && (e.dataset.scroll = '1') }
    if (kind === 'Space') { c.width = c.height = px(val(p.n)); c.flexShrink = '0' }
    if (kind === 'Button') { e.textContent = val(p.label); c.border = 'none'; const pri = d.kind === 'primary'; c.background = pri ? '#02a97b' : '#323232'; c.color = '#fff' }
    if (kind === 'Text') {
      c.whiteSpace = 'pre-wrap'; c.overflow = 'hidden'; c.textAlign = p.align ?? 'start'; c.display = 'flex'; c.flexDirection = 'column'; c.lineHeight = '1.35'
      const g = p.gravity ?? ''; c.justifyContent = g.startsWith('bottom') ? 'flex-end' : g === 'center' ? 'center' : 'flex-start'
      const t = doc.createElement('span'); t.textContent = val(p.str); e.append(t)
      if (val(p.maxLines) === 1) { t.style.whiteSpace = 'nowrap'; t.style.overflow = 'hidden'; t.style.textOverflow = 'ellipsis' }
    }
    if (kind === 'TextField') { e.value = p.bind.get(); e.placeholder = p.placeholder; if (p.obscureText) e.type = 'password'; e.oninput = () => { p.bind.v = e.value }; c.border = 'none'; c.outline = 'none'; c.padding = '0'; if (h.submit) e.onkeydown = (k: any) => { if (k.key === 'Enter') h.submit() } }
    if (kind === 'Slider') { e.type = 'range'; e.min = p.min; e.max = p.max; e.step = p.step; e.value = p.bind.get(); c.margin = '0'; e.className = 'slider'; const fill = css(val(this.s.fillColor)), track = css(val(this.s.trackColor)), at = 100 * (p.bind.get() - p.min) / (p.max - p.min); c.setProperty('--track', `linear-gradient(to right, ${fill} ${at}%, ${track} ${at}%)`); e.oninput = () => { p.bind.set(Number(e.value)); h.valueChange?.() }; e.onchange = () => h.valueCommit?.() }
    for (const k of ['width', 'height', 'fontSize', 'borderRadius', 'opacity']) if (s[k] !== undefined) c[k] = k === 'opacity' ? s[k] : px(s[k])
    if (s.textColor !== undefined) c.color = css(s.textColor)
    if (s.backgroundColor !== undefined) c.background = css(s.backgroundColor.normal ?? s.backgroundColor)
    if (typeof s.borderRadius === 'object') c.borderRadius = `${px(s.borderRadius.topLeft ?? 0)} ${px(s.borderRadius.topRight ?? 0)} ${px(s.borderRadius.bottomRight ?? 0)} ${px(s.borderRadius.bottomLeft ?? 0)}`
    if (s.padding !== undefined) c.padding = typeof s.padding === 'number' ? px(s.padding) : `${s.padding.top}px ${s.padding.right}px ${s.padding.bottom}px ${s.padding.left}px`
    if (s.translateX || s.translateY || s.scaleX) c.transform = `translate(${s.translateX ?? 0}px, ${s.translateY ?? 0}px) scale(${s.scaleX ?? 1}, ${s.scaleY ?? 1})`
    if (h.click) e.onclick = h.click
    for (const k of this.kids) { const x = k.dom(doc); if (kind === 'Stack') { x.style.gridArea = '1 / 1'; x.style.position ||= 'relative'; if (k.s.layoutGravity) x.style.placeSelf = spot(k.s.layoutGravity) } e.append(x) }
    return e
  }
}
const make = (kind: string) => (p: any = {}, kids: Node_[] = []) => new Node_(kind, p, kids) as any
export const Text = make('Text'), Button = make('Button'), Column = make('Column'), Row = make('Row'), Stack = make('Stack'), Scroll = make('Scroll'), Slider = make('Slider'), TextField = make('TextField'), Image = make('Image'), Progress = make('Progress'), Custom = make('Custom')
export const scrollController = () => ({scrollTo() { G.__scrollTop?.() }})
export const Space = (n: number) => new Node_('Space', {n}) as any
export const ForEach = (list: State<any[]>, f: (x: any, i: number) => void) => {
  const kids: Node_[] = []
  for (const [i, x] of list.get().entries()) { const outer = made; made = []; f(x, i); kids.push(...made); made = outer }
  return new Node_('ForEach', {}, kids) as any
}
(globalThis as any).__KeyEvent = KeyEvent

/** 模拟放映不连网，云端识别的连接只在单元测试里验证 */
export class WebSocket { constructor(url: string) { if (!G.__socket) throw new Error('sim'); return G.__socket(url) } }
