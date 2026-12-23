import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { decodeSubtitleBytes, mergeBilingual, parseSubtitles, toTrack } from '../src/core/subtitle.ts'
import { AppError } from '../src/core/types.ts'

const DEFAULT_OUTPUT = fileURLToPath(new URL('../res/tracks/', import.meta.url))

function argumentsForTrack() {
  let values
  try {
    ;({ values } = parseArgs({
      options: {
        id: { type: 'string' },
        title: { type: 'string' },
        year: { type: 'string' },
        zh: { type: 'string' },
        en: { type: 'string' },
        duration: { type: 'string' },
        translate: { type: 'boolean' },
        'out-dir': { type: 'string' },
      },
    }))
  } catch {
    throw new AppError('PREPARE_ARGS', '参数有误，请检查 --id、--title、--zh 或 --en 的用法。')
  }
  const { id, title, zh, en } = values
  if (!id || !/^[a-z\d][a-z\d_-]*$/i.test(id) || id.toLowerCase() === 'index') {
    throw new AppError('PREPARE_ARGS', '请提供有效的 --id，仅可使用英文字母、数字、下划线和连字符，并避开 index。')
  }
  if (!title?.trim() || (!zh && !en)) {
    throw new AppError('PREPARE_ARGS', '请提供 --title，并通过 --zh 或 --en 指定至少一份字幕。')
  }
  const meta = { id, title: title.trim() }
  for (const [flag, property, min] of [['year', 'year', 1], ['duration', 'durationMs', 0]]) {
    const value = values[flag]
    if (value === undefined) continue
    const number = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
      throw new AppError('PREPARE_ARGS', `--${flag} 的数值有误，请输入整数。`)
    }
    meta[property] = number
  }
  return { meta, zh, en, translate: values.translate, output: resolve(values['out-dir'] ?? DEFAULT_OUTPUT) }
}

async function readSubtitles(file, label) {
  if (!file) return []
  let bytes
  try {
    bytes = await readFile(file)
  } catch {
    throw new AppError('PREPARE_INPUT', `无法读取 ${label} 指定的字幕文件，请检查路径和读取权限。`)
  }
  const subtitles = parseSubtitles(decodeSubtitleBytes(bytes))
  if (!subtitles.length) throw new AppError('PREPARE_INPUT', `${label} 指定的文件没有有效字幕。`)
  return subtitles
}

async function translateMissing(cues, title) {
  const { CINEMA_API_KEY: apiKey, CINEMA_BASE_URL: baseUrl, CINEMA_PROTOCOL: protocol, CINEMA_MODEL: model } = process.env
  if ([apiKey, baseUrl, protocol, model].some(value => !value?.trim())) {
    throw new AppError('PREPARE_TRANSLATE', '请设置 CINEMA_API_KEY、CINEMA_BASE_URL、CINEMA_PROTOCOL 和 CINEMA_MODEL 后再使用 --translate。')
  }
  if (protocol !== 'anthropic' && protocol !== 'openai') {
    throw new AppError('PREPARE_TRANSLATE', 'CINEMA_PROTOCOL 必须为 anthropic 或 openai。')
  }
  let translateCues
  try {
    ;({ translateCues } = await import('../src/core/translate.ts'))
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new AppError('PREPARE_TRANSLATE', '缺少翻译模块 src/core/translate.ts 或其所需文件，请先合入工单 B。')
    }
    throw new AppError('PREPARE_TRANSLATE', '无法加载翻译模块，请检查工单 B 的模块。')
  }
  if (typeof translateCues !== 'function') {
    throw new AppError('PREPARE_TRANSLATE', '翻译模块缺少 translateCues，请检查工单 B 的模块。')
  }
  try {
    return await translateCues(cues, { title }, { apiKey, baseUrl, protocol, model }, { fetch: globalThis.fetch })
  } catch {
    throw new AppError('PREPARE_TRANSLATE', '字幕翻译失败，请检查服务配置与服务状态。')
  }
}

async function readIndex(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { tracks: [] }
    throw error
  }
  try {
    const index = JSON.parse(raw)
    if (!Array.isArray(index?.tracks) || index.tracks.some(track => typeof track?.id !== 'string')) {
      throw new Error()
    }
    return index
  } catch {
    throw new AppError('PREPARE_INDEX', '现有 index.json 格式有误，请检查字幕轨索引。')
  }
}

async function writeTrack(output, track) {
  await mkdir(output, { recursive: true })
  const lock = join(output, '.prepare.lock')
  try {
    await mkdir(lock)
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new AppError('PREPARE_OUTPUT', '输出目录正被另一项字幕制作任务使用，请稍后重试。')
    }
    throw error
  }

  let temporary
  try {
    const name = `${track.id}.json`
    const indexPath = join(output, 'index.json')
    const index = await readIndex(indexPath)
    const entry = {
      id: track.id, title: track.title, year: track.year, durationMs: track.durationMs,
      file: `tracks/${name}`, cues: track.cues.length,
      hasZh: track.cues.some(cue => Boolean(cue.zh)),
      hasEn: track.cues.some(cue => Boolean(cue.en)),
    }
    const existing = index.tracks.findIndex(item => item.id.toLowerCase() === track.id.toLowerCase())
    if (existing >= 0 && index.tracks[existing].id !== track.id) {
      throw new AppError('PREPARE_OUTPUT', '该 ID 与现有字幕轨 ID 仅大小写不同，请使用原 ID 或换一个 ID。')
    }
    if (existing >= 0) index.tracks[existing] = entry
    else index.tracks.push(entry)
    temporary = await mkdtemp(join(output, '.prepare-'))
    const temporaryTrack = join(temporary, name)
    const temporaryIndex = join(temporary, 'index.json')
    await writeFile(temporaryTrack, JSON.stringify(track, null, 2) + '\n')
    await writeFile(temporaryIndex, JSON.stringify(index, null, 2) + '\n')
    await rename(temporaryTrack, join(output, name))
    await rename(temporaryIndex, indexPath)
  } finally {
    try {
      if (temporary) await rm(temporary, { recursive: true, force: true })
    } finally {
      await rmdir(lock)
    }
  }
}

try {
  const args = argumentsForTrack()
  const [zh, en] = await Promise.all([readSubtitles(args.zh, '--zh'), readSubtitles(args.en, '--en')])
  let cues = mergeBilingual(zh, en)
  if (!cues.length) throw new AppError('PREPARE_INPUT', '清理后没有可用的字幕。')
  if (args.translate && cues.some(cue => cue.en && !cue.zh)) cues = await translateMissing(cues, args.meta.title)
  const track = toTrack(args.meta, cues)
  await writeTrack(args.output, track)
  console.log(`已生成字幕轨 ${track.id}，共 ${track.cues.length} 条字幕。`)
} catch (error) {
  console.error(error instanceof AppError ? error.message : '制作字幕轨失败，请检查输出目录和文件权限。')
  process.exitCode = 1
}
