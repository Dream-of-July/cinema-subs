import assert from 'node:assert/strict'
import test from 'node:test'
import { isMachineChinese, translateCues, testTranslate } from '../src/core/translate.ts'
import type { Cue, FetchLike, TranslatorConfig } from '../src/core/types.ts'

const ctx = { title: 'Sample', summary: 'A test film', terms: ['Orbit = 轨道'] }
const cfg: TranslatorConfig = { protocol: 'openai', baseUrl: 'https://example.test/v1/', apiKey: 'fixture-credential', model: 'fixture' }
const response = (data: unknown, status = 200) => ({
  ok: status === 200, status, text: async () => JSON.stringify(data),
})
const completion = (content: string, finish_reason = 'stop') => response({ choices: [{ message: { content }, finish_reason }] })
const plan = {
  summary: '船员进入轨道',
  context: '船员在飞船上准备降落',
  characters: ['阿岚：领航员，与船长是同事，性别不明，口吻简短'],
  terms: ['Orbit：轨道'],
  translationNotes: ['同一名船员的称呼保持一致'],
}
const makeCues = (count: number) => Array.from({ length: count }, (_, i) => ({
  start: i, end: i + 1, en: `This is radio check ${i + 1}`,
}))
type ScriptReply = ReturnType<typeof response>
function scripted(handle: (system: string, prompt: string, ids: number[]) => ScriptReply | Promise<ScriptReply>): FetchLike {
  return async (url, init) => {
    assert.equal(url, 'https://example.test/v1/chat/completions')
    const body = JSON.parse(String(init?.body))
    return handle(body.messages[0].content, body.messages[1].content,
      [...(body.messages[1].content.split('待翻译字幕\n')[1] ?? '').matchAll(/^(\d+)\|/gm)].map(match => Number(match[1])))
  }
}
const translatedRows = (ids: number[]) => completion(ids.map(id => `${id}|这里是第 ${id} 次呼叫`).join('\n'))

test('full-film planning samples throughout and adds bounded advice to the translation prompt', async () => {
  const cues = makeCues(120).map((cue, i) => ({ ...cue, en: `Scene ${i + 1}: ${'Ordinary radio chatter. '.repeat(40)}` }))
  const extended = { ...plan, characters: [...plan.characters, ...Array(15).fill('船长'), '多余角色'],
    terms: [...plan.terms, ...Array(23).fill('Station：空间站'), '多余术语'],
    translationNotes: [...plan.translationNotes, ...Array(7).fill('略'), '多余备注'] }
  let planned = false
  const fetch = scripted((system, prompt, ids) => {
    if (!ids.length) {
      assert.equal(planned, false)
      planned = true
      assert.match(system, /字幕流水线规划器/)
      assert.match(system, /性别不明/)
      assert.match(system, /通行中文译名/)
      const sample = prompt.split('字幕内容分析样本：\n')[1]
      assert.ok(sample.length >= 23_000 && sample.length <= 24_000)
      for (const id of [1, 55, 65, 120]) assert.match(sample, new RegExp(`Scene ${id}:`))
      return completion(JSON.stringify(extended))
    }
    assert.equal(planned, true)
    assert.match(system, /翻译前上下文/)
    for (const item of [plan.summary, plan.context, ...plan.characters, ...plan.terms, ...plan.translationNotes, ...ctx.terms]) {
      assert.ok(system.includes(item))
    }
    assert.doesNotMatch(system, /多余角色|多余术语|多余备注/)
    assert.match(system, /32.*汉字/)
    assert.match(system, /反讽、双关/)
    assert.match(system, /不要提前把动词译出来/)
    assert.match(system, /数据/)
    return translatedRows(ids)
  })
  const result = await translateCues(cues, ctx, cfg, { fetch })
  assert.equal(result.fallbackCount, 0)
  assert.equal(result[119].zh, '这里是第 120 次呼叫')
})

test('planning retries invalid JSON once then proceeds using only the supplied movie details', async () => {
  for (const validSecondAttempt of [true, false]) {
    let attempts = 0
    const fetch = scripted((system, _prompt, ids) => {
      if (!ids.length) {
        attempts++
        return completion(attempts === 1 ? 'not JSON' : validSecondAttempt ? JSON.stringify(plan) : '{"summary":"incomplete"}')
      }
      assert.equal(attempts, 2)
      assert.equal(system.includes(plan.summary), validSecondAttempt)
      assert.ok(system.includes(ctx.summary))
      return translatedRows(ids)
    })
    const result = await translateCues(makeCues(1), ctx, cfg, { fetch })
    assert.equal(result[0].zh, '这里是第 1 次呼叫')
  }
})

