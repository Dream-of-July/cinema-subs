import {storage} from 'rapp'
import {isLang, SHOWN, SPOKEN, type Lang} from '../core/language.ts'

export type Provider = 'anthropic' | 'openai' | 'deepseek'
export interface Settings {
  fontSize: number
  height: number
  lines: number
  showEnglish: boolean
  /** 优先用哪个，用不了会自动换另一个 */
  mic: 'phone' | 'glasses'
  version: number
  engine: 'host' | 'cloud'
  provider: Provider
  /** 每家翻译服务各存一份，换来换去不用重新粘贴 */
  keys: Record<Provider, string>
  models: Record<Provider, string>
  /** 云端识别固定走 OpenAI，可与翻译用不同的密钥 */
  speechKey: string
  /** 手机到眼镜的显示延迟等固定偏差，用户点了「以后都这样」才记 */
  trimMs: number
  /** 在电脑或电视上看，不是电影院：画面按字幕原来的速度放 */
  atHome: boolean
  /** 影片说的语言和字幕显示的语言。找字幕、导入时用，存进每部影片里 */
  from: Lang
  to: Lang
  /** 看过影院模式的说明了 */
  darkTold: boolean
}

export const PROVIDERS = {
  anthropic: {label: 'Claude', baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', model: 'claude-sonnet-5-6'},
  openai: {label: 'OpenAI', baseUrl: 'https://api.openai.com', protocol: 'openai', model: 'gpt-6.1-terra'},
  deepseek: {label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', protocol: 'openai', model: 'deepseek-chat'},
} as const

const NO_KEYS = {anthropic: '', openai: '', deepseek: ''}
const MODELS = {anthropic: PROVIDERS.anthropic.model, openai: PROVIDERS.openai.model, deepseek: PROVIDERS.deepseek.model}

export const DEFAULTS: Settings = {
  fontSize: 28, height: 15, lines: 2, showEnglish: false, mic: 'glasses', version: 4, engine: 'host',
  provider: 'anthropic', keys: NO_KEYS, models: MODELS, speechKey: '', trimMs: 0, atHome: false, darkTold: false, from: SPOKEN, to: SHOWN,
}

/** 旧版只存一份密钥和模型名，挂到当时选的那家名下 */
export function upgrade(saved: Partial<Settings> & {apiKey?: string; model?: string}): Settings {
  const {apiKey, model, ...rest} = saved
  const provider = rest.provider ?? DEFAULTS.provider
  return {
    ...DEFAULTS, ...rest,
    keys: {...NO_KEYS, ...(apiKey ? {[provider]: apiKey} : {}), ...rest.keys},
    models: {...MODELS, ...(model ? {[provider]: model} : {}), ...rest.models},
    // 第一版默认手机麦克风，而 iPhone 上宿主不提供它
    mic: (rest.version ?? 1) < 2 ? DEFAULTS.mic : rest.mic ?? DEFAULTS.mic, version: DEFAULTS.version,
    from: isLang(rest.from) ? rest.from : DEFAULTS.from, to: isLang(rest.to) ? rest.to : DEFAULTS.to,
    // 第四版以前，每次微调都会记成固定延迟，误碰或追着跑偏调的都混在里面
    trimMs: (rest.version ?? 1) < 4 ? 0 : rest.trimMs ?? 0,
  }
}

export async function loadSettings(): Promise<Settings> {
  const saved = (await storage.get('settings')) as Partial<Settings> | null
  return upgrade(saved && typeof saved === 'object' ? saved : {})
}
export const saveSettings = (s: Settings): Promise<void> => storage.set('settings', {...s})
