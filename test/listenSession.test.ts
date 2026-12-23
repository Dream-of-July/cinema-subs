import assert from 'node:assert/strict'
import test from 'node:test'
import { ListenSession, type Recognizer, type SpeechError, type SpeechResult, type SpeechSession } from '../src/core/listenSession.ts'
import type { Heard } from '../src/core/types.ts'

function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  return { promise, resolve, reject }
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function harness(clipMs?: number, micStopped?: Promise<void>) {
  const starts: ReturnType<typeof deferred<SpeechSession>>[] = []
  const options: unknown[] = []
  const finishes: ReturnType<typeof deferred<SpeechSession>>[] = []
  const calls: string[] = []
  const cancelled: string[] = []
  const resultListeners = new Set<(event: SpeechResult) => void>()
  const stateListeners = new Set<(event: SpeechSession) => void>()
  const errorListeners = new Set<(event: SpeechError) => void>()
  const recognizer: Recognizer = {
    start: opts => {
      options.push(opts)
      calls.push('start')
      assert.deepEqual([resultListeners.size, stateListeners.size, errorListeners.size], [1, 1, 1])
      const start = deferred<SpeechSession>()
      starts.push(start)
      return start.promise
    },
    finish: sessionId => {
      calls.push(`finish:${sessionId}`)
      const finish = deferred<SpeechSession>()
      finishes.push(finish)
      return finish.promise
    },
    cancel: async sessionId => {
      cancelled.push(sessionId)
      if (micStopped) await micStopped
      return { sessionId, state: 'cancelled' }
    },
    onResult: fn => { resultListeners.add(fn); return () => { resultListeners.delete(fn) } },
    onState: fn => { stateListeners.add(fn); return () => { stateListeners.delete(fn) } },
    onError: fn => { errorListeners.add(fn); return () => { errorListeners.delete(fn) } },
  }
  const heard: Heard[] = []
  const statuses: { state: string; code?: string; message?: string }[] = []
  const timers = new Map<number, { callback: () => void; delay: number }>()
  let timerId = 0
  let now = 0
  const session = new ListenSession({
    recognizer, clipMs, now: () => now,
    setTimer: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId },
    clearTimer: id => { timers.delete(id) },
    onHeard: event => heard.push(event), onStatus: event => statuses.push(event),
  })
  const state = (sessionId: string, state: SpeechSession['state'] = 'recording'): SpeechSession => ({ sessionId, state, source: 'glasses' })
  const start = () => session.start({ source: 'glasses', language: 'en-US' })
  const result = (sessionId: string, segmentId: string, revision: number, text: string, isFinal = true, clip?: Heard['clip'], delayed?: boolean) => {
    for (const fn of resultListeners) fn({ ...state(sessionId), segmentId, revision, text, isFinal, clip, delayed })
  }
  const event = (sessionId: string, value: SpeechSession['state']) => {
    for (const fn of stateListeners) fn(state(sessionId, value))
  }
  const error = (sessionId: string, code: string) => {
    for (const fn of errorListeners) fn({ sessionId, code, message: 'sample error' })
  }
  return {
    session, start, starts, options, cancelled, heard, statuses, timers, result, event, error, calls, finishes, state,
    fire: (delay: number) => {
      const entry = [...timers].find(([, timer]) => timer.delay === delay)
      assert.ok(entry, `Expected a timer for ${delay} ms`)
      timers.delete(entry[0])
      entry[1].callback()
    },
    now: (value: number) => { now = value },
    opened: (index: number, id: string, value?: SpeechSession['state']) => starts[index].resolve(state(id, value)),
  }
}

test('events before start returns are matched by session and retain their receipt time', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.now(20)
  h.result('previous', '1', 1, 'stale')
  h.result('live', '1', 2, 'current')
  h.result('live', '1', 2, 'duplicate')
  h.result('live', '1', 3, 'late update', false)
  h.event('live', 'completed')
  h.now(25)
  h.opened(0, 'live')
  await opening
  await settle()
  assert.deepEqual(h.options, [{ source: 'glasses', language: 'en-US' }, { source: 'glasses', language: 'en-US' }])
  h.opened(1, 'next')
  await settle()
  h.result('live', '2', 4, 'old')
  assert.deepEqual(h.heard.map(entry => [entry.text, entry.at]), [['current', 20]])
  await h.session.stop()
})

