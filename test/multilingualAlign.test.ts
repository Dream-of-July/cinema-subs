import assert from 'node:assert/strict'
import test from 'node:test'
import { AutoAligner } from '../src/core/align.ts'
import type { Lang } from '../src/core/language.ts'

// Each film draws from the same small vocabulary throughout. No timestamps or IDs in dialogue.
const scripts = {
  es: ['Inés Pablo Raúl María Álvaro Rosa', 'busca guarda compra lleva vende recoge', 'el mapa|el lápiz|el reloj|el álbum|el balón|el cesto', 'junto al mercado|cerca del río|en el jardín|bajo el puente|en la estación|en el teatro', 'cada martes|esta mañana|al amanecer|cada noche|esta tarde|al mediodía', 'Las nubes se deshacen sobre las islas.|No podemos cambiar el rumbo del barco.|¿Dónde está la estrella del sur?'],
  fr: ['Émile André Anaïs René Léon Noémie', 'cherche cache achète porte vend retrouve', 'la carte|la clé|la montre|la poupée|la lampe|la boîte', 'près du marché|près de la rivière|dans le jardin|sous le pont|à la gare|dans le théâtre', 'chaque mardi|ce matin|à l’aube|chaque nuit|ce soir|à midi', 'Les nuages disparaissent au-dessus des îles.|Nous ne pouvons plus changer de cap.|Où est la dernière étoile du sud ?'],
  de: ['Jörg Anna Peter Lutz Käthe Gerd', 'sucht versteckt kauft trägt verkauft findet', 'die Karte|die Bürste|die Uhr|die Puppe|die Lampe|die Kiste', 'am alten Markt|neben dem Fluss|im grünen Garten|unter der Brücke|am kleinen Bahnhof|im großen Theater', 'jeden Dienstag|heute Morgen|vor Sonnenaufgang|jede Nacht|heute Abend|nach dem Mittagessen', 'Die Wolken verschwinden über den Inseln.|Wir können den Kurs nicht ändern.|Wo ist der letzte Stern im Süden?'],
  it: ['Giulia Paolo Rosa Mario Luca Elena', 'cerca nasconde compra porta vende trova', 'la mappa|la chiave|la sveglia|la bambola|la lampada|la scatola', 'vicino al mercato|vicino al fiume|nel giardino|sotto il ponte|alla stazione|nel teatro', 'ogni martedì|questa mattina|prima dell’alba|ogni notte|questa sera|a mezzogiorno', 'Le nuvole spariscono sopra le isole.|Non possiamo più cambiare rotta.|Dov’è la stella del sud?'],
  pt: ['Inês Paulo João Maria Álvaro Rosa', 'procura esconde compra leva vende encontra', 'o mapa|o lápis|o relógio|o álbum|o balão|o cesto', 'perto do mercado|junto ao rio|no jardim|debaixo da ponte|na estação|no teatro', 'toda terça-feira|esta manhã|ao amanhecer|toda noite|esta tarde|ao meio-dia', 'As nuvens desaparecem sobre as ilhas.|Não podemos mudar a rota do barco.|Onde está a estrela do sul?'],
  ko: ['지수는 민호는 은지는 유나는 소라는 현우는', '매주 화요일|오늘 아침|이른 새벽|매일 밤|오늘 저녁|점심 무렵', '시장 옆에서|강가 근처에서|푸른 정원에서|다리 아래에서|작은 역에서|낡은 극장에서', '지도를 열쇠를 시계를 인형을 등불을 상자를', '찾아요 숨겨요 사요 옮겨요 팔아요 주워요', '섬 위로 구름이 사라져요|배의 방향을 바꿀 수 없어요|남쪽 별은 어디에 있나요'],
  ja: ['美咲は 健太は 直子は 春香は 太郎は 花子は', '毎週火曜日に 今朝早く 夜明け前に 真夜中に 今日の夕方に お昼頃に', '市場の隣で 川の近くで 緑の庭で 橋の下で 小さな駅で 古い劇場で', '地図を 鍵を 時計を 人形を 明かりを 箱を', '探します 隠します 買います 運びます 売ります 拾います', '島の上で雲が消えていく|船の進路はもう変えられないよ|南の星はどこにあるのだろう'],
  'zh-Hans': ['小雨 明远 老陈 小白 阿杰 林叔', '每周二 早晨 天亮前 半夜 傍晚 中午', '在市场旁边 在河边 在花园里 在桥底下 在小车站 在老剧院', '找到了 藏好了 买下了 搬走了 卖掉了 捡到了', '那张地图 那把钥匙 那块手表 那个玩偶 那盏台灯 那个箱子', '岛屿上空的云朵渐渐消散了|这艘船已经不能改变航向|南方那颗星星究竟在哪里'],
}