test('at most three chunks run concurrently and out-of-order batches checkpoint cumulative cues', async () => {
  const requests = new Map<number, { ids: number[]; reply: (response: ScriptReply) => void }>()
  const progress: number[][] = []
  const batches: { cues: Cue[]; done: ReadonlySet<number> }[] = []
  const firstSaved = Promise.withResolvers<void>()
  const cues = makeCues(96)
  const translating = translateCues(cues, ctx, cfg, {
    fetch: scripted((_system, prompt, ids) => {
      if (!ids.length) return completion(JSON.stringify(plan))
      if (ids[0] === 31) {
        assert.match(prompt, /28\|This is radio check 28\n29\|This is radio check 29\n30\|This is radio check 30/)
        assert.match(prompt, /61\|This is radio check 61\n62\|This is radio check 62\n63\|This is radio check 63/)
        assert.doesNotMatch(prompt, /^(27|64)\|/m)
      }
      return new Promise(reply => requests.set(ids[0], { ids, reply }))
    }),
    onProgress: (...args) => progress.push(args),
    onBatch: async (cues, done) => {
      batches.push({ cues, done })
      if (batches.length === 1) await firstSaved.promise
    },
  })
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const finish = (first: number) => {
    const request = requests.get(first)!
    request.reply(translatedRows([...request.ids].reverse()))
  }
  await tick()
  assert.deepEqual([...requests.keys()], [1, 31, 61])
  assert.deepEqual([...requests.values()].map(({ ids }) => ids.length), [30, 30, 30])
  finish(31)
  await tick()
  assert.deepEqual([...requests.keys()], [1, 31, 61])
  assert.equal(batches[0].cues[30].zh, '这里是第 31 次呼叫')
  assert.equal(batches[0].cues[0].zh, undefined)
  assert.deepEqual([...batches[0].done], Array.from({ length: 30 }, (_, i) => i + 30))
  firstSaved.resolve()
  await tick()
  assert.deepEqual([...requests.keys()], [1, 31, 61, 91])
  finish(91)
  finish(1)
  finish(61)
  const result = await translating
  assert.deepEqual(result, cues.map((cue, i) => ({ ...cue, zh: `这里是第 ${i + 1} 次呼叫` })))
  assert.equal(Object.hasOwn(cues[30], 'zh'), false)
  assert.equal(batches.length, 4)
  assert.deepEqual(batches.at(-1)?.cues, result)
  assert.deepEqual(batches.map(batch => batch.done.size), progress.map(([n]) => n))
  assert.deepEqual(progress.at(-1), [96, 96])
})

test('a 429 drains existing requests before retries and later chunks run one at a time', async () => {
  const pending = new Map<number, (response: ScriptReply) => void>()
  const starts: number[] = []
  const fetch = scripted((_system, _prompt, ids) => {
    if (!ids.length) return completion(JSON.stringify(plan))
    starts.push(ids[0])
    return new Promise(resolve => pending.set(ids[0], resolve))
  })
  const translating = translateCues(makeCues(93), ctx, cfg, { fetch, sleep: async () => {} })
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const finish = (start: number, count: number) =>
    pending.get(start)!(translatedRows(Array.from({ length: count }, (_, i) => start + i)))
  await tick()
  assert.deepEqual(starts, [1, 31, 61])
  pending.get(1)!(response({}, 429))
  await tick()
  finish(31, 30)
  await tick()
  assert.deepEqual(starts, [1, 31, 61])
  finish(61, 30)
  await tick()
  assert.deepEqual(starts, [1, 31, 61, 1])
  finish(1, 30)
  await tick()
  assert.deepEqual(starts, [1, 31, 61, 1, 91])
  finish(91, 3)
  await translating
})

