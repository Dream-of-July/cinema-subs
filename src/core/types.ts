/** 共享契约。src/core 内的代码不得 import 'rapp'：时钟、网络、麦克风都由调用方注入，便于在 Node 里测试。 */

import type { Lang } from './language.ts'

/**
 * 一条字幕。时间是影片时间，单位毫秒。en 是影片里说的话，用于对时；zh 用于显示。两者至少有一个非空，实际是什么语言看 Track 的 from 和 to。
 * alt 是别的字幕版本在这一句的不同听法，只在几份说法不一、定不下来时才有，翻译时用来参考。
 */
export interface Cue { start: number; end: number; en?: string; zh?: string; alt?: string[] }

export interface Track {
  id: string
  title: string
  year?: number
  /** 影片总时长，未知时取最后一条字幕结束时间 */
  durationMs: number
  cues: Cue[]
  /** 影院里该走多快，合并中英文之前按英文定的 */
  speed?: number
  /** 中文是网站逐行机翻的，建议重译 */
  zhMachine?: boolean
  /** 字幕来自剪断过的录制版本，和影院版的时间差会突然变化 */
  jumpy?: boolean
  /** 重译中断时已完成的条目下标，用于接着译 */
  translated?: number[]
  /** 中文是用户自己花钱译的，换字幕时不能覆盖 */
  ownZh?: true
  /** 影片说的语言，没写是英文 */
  from?: Lang
  /** 字幕显示的语言，没写是简体中文 */
  to?: Lang
}

/** res/tracks/index.json 的内容；file 是 res/ 下的相对路径 */
export interface TrackIndex { tracks: { id: string; title: string; year?: number; durationMs: number; file: string; cues: number; hasZh: boolean; hasEn: boolean; zhMachine?: boolean; from?: Lang; to?: Lang }[] }

/** 识别出的一段英文。at 是收到文本的单调时钟毫秒。 */
export interface Heard {
  id: string
  text: string
  isFinal: boolean
  at: number
  /** 这段文字对应录音的起止单调时钟毫秒。 */
  clip?: { start: number; end: number }
  delayed?: boolean
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface TranslatorConfig {
  protocol: 'anthropic' | 'openai'
  /** 例如 https://api.anthropic.com；末尾可带 /v1 */
  baseUrl: string
  apiKey: string
  model: string
}

/** 影片背景，帮助统一人名和术语 */
export interface MovieContext { title: string; summary?: string; terms?: string[] }

export class AppError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
