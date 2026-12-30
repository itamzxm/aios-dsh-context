import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { registerImmediatePreviews } from '../lib/receipt-store.js'
import { findReceipt } from '../lib/receipt-search.js'
import { receiptWindow, recoveryCoordinateKind } from '../lib/receipt-contract.js'

function fixture({ cap = 4096, allowed = true, save = true } = {}) {
  const hooks = {}, stored = []
  const root = { name: 'run_code', agent: { session: {} }, token: Symbol(), callId: 'outer', rootCallId: 'outer',
    signal: new AbortController().signal, arguments: {} }
  registerImmediatePreviews({ on(name, fn) { hooks[name] = fn } }, {
    matchRecovery() {}, canRecover: () => allowed, fitsPreview: (_, text) => Buffer.byteLength(text) <= cap,
    async save(record) { stored.push(record); if (save) return { ...record, sourceId: 9 } },
  }, undefined, () => true)
  async function send(exec, text, value, isError = false) {
    const result = { value, content: [{ type: 'text', text }], isError }
    const decision = await hooks['tools/post-execute'](exec, result, async () => ({ kind: 'accept' }))
    return decision.content?.[0].text ?? text
  }
  async function grep(pattern, matches, { text = 'matches', native = false, incomplete } = {}) {
    return send({ ...root, name: 'grep', parent: native ? undefined : root, token: Symbol(),
      arguments: { pattern } }, text, { matches, incomplete })
  }
  return { root, grep, stored, send, run: (text, isError) => send(root, text, { logs: [text] }, isError) }
}

const hit = (line, lineNumber) => ({ line, lineNumber, path: 'private.txt' })
const render = value => inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null }) + '\n'

test('multi-pattern PTC inspect keeps every group, source numbers and the exact displayed archive', async () => {
  const f = fixture()
  const out = {}
  const sizes = [63, 1, 27, 42, 124, 224]
  for (let i = 0; i < sizes.length; i++) {
    const pattern = 'section ' + i
    const matches = Array.from({ length: sizes[i] }, (_, n) => hit('a paragraph about ' + pattern + ' with supporting text', n + 1))
    await f.grep(pattern, matches)
    out[pattern] = matches.map(m => ({ n: m.lineNumber, t: m.line.slice(0, 240) }))
  }
  const text = render(out), preview = await f.run(text)
  assert.ok(Buffer.byteLength(preview) <= 4096)
  assert.match(preview, /aios_read_tool_output\(\{sourceId:9,offset:1,limit:\d+\}\)/)
  for (const [pattern, rows] of Object.entries(out)) {
    assert.ok(preview.includes(JSON.stringify(pattern) + ' ' + rows.length + ' 处'))
    assert.ok(preview.includes(rows.map(row => row.n).join(',')))
    assert.ok(preview.includes(rows[0].t))
  }
  assert.doesNotMatch(preview, /private\.txt/)
  assert.equal(f.stored[0].text, text)
})

test('a long first hit does not starve other searches or hide a literal in its middle', async () => {
  const f = fixture({ cap: 1024 })
  const out = {}
  for (const pattern of ['target', 'later', 'empty']) {
    const matches = pattern === 'empty' ? [] : [hit('甲'.repeat(5500) + pattern + '乙'.repeat(5500), 926)]
    await f.grep(pattern, matches)
    out[pattern] = matches.map(m => ({ l: m.lineNumber, t: m.line }))
  }
  const text = render(out), preview = await f.run(text)
  assert.ok(Buffer.byteLength(preview) <= 1024)
  assert.match(preview, /926: .*甲target乙/)
  assert.match(preview, /926: .*甲later乙/)
  assert.match(preview, /"empty" 0 处/)
  assert.equal(f.stored[0].text, text)
})

test('matching a displayed plain line keeps its actual neighbours, not unrelated bookends', async () => {
  const f = fixture()
  const text = 'A\n'.repeat(7500) + 'B\nC\nD\n' + 'E\n'.repeat(7500)
  await f.grep('C', [hit('C', 7502)])
  const preview = await f.run(text)
  assert.match(preview, /7501: B\n> 7502: C\n  7503: D/)
  assert.doesNotMatch(preview, /: A|: E|private/)
  assert.equal(f.stored[0].text, text)
})

test('native search respects the rendered result, incompleteness and read authority', async () => {
  const matches = Array.from({ length: 230 }, (_, i) => hit('visible ' + 'x'.repeat(115), i + 1))
  const text = 'Found 230 matches\n\nprivate.txt\n' + matches.map(m => 'Line ' + m.lineNumber + ': ' + m.line).join('\n')
  const native = opts => fixture(opts).grep('visible', matches, { native: true, text })
  assert.match(await native(), /检索摘录.*\n230 处\nprivate.txt:1: visible/)
  assert.equal(await native({ allowed: false }), text)
  assert.equal(await native({ save: false }), text)
  assert.equal(await fixture().grep('visible', matches, { native: true, text, incomplete: 'timeout' }), text)
  const clipped = text.replace('230 matches', '230 of 231 matches')
  assert.equal(await fixture().grep('visible', [...matches, hit('hidden', 231)], { native: true, text: clipped }), clipped)
})