test('cancelling parallel translation aborts in-flight requests and suppresses late checkpoints', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<ScriptReply>()
  const signals: AbortSignal[] = []
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (!body.messages[1].content.includes('待翻译字幕\n')) return completion(JSON.stringify(plan))
    signals.push(init!.signal!)
    if (signals.length === 3) started.resolve()
    return late.promise
  }
  const translating = translateCues(makeCues(91), ctx, cfg, {
    fetch, signal: controller.signal, onBatch: () => assert.fail('Cancelled chunks must not checkpoint'),
  })
  await started.promise
  controller.abort()
  await assert.rejects(translating, { code: 'ABORTED' })
  assert.equal(signals.length, 3)
  assert.ok(signals.every(signal => signal.aborted))
  late.resolve(translatedRows([1]))
})

test('an output limit splits the original chunk for both provider protocols', async () => {
  for (const protocol of ['openai', 'anthropic'] as const) {
    const sizes: number[] = []
    const checkpoints: ReadonlySet<number>[] = []
    const fetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const prompt: string = body.messages.at(-1).content
      const ids = [...(prompt.split('待翻译字幕\n')[1] ?? '').matchAll(/^(\d+)\|/gm)].map(match => Number(match[1]))
      const truncated = ids.length === 30
      if (ids.length) sizes.push(ids.length)
      const content = ids.length === 0 ? JSON.stringify(plan) :
        truncated ? '1|不完整' : ids.map(id => `${id}|第 ${id} 句`).join('\n')
      return protocol === 'anthropic'
        ? response({ content: [{ type: 'text', text: content }], stop_reason: truncated ? 'max_tokens' : 'end_turn' })
        : completion(content, truncated ? 'length' : 'stop')
    }
    const result = await translateCues(makeCues(30), ctx, { ...cfg, protocol }, {
      fetch, onBatch: (_cues, done) => { checkpoints.push(done) },
    })
    assert.deepEqual(sizes, [30, 15, 15])
    assert.equal(result[0].zh, '第 1 句')
    assert.equal(result[29].zh, '第 30 句')
    assert.equal(checkpoints.length, 1)
    assert.equal(checkpoints[0].size, 30)
  }
})

test('missing rows alone are retried twice before falling back to their original English', async () => {
  const asks: number[][] = []
  const cues = makeCues(4)
  let checkpoint: { cues: Cue[]; done: ReadonlySet<number> } | undefined
  const fetch = scripted((_system, _prompt, ids) => {
    if (!ids.length) return completion(JSON.stringify(plan))
    asks.push(ids)
    if (asks.length === 1) return completion('1|听得清\n2|重复一\n2|重复二\n9|别的行')
    if (asks.length === 2) return completion('3|继续前进')
    return completion('4|  ')
  })
  const result = await translateCues(cues, ctx, cfg, {
    fetch, onBatch: (cues, done) => { checkpoint = { cues, done } },
  })
  assert.deepEqual(asks, [[1, 2, 3, 4], [2, 3, 4], [2, 4]])
  assert.deepEqual(result.map(cue => cue.zh), ['听得清', cues[1].en, '继续前进', cues[3].en])
  assert.equal(result.fallbackCount, 2)
  assert.equal(JSON.stringify(result), JSON.stringify([...result]))
  assert.ok(checkpoint)
  assert.deepEqual([...checkpoint.done], [0, 2])
  const resumed = await translateCues(checkpoint.cues, ctx, cfg, {
    fetch: scripted((_system, _prompt, ids) => {
      if (!ids.length) return completion(JSON.stringify(plan))
      assert.deepEqual(ids, [2, 4])
      return translatedRows(ids)
    }),
  }, { done: checkpoint.done })
  assert.deepEqual(resumed.map(cue => cue.zh), ['听得清', '这里是第 2 次呼叫', '继续前进', '这里是第 4 次呼叫'])
  assert.equal(resumed.fallbackCount, 0)
})

test('failed repairs keep available translations and missing rows still fall back', async () => {
  const cues = makeCues(3)
  const repairs: number[][] = []
  const result = await translateCues(cues, ctx, cfg, {
    fetch: scripted((_system, _prompt, ids) => {
      if (!ids.length) return completion(JSON.stringify(plan))
      if (ids.length === 3) return completion('1|听到了\n2|快走 Please leave the ship right now')
      repairs.push(ids)
      throw new Error('mock transport failure')
    }),
    sleep: async () => {},
  })
  // Two rounds for the missing row and one quality retry, each with three transport retries.
  assert.deepEqual(repairs, [3, 3, 2].flatMap(id => Array(4).fill([id])))
  assert.deepEqual(result.map(cue => cue.zh), ['听到了', '快走 Please leave the ship right now', cues[2].en])
  assert.equal(result.fallbackCount, 1)
})

