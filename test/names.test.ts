import { test } from 'node:test'
import assert from 'node:assert/strict'
import { properNames } from '../src/core/names.ts'
import type { Track } from '../src/core/types.ts'

const track = (...lines: string[]): Track => ({
  id: 't', title: 'T', durationMs: 1000, cues: lines.map((en, i) => ({ start: i * 10, end: i * 10 + 5, en })),
} as Track)

test('properNames keeps repeated names and drops sentence starts, common words and shouting', () => {
  const names = properNames(track(
    'Did Marlo see it?', "That is Marlo's boat.", 'We sail to Venta with Marlo.', 'Is Venta far?',
    'Lanterns are lit.', 'So Lanterns were lit. The lanterns, Lanterns!', 'RUN TO ORBEL', 'RUN TO ORBEL', 'Ask Quill.',
  ))
  assert.deepEqual(names, ['Marlo', 'Venta'])
  assert.deepEqual(properNames(track('Did Marlo see Venta?', 'Did Marlo and Venta go?'), 1), ['Marlo'])
})
