import assert from 'node:assert/strict'
import test from 'node:test'
import { RealtimeRecognizer, type RealtimeSocket } from '../src/core/realtimeAsr.ts'
import type { SpeechError, SpeechResult, SpeechSession } from '../src/core/listenSession.ts'
import { AppError, type FetchLike } from '../src/core/types.ts'

const sampleRate = 24_000
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const append = 'input_audio_buffer.append'
const commit = 'input_audio_buffer.commit'
const clear = 'input_audio_buffer.clear'
const fixtureKey = 'fixture-credential'
const fixtureSecret = 'fixture-short-lived'
const reply = (status = 200, text = JSON.stringify({ value: fixtureSecret })) => ({
  status, ok: status >= 200 && status < 300, text: async () => text,
})

class FakeSocket implements RealtimeSocket {
  bufferedAmount = 0
  onopen: RealtimeSocket['onopen'] = null
  onmessage: RealtimeSocket['onmessage'] = null
  onerror: RealtimeSocket['onerror'] = null
  onclose: RealtimeSocket['onclose'] = null
  sent: { type: string; audio?: string }[] = []
  closes = 0
  send(text: string) { this.sent.push(JSON.parse(text)) }
  close() { this.closes++; this.onclose?.({}) }
  open() { this.onopen?.({}) }
  event(event: object) { this.onmessage?.({ data: JSON.stringify(event) }) }
  ack(id: string) { this.event({ type: 'input_audio_buffer.committed', item_id: id }) }
  delta(id: string, delta: string) {
    this.event({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, delta })
  }
  complete(id: string, transcript: string) {
    this.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript })
  }
  failed(id: string, error?: object) {
    this.event({ type: 'conversation.item.input_audio_transcription.failed', item_id: id, error })
  }
  count(type: string) { return this.sent.filter(event => event.type === type).length }
  audio() {
    return Buffer.concat(this.sent.filter(event => event.type === append).map(event => Buffer.from(event.audio!, 'base64')))
  }
}

function pcm(ms: number, value: number) {
  const bytes = Buffer.alloc(ms * sampleRate / 1000 * 2)
  for (let i = 0; i < bytes.length; i += 2) bytes.writeInt16LE(value, i)
  return bytes
}

type Deps = ConstructorParameters<typeof RealtimeRecognizer>[0]
type PcmCallback = Parameters<Deps['startPcm']>[0]