test('resume skips completed cue indexes and replacement keeps old Chinese for missing responses', async () => {
  const cues = makeCues(5).map((cue, i) => ({ ...cue, zh: ['已译', '旧中文', '会替换', '', '旧对白'][i] }))
  const seen: number[][] = []
  const initialDone = new Set([0])
  const checkpoints: Cue[][] = []
  const fetch = scripted((_system, prompt, ids) => {
    if (!ids.length) {
      assert.match(prompt, /radio check 1/)
      return completion(JSON.stringify(plan))
    }
    seen.push(ids)
    return completion('3|新译文\n4|听到了')
  })
  const result = await translateCues(cues, ctx, cfg, {
    fetch, onBatch: (snapshot, done) => { checkpoints.push(snapshot); assert.deepEqual([...done], [0, 2, 3]) },
  }, { replaceZh: true, done: initialDone })
  assert.deepEqual(seen, [[2, 3, 4, 5], [2, 5], [2, 5]])
  assert.deepEqual([...initialDone], [0])
  assert.deepEqual(result.map(cue => cue.zh), ['已译', '旧中文', '新译文', '听到了', '旧对白'])
  assert.equal(result.fallbackCount, 2)
  assert.deepEqual(checkpoints, [result])

  const noWork = await translateCues([cues[0]], ctx, cfg, {
    fetch: async () => assert.fail('Already translated cues should not be sent'),
  })
  assert.deepEqual(noWork, [cues[0]])
  assert.equal(noWork.fallbackCount, 0)
})

test('quality retries English leakage, unchanged lines and repeated runs across chunk boundaries once per cue', async () => {
  const cues = makeCues(32)
  const retried: number[] = []
  const fetch = scripted((system, _prompt, ids) => {
    if (!ids.length) return completion(JSON.stringify(plan))
    if (ids.length === 1) {
      retried.push(ids[0])
      assert.match(system, /重译/)
      return completion(`${ids[0]}|修正第 ${ids[0]} 句`)
    }
    return completion(ids.map(id => {
      const bad = id === 1 ? '收到 Please leave the ship right now' : id === 2 ? cues[1].en :
        id >= 29 && id <= 31 ? '一直重复。' : undefined
      return `${id}|${bad ?? '第 ' + id + ' 句'}`
    }).join('\n'))
  })
  const result = await translateCues(cues, ctx, cfg, { fetch })
  const expected = [1, 2, 29, 30, 31]
  assert.deepEqual(retried.sort((a, b) => a - b), expected)
  for (const id of expected) assert.equal(result[id - 1].zh, `修正第 ${id} 句`)
  assert.equal(result[31].zh, '第 32 句')
})

test('quality checks resumed boundaries while leaving completed cue indexes skipped', async () => {
  const cues = makeCues(3).map((cue, i) => ({ ...cue, zh: i < 2 ? '听到了' : undefined }))
  let retries = 0
  const result = await translateCues(cues, ctx, cfg, {
    fetch: scripted((system, _prompt, ids) => {
      if (!ids.length) return completion(JSON.stringify(plan))
      assert.deepEqual(ids, [3])
      if (!system.includes('重译当前字幕')) return completion('3|听到了')
      retries++
      return completion('3|准备完毕')
    }),
  }, { done: new Set([0, 1]), replaceZh: true })
  assert.equal(retries, 1)
  assert.deepEqual(result.map(cue => cue.zh), ['听到了', '听到了', '准备完毕'])
})

test('machine detection requires paired cues with both English leakage and literal idiom calques', () => {
  const cues = makeCues(6).map((cue, i) => ({
    ...cue,
    en: i === 0 ? 'Break a leg out there' : i === 1 ? 'This is a piece of cake' : cue.en,
    zh: i === 0 ? '在那儿断一条腿' : i === 1 ? '这是一块蛋糕' : `收到 This is radio check ${i + 1}`,
  }))
  assert.equal(isMachineChinese(cues), true)
  assert.equal(isMachineChinese(cues.slice(0, 2)), false)
  assert.equal(isMachineChinese([...cues, { start: 7, end: 8, zh: '无对应英文' }]), false)
  assert.equal(isMachineChinese(cues.map((cue, i) => ({ ...cue, zh: i < 2 ? '放轻松' : cue.zh }))), false)
  assert.equal(isMachineChinese(cues.map((cue, i) => ({ ...cue, zh: i >= 2 ? '通过 NASA 呼叫' : cue.zh }))), false)
})

