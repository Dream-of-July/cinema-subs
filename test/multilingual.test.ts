import assert from 'node:assert/strict'
import test from 'node:test'
import { detectLanguage } from '../src/core/detectLanguage.ts'
import { linesBefore, linesFrom, searchLines } from '../src/core/findLine.ts'
import { properNames } from '../src/core/names.ts'
import { cleanEnglish, splitLanguages } from '../src/core/subtitle.ts'
import { CloudRecognizer } from '../src/core/cloudAsr.ts'
import { RealtimeRecognizer } from '../src/core/realtimeAsr.ts'

const lines = (...texts: string[]) => texts.map((text, i) => ({ text, start: 3000 * i, end: 3000 * i + 2000 }))

test('search matches accents, apostrophes, Korean words and substrings across Japanese and Chinese cues', () => {
  const cues = lines('［足音］', '（风声）', 'L’homme du café', '古い時計が', '止まった', '小船靠岸了', '아침이 왔다').map(c => ({ ...c, en: c.text }))
  assert.deepEqual(linesFrom(cues, 0, 8).map(l => l.index), [2, 3, 4, 5, 6])
  assert.deepEqual(linesBefore(cues, 30000, 8).map(l => l.index), [2, 3, 4, 5, 6])
  for (const [query, index] of [['lhomme cafe', 2], ['時計', 3], ['計が止ま', 3], ['まっ', 4], ['船靠', 5], ['아침이 왔', 6]] as const) {
    assert.equal(searchLines(cues, query, 5)[0]?.index, index, query)
  }
  assert.deepEqual(searchLines(cues, '时钟', 3), [])
})

test('clean uppercase speaker labels and fullwidth effects, keep lowercase dialogue', () => {
  assert.equal(cleanEnglish('ÉLODIE: （足音） Ici.\n- JOÃO：［風］ Agora.\nCafé: ouvert'), 'Ici.\nAgora.\nCafé: ouvert')
})

test('only name-capitalizing languages contribute repeated proper names', () => {
  const cues = lines('Voilà Éloïse.', 'Merci Éloïse.', 'Un Café.', 'Le café.').map(c => ({ ...c, en: c.text }))
  const track = { id: 't', title: 't', durationMs: 12000, cues }
  for (const from of ['en', 'es', 'fr', 'it', 'pt', 'de', 'ja', 'ko', 'zh-Hans', 'zh-Hant'] as const) {
    assert.deepEqual(properNames({ ...track, from }), ['en', 'es', 'fr', 'it', 'pt'].includes(from) ? ['Éloïse'] : [])
  }
})

test('detectLanguage uses file-level evidence and abstains on ambiguous material', () => {
  for (const [language, text] of Object.entries({
    en: 'We have to find the one who took our map.',
    fr: 'Je ne sais pas où se trouve la petite gare.',
    de: 'Wir haben den Schlüssel für die alte Tür nicht.',
    it: 'Non sono sicuro che sia il nostro treno.',
    es: '¿Dónde está la llave que hemos dejado en el salón?',
    pt: 'Não sei se você deixou a chave na estação.',
    ja: '東京駅\n明日ここで会いましょう。',
    ko: '내일 작은 역에서 만나요.',
    'zh-Hans': '这里没有开往东边的车，我们得走了。',
    'zh-Hant': '這裡沒有開往東邊的車，我們得走了。',
  })) assert.equal(detectLanguage(lines(...text.split('\n'))), language)
  for (const text of ['', '42…', 'OK', 'Roma Maria', 'no que de la', '山川日月']) {
    assert.equal(detectLanguage(lines(text)), undefined, text)
  }
})

