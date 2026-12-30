import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { registerImmediatePreviews } from '../lib/receipt-store.js'

const rows = Array.from({ length: 296 }, (_, i) => ({
  path: 'context.txt', lineNumber: i + 1, line: (i === 180 ? 'internal validity' : 'drinking age') + ' example '.repeat(7),
}))

async function inspectMatches(displayed, { matches = rows, incomplete } = {}) {
  const hooks = {}, saved = []
  registerImmediatePreviews({ on(n, f) { hooks[n] = f } }, {
    matchRecovery() {}, canRecover: () => true, fitsPreview: (_, s) => Buffer.byteLength(s) <= 4096,
    async save(record) { saved.push(record.text); return { ...record, sourceId: 26 } },
  }, undefined, () => true)
  const root = { token: Symbol(), agent: { session: {} }, callId: 'r', rootCallId: 'r', name: 'run_code',
    signal: new AbortController().signal, arguments: { code: 'inspect(r.matches)' } }
  const send = (exec, text, value) => hooks['tools/post-execute'](exec,
    { value, content: [{ type: 'text', text }], isError: false }, async () => ({ kind: 'accept' }))
  await send({ ...root, token: Symbol(), parent: root, name: 'grep',
    arguments: { pattern: 'drinking age|internal validity|NOT_IN_RESULT' } },
  'Found 250 of 296 matches', { matches, incomplete })
  const text = inspect(displayed, { maxArrayLength: null, depth: null }) + '\n'
  const result = await send(root, text, { logs: [text] })
  assert.ok(saved.every(s => s === text))
  return result.content?.[0].text ?? text
}

test('direct matches array keeps the path, whole index and a rare literal in the middle', async () => {
  const preview = await inspectMatches(rows)
  assert.ok(Buffer.byteLength(preview) <= 4096)
  assert.ok(preview.includes('"context.txt" 296 处 行号 ' + rows.map(m => m.lineNumber).join(',')))
  assert.ok(preview.includes('181: ' + rows[180].line))
  assert.doesNotMatch(preview, /NOT_IN_RESULT/)
  const mixed = rows.map((m, i) => i % 2 ? { ...m, path: 'other.txt' } : m)
  assert.match(await inspectMatches(mixed, { matches: mixed }), /context\.txt:1: [^\n]+\nother\.txt:2: /)
})

test('a partial, redacted, reordered or incomplete array cannot restore hidden children', async () => {
  const matches = [...rows, { path: 'hidden.txt', lineNumber: 999, line: 'SECRET' }]
  for (const shown of [rows, rows.map(m => ({ ...m, path: 'public.txt' })), rows.slice().reverse()]) {
    assert.doesNotMatch(await inspectMatches(shown, { matches }), /检索摘录|hidden\.txt|SECRET/)
  }
  assert.doesNotMatch(await inspectMatches(rows.slice().reverse()), /检索摘录/)
  assert.doesNotMatch(await inspectMatches(rows.map(m => ({ ...m, line: 'masked' }))), /检索摘录/)
  assert.doesNotMatch(await inspectMatches(rows, { incomplete: 'timeout' }), /检索摘录|sourceId:/)
})