function rig(options: { fetch?: FetchLike; micReady?: Promise<void>; micStop?: Promise<void>; model?: string } = {}) {
  let now = 1000
  let input!: PcmCallback
  let starts = 0
  let stops = 0
  const deadlines = new Map<number, { at: number; callback: () => void }>()
  let nextTimer = 0
  const sockets: FakeSocket[] = []
  const connections: { url: string; protocols: string[] }[] = []
  const requests: { url: string; init: Parameters<FetchLike>[1] }[] = []
  const states: SpeechSession[] = []
  const results: SpeechResult[] = []
  const errors: SpeechError[] = []

  const recognizer = new RealtimeRecognizer({
    startPcm: async cb => {
      starts++
      input = cb
      await options.micReady
      return async () => { stops++; await options.micStop }
    },
    fetch: async (url, init) => {
      requests.push({ url, init })
      return options.fetch ? options.fetch(url, init) : reply()
    },
    now: () => now,
    setTimer: (callback, ms) => {
      const id = ++nextTimer
      deadlines.set(id, { at: now + ms, callback })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: id => { deadlines.delete(id as unknown as number) },
    config: { baseUrl: 'https://example.test/v1/', apiKey: fixtureKey, model: options.model },
    openSocket: (url, protocols) => {
      connections.push({ url, protocols })
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
  })
  recognizer.onState(state => states.push(state))
  recognizer.onResult(result => results.push(result))
  recognizer.onError(error => errors.push(error))

  return {
    recognizer, sockets, connections, requests, states, results, errors,
    get starts() { return starts },
    get stops() { return stops },
    get timers() { return deadlines.size },
    advance(ms: number) {
      now += ms
      for (const [id, timer] of deadlines) {
        if (timer.at <= now) {
          deadlines.delete(id)
          timer.callback()
        }
      }
    },
    feed(bytes: Uint8Array, rate = sampleRate, channels = 1, ms = bytes.length / 2 / channels * 1000 / rate, offset?: number) {
      now += ms
      input(bytes, rate, channels, offset)
    },
    async start() {
      const starting = recognizer.start()
      await tick()
      const socket = sockets.at(-1)!
      socket.open()
      return { session: await starting, socket }
    },
  }
}

test('start opens mic and connection concurrently and flushes early audio in order', async () => {
  const mic = Promise.withResolvers<void>()
  const http = Promise.withResolvers<Awaited<ReturnType<FetchLike>>>()
  const r = rig({ micReady: mic.promise, fetch: () => http.promise })
  const starting = r.recognizer.start({ source: 'glasses' })
  await tick()
  assert.equal(r.starts, 1)
  assert.equal(r.requests.length, 1)
  assert.equal(r.sockets.length, 0)
  await assert.rejects(r.recognizer.start(), { code: 'BUSY' })
  const first = pcm(100, 1000), second = pcm(63, -2700)
  r.feed(first)
  http.resolve(reply())
  await tick()
  r.feed(second)
  const socket = r.sockets[0]
  assert.deepEqual(socket.sent, [])
  socket.open()
  assert.deepEqual(socket.audio(), Buffer.concat([first, second]))
  assert.deepEqual(r.states.map(state => state.state), ['starting'])
  mic.resolve()
  const session = await starting
  assert.equal(session.state, 'recording')
  assert.equal(session.source, 'glasses')
  assert.equal(r.timers, 1)

  const body = { session: {
    type: 'transcription',
    audio: { input: {
      format: { type: 'audio/pcm', rate: 24000 },
      transcription: { model: 'gpt-live-transcribe', languages: ['en'], delay: 'low' },
      turn_detection: null,
    } },
  } }
  const request = r.requests[0]
  assert.equal(request.url, 'https://example.test/v1/realtime/client_secrets')
  assert.equal(request.init?.method, 'POST')
  assert.deepEqual(request.init?.headers, { Authorization: 'Bearer ' + fixtureKey, 'Content-Type': 'application/json' })
  assert.deepEqual(JSON.parse(request.init?.body as string), body)
  assert.deepEqual(r.connections, [{
    url: 'wss://example.test/v1/realtime?intent=transcription',
    protocols: ['realtime', 'openai-insecure-api-key.' + fixtureSecret],
  }])
  assert.deepEqual(socket.sent[0], { type: 'session.update', ...body })
  await r.recognizer.cancel(session.sessionId)
  assert.equal(r.timers, 0)
})

test('history retains at most the last ten seconds including a partial frame', async () => {
  const r = rig({ model: 'fixture-model' })
  const starting = r.recognizer.start()
  await tick()
  const discarded = pcm(113, 1000), kept = pcm(10_000, -2000)
  // One capture callback can deliver queued PCM without advancing the fake deadline.
  r.feed(Buffer.concat([discarded, kept]), sampleRate, 1, 0)
  const socket = r.sockets[0]
  socket.open()
  const session = await starting
  assert.deepEqual(socket.audio(), kept)
  assert.equal(socket.count(commit), 1)
  const { session: config } = JSON.parse(r.requests[0].init!.body as string)
  assert.equal(config.audio.input.transcription.model, 'fixture-model')
  await r.recognizer.cancel(session.sessionId)
})

test('deltas accumulate before commit, and out-of-order finals use the voiced bounds for their own turns', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(100, 0))
  r.feed(pcm(200, 4000))
  socket.delta('first', 'First')
  socket.delta('first', ' part')
  assert.equal(socket.count(commit), 0)
  assert.deepEqual(r.results, [
    { sessionId: session.sessionId, source: 'phone', segmentId: 'first', revision: 1, text: 'First', isFinal: false },
    { sessionId: session.sessionId, source: 'phone', segmentId: 'first', revision: 2, text: 'First part', isFinal: false },
  ])

  r.feed(pcm(400, 0))
  socket.ack('first')
  r.feed(pcm(100, 0))
  r.feed(pcm(100, 5000))
  r.feed(pcm(400, 0))
  socket.ack('second')
  socket.ack('second')
  assert.equal(socket.count(commit), 2)
  r.advance(5000)
  socket.complete('second', ' Second part ')
  socket.delta('first', ' here')
  socket.complete('first', 'First part here.')
  socket.delta('first', ' late')
  socket.complete('second', 'late')
  assert.deepEqual(r.results.slice(2).map(({ segmentId, revision, text, isFinal, clip }) =>
    ({ segmentId, revision, text, isFinal, clip })), [
    { segmentId: 'second', revision: 1, text: 'Second part', isFinal: true, clip: { start: 1800, end: 1900 } },
    { segmentId: 'first', revision: 3, text: 'First part here', isFinal: false, clip: undefined },
    { segmentId: 'first', revision: 4, text: 'First part here.', isFinal: true, clip: { start: 1100, end: 1300 } },
  ])
  assert.equal((await r.recognizer.finish(session.sessionId)).state, 'completed')
})