test('Japanese Han-only cues use whole-file evidence and bilingual line order', () => {
  const ja = lines('東京駅', 'もうすぐ着きます', '出発準備', 'ここで会おう')
  assert.deepEqual(splitLanguages(ja, { from: 'ja', to: 'zh-Hans' }), { language: 'en', en: ja, zh: [] })
  assert.deepEqual(splitLanguages(ja, { from: 'en', to: 'ja' }), { language: 'zh', zh: ja, en: [] })
  const zh = lines('东京站', '马上就到了', '准备出发', '在这里见吧')
  for (const flip of [false, true]) {
    const source = lines(...ja.map(({ text }, i) => flip ? zh[i].text + '\n' + text : text + '\n' + zh[i].text))
    assert.deepEqual(splitLanguages(source, { from: 'ja', to: 'zh-Hans' }), { language: 'both', en: ja, zh })
  }
})

test('Latin bilingual files resolve short ambiguous pairs in either file order', () => {
  const fr = lines('Je ne trouve pas la clé.', 'Oui.', 'Nous sommes dans le jardin.', 'OK')
  const en = lines('I cannot find the key.', 'Yes.', 'We are in the garden.', '42')
  for (const flip of [false, true]) {
    const source = lines(...en.map(({ text }, i) => flip ? fr[i].text + '\n' + text : text + '\n' + fr[i].text))
    assert.deepEqual(splitLanguages(source, { from: 'fr', to: 'en' }), { language: 'both', en: fr, zh: en })
  }
  assert.deepEqual(splitLanguages(en, { from: 'fr', to: 'en' }), { language: 'zh', en: [], zh: en })
  assert.deepEqual(splitLanguages(fr, { from: 'fr', to: 'fr' }), { language: 'en', en: fr, zh: [] })
})

test('Spanish and Portuguese, other scripts, same speech and unknown files', () => {
  const es = lines('No sé dónde está el niño.', '¿Puedes abrir la puerta?')
  const pt = lines('Não sei onde está o menino.', 'Você pode abrir a porta?')
  const pair = { from: 'es', to: 'pt' } as const
  assert.deepEqual(splitLanguages(pt, pair), { language: 'zh', en: [], zh: pt })
  assert.deepEqual(splitLanguages(es, pair), { language: 'en', en: es, zh: [] })
  assert.deepEqual(splitLanguages(lines(...es.map((c, i) => c.text + '\n' + pt[i].text)), pair), { language: 'both', en: es, zh: pt })
  const ko = lines('다시 만나요', '이제 떠나요')
  const zh = lines('明天再见', '现在出发')
  assert.deepEqual(splitLanguages(lines(...ko.map((c, i) => c.text + '\n' + zh[i].text)), { from: 'ko', to: 'zh-Hans' }), { language: 'both', en: ko, zh })
  for (const file of [ko, zh, lines('Wir sind noch nicht am Ziel.')]) {
    assert.deepEqual(splitLanguages(file, pair), { language: 'en', en: file, zh: [] })
  }
  assert.deepEqual(splitLanguages(zh, { from: 'zh-Hans', to: 'zh-Hant' }), { language: 'en', en: zh, zh: [] })
})

test('ASR config reaches both request bodies without a network connection', async () => {
  const config = { apiKey: 'fixture', baseUrl: 'https://example.test', language: 'ja', model: 'fixture' }
  let sessionBody = '', multipart = ''
  const realtime = new RealtimeRecognizer({
    config, now: () => 0, startPcm: async () => async () => {},
    openSocket: () => { throw Error('unexpected socket') },
    fetch: async (_, init) => {
      sessionBody = String(init?.body)
      return { ok: false, status: 401, text: async () => '' }
    },
  })
  await assert.rejects(realtime.start(), { code: 'ASR_AUTH' })
  let feed!: (bytes: Uint8Array, rate: number, channels: number) => void
  const cloud = new CloudRecognizer({
    config, now: () => 0, startPcm: async cb => { feed = cb; return async () => {} },
    fetch: async (_, init) => {
      multipart = Buffer.from(init!.body as Uint8Array).toString('ascii', 0, 500)
      return { ok: true, status: 200, text: async () => '{"text":""}' }
    },
  })
  const session = await cloud.start()
  feed(new Uint8Array(64000).fill(12), 16000, 1)
  feed(new Uint8Array(6400), 16000, 1)
  await cloud.finish(session.sessionId)
  assert.deepEqual(JSON.parse(sessionBody).session.audio.input.transcription.languages, ['ja'])
  assert.ok(multipart.includes('name="languages[]"\r\n\r\nja\r\n'))
})

