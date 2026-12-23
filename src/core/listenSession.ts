import type { Heard } from './types.ts'

export type SpeechSource = 'default' | 'phone' | 'glasses'
export type SpeechState = 'idle' | 'starting' | 'recording' | 'recognizing' | 'completed' | 'cancelled'

export interface SpeechOptions { source?: SpeechSource; language?: string }
export interface SpeechSession {
  sessionId: string
  source: Exclude<SpeechSource, 'default'>
  state: SpeechState
  text?: string
}
export interface SpeechResult {
  sessionId: string
  source: SpeechSession['source']
  segmentId: string
  revision: number
  text: string
  isFinal: boolean
  clip?: Heard['clip']
  delayed?: boolean
}
export interface SpeechError { sessionId: string; code: string; message: string }
export interface Recognizer {
  start(options: SpeechOptions): Promise<SpeechSession>
  finish(sessionId: string): Promise<SpeechSession>
  cancel(sessionId: string): Promise<{ state: SpeechState; sessionId?: string }>
  onResult(listener: (event: SpeechResult) => void): () => void
  onState(listener: (event: SpeechSession) => void): () => void
  onError(listener: (event: SpeechError) => void): () => void
}

export const CLOUD_SEGMENT_ERROR = 'CLOUD_ASR_SEGMENT_FAILED'

export interface ListenStatus {
  state: 'idle' | 'starting' | 'listening' | 'retrying' | 'stopped' | 'error'
  code?: string
  message?: string
  detail?: string
}
interface ListenDeps<Timer> {
  recognizer: Recognizer
  now: () => number
  setTimer: (callback: () => void, ms: number) => Timer
  clearTimer: (timer: Timer) => void
  onHeard: (heard: Heard) => void
  onStatus: (status: ListenStatus) => void
  clipMs?: number
}

type SpeechEvent =
  | { kind: 'result'; value: SpeechResult; at: number }
  | { kind: 'state'; value: SpeechSession; at: number }
  | { kind: 'error'; value: SpeechError }

interface Attempt<Timer> {
  id?: string
  beganAt: number
  ready: Promise<void>
  early: SpeechEvent[]
  segments: Map<string, SpeechResult>
  recordingAt?: number
  recordingEnd?: number
  clipTimer?: Timer
  finishTimer?: Timer
  finishing: boolean
  hasSpeech: boolean
  hasFinal: boolean
}

interface Run<Timer> {
  options: SpeechOptions
  unsubscribe: (() => void)[]
  attempt?: Attempt<Timer>
  retry?: { timer: Timer }
  failures: number
  canRestartImmediately: boolean
}

const backoff = [500, 1000, 2000, 4000, 8000]
const terminalErrors = new Set(['UNAVAILABLE', 'UNSUPPORTED', 'ASR_UNCONFIGURED', 'SOURCE_UNAVAILABLE', 'ASR_AUTH', 'ASR_QUOTA'])

// The host took the audio and gave up. Starting over at once would only hide it.
const FAILED = 'ASR_FAILED'

function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code
  // Some hosts put the code only in the message.
  const known = /\b(?:ASR|PERMISSION|SOURCE)_[A-Z_]+\b|\b(?:BUSY|UNAVAILABLE|UNSUPPORTED)\b/.exec(errorDetail(error))
  return known ? known[0] : 'ASR_ERROR'
}

/** Raw host wording, for diagnosis on a real device. */
export function errorDetail(error: unknown): string {
  const { code, message } = (typeof error === 'object' && error ? error : { message: error }) as { code?: unknown; message?: unknown }
  return [code, message].filter(part => part !== undefined && part !== null && part !== '').map(String).join(' ').slice(0, 160)
}

export class ListenSession<Timer> {
  private readonly deps: ListenDeps<Timer>
  private run?: Run<Timer>
  private hostIdle = Promise.resolve()
  private detail = ''

  constructor(deps: ListenDeps<Timer>) {
    this.deps = deps
  }

  start(options: SpeechOptions): Promise<void> {
    if (this.run) return this.run.attempt?.ready ?? Promise.resolve()
    const run: Run<Timer> = {
      options: { ...options, language: options.language ?? 'en-US' },
      unsubscribe: [], failures: 0, canRestartImmediately: true,
    }
    this.run = run
    const { recognizer } = this.deps
    run.unsubscribe = [
      recognizer.onResult(value => this.receive(run, { kind: 'result', value, at: this.deps.now() })),
      recognizer.onState(value => this.receive(run, { kind: 'state', value, at: this.deps.now() })),
      recognizer.onError(value => this.receive(run, { kind: 'error', value })),
    ]
    this.deps.onStatus({ state: 'starting' })
    return this.begin(run)
  }

