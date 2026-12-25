import { AppError, type FetchLike, type Heard } from './types.ts'
import { CLOUD_SEGMENT_ERROR, type Recognizer, type SpeechError, type SpeechOptions, type SpeechResult, type SpeechSession } from './listenSession.ts'
import { requestDeadline, type RequestTimers, quietAbort } from './requestDeadline.ts'

interface CloudConfig { baseUrl: string; apiKey: string; model: string; language?: string }
interface CloudDeps extends RequestTimers {
  startPcm: (callback: (pcm16le: Uint8Array, sampleRate: number, channels: number) => void) => Promise<() => Promise<void>>
  fetch: FetchLike
  now: () => number
  config: CloudConfig
}

interface Frame { samples: Int16Array; voiceStart?: number }

type Clip = NonNullable<Heard['clip']>
type Outcome = { text: string; clip: Clip } | { error: true }
interface Capture {
  session: SpeechSession
  ready: Promise<() => Promise<void>>
  abort: AbortController
  stopping?: Promise<void>
  finishing?: Promise<SpeechSession>
  pending: Set<Promise<void>>
  failures: number
  pcmEnd?: number
  frameStart?: number
  sampleRate: number
  filled: number
  weighted: number
  block: Int16Array
  blockLength: number
  noise: number
  history: Frame[]
  segment?: { frames: Frame[]; leading: number; lastVoice: number; clip: Clip }
  nextSegment: number
  nextResult: number
  results: Map<number, Outcome>
}

const sampleRate = 16000
const samplesPerFrame = 320 // 20 ms
const padding = 10
const minFrames = 100
const maxFrames = 400

function wav(frames: Frame[]) {
  const samples = frames.length * samplesPerFrame
  const bytes = new Uint8Array(44 + samples * 2)
  const header = new DataView(bytes.buffer)
  bytes.set([82, 73, 70, 70], 0) // RIFF
  header.setUint32(4, bytes.length - 8, true)
  bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8) // WAVEfmt
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true)
  header.setUint16(22, 1, true)
  header.setUint32(24, sampleRate, true)
  header.setUint32(28, sampleRate * 2, true)
  header.setUint16(32, 2, true)
  header.setUint16(34, 16, true)
  bytes.set([100, 97, 116, 97], 36) // data
  header.setUint32(40, samples * 2, true)
  let offset = 44
  for (const frame of frames) {
    for (const sample of frame.samples) {
      header.setInt16(offset, sample, true)
      offset += 2
    }
  }
  return bytes
}