test('completion before ack preserves the clip and empty or failed items settle silently', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  for (let i = 0; i < 3; i++) {
    r.feed(pcm(100, 4000))
    r.feed(pcm(400, 0))
  }
  socket.complete('early', 'Early final')
  socket.complete('empty', '  ')
  socket.failed('failed')
  socket.delta('failed', 'ignored')
  assert.deepEqual(r.results, [])
  const finishing = r.recognizer.finish(session.sessionId)
  await tick()
  socket.ack('early')
  socket.ack('empty')
  socket.ack('failed')
  socket.complete('failed', 'ignored')
  assert.equal((await finishing).state, 'completed')
  assert.deepEqual(r.results.map(({ segmentId, text, clip }) => ({ segmentId, text, clip })), [
    { segmentId: 'early', text: 'Early final', clip: { start: 1000, end: 1100 } },
  ])
  assert.deepEqual(r.errors, [])
})

test('48 kHz stereo downmix preserves sample count and phase across odd chunks', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  const stereo = Buffer.alloc(4 * 4807)
  const expected = Buffer.alloc(2 * Math.floor(4807 / 2))
  for (let i = 0; i < 4807; i++) {
    stereo.writeInt16LE(1000 + i * 2, i * 4)
    stereo.writeInt16LE(-200 + i * 4, i * 4 + 2)
    if (i % 2) expected.writeInt16LE(Math.round(400 + (i - 0.5) * 3), i - 1)
  }
  // Vary boundaries over incomplete interleaved samples as well as odd frame counts.
  for (let i = 0; i < stereo.length; i += 403) r.feed(stereo.subarray(i, i + 403), 48000, 2)
  const finishing = r.recognizer.finish(session.sessionId)
  await tick()
  assert.deepEqual(socket.audio(), expected)
  assert.equal(socket.count(commit), 1)
  socket.ack('stereo')
  socket.complete('stereo', 'Stereo')
  assert.equal((await finishing).state, 'completed')
})

test('overlap-weighted upsampling handles a non-integer ratio', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  for (const value of [-10, 50, 24, -12]) {
    const bytes = Buffer.alloc(2)
    bytes.writeInt16LE(value)
    r.feed(bytes, 16_000)
  }
  await r.recognizer.finish(session.sessionId)
  const audio = socket.audio()
  assert.equal(audio.length, 12)
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => audio.readInt16LE(i * 2)), [-10, 20, 50, 24, 6, -12])
})

test('appends encode all three base64 padding cases and omit empty appends', async () => {
  const r = rig()
  for (const sampleCount of [0, 3, 2, 1]) {
    const { socket, session } = await r.start()
    const bytes = Buffer.from([0x80, 0xff, 0x00, 0x0f, 0xaa, 0x55]).subarray(0, sampleCount * 2)
    r.feed(bytes)
    await r.recognizer.finish(session.sessionId)
    const appends = socket.sent.filter(event => event.type === append)
    assert.deepEqual(appends.map(event => event.audio), sampleCount ? [bytes.toString('base64')] : [])
    assert.equal(socket.count(commit), 0)
  }
})

test('speech pause commits at 400 ms and appends the trailing silence', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  const speech = pcm(20, 5000), silence = pcm(400, 0)
  r.feed(speech)
  r.feed(silence.subarray(0, -2))
  assert.equal(socket.count(commit), 0)
  r.feed(silence.subarray(-2))
  assert.equal(socket.count(commit), 1)
  assert.equal(socket.sent.at(-1)?.type, commit)
  assert.deepEqual(socket.audio(), Buffer.concat([speech, silence]))
  await r.recognizer.cancel(session.sessionId)
})