test('recoverable errors restart and back off progressively, with a cap and reset after recognition', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'live')
  await opening
  h.error('live', 'ASR_TRANSIENT')
  await settle()
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.cancelled, ['live'])

  for (const [i, delay] of [500, 1000, 2000, 4000, 8000, 8000].entries()) {
    h.starts[i + 1].reject(Object.assign(new Error('fixture error'), { code: 'ASR_TRANSIENT' }))
    await settle()
    assert.equal(h.statuses.at(-1)?.state, 'retrying')
    assert.equal(h.statuses.at(-1)?.code, 'ASR_TRANSIENT')
    const [id, timer] = [...h.timers][0]
    assert.equal(timer.delay, delay)
    h.timers.delete(id)
    timer.callback()
    await settle()
  }
  h.opened(7, 'healthy')
  await settle()
  h.result('healthy', '1', 1, 'speech')
  h.error('healthy', 'ASR_TRANSIENT')
  await settle()
  h.starts[8].reject(new Error('fixture error'))
  await settle()
  assert.equal([...h.timers.values()][0].delay, 500)
  await h.session.stop()
  assert.equal(h.timers.size, 0)
})

test('terminal recognition errors surface immediately, while a cloud segment error keeps capture alive', async () => {
  for (const code of ['PERMISSION_DENIED', 'UNAVAILABLE', 'UNSUPPORTED', 'SOURCE_UNAVAILABLE', 'ASR_AUTH']) {
    const h = harness()
    const opening = h.start()
    await settle()
    h.opened(0, 'live')
    await opening
    h.error('live', 'CLOUD_ASR_SEGMENT_FAILED')
    h.result('live', 'next', 1, 'later cloud result')
    await settle()
    assert.equal(h.heard.at(-1)?.text, 'later cloud result')
    h.error('live', code)
    await settle()
    assert.equal(h.statuses.at(-1)?.code, code)
    assert.equal(h.statuses.at(-1)?.state, 'error')
    assert.equal(h.timers.size, 0)
    assert.equal(h.starts.length, 1)
    assert.deepEqual(h.cancelled, ['live'])
  }
})

test('stopping suppresses all later callbacks, including stale startup', async () => {
  const h = harness()
  const first = h.start()
  await settle()
  h.result('first', '1', 1, 'buffered before stop')
  const stopping = h.session.stop()
  const second = h.start()
  await settle()
  assert.equal(h.starts.length, 1)
  h.opened(0, 'first')
  await first
  await stopping
  await settle()
  h.opened(1, 'second')
  await second
  assert.deepEqual(h.heard, [])
  assert.deepEqual(h.cancelled, ['first'])

  h.result('second', 'one', 1, 'in flight')
  const stopped = h.session.stop()
  assert.equal(h.statuses.at(-1)?.state, 'stopped')
  const snapshot = [h.heard.length, h.statuses.length]
  h.result('second', 'two', 1, 'too late')
  h.event('second', 'completed')
  h.error('second', 'ASR_TRANSIENT')
  await stopped
  await settle()
  assert.deepEqual([h.heard.length, h.statuses.length], snapshot)
  assert.equal(h.starts.length, 2)
})

test('an unfinished segment is heard as final when the host completes the session', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'one')
  await opening
  h.result('one', '1', 1, 'never marked final', false)
  h.event('one', 'completed')
  await settle()
  h.opened(1, 'two')
  await settle()
  await h.session.stop()
  assert.deepEqual(h.heard.map(item => [item.text, item.isFinal]), [['never marked final', false], ['never marked final', true]])
})

function failure(code: string) {
  return Object.assign(new Error('fixture error'), { code })
}

test('recording deadline calls finish and uses the cutoff rather than the response time', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.now(100)
  h.event('one', 'recording')
  h.now(200)
  h.opened(0, 'one')
  await opening
  h.result('one', 'empty', 1, ' ', false)
  h.now(10_100)
  h.fire(9900)
  assert.deepEqual(h.calls, ['start', 'finish:one'])
  h.now(10_150)
  h.event('one', 'recognizing')
  h.event('one', 'completed')
  h.now(14_000)
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'A complete recording' })
  await settle()
  assert.deepEqual(h.heard.at(-1), {
    id: 'one:finish', text: 'A complete recording', isFinal: true, at: 14_000, clip: { start: 100, end: 10_100 },
  })
  assert.deepEqual(h.calls, ['start', 'finish:one', 'start'])
  h.opened(1, 'two')
  await h.session.stop()
})

