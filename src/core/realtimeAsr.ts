import { AppError, type FetchLike, type Heard } from './types.ts'
import type { Recognizer, SpeechError, SpeechOptions, SpeechResult, SpeechSession } from './listenSession.ts'
import { requestDeadline, type RequestTimers, quietAbort } from './requestDeadline.ts'

// Bivariant callbacks also accept WebSocket's more specific native event types.
type SocketHandler<T> = { handle(event: T): void }['handle']
export interface RealtimeSocket {
  readonly bufferedAmount?: number
  send(text: string): void
  close(): void
  onopen: SocketHandler<unknown> | null
  onmessage: SocketHandler<{ data: unknown }> | null
  onerror: SocketHandler<unknown> | null
  onclose: SocketHandler<unknown> | null
}

type Stop = () => Promise<void>
type Timer = ReturnType<typeof globalThis.setTimeout>
type Clip = NonNullable<Heard['clip']>
interface RealtimeDeps extends RequestTimers {
  startPcm: (callback: (pcm16le: Uint8Array, sampleRate: number, channels: number, sampleOffset?: number) => void) => Promise<Stop>
  fetch: FetchLike
  now: () => number
  /** prompt and keywords describe the recording. They are hints, never forced into the transcript. */
  config: { baseUrl: string; apiKey: string; model?: string; language?: string; prompt?: string; keywords?: string[] }
  /** Silence that ends a turn. Longer turns give the model more context and fewer misheard fragments. */
  pauseMs?: number
  openSocket: (url: string, protocols: string[]) => RealtimeSocket
}

const sampleRate = 24_000
const frameSamples = 480 // 20 ms
const appendSamples = 2_400 // 100 ms
const defaultPauseMs = 400
const maxSamples = 240_000 // 10 s
const responseDeadlineMs = 8_000
const silenceDeadlineMs = 10_000
const micStopDeadlineMs = 3_000
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

interface Frame { bytes: Uint8Array; clip: Clip }
interface Item {
  id: string
  text: string
  revision: number
  acknowledged: boolean
  terminal?: { transcript?: string }
}

interface Turn {
  earlySamples: number
  backlogged?: boolean
  item?: Item
  clip?: Clip
  committedAt?: number
  timer?: Timer
}

interface Capture {
  session: SpeechSession
  ready: Promise<Stop>
  started?: Promise<SpeechSession>
  stopping?: Promise<void>
  finishing?: Promise<SpeechSession>
  abort: AbortController
  socket?: RealtimeSocket
  connected: boolean
  failure?: AppError
  early: Frame[]
  pcmEnd?: number
  pcmArrival?: number
  sampleClock?: { offset: number; next: number; origin: number }
  /** The host numbers chunks in some other unit, so its offsets cannot be used as a clock. */
  oddOffsets?: number
  lastSoundAt?: number
  silentTimer?: Timer
  rate: number
  channels: number
  remainder?: Uint8Array
  filled: number
  weighted: number
  frame: DataView
  frameLength: number
  frameStart?: number
  frameEnd: number
  append: Uint8Array
  appendLength: number
  noise: number
  turnSamples: number
  voiceOffset: number
  trailingSilence: number
  voiced?: Clip
  turn: Turn
  pending: Set<Turn>
  drained?: () => void
  items: Map<string, Turn>
  retired: Set<string>
  failedItems: number
}

function networkError() {
  return new AppError('ASR_NETWORK', '实时语音识别连接失败')
}

function serverError(error: { code?: unknown; type?: unknown } | null | undefined) {
  const codes = [error?.code, error?.type]
  if (codes.some(code => typeof code === 'string' && (code === 'insufficient_quota' || code.startsWith('rate_limit')))) {
    return new AppError('ASR_QUOTA', '实时语音识别请求额度不足')
  }
  if (codes.some(code => typeof code === 'string' && (code === 'invalid_api_key' || code.startsWith('authentication')))) {
    return new AppError('ASR_AUTH', '实时语音识别认证失败')
  }
}