test('ten seconds of continuous voice forces a commit, with 100 ms appends', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(9980, -4000))
  assert.equal(socket.count(commit), 0)
  r.feed(pcm(20, -4000))
  assert.equal(socket.count(commit), 1)
  const audio = socket.sent.filter(event => event.type === append)
  assert.equal(audio.length, 100)
  assert.ok(audio.every(event => event.audio?.length === 6400))
  await r.recognizer.cancel(session.sessionId)
})

test('a partial startup frame preserves the exact forced commit boundary', async () => {
  const r = rig()
  const starting = r.recognizer.start()
  await tick()
  r.feed(pcm(13, 4000))
  const socket = r.sockets[0]
  socket.open()
  const session = await starting
  r.feed(pcm(9986, 4000))
  assert.equal(socket.count(commit), 0)
  r.feed(pcm(1, 4000))
  assert.equal(socket.count(commit), 1)
  assert.equal(socket.audio().byteLength, 10 * 24_000 * 2)
  await r.recognizer.cancel(session.sessionId)
})

test('silence is sent and cleared every ten seconds without committing', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(9980, 0))
  assert.equal(socket.count(clear), 0)
  r.feed(pcm(20, 0))
  assert.equal(socket.sent.at(-1)?.type, clear)
  r.feed(pcm(10_000, 180))
  assert.equal(socket.count(clear), 2)
  await r.recognizer.finish(session.sessionId)
  assert.equal(socket.audio().byteLength, 20 * 24_000 * 2)
  assert.equal(socket.count(commit), 0)
})

test('client-secret failures stop the mic and use fixed errors without reading HTTP error bodies', async () => {
  for (const [status, code, message] of [
    [401, 'ASR_AUTH', '实时语音识别认证失败'],
    [403, 'ASR_AUTH', '实时语音识别认证失败'],
    [429, 'ASR_QUOTA', '实时语音识别请求额度不足'],
    [500, 'ASR_NETWORK', '实时语音识别连接失败'],
  ] as const) {
    let reads = 0
    const r = rig({ fetch: async () => ({ ok: false, status, text: async () => { reads++; return 'fixture private body' } }) })
    await assert.rejects(r.recognizer.start(), { code, message })
    await tick()
    assert.equal(r.stops, 1)
    assert.equal(reads, 0)
    assert.deepEqual(r.sockets, [])
    assert.equal(r.timers, 0)
  }
  for (const fetch of [
    async () => { throw new AppError('ASR_AUTH', fixtureKey) },
    async () => reply(200, fixtureSecret),
  ]) {
    const r = rig({ fetch })
    await assert.rejects(r.recognizer.start(), { code: 'ASR_NETWORK', message: '实时语音识别连接失败' })
  }
})

test('one eight-second deadline covers the HTTP body and socket handshake', async () => {
  const body = Promise.withResolvers<string>()
  const r = rig({ fetch: async () => ({ ...reply(), text: () => body.promise }) })
  const starting = r.recognizer.start()
  const rejected = assert.rejects(starting, { code: 'ASR_NETWORK' })
  await tick()
  r.advance(5000)
  body.resolve(JSON.stringify({ value: fixtureSecret }))
  await tick()
  const socket = r.sockets[0]
  r.advance(2999)
  assert.equal(socket.closes, 0)
  r.advance(1)
  await rejected
  assert.equal(r.requests[0].init?.signal?.aborted, true)
  assert.equal(socket.closes, 1)
  assert.equal(r.stops, 1)
})

test('startup deadline aborts stalled HTTP and a late reply cannot open a socket', async () => {
  const response = Promise.withResolvers<Awaited<ReturnType<FetchLike>>>()
  const r = rig({ fetch: () => response.promise })
  const starting = r.recognizer.start()
  const rejected = assert.rejects(starting, { code: 'ASR_NETWORK' })
  await tick()
  r.advance(8000)
  await rejected
  response.resolve(reply())
  await tick()
  assert.equal(r.requests[0].init?.signal?.aborted, true)
  assert.equal(r.stops, 1)
  assert.deepEqual(r.sockets, [])
})