test('early automatic completion reads the transcript before starting again', async () => {
  const h = harness(1500)
  const opening = h.start()
  await settle()
  h.now(50)
  h.event('one', 'recording')
  h.now(500)
  h.event('one', 'recognizing')
  h.now(700)
  h.event('one', 'completed')
  h.now(800)
  h.opened(0, 'one', 'completed')
  await opening
  assert.deepEqual(h.calls, ['start', 'finish:one'])
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'Finished automatically' })
  await settle()
  assert.deepEqual(h.calls, ['start', 'finish:one', 'start'])
  assert.deepEqual(h.heard[0].clip, { start: 50, end: 500 })
  assert.equal(h.heard[0].at, 800)
  h.opened(1, 'two')
  await h.session.stop()
})

test('no speech continues without error and rate-limits immediately failed sessions', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.starts[0].reject(failure('ASR_NO_SPEECH'))
  await opening
  assert.deepEqual(h.calls, ['start'])
  h.now(250)
  h.fire(250)
  await settle()
  h.opened(1, 'two')
  await settle()
  h.now(10_250)
  h.fire(10_000)
  h.finishes[0].reject(failure('ASR_NO_SPEECH'))
  await settle()
  assert.deepEqual(h.calls, ['start', 'start', 'finish:two', 'start'])
  assert.deepEqual(h.heard, [])
  assert.equal(h.statuses.some(status => status.state === 'retrying' || status.state === 'error'), false)
  h.opened(2, 'three')
  await h.session.stop()
})

test('streaming results suppress finish and cloud timing passes through unchanged', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'one')
  await opening
  const clip = { start: 20, end: 80 }
  h.now(200)
  h.result('one', 'cloud', 1, 'Cloud result', true, clip)
  h.result('one', 'cloud', 2, 'Duplicate result')
  h.result('one', 'stream', 1, 'Interim result', false)
  assert.equal(h.timers.size, 0)
  h.event('one', 'completed')
  await settle()
  assert.deepEqual(h.calls, ['start', 'start'])
  assert.equal(h.heard.length, 3)
  assert.equal(h.heard[0].clip, clip)
  assert.deepEqual(h.heard.slice(1).map(result => [result.id, result.isFinal, result.clip]),
    [['one:stream', false, undefined], ['one:stream', true, undefined]])
  h.opened(1, 'two')
  await h.session.stop()
})

test('a final result delivered during finish is not emitted twice', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'one')
  await opening
  h.event('one', 'completed')
  h.result('one', 'host', 1, 'Final transcript')
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'Final transcript' })
  await settle()
  assert.deepEqual(h.heard.map(result => result.id), ['one:host'])
  h.opened(1, 'two')
  await h.session.stop()
})

test('hung finish times out after 15 seconds and results from the retired attempt are ignored', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'one')
  await opening
  h.now(10_000)
  h.fire(10_000)
  assert.deepEqual(h.calls, ['start', 'finish:one'])
  h.now(25_000)
  h.fire(15_000)
  await settle()
  assert.deepEqual(h.cancelled, ['one'])
  assert.deepEqual(h.calls, ['start', 'finish:one', 'start'])
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'Late result' })
  h.opened(1, 'two')
  await settle()
  assert.deepEqual(h.heard, [])
  await h.session.stop()
})

test('stop during finish clears the deadline and ignores a late transcript', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'one')
  await opening
  h.event('one', 'completed')
  await h.session.stop()
  const statuses = h.statuses.slice()
  assert.equal(h.timers.size, 0)
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'Late result' })
  await settle()
  assert.deepEqual(h.statuses, statuses)
  assert.deepEqual(h.heard, [])
  assert.deepEqual(h.calls, ['start', 'finish:one'])
  assert.deepEqual(h.cancelled, ['one'])
})