function base64(bytes: Uint8Array) {
  let text = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2]
    text += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)] +
      alphabet[((b & 15) << 2) | (c >> 6)] + alphabet[c & 63]
  }
  if (i === bytes.length) return text
  const a = bytes[i]
  if (i + 1 === bytes.length) return text + alphabet[a >> 2] + alphabet[(a & 3) << 4] + '=='
  const b = bytes[i + 1]
  return text + alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)] + alphabet[(b & 15) << 2] + '='
}

export class RealtimeRecognizer implements Recognizer {
  private readonly deps: RealtimeDeps
  private readonly pauseSamples: number
  private readonly resultListeners = new Set<(result: SpeechResult) => void>()
  private readonly stateListeners = new Set<(state: SpeechSession) => void>()
  private readonly errorListeners = new Set<(error: SpeechError) => void>()
  private capture?: Capture
  private closing = Promise.resolve()
  private nextSession = 0

  constructor(deps: RealtimeDeps) {
    this.deps = deps
    this.pauseSamples = (deps.pauseMs ?? defaultPauseMs) * sampleRate / 1000
  }

  onResult(listener: (result: SpeechResult) => void) {
    this.resultListeners.add(listener)
    return () => { this.resultListeners.delete(listener) }
  }

  onState(listener: (state: SpeechSession) => void) {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  onError(listener: (error: SpeechError) => void) {
    this.errorListeners.add(listener)
    return () => { this.errorListeners.delete(listener) }
  }

  async start(options: SpeechOptions = {}): Promise<SpeechSession> {
    if (this.capture) throw new AppError('BUSY', '实时语音识别已在运行')
    const session: SpeechSession = {
      sessionId: `realtime-${this.deps.now()}-${++this.nextSession}`,
      source: options.source === 'glasses' ? 'glasses' : 'phone',
      state: 'starting',
    }
    const idle = this.closing
    const capture: Capture = {
      session, ready: idle.then(() => this.openMic(capture)), abort: new AbortController(),
      connected: false, early: [], rate: 0, channels: 0, filled: 0, weighted: 0,
      frame: new DataView(new ArrayBuffer(frameSamples * 2)), frameLength: 0, frameEnd: 0,
      append: new Uint8Array((appendSamples + frameSamples) * 2), appendLength: 0,
      noise: 60, turnSamples: 0, voiceOffset: 0, trailingSilence: 0,
      turn: { earlySamples: 0 }, pending: new Set(), items: new Map(), retired: new Set(), failedItems: 0,
    }
    this.capture = capture
    const started = capture.started = Promise.resolve().then(() => this.startCapture(capture, idle))
    this.emitState(capture, 'starting')
    return started
  }

  private async startCapture(capture: Capture, idle: Promise<void>) {
    try {
      await requestDeadline(signal => Promise.all([
        capture.ready,
        idle.then(() => signal.aborted ? undefined : this.connect(capture, signal)),
      ]),
        8_000, this.deps, capture.abort.signal)
      if (capture.failure) throw capture.failure
    } catch (error) {
      if (capture.session.state === 'cancelled') return { ...capture.session }
      const stopping = this.stopCapture(capture)
      if (this.capture === capture) this.release(capture)
      await this.waitForStop(stopping)
      if (capture.failure) throw capture.failure
      if (error instanceof AppError && error.code !== 'REQUEST_TIMEOUT' && error.code !== 'ABORTED') throw error
      throw networkError()
    }
    if (this.capture === capture) this.emitState(capture, 'recording')
    return { ...capture.session }
  }

  private async openMic(capture: Capture): Promise<Stop> {
    if (this.capture !== capture) return async () => {}
    try {
      return await this.deps.startPcm((bytes, rate, channels, offset) => this.read(capture, bytes, rate, channels, offset))
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (typeof code === 'string' && (code.startsWith('PERMISSION_') ||
        ['UNAVAILABLE', 'UNSUPPORTED', 'SOURCE_UNAVAILABLE', 'ASR_UNCONFIGURED', 'BUSY'].includes(code))) {
        throw new AppError(code, '无法启动实时语音采集')
      }
      throw new AppError('ASR_START', '无法启动实时语音采集')
    }
  }

  private async clientSecret(base: string, session: object, signal: AbortSignal) {
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await this.deps.fetch(`${base}/v1/realtime/client_secrets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.deps.config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session }),
        signal,
      })
    } catch {
      throw networkError()
    }
    if (signal.aborted) throw networkError()
    if (response.status === 401 || response.status === 403) throw new AppError('ASR_AUTH', '实时语音识别认证失败')
    if (response.status === 429) throw new AppError('ASR_QUOTA', '实时语音识别请求额度不足')
    if (!response.ok) throw networkError()
    let data: { value?: unknown } | null
    try {
      data = JSON.parse(await response.text())
    } catch {
      throw networkError()
    }
    if (typeof data?.value !== 'string' || !data.value.trim()) throw networkError()
    return data.value
  }

  private async connect(capture: Capture, signal: AbortSignal) {
    const base = this.deps.config.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    const { prompt, keywords, language = 'en' } = this.deps.config
    const session = {
      type: 'transcription',
      audio: { input: {
        format: { type: 'audio/pcm', rate: sampleRate },
        transcription: { model: this.deps.config.model ?? 'gpt-live-transcribe', languages: [language], delay: 'low',
          ...(prompt ? { prompt } : {}), ...(keywords?.length ? { keywords } : {}) },
        turn_detection: null,
      } },
    }
    const secret = await this.clientSecret(base, session, signal)
    if (signal.aborted || this.capture !== capture) return
    let socket: RealtimeSocket
    try {
      socket = this.deps.openSocket(`${base.replace(/^http/i, 'ws')}/v1/realtime?intent=transcription`,
        ['realtime', 'openai-insecure-api-key.' + secret])
    } catch {
      throw networkError()
    }
    capture.socket = socket
    await new Promise<void>(resolve => {
      const connected = () => {
        signal.removeEventListener('abort', connected)
        resolve()
      }
      signal.addEventListener('abort', connected)
      socket.onerror = socket.onclose = () => this.fail(capture)
      socket.onmessage = event => this.receive(capture, event.data)
      socket.onopen = () => {
        if (signal.aborted || this.capture !== capture || capture.connected) return
        if (!this.send(capture, { type: 'session.update', session })) return
        capture.connected = true
        const early = capture.early.splice(0)
        if (early.length === maxSamples / frameSamples && capture.frameLength) {
          // The in-progress frame counts against the ten-second history too.
          const oldest = early[0]
          early[0] = {
            bytes: oldest.bytes.subarray(capture.frameLength * 2),
            clip: { start: oldest.clip.start + capture.frameLength * 1000 / sampleRate, end: oldest.clip.end },
          }
        }
        for (const frame of early) {
          this.processFrame(capture, frame, true)
          if (this.capture !== capture) return
        }
        if (capture.frameLength) {
          const frame = this.takeFrame(capture)
          if (capture.filled) capture.frameStart = frame.clip.end
          this.processFrame(capture, frame, true)
        }
        this.flushAudio(capture)
        connected()
      }
    }).catch(() => { throw networkError() })
  }

  async cancel(sessionId: string): Promise<SpeechSession> {
    const capture = this.current(sessionId)
    if (!capture) return this.missingSession()
    const stopping = this.stopCapture(capture)
    this.release(capture)
    this.emitState(capture, 'cancelled')
    await stopping
    return { ...capture.session }
  }

  async finish(sessionId: string): Promise<SpeechSession> {
    const capture = this.current(sessionId)
    if (!capture) return this.missingSession()
    if (!capture.finishing) {
      capture.finishing = this.finishCapture(capture, this.stopCapture(capture))
      if (capture.session.state === 'recording') this.emitState(capture, 'recognizing')
    }
    return capture.finishing
  }

  private async finishCapture(capture: Capture, stopping: Promise<void>) {
    try {
      await stopping
      if (capture.session.state === 'starting') {
        await capture.started
        if (this.capture === capture) this.emitState(capture, 'recognizing')
      }
      if (this.capture === capture && capture.frameLength) this.processFrame(capture, this.takeFrame(capture))
      if (this.capture === capture) {
        this.flushAudio(capture)
        this.commit(capture)
      }
      if (this.capture === capture && capture.pending.size) {
        try {
          await requestDeadline(() => new Promise<void>(resolve => { capture.drained = resolve }),
            3_000, this.deps, capture.abort.signal)
        } catch (error) {
          if (!(error instanceof AppError) || !['REQUEST_TIMEOUT', 'ABORTED'].includes(error.code)) throw error
        } finally {
          capture.drained = undefined
        }
      }
      if (capture.failure) throw capture.failure
      if (this.capture === capture) this.release(capture, true)
      return { ...capture.session }
    } catch (error) {
      if (this.capture === capture) this.release(capture)
      throw error
    }
  }

  private current(sessionId: string) {
    if (this.capture?.session.sessionId === sessionId) return this.capture
  }

  private async missingSession(): Promise<never> {
    await this.waitForStop(this.closing)
    throw new AppError('ASR_SESSION_NOT_FOUND', '语音会话已结束')
  }

  private async waitForStop(stopping: Promise<void>) {
    // Cleanup must not replace the original command error.
    await requestDeadline(() => stopping, micStopDeadlineMs, this.deps).catch(() => {})
  }

  private stopCapture(capture: Capture) {
    if (!capture.stopping) {
      this.clearWatchdogs(capture)
      capture.stopping = capture.ready.then(stop => stop(), () => {}).catch(() => {
        throw new AppError('ASR_STOP', '无法停止实时语音采集')
      })
      this.closing = capture.stopping.catch(() => {})
    }
    return capture.stopping
  }

  private release(capture: Capture, completed = false) {
    this.capture = undefined
    quietAbort(capture.abort)
    capture.drained?.()
    capture.early.length = 0
    capture.pending.clear()
    capture.items.clear()
    capture.retired.clear()
    const socket = capture.socket
    capture.socket = undefined
    try {
      if (completed) this.emitState(capture, 'completed')
    } finally {
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
        try { socket.close() } catch { /* The connection may already be closed. */ }
      }
    }
  }

  private fail(capture: Capture, failure = networkError()) {
    if (this.capture !== capture) return
    const recording = capture.session.state !== 'starting'
    capture.failure = failure
    this.stopCapture(capture)
    this.release(capture)
    if (recording) {
      const { sessionId } = capture.session
      for (const listener of this.errorListeners) listener({ sessionId, code: failure.code, message: failure.message })
    }
  }

  private emitState(capture: Capture, state: SpeechSession['state']) {
    capture.session.state = state
    if (state === 'recording' && !capture.stopping) {
      capture.lastSoundAt = this.deps.now()
      this.watchSilence(capture)
      for (const turn of capture.pending) this.watchResponse(capture, turn)
    }
    for (const listener of this.stateListeners) {
      if (state !== 'cancelled' && state !== 'completed' && this.capture !== capture) break
      listener({ ...capture.session })
    }
  }

  private setTimer(callback: () => void, ms: number) {
    return (this.deps.setTimer ?? globalThis.setTimeout)(callback, ms)
  }

  private clearTimer(timer?: Timer) {
    if (timer !== undefined) (this.deps.clearTimer ?? globalThis.clearTimeout)(timer)
  }

  private clearWatchdogs(capture: Capture) {
    this.clearTimer(capture.silentTimer)
    capture.silentTimer = undefined
    for (const turn of capture.pending) {
      this.clearTimer(turn.timer)
      turn.timer = undefined
    }
  }

  private watchSilence(capture: Capture) {
    const remaining = silenceDeadlineMs - (this.deps.now() - capture.lastSoundAt!)
    if (remaining <= 0) this.fail(capture, new AppError('ASR_SILENT', '麦克风没有声音'))
    else capture.silentTimer = this.setTimer(() => this.watchSilence(capture), remaining)
  }

  private watchResponse(capture: Capture, turn: Turn) {
    if (turn.item || capture.stopping || capture.session.state !== 'recording') return
    const remaining = responseDeadlineMs - (this.deps.now() - turn.committedAt!)
    turn.timer = this.setTimer(() => this.fail(capture), Math.max(0, remaining))
  }

  private send(capture: Capture, event: object, turn?: Turn) {
    const socket = capture.socket
    if (this.capture !== capture || !socket) return false
    try {
      const before = socket.bufferedAmount ?? 0
      socket.send(JSON.stringify(event))
      if (turn && Math.max(before, socket.bufferedAmount ?? 0) > 64_000) turn.backlogged = true
      return this.capture === capture
    } catch {
      this.fail(capture)
      return false
    }
  }

  private read(capture: Capture, pcm: Uint8Array, rate: number, channels: number, offset?: number) {
    if (this.capture !== capture || capture.stopping || !Number.isSafeInteger(rate) || rate <= 0 ||
      !Number.isSafeInteger(channels) || channels <= 0) return
    if (capture.rate !== rate || capture.channels !== channels) capture.remainder = undefined
    if (capture.rate !== rate) {
      capture.sampleClock = undefined
      capture.filled = 0
      capture.weighted = 0
      if (!capture.frameLength) capture.frameStart = undefined
    }
    capture.rate = rate
    capture.channels = channels
    if (capture.remainder) {
      const joined = new Uint8Array(capture.remainder.length + pcm.length)
      joined.set(capture.remainder)
      joined.set(pcm, capture.remainder.length)
      pcm = joined
    }
    const frameBytes = channels * 2
    const frames = Math.floor(pcm.byteLength / frameBytes)
    capture.remainder = pcm.byteLength % frameBytes ? pcm.slice(frames * frameBytes) : undefined
    if (!frames) return

    const data = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    const duration = frames * 1000 / rate
    const arrival = this.deps.now()
    const chunkStart = this.chunkStart(capture, arrival, frames, offset)
    capture.pcmEnd = chunkStart + duration
    capture.pcmArrival = arrival
    let hasSound = false
    let frameLimit = this.frameLimit(capture)
    for (let i = 0; i < frames; i++) {
      let mono = 0
      for (let channel = 0; channel < channels; channel++) {
        const sample = data.getInt16(i * frameBytes + channel * 2, true)
        mono += sample
        hasSound ||= sample !== 0
      }
      mono /= channels
      // Keep the fractional overlap between input and output samples across callbacks.
      let available = sampleRate
      while (available > 0) {
        capture.frameStart ??= chunkStart + (i + 1 - available / sampleRate) * 1000 / rate
        const weight = Math.min(rate - capture.filled, available)
        capture.filled += weight
        capture.weighted += mono * weight
        available -= weight
        if (capture.filled !== rate) continue
        capture.frame.setInt16(capture.frameLength++ * 2, Math.round(capture.weighted / rate), true)
        capture.filled = 0
        capture.weighted = 0
        capture.frameEnd = chunkStart + (i + 1 - available / sampleRate) * 1000 / rate
        if (capture.frameLength < frameLimit) continue
        const frame = this.takeFrame(capture)
        if (capture.connected) this.processFrame(capture, frame)
        else {
          capture.early.push(frame)
          if (capture.early.length > maxSamples / frameSamples) capture.early.shift()
        }
        if (this.capture !== capture || capture.stopping) return
        frameLimit = this.frameLimit(capture)
      }
    }
    if (hasSound && capture.session.state === 'recording') capture.lastSoundAt = arrival
  }

  private chunkStart(capture: Capture, arrival: number, frames: number, offset?: number) {
    const duration = frames * 1000 / capture.rate
    const arrivalStart = arrival - duration
    const previous = capture.sampleClock
    // Moving forward by less than the audio already delivered means the unit is not input frames.
    if (previous && offset !== undefined && offset < previous.next && offset > previous.offset) capture.oddOffsets = (capture.oddOffsets ?? 0) + 1
    else if ((capture.oddOffsets ?? 0) < 3) capture.oddOffsets = 0
    if (offset !== undefined && Number.isSafeInteger(offset) && offset >= 0 && (capture.oddOffsets ?? 0) < 3) {
      const position = offset * 1000 / capture.rate
      const origin = Math.min(arrivalStart - position, previous && offset >= previous.offset ? previous.origin : Infinity)
      capture.sampleClock = { offset, next: offset + frames, origin }
      return origin + position
    }

    // Keep burst chunks contiguous, then re-anchor when a callback spans its own arrival interval.
    if (capture.pcmArrival === undefined || arrival - capture.pcmArrival >= duration - 1e-6) return arrivalStart
    return Math.max(capture.pcmEnd ?? -Infinity, arrivalStart)
  }

  private frameLimit(capture: Capture) {
    if (!capture.connected) return frameSamples
    if (!capture.voiced) return Math.min(frameSamples, maxSamples - capture.turnSamples)
    return Math.min(frameSamples, maxSamples - (capture.turnSamples - capture.voiceOffset),
      this.pauseSamples - capture.trailingSilence)
  }

  private takeFrame(capture: Capture): Frame {
    const bytes = new Uint8Array(capture.frame.buffer, 0, capture.frameLength * 2)
    const start = capture.frameStart!
    const clip = { start, end: Math.max(start, capture.frameEnd) }
    capture.frame = new DataView(new ArrayBuffer(frameSamples * 2))
    capture.frameLength = 0
    capture.frameStart = undefined
    return { bytes, clip }
  }

  private processFrame(capture: Capture, frame: Frame, early = false) {
    const data = new DataView(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength)
    let energy = 0
    for (let i = 0; i < data.byteLength; i += 2) {
      const sample = data.getInt16(i, true)
      energy += sample * sample
    }
    const samples = data.byteLength / 2
    const rms = Math.sqrt(energy / samples)
    if (rms > Math.max(220, capture.noise * 2.8)) {
      if (capture.voiced) capture.voiced.end = Math.max(capture.voiced.end, frame.clip.end)
      else {
        capture.voiced = { ...frame.clip }
        capture.voiceOffset = capture.turnSamples
      }
      capture.trailingSilence = 0
    } else {
      capture.noise += (rms - capture.noise) * 0.08
      capture.trailingSilence += samples
    }
    capture.turnSamples += samples
    if (early) capture.turn.earlySamples += samples
    capture.append.set(frame.bytes, capture.appendLength)
    capture.appendLength += frame.bytes.length
    if (capture.appendLength >= appendSamples * 2 && !this.flushAudio(capture)) return
    if (capture.voiced) {
      if (capture.trailingSilence >= this.pauseSamples || capture.turnSamples - capture.voiceOffset >= maxSamples) {
        this.commit(capture)
      }
    } else if (capture.turnSamples >= maxSamples && this.flushAudio(capture)) {
      this.retireItem(capture, capture.turn)
      capture.turn = { earlySamples: 0 }
      capture.turnSamples = 0
      capture.trailingSilence = 0
      this.send(capture, { type: 'input_audio_buffer.clear' })
    }
  }

  private flushAudio(capture: Capture) {
    if (this.capture !== capture) return false
    if (!capture.appendLength) return true
    const audio = base64(capture.append.subarray(0, capture.appendLength))
    capture.appendLength = 0
    return this.send(capture, { type: 'input_audio_buffer.append', audio }, capture.turn)
  }

  private commit(capture: Capture) {
    if (!capture.voiced || capture.turnSamples < appendSamples || !this.flushAudio(capture)) return
    const turn = capture.turn
    turn.clip = capture.voiced
    turn.committedAt = this.deps.now()
    capture.pending.add(turn)
    capture.turn = { earlySamples: 0 }
    capture.voiced = undefined
    capture.turnSamples = 0
    capture.trailingSilence = 0
    if (this.send(capture, { type: 'input_audio_buffer.commit' }, turn)) {
      this.watchResponse(capture, turn)
      this.settleTurn(capture, turn)
    }
  }

  private receive(capture: Capture, data: unknown) {
    if (this.capture !== capture || typeof data !== 'string') return
    let event: {
      type?: unknown
      item_id?: unknown
      delta?: unknown
      transcript?: unknown
      error?: { code?: unknown; type?: unknown }
    } | null
    try { event = JSON.parse(data) } catch { return }
    const type = event?.type
    if (type === 'error') {
      this.fail(capture, serverError(event?.error))
      return
    }
    const id = event?.item_id
    if (typeof id !== 'string' || !id || capture.retired.has(id)) return
    const ack = type === 'input_audio_buffer.committed'
    const failed = type === 'conversation.item.input_audio_transcription.failed'
    const delta = type === 'conversation.item.input_audio_transcription.delta' && typeof event?.delta === 'string'
      ? event.delta : undefined
    const transcript = type === 'conversation.item.input_audio_transcription.completed' && typeof event?.transcript === 'string'
      ? event.transcript.trim() : undefined
    if (!ack && !failed && delta === undefined && transcript === undefined) return

    let turn = capture.items.get(id)
    if (!ack && turn?.item?.terminal) return
    if (failed) {
      const failure = serverError(event?.error)
      if (failure || ++capture.failedItems >= 3) {
        this.fail(capture, failure)
        return
      }
    } else if (transcript !== undefined) capture.failedItems = 0

    if (!turn) {
      // A delta can be the first event for a turn, including before its local commit.
      turn = [...capture.pending].find(pending => !pending.item)
      if (!turn && !capture.turn.item && capture.turnSamples) turn = capture.turn
      if (!turn) {
        if (failed) capture.retired.add(id)
        return
      }
      turn.item = { id, text: '', revision: 0, acknowledged: false }
      capture.items.set(id, turn)
      this.clearTimer(turn.timer)
      turn.timer = undefined
    }

    const item = turn.item!
    if (delta !== undefined) {
      item.text += delta
      this.emitResult(capture, turn, item, item.text, false)
      return
    }
    if (ack) item.acknowledged = true
    else item.terminal = { transcript }
    this.settleTurn(capture, turn)
  }

  private retireItem(capture: Capture, turn: Turn) {
    if (!turn.item) return
    capture.items.delete(turn.item.id)
    capture.retired.add(turn.item.id)
  }

  private settleTurn(capture: Capture, turn: Turn) {
    const item = turn.item
    if (!item?.acknowledged || !item.terminal || !capture.pending.delete(turn)) return
    this.retireItem(capture, turn)
    if (item.terminal.transcript) this.emitResult(capture, turn, item, item.terminal.transcript, true)
    if (!capture.pending.size) capture.drained?.()
  }

  private emitResult(capture: Capture, turn: Turn, item: Item, text: string, isFinal: boolean) {
    const { sessionId, source } = capture.session
    const result: SpeechResult = { sessionId, source, segmentId: item.id, revision: ++item.revision, text, isFinal }
    if (isFinal) result.clip = turn.clip
    else if (turn.backlogged || turn.earlySamples > sampleRate) result.delayed = true
    for (const listener of this.resultListeners) {
      if (this.capture !== capture) break
      listener(result)
    }
  }
}