test('socket failure after opening still rejects start while mic readiness is pending', async () => {
  const mic = Promise.withResolvers<void>()
  const r = rig({ micReady: mic.promise })
  const starting = r.recognizer.start()
  const rejected = assert.rejects(starting, { code: 'ASR_NETWORK' })
  await tick()
  const socket = r.sockets[0]
  socket.open()
  await tick()
  socket.onerror?.({ message: fixtureSecret })
  await tick()
  r.advance(3000)
  await rejected
  mic.resolve()
  await tick()
  assert.equal(r.stops, 1)
  assert.equal(socket.closes, 1)
  assert.deepEqual(r.errors, [])
})

test('microphone startup and stop errors keep the host-code mapping with fixed messages', async () => {
  for (const [cause, code] of [[new AppError('PERMISSION_DENIED', fixtureKey), 'PERMISSION_DENIED'],
    [new Error(fixtureKey), 'ASR_START']] as const) {
    const mic = Promise.withResolvers<void>()
    const r = rig({ micReady: mic.promise })
    const starting = r.recognizer.start()
    const rejected = assert.rejects(starting, { code, message: '无法启动实时语音采集' })
    await tick()
    mic.reject(cause)
    await rejected
    assert.equal(r.sockets[0].closes, 1)
  }
  const mic = Promise.withResolvers<void>()
  const r = rig({ micStop: mic.promise })
  const { socket, session } = await r.start()
  const finishing = r.recognizer.finish(session.sessionId)
  const rejected = assert.rejects(finishing, { code: 'ASR_STOP', message: '无法停止实时语音采集' })
  mic.reject(new Error(fixtureKey))
  await rejected
  assert.equal(socket.closes, 1)
})

test('unexpected close or fatal server error releases a recording exactly once', async () => {
  for (const cause of ['close', 'server']) {
    const r = rig()
    const { session, socket } = await r.start()
    const disconnected = socket.onclose
    const staleMessage = socket.onmessage
    if (cause === 'close') disconnected?.({})
    else socket.event({ type: 'error', error: { code: fixtureKey, message: fixtureSecret } })
    disconnected?.({})
    staleMessage?.({ data: '{"type":"conversation.item.input_audio_transcription.delta","item_id":"late","delta":"late"}' })
    assert.deepEqual(r.errors, [{ sessionId: session.sessionId, code: 'ASR_NETWORK', message: '实时语音识别连接失败' }])
    assert.deepEqual(r.results, [])
    await assert.rejects(r.recognizer.cancel(session.sessionId), { code: 'ASR_SESSION_NOT_FOUND' })
    assert.equal(r.stops, 1)
    assert.equal(socket.closes, 1)
    const next = await r.start()
    await r.recognizer.cancel(next.session.sessionId)
  }
})

test('cancel during start releases the opening socket, then stops a late mic handle', async () => {
  const mic = Promise.withResolvers<void>()
  const r = rig({ micReady: mic.promise })
  const starting = r.recognizer.start()
  await tick()
  const socket = r.sockets[0]
  const staleOpen = socket.onopen
  const cancelled = r.recognizer.cancel(r.states[0].sessionId)
  assert.equal((await starting).state, 'cancelled')
  assert.equal(socket.closes, 1)
  assert.equal(r.stops, 0)
  staleOpen?.({})
  assert.deepEqual(socket.sent, [])
  mic.resolve()
  assert.equal((await cancelled).state, 'cancelled')
  assert.equal(r.stops, 1)
  assert.equal(r.timers, 0)
  assert.deepEqual(r.states.map(state => state.state), ['starting', 'cancelled'])
})

test('next start waits for the previous mic stop to settle after cancel', async () => {
  const stop = Promise.withResolvers<void>()
  const r = rig({ micStop: stop.promise })
  const { socket, session } = await r.start()
  const cancelling = r.recognizer.cancel(session.sessionId)
  const next = r.recognizer.start()
  await tick()
  assert.equal(socket.closes, 1)
  assert.equal(r.stops, 1)
  assert.equal(r.starts, 1)
  assert.equal(r.requests.length, 1)
  stop.resolve()
  await cancelling
  await tick()
  assert.equal(r.starts, 2)
  r.sockets[1].open()
  await r.recognizer.cancel((await next).sessionId)
})

