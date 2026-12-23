import assert from 'node:assert/strict'
import test from 'node:test'
import { CloudRecognizer } from '../src/core/cloudAsr.ts'

function pcm(ms: number, value: number, sampleRate = 16000, channels = 1) {
  const bytes = new Uint8Array(ms * sampleRate / 1000 * channels * 2)
  const data = new DataView(bytes.buffer)
  for (let i = 0; i < bytes.length; i += 2) data.setInt16(i, value, true)
  return bytes
}

test('variable frame boundaries yield a mono 16 kHz WAV with both sides of speech padded', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  let now = 1000
  const requests: { url: string; init: Parameters<import('../src/core/types.ts').FetchLike>[1] }[] = []
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => {} },
    now: () => now,
    fetch: async (url, init) => {
      requests.push({ url, init })
      return { ok: true, status: 200, text: async () => '{"text":"The test line"}' }
    },
    config: { baseUrl: 'https://example.test/v1/', apiKey: 'fixture-credential', model: 'fixture-asr' },
  })
  const heard = Promise.withResolvers<import('../src/core/listenSession.ts').SpeechResult>()
  cloud.onResult(heard.resolve)
  const session = await cloud.start({ source: 'glasses' })
  const send = (bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; i += 4804) {
      const chunk = bytes.subarray(i, i + 4804)
      now += chunk.length / 4 / 48
      feed(chunk, 48000, 2)
    }
  }
  send(pcm(300, 0, 48000, 2))
  const speech = pcm(2000, 6000, 48000, 2)
  const stereo = new DataView(speech.buffer)
  for (let i = 2; i < speech.length; i += 4) stereo.setInt16(i, 2000, true)
  send(speech)
  assert.equal(requests.length, 0)
  send(pcm(200, 0, 48000, 2))
  const { clip, ...result } = await heard.promise
  assert.deepEqual(result, { sessionId: session.sessionId, source: 'glasses', segmentId: '1', revision: 1, text: 'The test line', isFinal: true })
  assert.ok(clip && Math.abs(clip.start - 1300) < 0.01 && Math.abs(clip.end - 3300) < 0.01)
  assert.equal(requests.length, 1)
  const { url, init } = requests[0]
  assert.equal(url, 'https://example.test/v1/audio/transcriptions')
  assert.equal(init?.method, 'POST')
  assert.match(init?.headers?.['Content-Type'] ?? '', /^multipart\/form-data; boundary=/)
  const body = Buffer.from(init?.body as Uint8Array)
  const offset = body.indexOf('RIFF')
  assert.ok(offset >= 0)
  assert.equal(body.toString('ascii', offset + 8, offset + 16), 'WAVEfmt ')
  assert.equal(body.readUInt16LE(offset + 20), 1)
  assert.equal(body.readUInt16LE(offset + 22), 1)
  assert.equal(body.readUInt32LE(offset + 24), 16000)
  assert.equal(body.readUInt32LE(offset + 28), 32000)
  assert.equal(body.readUInt16LE(offset + 32), 2)
  assert.equal(body.readUInt16LE(offset + 34), 16)
  assert.equal(body.toString('ascii', offset + 36, offset + 40), 'data')
  const audioBytes = 16000 * 2 * 2.4
  assert.equal(body.readUInt32LE(offset + 40), audioBytes)
  assert.equal(body.readUInt32LE(offset + 4), audioBytes + 36)
  const samples = offset + 44
  assert.equal(body.readInt16LE(samples + 3199 * 2), 0)
  assert.equal(body.readInt16LE(samples + 3200 * 2), 4000)
  assert.equal(body.readInt16LE(samples + audioBytes - 2), 0)
  for (const field of ['name="file"; filename="audio.wav"', 'name="model"\r\n\r\nfixture-asr',
    'name="languages[]"\r\n\r\nen', 'name="response_format"\r\n\r\njson']) assert.ok(body.includes(field))
  await cloud.cancel(session.sessionId)
})

test('silent and low ambient audio is never sent and speech after a short pause stays together', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  let sent = 0
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => {} },
    now: () => 100,
    config: { baseUrl: 'https://example.test', apiKey: 'fixture-credential', model: 'fixture-asr' },
    fetch: async () => { sent++; return { ok: true, status: 200, text: async () => '{"text":""}' } },
  })
  const session = await cloud.start()
  feed(pcm(9000, 0), 16000, 1)
  feed(pcm(4000, 200), 16000, 1)
  feed(pcm(5000, 340), 16000, 1)
  assert.equal(sent, 0)
  feed(pcm(900, 5000), 16000, 1)
  feed(pcm(200, 340), 16000, 1)
  assert.equal(sent, 0)
  feed(pcm(1000, 5000), 16000, 1)
  feed(pcm(200, 340), 16000, 1)
  assert.equal(sent, 1)
  await cloud.cancel(session.sessionId)
})

