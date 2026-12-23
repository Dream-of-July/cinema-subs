// 浏览器近似预览：眼镜画布和手机页面并排，影片时间可加速。不代表真机渲染。
const G = globalThis as any
const speed = Number(new URLSearchParams(location.search).get('speed') ?? 1)
const t0 = Date.now()
G.__now = () => (Date.now() - t0) * speed
const rt = window.setTimeout.bind(window), ri = window.setInterval.bind(window)
window.setTimeout = ((f: any, ms: number) => rt(f, ms / speed)) as any
window.setInterval = ((f: any, ms: number) => ri(f, Math.max(16, ms / speed))) as any
G.__read = async (p: string) => new Uint8Array(await (await fetch('/' + p.replace('/app/', ''), {cache: 'no-store'})).arrayBuffer())
G.__fetch = async () => { throw new Error('预览里不联网') }
G.__title = (t: string, b: boolean) => { document.getElementById('bar')!.textContent = (b ? '‹  ' : '') + t }
const scenes: Record<string, any> = {}
let queued = false
const paint = () => {
  queued = false
  for (const on in scenes) {
    const host = document.getElementById(on)!, top = host.firstElementChild?.firstElementChild?.scrollTop ?? 0
    const active = document.activeElement?.tagName === 'INPUT'
    if (on === 'phone' && active) continue
    host.replaceChildren(scenes[on].buildContent().dom(document))
    if (on === 'phone') host.firstElementChild!.firstElementChild!.scrollTop = top
  }
}
G.__scrollTop = () => { const box = document.querySelector<HTMLElement>('#phone [data-scroll]'); if (box) box.scrollTop = 0 }
G.__dirty = () => { if (!queued) { queued = true; rt(paint, 16) } }
G.__scene = (s: any, on: string) => { scenes[on] = s; s.onCreate(); if (on === 'phone') s.onResize({width: 390, height: 760}); G.__scenes = scenes; G.__dirty() }
document.getElementById('bar')!.onclick = () => G.__back?.()
const {main} = await import('../../src/main.ts')
// 走查时要能直接摆出某个状态
const {CinemaApp} = await import('../../src/app/cinema.ts')
const init = CinemaApp.prototype.init
CinemaApp.prototype.init = function () { G.__app = this; return init.call(this) }
await main([])
export {}