test('finish commits pending speech and closes at three seconds when a completion is missing', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(140, 5000))
  const staleMessage = socket.onmessage
  let closesAtCompleted: number | undefined
  r.recognizer.onState(state => {
    if (state.state === 'completed') closesAtCompleted = socket.closes
  })
  const finishing = r.recognizer.finish(session.sessionId)
  const sameFinish = r.recognizer.finish(session.sessionId)
  await tick()
  assert.equal(r.stops, 1)
  assert.equal(socket.sent.at(-1)?.type, commit)
  assert.equal(socket.count(commit), 1)
  assert.equal(socket.audio().length, pcm(140, 0).length)
  socket.ack('missing')
  r.advance(2999)
  assert.equal(socket.closes, 0)
  r.advance(1)
  assert.equal((await finishing).state, 'completed')
  assert.deepEqual(await sameFinish, await finishing)
  staleMessage?.({ data: '{"type":"conversation.item.input_audio_transcription.completed","item_id":"missing","transcript":"late"}' })
  assert.deepEqual(r.results, [])
  assert.deepEqual(r.states.map(state => state.state), ['starting', 'recording', 'recognizing', 'completed'])
  assert.equal(closesAtCompleted, 0)
  assert.equal(socket.closes, 1)
  assert.equal(r.timers, 0)
})

test('item and top-level errors use fixed quota and auth messages', async () => {
  for (const type of ['error', 'conversation.item.input_audio_transcription.failed']) {
    for (const [detail, code, message] of [
      [{ code: 'insufficient_quota' }, 'ASR_QUOTA', '实时语音识别请求额度不足'],
      [{ code: 429, type: 'rate_limit_exceeded' }, 'ASR_QUOTA', '实时语音识别请求额度不足'],
      [{ code: 'invalid_api_key' }, 'ASR_AUTH', '实时语音识别认证失败'],
      [{ type: 'authentication_error' }, 'ASR_AUTH', '实时语音识别认证失败'],
    ] as const) {
      const r = rig()
      const { socket, session } = await r.start()
      r.feed(pcm(100, 4000))
      r.feed(pcm(400, 0))
      socket.event({ type, item_id: 'first', error: { ...detail, message: 'private fixture detail' } })
      assert.deepEqual(r.errors, [{ sessionId: session.sessionId, code, message }])
      assert.equal(socket.closes, 1)
      await assert.rejects(r.recognizer.cancel(session.sessionId), { code: 'ASR_SESSION_NOT_FOUND' })
      assert.equal(r.timers, 0)
    }
  }
})

test('completion resets the count of consecutive failed transcriptions', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  for (let i = 0; i < 6; i++) {
    r.feed(pcm(100, 4000))
    r.feed(pcm(400, 0))
    const id = String(i)
    if (i === 2) socket.complete(id, '')
    else {
      socket.failed(id, { code: { code: 'insufficient_quota' }, type: 429 })
      socket.failed(id)
    }
    if (i < 5) {
      assert.deepEqual(r.errors, [])
      socket.ack(id)
    }
  }
  assert.deepEqual(r.errors, [{ sessionId: session.sessionId, code: 'ASR_NETWORK', message: '实时语音识别连接失败' }])
  await assert.rejects(r.recognizer.finish(session.sessionId), { code: 'ASR_SESSION_NOT_FOUND' })
})

test('offset timing follows sample position through a stall, burst, gap and lower delay', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(100, 4000), sampleRate, 1, 100, 0)
  r.feed(pcm(100, 4000), sampleRate, 1, 2100, 2400)
  r.feed(pcm(100, 4000), sampleRate, 1, 0, 7200)
  r.feed(pcm(400, 0), sampleRate, 1, 0, 9600)
  socket.ack('burst')
  socket.complete('burst', 'Fixture burst')
  r.feed(pcm(100, 4000), sampleRate, 1, 100, 55_200)
  r.feed(pcm(400, 0), sampleRate, 1, 400)
  socket.ack('caught-up')
  socket.complete('caught-up', 'Fixture recovery')
  r.feed(pcm(100, 4000), sampleRate, 1, 300, 67_200)
  r.feed(pcm(400, 0), sampleRate, 1, 400, 69_600)
  socket.ack('offset-resumed')
  socket.complete('offset-resumed', 'Fixture offset resumed')
  assert.deepEqual(r.results.map(result => result.clip), [
    { start: 1000, end: 1400 }, { start: 3200, end: 3300 }, { start: 3700, end: 3800 },
  ])
  await r.recognizer.cancel(session.sessionId)
})