function film(script: string[], compact: boolean) {
  let seed = 12345
  const choices = script.slice(0, 5).map(group => group.split(group.includes('|') ? '|' : ' '))
  const lines = new Set<string>()
  while (lines.size < 320) {
    lines.add(choices.map(group => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return group[Math.floor(seed / 2 ** 32 * group.length)]
    }).join(compact ? '' : ' '))
  }
  return [...lines].map((en, i) => ({ start: 60000 + i * 3600, end: 62500 + i * 3600, en }))
}

function misheard(text: string, compact: boolean, index: number) {
  const tokens = compact ? [...text] : text.split(' ')
  const at = 1 + (index * 7) % (tokens.length - 2)
  if (index % 2) tokens.splice(at, 1)
  else tokens[at] = compact ? '雲' : (text.includes('는') ? '벌써' : 'ah')
  return tokens.join(compact ? '' : ' ').replace(/’/g, '')
    .replace(/\p{Script=Latin}/gu, c => c.normalize('NFD').replace(/\p{M}/gu, ''))
}

for (const [language, script] of Object.entries(scripts)) {
  const from = language as Lang
  test(`${from} aligns noisy speech from multiple starts and rejects another film`, t => {
    const compact = from === 'ja' || from === 'zh-Hans'
    const cues = film(script, compact)
    const aligner = new AutoAligner({ from, cues, id: from, title: from, durationMs: cues.at(-1)!.end })
    for (const recorded of [false, true]) {
      const counts: number[] = []
      let wrong = 0, unrelated = 0
      for (let start = 0; start < 315; start++) {
        aligner.reset()
        const offset = cues[start].start - 1000
        for (let n = 0; n < 6; n++) {
          const cue = cues[start + n]
          const at = cue.end - offset
          const clip = recorded ? { start: at - 2500, end: at } : undefined
          const text = misheard(cue.en, compact, start + n)
          const result = aligner.feed({ text, at, clip, id: String(n), isFinal: true })
          if (result.status !== 'locked') continue
          if (!(Math.abs(result.offsetMs! - offset) < 1500)) wrong++
          counts.push(n + 1)
          break
        }
      }
      aligner.reset()
      const other = script[5].split('|')
      for (let i = 0; i < 30; i++) {
        const at = 3600 * (i + 1)
        const clip = recorded ? { start: at - 2500, end: at } : undefined
        if (aligner.feed({ text: other[i % other.length], at, clip, id: String(i), isFinal: true }).status === 'locked') unrelated++
      }
      t.diagnostic(`${from} ${recorded ? 'clip' : 'live'}: locks=${counts.length}/315 lines=${Math.min(...counts)}–${Math.max(...counts)} mean=${(counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(2)} wrong=${wrong} unrelated=${unrelated}`)
      assert.equal(wrong, 0)
      assert.equal(unrelated, 0)
      assert.equal(counts.length, 315)
    }
  })
}

test('short Han fragments cannot trigger peek or lock, even twice', () => {
  const cues = ['走这边吧', '好的谢谢', '再见朋友'].map((en, i) => ({ start: i * 3000, end: i * 3000 + 1900, en }))
  for (const from of ['zh-Hans', 'zh-Hant', 'ja'] as const) {
    const aligner = new AutoAligner({ from, cues, id: from, title: from, durationMs: 9000 })
    for (const { en, end } of cues) {
      assert.equal(aligner.peek(en, end), undefined)
      assert.notEqual(aligner.feed({ id: en, at: end, text: en, isFinal: true }).status, 'locked')
    }
  }
})

test('French apostrophes, spacing and accents give the same alignment', () => {
  const en = 'L’homme écoute l’écho près du café désert.'
  const track = { id: 'fr', title: 't', from: 'fr' as const, durationMs: 5000, cues: [{ start: 500, end: 4500, en }] }
  const results = [en, "L'homme écoute l'écho près du café désert.", 'lhomme ecoute lecho pres du cafe desert', 'l homme ecoute l echo pres du cafe desert']
    .map(text => new AutoAligner(track).feed({ id: 'a', isFinal: true, text, at: 2500 }))
  assert.equal(results[0].status, 'locked')
  for (const result of results) assert.deepEqual(result, results[0])
})

test('common repeated phrases cannot select one of many equally plausible scenes', () => {
  const cues = Array.from({ length: 18 }, (_, i) => ({
    start: i * 3700, end: i * 3700 + 2100, en: i % 2 ? '还要等多久啊' : '快点过来看看',
  }))
  for (const recorded of [false, true]) {
    const aligner = new AutoAligner({ from: 'zh-Hans', cues, id: 't', title: 't', durationMs: 70000 })
    for (let i = 0; i < 5; i++) {
      const { en, start, end } = cues[i]
      const clip = recorded ? { start, end } : undefined
      assert.notEqual(aligner.feed({ id: String(i), at: end, text: en, clip, isFinal: true }).status, 'locked')
    }
  }
})