test('unconfigured recognition reports a terminal startup error and BUSY backs off', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.starts[0].reject(failure('ASR_UNCONFIGURED'))
  await opening
  assert.deepEqual(h.statuses.at(-1), {
    state: 'error', code: 'ASR_UNCONFIGURED', message: '无法使用语音识别', detail: 'ASR_UNCONFIGURED fixture error',
  })
  assert.equal(h.timers.size, 0)

  const restarting = h.start()
  await settle()
  h.opened(1, 'two')
  await restarting
  h.error('two', 'BUSY')
  await settle()
  assert.equal(h.starts.length, 2)
  assert.equal(h.statuses.at(-1)?.state, 'retrying')
  assert.equal(h.statuses.at(-1)?.code, 'BUSY')
  assert.equal([...h.timers.values()][0]?.delay, 500)
  await h.session.stop()
})

test('early completed without recognizing uses the time finish was invoked', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.now(50)
  h.event('one', 'recording')
  h.now(700)
  h.event('one', 'completed')
  h.now(800)
  h.opened(0, 'one', 'completed')
  await opening
  assert.deepEqual(h.calls, ['start', 'finish:one'])
  h.finishes[0].resolve({ ...h.state('one', 'completed'), text: 'Sample transcript' })
  await settle()
  assert.deepEqual(h.heard[0].clip, { start: 50, end: 800 })
  h.opened(1, 'two')
  await h.session.stop()
})

test('a host that fails to recognise a recording is reported at once', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'live')
  await opening
  h.error('live', 'ASR_FAILED')
  await settle()
  assert.equal(h.statuses.at(-1)?.state, 'retrying')
  assert.equal(h.statuses.at(-1)?.code, 'ASR_FAILED')
  await h.session.stop()
})

test('delayed passes through on partial results and is absent from an unmarked final', async () => {
  const h = harness()
  const opening = h.start()
  await settle()
  h.opened(0, 'live')
  await opening
  h.result('live', 'turn', 1, 'Fixture delta', false, undefined, true)
  h.result('live', 'turn', 2, 'Fixture final', true)
  assert.equal(h.heard[0].delayed, true)
  assert.equal(Object.hasOwn(h.heard[1], 'delayed'), false)
  h.result('live', 'next', 1, 'Fixture next delta', false, undefined, true)
  h.event('live', 'completed')
  assert.equal(h.heard[3].isFinal, true)
  assert.equal(Object.hasOwn(h.heard[3], 'delayed'), false)
  await h.session.stop()
})

test('a released silent session reports retrying and waits for mic cleanup before opening again', async () => {
  const micStopped = deferred<void>()
  const h = harness(undefined, micStopped.promise)
  const opening = h.start()
  await settle()
  h.opened(0, 'live')
  await opening
  h.error('live', 'ASR_SILENT')
  await settle()
  assert.deepEqual(h.cancelled, ['live'])
  assert.equal(h.statuses.at(-1)?.state, 'retrying')
  assert.equal(h.statuses.at(-1)?.code, 'ASR_SILENT')
  assert.equal(h.statuses.at(-1)?.message, '麦克风没有声音')
  assert.equal(h.starts.length, 1)
  micStopped.reject(failure('ASR_SESSION_NOT_FOUND'))
  await settle()
  assert.equal(h.starts.length, 2)
  h.opened(1, 'retry')
  await h.session.stop()
})

test('stop during a queued retry waits for cleanup of the released session', async () => {
  const micStopped = deferred<void>()
  const h = harness(undefined, micStopped.promise)
  const opening = h.start()
  await settle()
  h.opened(0, 'live')
  await opening
  h.error('live', 'ASR_NETWORK')
  let stopped = false
  const stopping = h.session.stop().then(() => { stopped = true })
  await settle()
  assert.equal(stopped, false)
  assert.equal(h.starts.length, 1)
  micStopped.reject(failure('ASR_SESSION_NOT_FOUND'))
  await stopping
  assert.equal(stopped, true)
  assert.equal(h.starts.length, 1)
})

test('stopping while the recognizer is still connecting cancels it at once', async () => {
  const h = harness()
  const starting = h.start()
  await settle()
  h.event('s1', 'starting' as SpeechSession['state'])
  void h.session.stop()
  await settle()
  assert.deepEqual(h.cancelled, ['s1'])
  h.starts[0]!.resolve(h.state('s1'))
  await starting
  await settle()
  assert.deepEqual(h.cancelled, ['s1'], 'and only once')
  assert.deepEqual(h.heard, [])
})