test('continuous speech force-cuts at eight seconds, overlaps cuts and publishes out-of-order responses in order', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  const pending: ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<import('../src/core/types.ts').FetchLike>>>>[] = []
  const wavs: Buffer[] = []
  const states: string[] = []
  const events: string[] = []
  const key = 'fixture-credential'
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => {} },
    now: () => 100,
    config: { baseUrl: 'https://example.test/', apiKey: key, model: 'fixture-asr' },
    fetch: async (url, init) => {
      assert.equal(url, 'https://example.test/v1/audio/transcriptions')
      assert.equal(init?.headers?.Authorization, `Bearer ${key}`)
      const body = Buffer.from(init?.body as Uint8Array)
      const start = body.indexOf('RIFF')
      wavs.push(body.subarray(start, start + 44 + body.readUInt32LE(start + 40)))
      const request = Promise.withResolvers<Awaited<ReturnType<import('../src/core/types.ts').FetchLike>>>()
      pending.push(request)
      return request.promise
    },
  })
  cloud.onResult(event => events.push(`${event.segmentId}:${event.text}`))
  cloud.onState(event => states.push(event.state))
  const complete = Promise.withResolvers<void>()
  cloud.onError(event => {
    assert.equal(event.code, 'CLOUD_ASR_SEGMENT_FAILED')
    assert.ok(!event.message.includes(key))
    events.push('error')
  })
  cloud.onResult(event => { if (event.segmentId === '3') complete.resolve() })
  const session = await cloud.start({ source: 'phone' })
  feed(pcm(7600, 4000), 16000, 1)
  feed(pcm(399, 5000), 16000, 1)
  assert.equal(wavs.length, 0)
  feed(pcm(1, 5000), 16000, 1)
  assert.equal(wavs.length, 1)
  feed(pcm(7600, 6000), 16000, 1)
  feed(pcm(2000, 7000), 16000, 1)
  feed(pcm(200, 0), 16000, 1)
  assert.deepEqual(wavs.map(wav => wav.readUInt32LE(40)), [256000, 256000, 83200])
  assert.deepEqual(wavs[0].subarray(-12800), wavs[1].subarray(44, 12844))
  assert.deepEqual(wavs[1].subarray(-12800), wavs[2].subarray(44, 12844))

  const ok = (text: string) => ({ ok: true, status: 200, text: async () => JSON.stringify({ text }) })
  pending[2].resolve(ok('third'))
  pending[1].reject(new Error(key))
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.deepEqual(events, [])
  pending[0].resolve(ok('first'))
  await complete.promise
  assert.deepEqual(events, ['1:first', 'error', '3:third'])
  await cloud.cancel(session.sessionId)
  assert.deepEqual(states, ['starting', 'recording', 'cancelled'])
})

test('cancel stops capture and discards stale packets and in-flight responses', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  let stopped = 0
  let signal: AbortSignal | undefined
  const pending = Promise.withResolvers<Awaited<ReturnType<import('../src/core/types.ts').FetchLike>>>()
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => { stopped++ } },
    now: () => 100,
    config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture-credential', model: 'fixture-asr' },
    fetch: async (_url, init) => { signal = init?.signal; return pending.promise },
  })
  const late: string[] = []
  const off = cloud.onState(event => late.push(event.state))
  off()
  cloud.onResult(event => late.push(event.text))
  cloud.onError(event => late.push(event.message))
  const session = await cloud.start()
  const oldFeed = feed
  feed(pcm(2000, 4000), 16000, 1)
  feed(pcm(200, 0), 16000, 1)
  assert.equal(signal?.aborted, false)
  await cloud.cancel(session.sessionId)
  assert.equal(signal?.aborted, true)
  assert.equal(stopped, 1)
  const next = await cloud.start()
  assert.notEqual(next.sessionId, session.sessionId)
  oldFeed(pcm(8000, 4000), 16000, 1)
  pending.resolve({ ok: true, status: 200, text: async () => '{"text":"stale text"}' })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.deepEqual(late, [])
  await cloud.cancel(next.sessionId)
})