test('Anthropic settings test sends one line with its own budget and cleans the reply', async () => {
  const fetch: FetchLike = async (url, init) => {
    assert.equal(url, 'https://example.test/v1/messages')
    assert.equal(init?.method, 'POST')
    assert.deepEqual(init?.headers, {
      'Content-Type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01',
    })
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, cfg.model)
    assert.equal(body.max_tokens, 1000)
    assert.match(body.system, /自然语序/)
    assert.match(body.system, /数字、百分比、单位/)
    assert.match(body.system, /不增不减/)
    assert.match(body.system, /保留专有名词/)
    assert.deepEqual(JSON.parse(body.messages[0].content), { 当前字幕: 'Current line' })
    return response({ content: [{ type: 'thinking' }, { type: 'text', text: '译文：“第一行\n第二行”' }] })
  }
  assert.equal(await testTranslate('Current line', { ...cfg, protocol: 'anthropic', baseUrl: 'https://example.test' }, { fetch }),
    '第一行 第二行')
})

test('429 and 5xx share three retries with injected exponential backoff', async () => {
  const waits: number[] = []
  const statuses = [429, 503, 500, 200]
  let calls = 0
  const fetch: FetchLike = async (url, init) => {
    assert.equal(url, 'https://example.test/v1/chat/completions')
    assert.equal(init?.method, 'POST')
    const status = statuses[calls++]
    return status === 200 ? completion('Translation: "好了"') : response({}, status)
  }
  assert.equal(await testTranslate('A line', { ...cfg, baseUrl: 'https://example.test/' }, {
    fetch, sleep: async ms => { waits.push(ms) },
  }), '好了')
  assert.equal(calls, 4)
  assert.deepEqual(waits, [500, 1000, 2000])
})

test('service and transport errors are mapped without exposing credential-bearing details', async () => {
  const scenarios: [number | 'network' | 'read' | 'json', string, number][] = [
    [401, 'AUTH', 1], [403, 'AUTH', 1], [429, 'RATE_LIMIT', 4],
    [503, 'SERVICE', 4], [400, 'SERVICE', 1], ['network', 'NETWORK', 4], ['read', 'NETWORK', 1], ['json', 'SERVICE', 1],
  ]
  for (const [scenario, code, attempts] of scenarios) {
    let calls = 0
    await assert.rejects(testTranslate('A line', cfg, {
      sleep: async () => {},
      fetch: async () => {
        calls++
        if (scenario === 'network') throw new Error(cfg.apiKey)
        if (scenario === 'read') return { ok: true, status: 200, text: async () => { throw new Error(cfg.apiKey) } }
        if (scenario === 'json') return { ok: true, status: 200, text: async () => cfg.apiKey }
        return { ok: false, status: scenario, text: async () => assert.fail('Do not read error bodies') }
      },
    }), (error: Error & { code?: string; cause?: unknown }) => error.code === code &&
      !error.message.includes(cfg.apiKey) && error.cause === undefined)
    assert.equal(calls, attempts)
  }
})

test('a rejected fetch is retried with backoff until the connection returns', async () => {
  const waits: number[] = []
  let calls = 0
  assert.equal(await testTranslate('A line', cfg, {
    fetch: async () => {
      if (++calls < 3) throw new TypeError('offline')
      return completion('好了')
    },
    sleep: async ms => { waits.push(ms) },
  }), '好了')
  assert.deepEqual(waits, [500, 1000])
})

test('a fetch rejected by the caller aborting is not retried', async () => {
  const controller = new AbortController()
  let calls = 0
  const pending = testTranslate('A line', cfg, {
    signal: controller.signal, sleep: async () => assert.fail('No retry after cancelling'),
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      calls++
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  })
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  assert.equal(calls, 1)
})

