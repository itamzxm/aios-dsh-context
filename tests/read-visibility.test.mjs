import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReadDedup } from '../lib/read-dedup.js'
import { registerImmediatePreviews } from '../lib/receipt-store.js'
import { recoveryCoordinateKind, sourceWindow } from '../lib/receipt-contract.js'

function nativeReader() {
  const hooks = {}, shown = []
  const ctx = { on: (name, fn) => { hooks[name] = fn }, get: () => ({ processPath: path => path }) }
  const dedup = createReadDedup(() => true, () => shown)
  registerImmediatePreviews(ctx, { matchRecovery() {}, fitsReadOutput: (_, text) => text.length <= 2048 },
    undefined, () => true, dedup)
  const agent = { session: { surface: { contentGeneration: 1 } } }
  const lines = Array.from({ length: 24 }, (_, i) => ({ number: i + 1, text: 'a'.repeat(170) + i }))
  async function read(offset, limit, path = 'file.txt', version = 'v1') {
    const callId = 'read-' + shown.length
    const exec = { agent, token: {}, callId, name: 'read', signal: new AbortController().signal,
      arguments: { file_path: path, offset, limit } }
    hooks['fs/observed'](path, { kind: 'present', version }, exec)
    const value = { path, offset, totalLines: lines.length, lines: lines.slice(offset - 1, offset - 1 + limit) }
    const content = [{ type: 'text', text: value.lines.map(l => l.number + ': ' + l.text).join('\n') }]
    const result = await hooks['tools/post-execute'](exec, { value, content }, async () => ({ kind: 'accept' }))
    shown.push({ role: 'tool', toolCallId: callId, content: result.content ?? content })
    return shown.at(-1).content[0].text
  }
  return { read, shown }
}

test('a host read that fits only in pages never suppresses its own continuation', async () => {
  const { read } = nativeReader()
  const rows = []
  let offset = 1
  for (let page = 0; page < 24 && offset <= 24; page++) {
    const body = await read(offset, 25 - offset)
    const returned = [...body.matchAll(/^(\d+): /gm)].map(m => Number(m[1]))
    assert.ok(returned.length)
    rows.push(...returned)
    offset += returned.length
    if (offset <= 24) assert.ok(body.includes('"offset":' + offset))
  }
  assert.deepEqual(rows, Array.from({ length: 24 }, (_, i) => i + 1))
})

test('a repeated range needs exact visible lines and the observed version', async () => {
  const { read, shown } = nativeReader()
  await read(1, 10)
  assert.match(await read(3, 5), /AIOS read-dedup/)
  shown[0].content[0].text = 'folded'
  assert.match(await read(3, 5), /^3: /)
  assert.match(await read(3, 5, 'file.txt', 'v2'), /^3: /)
  await read(3, 5, 'file.md')
  assert.match(await read(3, 5, 'file.md'), /^3: /)
})

test('receipt coordinates use original unit numbers and keep legacy queries separate', () => {
  const source = { first: 41, last: 120, unit: 'line' }
  assert.deepEqual(sourceWindow(source, {}), { offset: 41, limit: 80 })
  assert.deepEqual(sourceWindow(source, { offset: 50, limit: 3 }), { offset: 50, limit: 3 })
  for (const input of [{ offset: 0 }, { offset: 40 }, { offset: 121 }, { limit: 0 }]) {
    assert.throws(() => sourceWindow(source, input), /41–120/)
  }
  assert.equal(recoveryCoordinateKind({ event: 0, query: 'error' }), 'legacy')
  assert.equal(recoveryCoordinateKind({ sourceId: 4 }), 'source')
  for (const extra of [{ event: 0 }, { query: 'x' }, { ofset: 12 }]) {
    assert.throws(() => recoveryCoordinateKind({ sourceId: 4, ...extra }))
  }
})