test('compact file rows can be sampled without inferring hidden results from mixed logs', async () => {
  const f = fixture()
  const matches = Array.from({ length: 546 }, (_, i) => hit('route ' + 'x'.repeat(80), i + 1))
  await f.grep('route', matches)
  const text = '546\n' + matches.map(m => m.path + ':' + m.lineNumber + ': ' + m.line).join('\n') + '\n'
  assert.match(await f.run(text), /546 处\nprivate.txt:1: route/)
  const mixed = text + 'Error: important diagnostic\n'
  assert.equal(await f.run(mixed), mixed)
})

test('transformed or ordinary output never restores hidden child fields or invents a search', async () => {
  const f = fixture()
  await f.grep('SECRET', [hit('SECRET', 3)])
  const text = 'ordinary output\n'.repeat(3000)
  const preview = await f.run(text)
  assert.doesNotMatch(preview, /检索摘录|SECRET|private/)
  assert.equal(f.stored[0].text, text)
  assert.equal(await f.run(text, true), text)
  assert.equal(await fixture().run(text), preview)
  const empty = fixture()
  await empty.grep('nothing', [])
  assert.equal(await empty.run('no hits'), 'no hits')
})

test('native script previews preserve the success trailer, failed and clipped results stay intact', async () => {
  const f = fixture()
  const exec = { ...f.root, name: 'fastsh_script' }
  const body = 'record\n'.repeat(5000)
  for (const trailer of ['[31ms · external · exit 2]', '[31ms · external · timed out]', '[31ms · exte']) {
    const text = body + trailer
    assert.equal(await f.send(exec, text, text), text)
  }
  const text = body + '[31ms · external]'
  const preview = await f.send(exec, text, text)
  assert.match(preview, /sourceId:9/)
  assert.ok(preview.endsWith('[31ms · external]'))
})

test('literal search on authorized snapshots supports precise offsets, repeated hits, edges and no hits', () => {
  const units = ['A', 'B', 'C', 'D', 'E', 'C']
  const source = { unit: 'line', first: 41, filePath: 'archived' }
  const find = (s, from = 41) => findReceipt({ sourceId: 8, find: s }, source, units, from, () => true)
  assert.deepEqual(find('C'), { sourceId: 8, unit: 'line', match: 43, first: 42, last: 44, nextOffset: 46, text: 'B\nC\nD' })
  assert.equal(find('C', 46).text, 'E\nC')
  assert.equal(find('A').text, 'A\nB')
  assert.equal(find('.*').match, null)
  assert.equal(find('c').text, '')
  assert.equal(recoveryCoordinateKind({ sourceId: 8, find: 'C', offset: 42 }), 'source')
  for (const p of [{ event: 8, find: 'C' }, ...['', 12, 'x\n', 'x'.repeat(201)].map(find => ({ sourceId: 8, find })),
    { sourceId: 8, find: 'C', limit: 1 }]) assert.throws(() => recoveryCoordinateKind(p))
})

test('long lines and cross-chunk hits retain the target even with a small recovery budget', () => {
  const text = 'a'.repeat(255) + 'left-right' + 'b'.repeat(5000)
  const source = receiptWindow(text)
  assert.equal(source.unit, 'chunk')
  const page = findReceipt({ sourceId: 9, find: 'left-right' }, source, source.units, 1, s => s.length < 200)
  assert.equal(page.match, 1)
  assert.equal(page.truncated, true)
  assert.match(page.text, /aleft-rightb/)
})

test('verbatim grep + full read binds the read path and never overrides explicit or protected reads', async () => {
  const lines = Array.from({ length: 700 }, (_, n) => ({ number: n + 1, text: 'row ' + (n + 1) + ' data' }))
  const text = lines.map(l => l.text).join('\n') + '\n'
  for (const [path, args] of [['plain.txt', {}], ['rules.md', {}], ['plain.txt', { limit: 700 }]]) {
    const f = fixture()
    await f.grep('350', [hit('row 350 data', 350)])
    await f.send({ ...f.root, name: 'read', parent: f.root, token: Symbol(), arguments: { file_path: path, ...args } },
      '<path>' + path + '</path>\n<type>file</type>\n<content>\n' + text + '</content>',
      { path, offset: 1, totalLines: lines.length, lines })
    const preview = await f.run(text)
    if (args.limit || path.endsWith('.md')) {
      assert.equal(preview, text)
      assert.equal(f.stored.length, 0)
    } else {
      assert.match(preview, /row 349 data\n> 350: row 350 data\n  351: row 351 data/)
      assert.deepEqual(f.stored[0].readPaths, [path])
      assert.equal(f.stored[0].text, text)
      assert.equal(await f.run(text.replace('row 349 data', 'edited')), text.replace('row 349 data', 'edited'))
    }
  }
})