test('finish stops capture, awaits outstanding results, and preserves sample times across five seconds of response delay', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  let now = 10_000
  let stops = 0
  const payload = Promise.withResolvers<string>()
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => { stops++ } },
    now: () => now,
    config: { baseUrl: 'https://example.test', apiKey: 'fixture-credential', model: 'fixture-asr' },
    fetch: async () => ({ ok: true, status: 200, text: () => payload.promise }),
  })
  const heard: { text: string; start?: number; end?: number }[] = []
  const states: string[] = []
  cloud.onResult(result => heard.push({ text: result.text, start: result.clip?.start, end: result.clip?.end }))
  cloud.onState(event => states.push(event.state))
  const session = await cloud.start()
  now += 400
  feed(pcm(400, 0), 16000, 1)
  now += 2000
  feed(pcm(2000, 4000), 16000, 1)
  now += 200
  feed(pcm(200, 0), 16000, 1)

  let finished = false
  const finishing = cloud.finish(session.sessionId).then(result => { finished = true; return result })
  const sameFinish = cloud.finish(session.sessionId)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(stops, 1)
  assert.equal(finished, false)
  feed(pcm(8000, 4000), 16000, 1)
  now += 5000
  payload.resolve('{"text":"Sample speech"}')
  assert.equal((await finishing).state, 'completed')
  assert.deepEqual(await sameFinish, await finishing)
  assert.deepEqual(heard, [{ text: 'Sample speech', start: 10_400, end: 12_400 }])
  assert.deepEqual(states, ['starting', 'recording', 'recognizing', 'completed'])
  const next = await cloud.start()
  await cloud.cancel(next.sessionId)
})

test('timed-out bodies and fetches release later ordered results and three failures emit one retry', async () => {
  let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
  let calls = 0
  const deadlines = new Set<() => void>()
  const signals: AbortSignal[] = []
  const cloud = new CloudRecognizer({
    startPcm: async cb => { feed = cb; return async () => {} },
    now: () => 20_000,
    config: { baseUrl: 'https://example.test', apiKey: 'fixture-credential', model: 'fixture-asr' },
    setTimer: (callback, ms) => { assert.equal(ms, 8000); deadlines.add(callback); return callback },
    clearTimer: callback => { deadlines.delete(callback) },
    fetch: async (_url, init) => {
      if (init?.signal) signals.push(init.signal)
      switch (++calls) {
        case 1: return { ok: true, status: 200, text: () => new Promise<string>(() => {}) }
        case 2: return new Promise(() => {})
        case 3:
        case 4: return { ok: false, status: 500, text: async () => assert.fail('Unexpected error body') }
        default: return { ok: true, status: 200, text: async () => '{"text":"Later result"}' }
      }
    },
  })
  const events: string[] = []
  cloud.onError(event => events.push(event.code))
  cloud.onResult(event => events.push(`${event.segmentId}:${event.text}`))
  const session = await cloud.start()
  for (let i = 0; i < 5; i++) {
    feed(pcm(2000, 4000), 16000, 1)
    feed(pcm(200, 0), 16000, 1)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(events, [])
  assert.equal(deadlines.size, 2)
  for (const timeout of [...deadlines]) timeout()
  await cloud.finish(session.sessionId)
  assert.deepEqual(events, [
    'CLOUD_ASR_SEGMENT_FAILED', 'CLOUD_ASR_SEGMENT_FAILED', 'CLOUD_ASR_SEGMENT_FAILED',
    'CLOUD_ASR_RETRY', 'CLOUD_ASR_SEGMENT_FAILED', '5:Later result',
  ])
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, false, false, false])
  assert.equal(deadlines.size, 0)
})

test('authentication errors terminate capture without reading error bodies or waiting on older segments', async () => {
  for (const status of [401, 403]) {
    let feed!: (bytes: Uint8Array, sampleRate: number, channels: number) => void
    let calls = 0
    let stops = 0
    let firstSignal: AbortSignal | undefined
    const cloud = new CloudRecognizer({
      startPcm: async cb => { feed = cb; return async () => { stops++ } },
      now: () => 100,
      config: { baseUrl: 'https://example.test', apiKey: 'fixture-credential', model: 'fixture-asr' },
      fetch: async (_url, init) => {
        if (++calls === 1) {
          firstSignal = init?.signal
          return new Promise(() => {})
        }
        return { ok: false, status, text: async () => assert.fail('Unexpected error body') }
      },
    })
    const errors: string[] = []
    cloud.onError(event => errors.push(event.code))
    await cloud.start()
    for (let i = 0; i < 2; i++) {
      feed(pcm(2000, 4000), 16000, 1)
      feed(pcm(200, 0), 16000, 1)
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(errors, ['ASR_AUTH'])
    assert.equal(stops, 1)
    assert.equal(firstSignal?.aborted, true)
  }
})