  stop(): Promise<void> {
    if (!this.run) return this.hostIdle
    const idle = this.disconnect(this.run)
    this.deps.onStatus({ state: 'stopped' })
    return idle
  }

  private disconnect(run: Run<Timer>) {
    this.run = undefined
    if (run.retry) this.deps.clearTimer(run.retry.timer)
    for (const off of run.unsubscribe) off()
    if (run.attempt) this.retire(run, run.attempt, true)
    return this.hostIdle
  }

  private isCurrent(run: Run<Timer>, attempt: Attempt<Timer>) {
    return this.run === run && run.attempt === attempt
  }

  private begin(run: Run<Timer>): Promise<void> {
    if (this.run !== run) return Promise.resolve()
    const attempt: Attempt<Timer> = {
      early: [], segments: new Map(), beganAt: this.deps.now(),
      finishing: false, hasSpeech: false, hasFinal: false,
      ready: this.hostIdle.then(() => this.open(run, attempt)),
    }
    run.attempt = attempt
    return attempt.ready
  }

  private async open(run: Run<Timer>, attempt: Attempt<Timer>) {
    if (!this.isCurrent(run, attempt)) return
    attempt.beganAt = this.deps.now()
    let session: SpeechSession
    try {
      session = await this.deps.recognizer.start(run.options)
    } catch (error) {
      this.detail = errorDetail(error)
      if (this.isCurrent(run, attempt)) this.fail(run, attempt, errorCode(error))
      return
    }
    attempt.id = session.sessionId
    if (!this.isCurrent(run, attempt)) return
    const at = this.deps.now()
    this.deps.onStatus({ state: 'listening' })
    const early = attempt.early.splice(0)
    for (const event of early) {
      if (!this.isCurrent(run, attempt)) return
      if (event.value.sessionId === attempt.id) this.dispatch(run, attempt, event)
    }
    if (this.isCurrent(run, attempt) && !attempt.finishing) {
      // Without a recording event, a snapshot after recognizing cannot locate
      // the recording start. The command invocation is the available bound.
      const stateAt = session.state === 'recording' && attempt.recordingEnd !== undefined ? attempt.beganAt : at
      this.dispatch(run, attempt, { kind: 'state', value: session, at: stateAt })
    }
  }

  private clearClipTimer(attempt: Attempt<Timer>) {
    if (attempt.clipTimer !== undefined) this.deps.clearTimer(attempt.clipTimer)
    attempt.clipTimer = undefined
  }

  private retire(run: Run<Timer>, attempt: Attempt<Timer>, cancel: boolean) {
    run.attempt = undefined
    this.clearClipTimer(attempt)
    if (attempt.finishTimer !== undefined) this.deps.clearTimer(attempt.finishTimer)
    const drop = async (id: string) => {
      try {
        await this.deps.recognizer.cancel(id)
      } catch {
        // A retired session can still be stopping its microphone before cancel rejects.
      }
    }
    // Still connecting: cancel at once, or the microphone stays open and audio is sent after the stop.
    const starting = cancel && attempt.id === undefined ? attempt.early[0]?.value.sessionId : undefined
    const early = starting === undefined ? undefined : drop(starting)
    attempt.early.length = 0
    this.hostIdle = Promise.all([early, attempt.ready]).then(async () => {
      if (cancel && attempt.id !== undefined && attempt.id !== starting) await drop(attempt.id)
    })
  }

  private receive(run: Run<Timer>, event: SpeechEvent) {
    const attempt = run.attempt
    if (this.run !== run || !attempt) return
    if (attempt.id === undefined) attempt.early.push(event)
    else if (event.value.sessionId === attempt.id) this.dispatch(run, attempt, event)
  }

  private dispatch(run: Run<Timer>, attempt: Attempt<Timer>, event: SpeechEvent) {
    if (event.kind === 'result') {
      this.hear(run, attempt, event.value, event.at)
      return
    }
    if (event.kind === 'error') {
      const code = errorCode(event.value)
      this.detail = errorDetail(event.value)
      if (code !== CLOUD_SEGMENT_ERROR) this.fail(run, attempt, code)
      return
    }

    switch (event.value.state) {
      case 'recording':
        if (attempt.recordingAt !== undefined) break
        attempt.recordingAt = event.at
        if (!attempt.hasSpeech && !attempt.finishing) {
          const remaining = (this.deps.clipMs ?? 10_000) - (this.deps.now() - event.at)
          attempt.clipTimer = this.deps.setTimer(() => void this.finish(run, attempt), Math.max(0, remaining))
        }
        break
      case 'recognizing':
        attempt.recordingEnd = Math.min(attempt.recordingEnd ?? Infinity, event.at)
        break
      case 'completed':
        if (attempt.finishing) break
        if (!attempt.hasSpeech) {
          void this.finish(run, attempt)
          break
        }
        for (const segment of attempt.segments.values()) {
          if (!segment.isFinal && segment.text.trim()) this.emitHeard({ ...segment, isFinal: true }, event.at)
          if (!this.isCurrent(run, attempt)) return
        }
        this.restart(run, attempt)
        break
      case 'cancelled':
        this.fail(run, attempt, 'ASR_CANCELLED')
        break
    }
  }