test('stopping checkpoints chunks that already came back, even during a quality retry', async () => {
  const controller = new AbortController()
  const saved: { cues: Cue[]; done: ReadonlySet<number> }[] = []
  const retrying = Promise.withResolvers<void>()
  const second = Promise.withResolvers<ScriptReply>()
  const translating = translateCues(makeCues(90), ctx, cfg, {
    signal: controller.signal, onBatch: (cues, done) => { saved.push({ cues, done }) },
    fetch: scripted((_system, _prompt, ids) => {
      if (!ids.length) return completion(JSON.stringify(plan))
      if (ids.length === 1) {
        retrying.resolve()
        return new Promise(() => {})
      }
      if (ids[0] === 1) return completion(ids.map(id => `${id}|${id === 1 ? 'This is radio check 1' : `这里是第 ${id} 次呼叫`}`).join('\n'))
      return ids[0] === 31 ? second.promise : new Promise(() => {})
    }),
  })
  await retrying.promise
  second.resolve(translatedRows(Array.from({ length: 30 }, (_, i) => i + 31)))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(saved.length, 0)
  controller.abort()
  await assert.rejects(translating, { code: 'ABORTED' })
  assert.equal(saved.length, 1)
  assert.deepEqual([...saved[0].done].sort((a, b) => a - b), Array.from({ length: 60 }, (_, i) => i))
  assert.equal(saved[0].cues[1].zh, '这里是第 2 次呼叫')
  assert.equal(saved[0].cues[59].zh, '这里是第 60 次呼叫')
  assert.equal(saved[0].cues[60].zh, undefined)
})

test('aborting during a backoff prevents another request and redacts the abort reason', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(testTranslate('A line', cfg, {
    signal: controller.signal,
    fetch: async (_url, init) => {
      calls++
      assert.equal(init?.signal?.aborted, false)
      return response({}, 429)
    },
    sleep: async (_ms, signal) => {
      assert.equal(signal, controller.signal)
      controller.abort(cfg.apiKey)
    },
  }), (error: Error & { code?: string }) => error.code === 'ABORTED' && !error.message.includes(cfg.apiKey))
  assert.equal(calls, 1)
})

test('the 60-second deadline covers stalled response bodies and shares the retry limit', async () => {
  const waits: number[] = []
  const deadlines = new Set<() => void>()
  const signals: AbortSignal[] = []
  let reads = 0
  const pending = testTranslate('A line', cfg, {
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.max_tokens, 1000)
      if (init?.signal) signals.push(init.signal)
      return { ok: true, status: 200, text: () => { reads++; return new Promise<string>(() => {}) } }
    },
    sleep: async ms => { waits.push(ms) },
    setTimer: (callback, ms) => { assert.equal(ms, 60_000); deadlines.add(callback); return callback },
    clearTimer: callback => { deadlines.delete(callback) },
  })
  const rejected = assert.rejects(pending, { code: 'REQUEST_TIMEOUT' })
  for (let i = 0; i < 4; i++) {
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(reads, i + 1)
    assert.equal(deadlines.size, 1)
    for (const timeout of [...deadlines]) timeout()
  }
  await rejected
  assert.deepEqual(waits, [500, 1000, 2000])
  assert.ok(signals.every(signal => signal.aborted))
  assert.equal(deadlines.size, 0)
})

test('the prompt keeps later lines, speakers and answers where they are said and marks the pauses', async () => {
  const cues = [
    { start: 0, end: 1000, en: 'If the tide turns' }, { start: 1100, end: 2000, en: 'we leave at dawn.' },
    { start: 2600, end: 3000, en: 'Ready?' }, { start: 3050, end: 3500, en: 'Yes.' }, { start: 9000, end: 9900, en: 'Go.' },
  ]
  let system = ''
  const result = await translateCues(cues, ctx, cfg, { fetch: scripted((text, _, ids) => {
    if (!ids.length) return completion(JSON.stringify(plan))
    system = text
    return translatedRows(ids)
  }) })
  assert.equal(result.fallbackCount, 0)
  assert.match(system, /同一句话拆成的几行，可以在这几行之间重新分配文字/)
  assert.match(system, /后面另一句话的内容不要提前/)
  assert.match(system, /换行处不加省略号/)
  assert.match(system, /默认用「你」/)
  assert.match(system, /不跨说话人或问答边界调换内容/)
  assert.match(system, /编号 3、5 的前面有明显停顿/)
})