test('offset rollback and rate change restart timing without reversing a voiced bound', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(100, 4000), sampleRate, 1, 100, 24_000)
  r.feed(pcm(100, 4000), sampleRate, 1, 0, 0)
  // The new rate and greater offset must produce a new origin.
  r.feed(pcm(200, 4000), 48_000, 1, 0, 4800)
  r.feed(pcm(800, 0), 48_000, 1, 400, 9600)
  socket.ack('reset')
  socket.complete('reset', 'Fixture reset')
  assert.deepEqual(r.results.map(result => result.clip), [{ start: 1000, end: 1100 }])
  r.feed(pcm(200, 4000), 48_000, 1, 100, 24_000)
  r.feed(pcm(800, 0), 48_000, 1, 400, 28_800)
  socket.ack('after-reset')
  socket.complete('after-reset', 'Fixture continuation')
  assert.deepEqual(r.results.at(-1)?.clip, { start: 1400, end: 1500 })
  await r.recognizer.cancel(session.sessionId)
})

test('offsets in another unit are ignored instead of freezing the clock', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  // The host counts packets, not frames.
  for (let i = 0; i < 20; i++) r.feed(pcm(100, 0), sampleRate, 1, 100, i)
  for (let i = 20; i < 23; i++) r.feed(pcm(100, 4000), sampleRate, 1, 100, i)
  for (let i = 23; i < 27; i++) r.feed(pcm(100, 0), sampleRate, 1, 100, i)
  socket.ack('packets')
  socket.complete('packets', 'Fixture packets')
  assert.deepEqual(r.results.map(result => result.clip), [{ start: 3000, end: 3300 }])
  await r.recognizer.cancel(session.sessionId)
})

test('timestamps without offsets recover when callback delivery returns to real time', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  r.feed(pcm(100, 4000), sampleRate, 1, 2100)
  r.feed(pcm(100, 4000), sampleRate, 1, 0)
  r.feed(pcm(400, 0), sampleRate, 1, 0)
  socket.ack('burst')
  socket.complete('burst', 'Fixture burst')
  r.feed(pcm(100, 4000))
  r.feed(pcm(400, 0))
  socket.ack('live')
  socket.complete('live', 'Fixture live')
  assert.deepEqual(r.results.map(result => result.clip), [
    { start: 3000, end: 3200 }, { start: 3100, end: 3200 },
  ])
  await r.recognizer.cancel(session.sessionId)
})

test('another turn\'s progress cannot extend an unanswered commit deadline', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  for (let i = 0; i < 2; i++) {
    r.feed(pcm(100, 4000))
    r.feed(pcm(400, 0))
  }
  socket.ack('first')
  r.advance(7999)
  socket.delta('first', 'Fixture progress')
  assert.deepEqual(r.errors, [])
  r.advance(1)
  assert.deepEqual(r.errors, [{ sessionId: session.sessionId, code: 'ASR_NETWORK', message: '实时语音识别连接失败' }])
  assert.equal(r.timers, 0)
})

test('a delta before commit or terminal event before ack satisfies the response watchdog', async () => {
  const r = rig()
  const { socket, session } = await r.start()
  for (const id of ['delta', 'completed', 'failed']) {
    r.feed(pcm(100, 4000))
    if (id === 'delta') socket.delta(id, 'Fixture delta')
    r.feed(pcm(400, 0))
    if (id === 'completed') socket.complete(id, 'Fixture done')
    if (id === 'failed') socket.failed(id)
  }
  r.advance(8000)
  assert.deepEqual(r.errors, [])
  await r.recognizer.cancel(session.sessionId)
  assert.equal(r.timers, 0)
})

test('ten seconds without non-zero PCM detects missing input and zero PCM', async () => {
  for (const zeroPcm of [false, true]) {
    const r = rig()
    const { session } = await r.start()
    r.advance(5000)
    if (zeroPcm) r.feed(pcm(100, 0), sampleRate, 1, 0)
    r.advance(4999)
    assert.deepEqual(r.errors, [])
    r.advance(1)
    assert.deepEqual(r.errors, [{ sessionId: session.sessionId, code: 'ASR_SILENT', message: '麦克风没有声音' }])
    assert.equal(r.timers, 0)
  }
})

