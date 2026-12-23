import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tool = fileURLToPath(new URL('../tools/prepare.mjs', import.meta.url))

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cinema-prepare-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const zh = join(root, 'zh.srt')
  const en = join(root, 'en.vtt')
  const output = join(root, 'out')
  await writeFile(zh, '1\n00:00:01,000 --> 00:00:02,000\n玻璃壶。\n')
  await writeFile(en, 'WEBVTT\n\n00:01.000 --> 00:02.000\nGlass pitcher.\n\n00:03.000 --> 00:04.000\nWash it.\n')
  const run = (args: string[], script = tool, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [script, '--out-dir', output, ...args], { encoding: 'utf8', env })
  const json = async (file: string) => JSON.parse(await readFile(join(output, file), 'utf8'))
  return { root, zh, en, output, run, json }
}

test('writes tracks, keeps other index entries and replaces a repeated id', async t => {
  const { zh, en, run, json } = await fixture(t)
  const first = run(['--id', 'fixture', '--title', '道具', '--year', '2020', '--zh', zh, '--en', en])
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(await json('fixture.json'), {
    id: 'fixture', title: '道具', year: 2020, durationMs: 4000,
    cues: [
      { start: 1000, end: 2000, zh: '玻璃壶。', en: 'Glass pitcher.' },
      { start: 3000, end: 4000, en: 'Wash it.' },
    ],
  })
  const second = run(['--id', 'other', '--title', '英文', '--en', en])
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual((await json('other.json')).cues, [
    { start: 1000, end: 2000, en: 'Glass pitcher.' }, { start: 3000, end: 4000, en: 'Wash it.' },
  ])
  const update = run(['--id', 'fixture', '--title', '中文', '--zh', zh, '--duration', '9000'])
  assert.equal(update.status, 0, update.stderr)
  assert.deepEqual((await json('fixture.json')).cues, [{ start: 1000, end: 2000, zh: '玻璃壶。' }])
  assert.deepEqual(await json('index.json'), { tracks: [
    { id: 'fixture', title: '中文', durationMs: 9000, file: 'tracks/fixture.json', cues: 1, hasZh: true, hasEn: false },
    { id: 'other', title: '英文', durationMs: 4000, file: 'tracks/other.json', cues: 2, hasZh: false, hasEn: true },
  ] })
})

test('reports an unreadable input and missing translation settings in Chinese', async t => {
  const { en, root, run, json } = await fixture(t)
  const base = ['--id', 'fixture', '--title', '道具']
  const missing = run([...base, '--zh', join(root, 'missing.srt')])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /无法读取 --zh/)
  const noConfig = run([...base, '--en', en, '--translate'])
  assert.equal(noConfig.status, 1)
  assert.match(noConfig.stderr, /请设置 CINEMA_API_KEY/)
  await assert.rejects(json('index.json'), { code: 'ENOENT' })
})

test('loads the translation contract only when needed and preserves existing Chinese', async t => {
  const { en, zh, root, run, json } = await fixture(t)
  const isolatedTool = join(root, 'tools', 'prepare.mjs')
  const core = join(root, 'src', 'core')
  await mkdir(dirname(isolatedTool), { recursive: true })
  await mkdir(core, { recursive: true })
  await copyFile(tool, isolatedTool)
  for (const file of ['subtitle.ts', 'types.ts']) {
    await copyFile(fileURLToPath(new URL(`../src/core/${file}`, import.meta.url)), join(core, file))
  }
  const settings = {
    CINEMA_API_KEY: 'fixture-placeholder', CINEMA_BASE_URL: 'https://example.invalid',
    CINEMA_PROTOCOL: 'openai', CINEMA_MODEL: 'fixture-model',
  }
  const args = ['--id', 'fixture', '--title', '道具', '--zh', zh, '--en', en, '--translate']
  const missing = run(args, isolatedTool, settings)
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /缺少翻译模块/)
  assert.ok(!(missing.stdout + missing.stderr).includes(settings.CINEMA_API_KEY))

  await writeFile(join(core, 'translate.ts'), `
    export async function translateCues(cues, ctx, cfg, deps) {
      if (ctx.title !== '道具' || cfg.protocol !== 'openai' || cfg.model !== 'fixture-model'
        || cfg.baseUrl !== 'https://example.invalid' || !cfg.apiKey || typeof deps.fetch !== 'function') throw new Error();
      return cues.map(cue => cue.zh ? cue : { ...cue, zh: '把它洗干净。' });
    }
  `)
  const translated = run(args, isolatedTool, settings)
  assert.equal(translated.status, 0, translated.stderr)
  assert.ok(!(translated.stdout + translated.stderr).includes(settings.CINEMA_API_KEY))
  assert.deepEqual((await json('fixture.json')).cues, [
    { start: 1000, end: 2000, zh: '玻璃壶。', en: 'Glass pitcher.' },
    { start: 3000, end: 4000, en: 'Wash it.', zh: '把它洗干净。' },
  ])
})

test('refuses to overwrite the index with a reserved ID or invalid existing index', async t => {
  const { en, output, run, json } = await fixture(t)
  const args = ['--title', '道具', '--en', en]
  const reserved = run(['--id', 'INDEX', ...args])
  assert.equal(reserved.status, 1)
  assert.match(reserved.stderr, /避开 index/)
  await mkdir(output)
  await writeFile(join(output, 'index.json'), '{}')
  const badIndex = run(['--id', 'fixture', ...args])
  assert.equal(badIndex.status, 1)
  assert.match(badIndex.stderr, /index.json 格式有误/)
  assert.deepEqual(await json('index.json'), {})
  await assert.rejects(json('fixture.json'), { code: 'ENOENT' })
})

test('rejects IDs that would share one output file on a case-insensitive volume', async t => {
  const { en, run, json } = await fixture(t)
  const first = run(['--id', 'Fixture', '--title', '道具', '--en', en])
  assert.equal(first.status, 0, first.stderr)
  const collision = run(['--id', 'fixture', '--title', '别的道具', '--en', en])
  assert.equal(collision.status, 1)
  assert.match(collision.stderr, /仅大小写不同/)
  assert.equal((await json('Fixture.json')).title, '道具')
  assert.equal((await json('index.json')).tracks.length, 1)
})
