import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, readdirSync} from 'node:fs'
test('界面里用到的图标都在 res 里', () => {
  const code = readdirSync('src/ui').map(f => readFileSync('src/ui/' + f, 'utf8')).join('\n')
  assert.ok(!/@icons\/[^'"]*\$\{/.test(code), '图标名要写全，不能拼')
  assert.deepEqual([...code.matchAll(/@(icons\/[\w.-]+)/g)].map(m => m[1]!).filter(f => !existsSync('res/' + f)), [])
})