  private async finish(run: Run<Timer>, attempt: Attempt<Timer>) {
    if (!this.isCurrent(run, attempt) || attempt.hasSpeech || attempt.finishing || attempt.id === undefined) return
    this.clearClipTimer(attempt)
    attempt.finishing = true
    attempt.recordingEnd = Math.min(attempt.recordingEnd ?? Infinity, this.deps.now())
    attempt.finishTimer = this.deps.setTimer(() => {
      if (this.isCurrent(run, attempt)) this.fail(run, attempt, 'ASR_FINISH_TIMEOUT')
    }, 15_000)

    let finished: SpeechSession
    try {
      finished = await this.deps.recognizer.finish(attempt.id)
    } catch (error) {
      this.detail = errorDetail(error)
      if (this.isCurrent(run, attempt)) this.fail(run, attempt, errorCode(error), false)
      return
    }
    if (!this.isCurrent(run, attempt)) return
    if (!attempt.hasFinal && finished.text?.trim()) {
      const end = attempt.recordingEnd
      const start = Math.min(attempt.recordingAt ?? attempt.beganAt, end)
      this.deps.onHeard({
        id: `${attempt.id}:finish`, text: finished.text, isFinal: true, at: this.deps.now(), clip: { start, end },
      })
    }
    if (this.isCurrent(run, attempt)) this.restart(run, attempt)
  }

  private restart(run: Run<Timer>, attempt: Attempt<Timer>) {
    run.failures = 0
    run.canRestartImmediately = true
    this.retire(run, attempt, false)
    void this.begin(run)
  }

  private schedule(run: Run<Timer>, delay: number) {
    run.retry = { timer: this.deps.setTimer(() => {
      run.retry = undefined
      void this.begin(run)
    }, delay) }
  }

  private fail(run: Run<Timer>, attempt: Attempt<Timer>, code: string, cancel = true) {
    if (code.startsWith('PERMISSION_') || terminalErrors.has(code)) {
      this.disconnect(run)
      this.deps.onStatus({ state: 'error', code, message: '无法使用语音识别', detail: this.detail })
      return
    }

    this.retire(run, attempt, code !== 'ASR_NO_SPEECH' || cancel)
    if (code === 'ASR_NO_SPEECH') {
      run.failures = 0
      run.canRestartImmediately = true
      const remaining = 250 - (this.deps.now() - attempt.beganAt)
      if (remaining > 0) this.schedule(run, remaining)
      else void this.begin(run)
      return
    }
    if (code !== 'BUSY' && code !== FAILED && attempt.id !== undefined && run.canRestartImmediately) {
      run.canRestartImmediately = false
      void this.begin(run)
      if (code === 'ASR_FINISH_TIMEOUT') this.deps.onStatus({ state: 'retrying', code, message: '语音识别没有回应', detail: this.detail || code })
      if (code === 'ASR_SILENT') this.deps.onStatus({ state: 'retrying', code, message: '麦克风没有声音', detail: this.detail })
      return
    }

    run.canRestartImmediately = false
    this.schedule(run, backoff[Math.min(run.failures++, backoff.length - 1)])
    this.deps.onStatus({ state: 'retrying', code, message: code === 'ASR_SILENT' ? '麦克风没有声音' : '语音识别暂时中断', detail: this.detail })
  }

  private emitHeard(result: SpeechResult, at: number) {
    this.deps.onHeard({
      id: `${result.sessionId}:${result.segmentId}`, text: result.text, isFinal: result.isFinal, at,
      ...(result.clip ? { clip: result.clip } : {}),
      ...(!result.isFinal && result.delayed !== undefined ? { delayed: result.delayed } : {}),
    })
  }

  private hear(run: Run<Timer>, attempt: Attempt<Timer>, result: SpeechResult, at: number) {
    const existing = attempt.segments.get(result.segmentId)
    if (existing && (existing.isFinal || result.revision <= existing.revision)) return
    if (result.text.trim()) {
      attempt.hasSpeech = true
      attempt.hasFinal ||= result.isFinal
      this.clearClipTimer(attempt)
      run.failures = 0
      run.canRestartImmediately = true
    }
    attempt.segments.set(result.segmentId, result)
    this.emitHeard(result, at)
  }
}
