import assert from 'node:assert/strict'
import test from 'node:test'
import { planExactPreview } from '../lib/tool-preview.js'
import { sourceUnits, sourceWindow } from '../lib/receipt-contract.js'
import { registerImmediatePreviews } from '../lib/receipt-store.js'

function fixture(goal = '运行测试并定位失败原因') {
  const events = [{ type: 'user/message', data: { content: [{ type: 'text', text: goal }] } }]
  const session = { surface: { nodes: [0] }, eventAt: i => events[i], get seq() { return events.length } }
  const passed = Array.from({ length: 1100 }, (_, i) => 'tests/test_a.py::test_case_' + i + ' PASSED [ 50%]')
  const failure = ['tests/test_a.py::test_bad FAILED [ 50%]', 'Traceback (most recent call last):',
    'E   AssertionError: mismatch', '任意未知行', 'tests/test_a.py::test_weird PASSED but with a note']
  const summary = '================ 1 failed, 1100 passed in 1.20s ================'
  const text = ['=== test session starts ===', ...passed.slice(0, 550), ...failure,
    ...passed.slice(550), summary].join('\r\n')
  return { text, args: { command: 'pytest -v' }, session, events, isError: true, failure, summary }
}

test('pytest: two omission markers restore the exact command output around a failure', () => {
  const input = fixture()
  const plan = planExactPreview('pwsh', input)
  assert.equal(plan.kind, 'test-log')
  assert.equal(plan.error, true)
  const preview = plan.render(17)
  assert.ok(preview.includes(input.failure.join('\r\n')))
  assert.ok(preview.endsWith(input.summary))
  const units = sourceUnits(plan.archiveText, plan.coordinate.unit)
  let gaps = 0
  const restored = preview.replace(/^\[AIOS pytest PASSED: .*aios_read_tool_output\(\{sourceId:17,offset:(\d+),limit:(\d+)\}\)\]\n/gm,
    (_, start, count) => {
      gaps++
      const { offset, limit } = sourceWindow(plan.coordinate, { offset: Number(start), limit: Number(count) })
      return units.slice(offset - 1, offset - 1 + limit).join('')
    })
  assert.equal(gaps, 2)
  assert.equal(restored, input.text)
})

test('pytest: explicit inspection requests, missing context and non-test output stay intact', () => {
  for (const goal of ['查通过清单', 'List every passing test', 'Which tests ran?', '查看完整输出']) {
    assert.equal(planExactPreview('pwsh', fixture(goal)).kind, 'inline')
  }
  const input = fixture()
  for (const patch of [{ session: undefined }, { args: { command: 'Get-Content pytest.log' } },
    { value: { stdout: { truncated: true } } }, { value: { outputTruncated: true } },
    { text: input.text.replace(input.summary, '') }, { text: input.text + '\n' + 'unknown'.repeat(2000) },
    { testLogOnly: true, isError: false, text: 'ordinary output\n'.repeat(2000) }]) {
    assert.equal(planExactPreview('pwsh', { ...input, ...patch }).kind, 'inline')
  }
})

test('PTC: a single inspected failing command is eligible without relaxing mixed dispatch protection', async () => {
  const { session, text, args, events } = fixture()
  const hooks = {}
  const ctx = { on: (event, hook) => { hooks[event] = hook } }
  const root = { name: 'run_code', agent: { session }, arguments: { code: 'inspect(await tools.pwsh({command:"pytest -v"}))' },
    signal: new AbortController().signal, callId: 'root', rootCallId: 'root', token: Symbol() }
  const child = { ...root, name: 'pwsh', parent: root, callId: 'child', token: Symbol(), arguments: args }
  const data = { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'pwsh' }
  events.push({ type: 'tool/call', data: { callId: 'root' } }, { type: 'tool/ptc-dispatch-start', data },
    { type: 'tool/ptc-dispatch', data: { ...data, isError: false } })
  const decision = { kind: 'accept' }
  const sources = { matchRecovery() {}, canRecover: () => true, fitsPreview: () => true,
    async save(record) { return { ...record, sourceId: 9 } } }
  registerImmediatePreviews(ctx, sources, undefined, () => true)
  const run = (exec, output, value) => hooks['tools/post-execute'](exec,
    { content: [{ type: 'text', text: output }], value, isError: false }, async () => decision)
  assert.equal(await run(child, text, { exitCode: 1 }), decision)
  const out = text + '\n'
  assert.match((await run(root, out, { logs: [out] })).content[0].text, /sourceId:9,offset:2,limit:550/)
  events.push({ type: 'tool/ptc-dispatch', data: { ...data, name: 'write', subCallId: 'other' } })
  assert.equal(await run(root, out, { logs: [out] }), decision)
})

test('pytest: post-execute stores the whole log before publishing pointers and keeps it if saving fails', async () => {
  const { session, text, args } = fixture()
  const hooks = {}
  const ctx = { on: (event, hook) => { hooks[event] = hook } }
  const exec = { name: 'pwsh', agent: { session }, arguments: args, signal: new AbortController().signal,
    callId: 'pwsh-1', rootCallId: 'pwsh-1', token: Symbol() }
  const result = { content: [{ type: 'text', text }], value: { exitCode: 1 }, isError: false }
  const decision = { kind: 'accept' }
  let saved
  const sources = { matchRecovery() {}, canRecover: () => true, fitsPreview: () => true,
    async save(record) { saved = record } }
  registerImmediatePreviews(ctx, sources, undefined, () => true)
  const run = () => hooks['tools/post-execute'](exec, result, async () => decision)
  assert.equal(await run(), decision)
  assert.equal(saved.text, text)
  assert.equal(saved.isError, true)
  sources.save = async record => ({ ...record, sourceId: 7 })
  assert.match((await run()).content[0].text, /sourceId:7,offset:2,limit:550/)
  sources.canRecover = () => false
  assert.equal(await run(), decision)
})