function multipart(frames: Frame[], boundary: string, model: string, language = 'en') {
  const start = `--${boundary}\r\n`
  const encoder = new TextEncoder()
  const fields = [
    ['model', model], ['languages[]', language], ['response_format', 'json'],
  ].map(([name, value]) => `${start}Content-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
  const head = encoder.encode(fields + start + 'Content-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n')
  const audio = wav(frames)
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
  const body = new Uint8Array(head.length + audio.length + tail.length)
  body.set(head)
  body.set(audio, head.length)
  body.set(tail, head.length + audio.length)
  return body
}

function level(frame: Int16Array) {
  let energy = 0
  for (const sample of frame) energy += sample * sample
  return Math.sqrt(energy / frame.length)
}

export class CloudRecognizer implements Recognizer {
  private readonly deps: CloudDeps
  private readonly resultListeners = new Set<(result: SpeechResult) => void>()
  private readonly stateListeners = new Set<(state: SpeechSession) => void>()
  private readonly errorListeners = new Set<(error: SpeechError) => void>()
  private capture?: Capture
  private closing = Promise.resolve()
  private nextSession = 0

  constructor(deps: CloudDeps) {
    this.deps = deps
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
    if (this.capture) throw new AppError('BUSY', '云端语音识别已在运行')
    const session: SpeechSession = {
      sessionId: `cloud-${this.deps.now()}-${++this.nextSession}`,
      source: options.source === 'glasses' ? 'glasses' : 'phone',
      state: 'starting',
    }
    const capture: Capture = {
      session,
      ready: this.closing.then(() => {
        if (this.capture !== capture) return async () => {}
        return this.deps.startPcm((pcm, rate, channels) => this.read(capture, pcm, rate, channels))
      }),
      abort: new AbortController(), sampleRate: 0, filled: 0, weighted: 0, block: new Int16Array(samplesPerFrame),
      blockLength: 0, noise: 60, history: [], nextSegment: 1, nextResult: 1, results: new Map(), pending: new Set(), failures: 0,
    }
    this.capture = capture
    this.emitState(capture, 'starting')
    try {
      await capture.ready
    } catch (error) {
      if (this.capture === capture) this.release(capture)
      const code = (error as { code?: unknown } | null)?.code
      if (typeof code === 'string' && (code.startsWith('PERMISSION_') ||
        ['UNAVAILABLE', 'UNSUPPORTED', 'SOURCE_UNAVAILABLE', 'ASR_UNCONFIGURED', 'BUSY'].includes(code))) {
        throw new AppError(code, '无法启动云端语音采集')
      }
      throw new AppError('ASR_START', '无法启动云端语音采集')
    }
    if (this.capture === capture) this.emitState(capture, 'recording')
    return { ...session }
  }

  async cancel(sessionId: string): Promise<SpeechSession> {
    const capture = this.capture
    if (!capture || capture.session.sessionId !== sessionId) {
      throw new AppError('ASR_SESSION_NOT_FOUND', '语音会话已结束')
    }
    const closing = this.stopCapture(capture)
    this.release(capture)
    this.emitState(capture, 'cancelled')
    await closing
    return { ...capture.session }
  }

  async finish(sessionId: string): Promise<SpeechSession> {
    const capture = this.capture
    if (!capture || capture.session.sessionId !== sessionId) {
      throw new AppError('ASR_SESSION_NOT_FOUND', '语音会话已结束')
    }
    if (capture.finishing) return capture.finishing
    capture.finishing = this.stopCapture(capture).then(async () => {
      await Promise.all(capture.pending)
      if (this.capture === capture) {
        this.emitState(capture, 'completed')
        if (this.capture === capture) this.release(capture)
      }
      return { ...capture.session }
    })
    this.emitState(capture, 'recognizing')
    return capture.finishing
  }

  private stopCapture(capture: Capture) {
    if (capture.stopping) return capture.stopping
    capture.stopping = capture.ready.then(stop => stop(), () => {}).catch(() => {
      throw new AppError('ASR_STOP', '无法停止云端语音采集')
    })
    // A later start still gets a chance to acquire the input if stopping failed.
    this.closing = capture.stopping.catch(() => {})
    return capture.stopping
  }

  private release(capture: Capture) {
    this.capture = undefined
    quietAbort(capture.abort)
    capture.history.length = 0
    capture.segment = undefined
    capture.block.fill(0)
    capture.results.clear()
  }

  private emitState(capture: Capture, state: SpeechSession['state']) {
    capture.session.state = state
    for (const listener of this.stateListeners) {
      if (state !== 'cancelled' && this.capture !== capture) break
      listener({ ...capture.session })
    }
  }

  private read(capture: Capture, pcm: Uint8Array, rate: number, channels: number) {
    if (this.capture !== capture || capture.stopping || !Number.isSafeInteger(rate) || rate <= 0 ||
      !Number.isSafeInteger(channels) || channels <= 0) return
    if (capture.sampleRate !== rate) {
      capture.sampleRate = rate
      capture.filled = 0
      capture.weighted = 0
    }
    const data = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    const frameBytes = channels * 2
    const frames = Math.floor(pcm.byteLength / frameBytes)
    if (!frames) return
    // The capture callback supplies PCM only. Anchor each packet at receipt and
    // preserve sample continuity when consecutive packets arrive together.
    const duration = frames * 1000 / rate
    const chunkStart = Math.max(capture.pcmEnd ?? -Infinity, this.deps.now() - duration)
    capture.pcmEnd = chunkStart + duration
    for (let i = 0; i < frames; i++) {
      const offset = i * frameBytes
      let mono = 0
      for (let channel = 0; channel < channels; channel++) mono += data.getInt16(offset + channel * 2, true)
      mono /= channels
      // Weight by sample overlap to preserve the resampling phase across capture chunks.
      let available = sampleRate
      while (available > 0) {
        capture.frameStart ??= chunkStart + (i + 1 - available / sampleRate) * 1000 / rate
        const weight = Math.min(rate - capture.filled, available)
        capture.weighted += mono * weight
        capture.filled += weight
        available -= weight
        if (capture.filled !== rate) continue
        capture.block[capture.blockLength++] = Math.round(capture.weighted / rate)
        capture.filled = 0
        capture.weighted = 0
        if (capture.blockLength !== samplesPerFrame) continue
        const frame = capture.block
        capture.block = new Int16Array(samplesPerFrame)
        capture.blockLength = 0
        const end = chunkStart + (i + 1 - available / sampleRate) * 1000 / rate
        const clip = { start: capture.frameStart, end }
        capture.frameStart = undefined
        this.segment(capture, frame, clip)
        if (this.capture !== capture || capture.stopping) return
      }
    }
  }

  private segment(capture: Capture, frame: Int16Array, clip: Clip) {
    const rms = level(frame)
    const voiced = rms > Math.max(220, capture.noise * 2.8)
    if (!voiced) capture.noise += (rms - capture.noise) * 0.08
    const timedFrame = { samples: frame, voiceStart: voiced ? clip.start : undefined }
    if (!capture.segment) {
      if (!voiced) {
        capture.history.push(timedFrame)
        if (capture.history.length > padding) capture.history = capture.history.slice(-padding)
        return
      }
      const firstVoice = capture.history.find(previous => previous.voiceStart !== undefined)
      capture.segment = {
        frames: capture.history, leading: capture.history.length, lastVoice: 0,
        clip: { start: firstVoice?.voiceStart ?? clip.start, end: clip.end },
      }
      capture.history = []
    }

    const segment = capture.segment
    segment.frames.push(timedFrame)
    const length = segment.frames.length
    if (voiced) {
      segment.lastVoice = length
      segment.clip.end = clip.end
    }
    const atPause = length - segment.leading >= minFrames && length - segment.lastVoice >= padding
    if (atPause) {
      capture.history = segment.frames.slice(-padding)
      capture.segment = undefined
      const end = Math.max(segment.leading + minFrames, segment.lastVoice + padding)
      this.upload(capture, segment.frames.slice(0, end), segment.clip)
    } else if (length === maxFrames) {
      // Force the cut 200 ms before the end of the WAV. Keep 200 ms before
      // that cut and the look-ahead after it for the next chunk.
      capture.history = segment.frames.slice(-2 * padding)
      capture.segment = undefined
      this.upload(capture, segment.frames, segment.clip)
    }
  }

  private upload(capture: Capture, frames: Frame[], clip: Clip) {
    const index = capture.nextSegment++
    const pending = this.send(capture, index, frames).then(
      text => this.deliver(capture, index, { text, clip }),
      (error: unknown) => {
        if (error instanceof AppError && error.code === 'ASR_AUTH') {
          this.emitError(capture, 'ASR_AUTH', '云端语音识别认证失败')
          if (this.capture === capture) void this.cancel(capture.session.sessionId).catch(() => {})
        } else {
          this.deliver(capture, index, { error: true })
        }
      },
    )
    capture.pending.add(pending)
    void pending.then(() => capture.pending.delete(pending), () => capture.pending.delete(pending))
  }

  private async send(capture: Capture, index: number, frames: Frame[]) {
    const { baseUrl, apiKey, model } = this.deps.config
    const base = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    const boundary = `CinemaSubs-${capture.session.sessionId}-${index}`
    const body = multipart(frames, boundary, model, this.deps.config.language)
    return requestDeadline(async signal => {
      const response = await this.deps.fetch(`${base}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
        signal,
      })
      if (response.status === 401 || response.status === 403) throw new AppError('ASR_AUTH', '云端语音识别认证失败')
      if (!response.ok) throw new AppError(CLOUD_SEGMENT_ERROR, '云端语音识别请求失败')
      const data: { text?: unknown } | null = JSON.parse(await response.text())
      if (typeof data?.text !== 'string') throw new AppError(CLOUD_SEGMENT_ERROR, '云端语音识别响应格式无效')
      return data.text.trim()
    }, 8_000, this.deps, capture.abort.signal)
  }

  private emitError(capture: Capture, code: string, message: string) {
    for (const listener of this.errorListeners) {
      if (this.capture !== capture) break
      listener({ sessionId: capture.session.sessionId, code, message })
    }
  }

  private deliver(capture: Capture, index: number, outcome: Outcome) {
    if (this.capture !== capture) return
    capture.results.set(index, outcome)
    while (this.capture === capture) {
      const id = capture.nextResult
      const next = capture.results.get(id)
      if (!next) break
      capture.results.delete(id)
      capture.nextResult++
      const { sessionId, source } = capture.session
      if ('error' in next) {
        this.emitError(capture, CLOUD_SEGMENT_ERROR, '云端语音识别未能处理这段音频')
        if (++capture.failures === 3) this.emitError(capture, 'CLOUD_ASR_RETRY', '云端语音识别连续失败')
        continue
      }
      capture.failures = 0
      if (next.text) {
        for (const listener of this.resultListeners) {
          if (this.capture !== capture) break
          listener({ sessionId, source, segmentId: String(id), revision: 1, text: next.text, isFinal: true, clip: next.clip })
        }
      }
    }
  }
}