test('ellipses that only join a split sentence are dropped, real ones stay', async () => {
  const said = [
    ['We rowed past the pier...', '我们划过码头……', '我们划过码头'],
    ['...and saw the lamp.', '……看见了那盏灯。', '看见了那盏灯'],
    ['If the fog lifts…', '如果雾散了...', '如果雾散了'],
    ['we can go.', '我们就能走', '我们就能走'],
    ['I thought...', '我以为……', '我以为……'],
    ['Never mind.', '……算了', '……算了'],
    ['He was...', '他当时……', '他当时……'],
    ['...asleep.', '……睡着了', '……睡着了'],
    ['Wait...', '……', '……'],
    ['...', '……', '……'],
  ]
  // The seventh and eighth lines are split by a real silence
  const cues = said.map(([en], i) => ({ start: i * 1000 + (i > 6 ? 4000 : 0), end: i * 1000 + 900 + (i > 6 ? 4000 : 0), en }))
  const result = await translateCues(cues, ctx, cfg, { fetch: scripted((_, __, ids) => ids.length
    ? completion(ids.map(id => `${id}|${said[id - 1][1]}`).join('\n')) : completion(JSON.stringify(plan))) })
  assert.deepEqual(result.map(cue => cue.zh), said.map(line => line[2]))
})

test('other languages get their own forms of address, and nothing about Chinese', async () => {
  const systems: string[] = []
  const cues = [{ start: 0, end: 900, en: 'On ferme le port ce soir.' }, { start: 1000, end: 1900, en: 'Non.' }]
  const result = await translateCues(cues, ctx, cfg, { fetch: scripted((system, _prompt, ids) => {
    systems.push(system)
    return ids.length ? completion('1|今夜は港を閉める。\n2|だめだ') : completion(JSON.stringify(plan))
  }) }, { from: 'fr', to: 'ja' })
  assert.deepEqual(result.map(cue => cue.zh), ['今夜は港を閉める', 'だめだ'])
  assert.equal(systems.length, 2)
  for (const system of systems) {
    assert.match(system, /法文字幕/)
    assert.match(system, /日文/)
    assert.match(system, /敬体/)
    // 片情摘要是写给提示词看的，一直用中文
    assert.doesNotMatch(system.replace('的中文摘要', ''), /中文|汉字|英文|「您」/)
  }
})

test('doubtful lines carry the other hearings, only where they are being translated', async () => {
  const cues: Cue[] = makeCues(31)
  cues[29] = { ...cues[29], alt: ['This is radio  check thirsty'] }
  const prompts: string[] = []
  await translateCues(cues, ctx, cfg, { fetch: scripted((system, prompt, ids) => {
    if (!ids.length) { assert.doesNotMatch(prompt, /另一版/); return completion(JSON.stringify(plan)) }
    assert.match(system, /选最说得通的那种/)
    prompts.push(prompt)
    return translatedRows(ids)
  }) })
  assert.match(prompts[0], /^30\|This is radio check 30〔另一版：This is radio check thirsty〕$/m)
  assert.match(prompts[1], /^30\|This is radio check 30$/m)
  await translateCues(makeCues(1), ctx, cfg, { fetch: scripted((system, _prompt, ids) => {
    assert.doesNotMatch(system, /另一版/)
    return ids.length ? translatedRows(ids) : completion(JSON.stringify(plan))
  }) })
})

test('between two Latin alphabets a name that stays the same is not translated twice', async () => {
  const cues = ['Michael!', 'Leave the lights on tonight'].map((en, i) => ({ start: i * 3000, end: i * 3000 + 900, en }))
  const asked: number[][] = []
  const result = await translateCues(cues, ctx, cfg, { fetch: scripted((_system, _prompt, ids) => {
    if (!ids.length) return completion(JSON.stringify(plan))
    asked.push(ids)
    return completion(ids.length === 2 ? '1|Michael!\n2|Leave the lights on tonight' : '2|Deja las luces encendidas esta noche')
  }) }, { to: 'es' })
  assert.deepEqual(asked, [[1, 2], [2]])
  assert.deepEqual(result.map(cue => cue.zh), ['Michael!', 'Deja las luces encendidas esta noche'])
})