test('quiet non-zero stereo samples postpone silence detection and finish disarms it', async () => {
  const stop = Promise.withResolvers<void>()
  const r = rig({ micStop: stop.promise })
  const { session } = await r.start()
  r.advance(9999)
  const stereo = Buffer.alloc(4)
  stereo.writeInt16LE(1, 0)
  stereo.writeInt16LE(-1, 2)
  r.feed(stereo, sampleRate, 2, 0)
  r.advance(1)
  r.advance(9998)
  assert.deepEqual(r.errors, [])
  const finishing = r.recognizer.finish(session.sessionId)
  r.advance(1)
  assert.deepEqual(r.errors, [])
  assert.equal(r.timers, 0)
  stop.resolve()
  await finishing
})

test('delayed applies only to early audio and queued turns, including deltas before commit', async () => {
  for (const preConnectMs of [1000, 1001]) {
    const r = rig()
    const starting = r.recognizer.start()
    await tick()
    r.feed(pcm(preConnectMs, 4000))
    const socket = r.sockets[0]
    socket.open()
    const session = await starting
    socket.delta('early', 'Fixture early')
    r.feed(pcm(400, 0))
    socket.bufferedAmount = 64_001
    r.feed(pcm(100, 4000))
    socket.bufferedAmount = 0
    socket.delta('queued', 'Fixture queued')
    r.feed(pcm(400, 0))
    socket.bufferedAmount = 64_000
    r.feed(pcm(100, 4000))
    socket.delta('live', 'Fixture live')
    r.feed(pcm(400, 0))
    assert.deepEqual(r.results.map(result => result.delayed), [preConnectMs > 1000 ? true : undefined, true, undefined])
    for (const id of ['early', 'queued', 'live']) socket.ack(id)
    for (const id of ['live', 'queued', 'early']) socket.complete(id, 'Fixture final')
    assert.deepEqual(r.results.slice(3).map(result => [result.segmentId, Object.hasOwn(result, 'delayed'), result.clip]), [
      ['live', false, { start: 1900 + preConnectMs, end: 2000 + preConnectMs }],
      ['queued', false, { start: 1400 + preConnectMs, end: 1500 + preConnectMs }],
      ['early', false, { start: 1000, end: 1000 + preConnectMs }],
    ])
    await r.recognizer.cancel(session.sessionId)
  }
})

test('startup rejection and released-session commands wait up to three seconds for mic stop', async () => {
  const stop = Promise.withResolvers<void>()
  const r = rig({ micStop: stop.promise, fetch: async () => reply(429) })
  let settled = 0
  const starting = assert.rejects(r.recognizer.start(), { code: 'ASR_QUOTA' }).then(() => settled++)
  await tick()
  const id = r.states[0].sessionId
  const cancelling = assert.rejects(r.recognizer.cancel(id), { code: 'ASR_SESSION_NOT_FOUND' }).then(() => settled++)
  const finishing = assert.rejects(r.recognizer.finish(id), { code: 'ASR_SESSION_NOT_FOUND' }).then(() => settled++)
  r.advance(2999)
  await tick()
  assert.equal(settled, 0)
  assert.equal(r.stops, 1)
  r.advance(1)
  await Promise.all([starting, cancelling, finishing])
  assert.equal(settled, 3)
  assert.equal(r.timers, 0)
  stop.resolve()
})

test('startup rejection and released-session commands settle as soon as the mic stops', async () => {
  const stop = Promise.withResolvers<void>()
  const r = rig({ micStop: stop.promise, fetch: async () => reply(401) })
  let settled = 0
  const starting = assert.rejects(r.recognizer.start(), { code: 'ASR_AUTH' }).then(() => settled++)
  await tick()
  const id = r.states[0].sessionId
  const cancelling = assert.rejects(r.recognizer.cancel(id), { code: 'ASR_SESSION_NOT_FOUND' }).then(() => settled++)
  const finishing = assert.rejects(r.recognizer.finish(id), { code: 'ASR_SESSION_NOT_FOUND' }).then(() => settled++)
  await tick()
  assert.equal(settled, 0)
  stop.resolve()
  await Promise.all([starting, cancelling, finishing])
  assert.equal(settled, 3)
  assert.equal(r.stops, 1)
  assert.equal(r.timers, 0)
})