test('specific function words distinguish short samples and shared words alone remain uncertain', () => {
  for (const [lang, text] of [
    ['fr', 'Le rideau est dans la cave.'], ['fr', 'Je vais à la rivière.'], ['it', 'È una bella serata.'],
    ['pt', 'Eu quero que você venha comigo.'], ['es', 'Estamos en la casa de mi amigo.'],
    ['de', 'Wie geht es dir?'], ['en', 'Tell me about the river.'],
    ['zh-Hans', '请关上这扇门。'], ['zh-Hant', '請關上這扇門。'],
    [undefined, 'la de no que'], [undefined, 'a casa'], [undefined, 'Ana, Maria!'],
  ] as const) assert.equal(detectLanguage(lines(text)), lang, text)
})

test('overlapping separate Japanese and Chinese cues retain both timings', () => {
  const ja = lines('まだ明るいですね', '星を探そう', '東京駅', '明日また来よう')
  const zh = lines('天还很亮', '找星星吧', '东京站', '明天再来').map(c => ({ ...c, start: c.start + 80 }))
  const source = ja.flatMap((cue, i) => [cue, zh[i]])
  assert.deepEqual(splitLanguages(source, { from: 'ja', to: 'zh-Hans' }), { language: 'both', en: ja, zh })
})

test('a single wrapped Japanese cue need not contain a translation', () => {
  const source = lines('東京駅\nまもなく到着します', '明日は晴れます', 'どこに行こうか')
  assert.deepEqual(splitLanguages(source, { from: 'ja', to: 'zh-Hans' }), { language: 'en', en: source, zh: [] })
})

test('Latin order works for mixed single and bilingual cues without swallowing wrapped lines', () => {
  const source = lines('Je ne sais pas.\nI do not know.', 'We are already\nin the other room.', 'Merci.\nThanks.', 'Elle est ici.\nShe is here.')
  const split = splitLanguages(source, { from: 'en', to: 'fr' })
  assert.deepEqual(split.en.map(c => c.text), ['I do not know.', 'We are already\nin the other room.', 'Thanks.', 'She is here.'])
  assert.deepEqual(split.zh.map(c => c.text), ['Je ne sais pas.', 'Merci.', 'Elle est ici.'])
})

test('shared Spanish and Portuguese words do not outweigh distinctive verbs', () => {
  assert.equal(detectLanguage(lines('No quiero ir a la casa.')), 'es')
  assert.equal(detectLanguage(lines('Não quero ir para casa.')), 'pt')
  assert.equal(detectLanguage(lines('No sé lo que quieres.')), 'es')
  assert.equal(detectLanguage(lines('No.')), undefined)
})

test('Japanese names with no distinctive characters follow the file and column', () => {
  const ja = lines('明日正午', '早く帰ろう', '山田太郎')
  const zh = lines('明天中午', '快回家吧', '山田太郎')
  const pair = { from: 'zh-Hant', to: 'ja' } as const
  assert.deepEqual(splitLanguages(ja, pair), { language: 'zh', zh: ja, en: [] })
  const both = lines(...ja.map((cue, i) => cue.text + '\n' + zh[i].text))
  assert.deepEqual(splitLanguages(both, pair), { language: 'both', zh: ja, en: zh })
})

test('detectLanguage abstains when parallel columns clearly contain different languages', () => {
  assert.equal(detectLanguage(lines('もう帰ろう\n我们回去吧', '朝になった\n天亮了')), undefined)
  assert.equal(detectLanguage(lines('東京\n今から戻ります', '明日正午\nここで会おう')), 'ja')
})
