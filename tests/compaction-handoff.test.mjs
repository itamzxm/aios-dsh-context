import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const local = name => import(new URL(name + '.js', root))
const { official, hostResolutionError } = await local('host')
const { quoteInventory, pressureLimit, shouldCompact } = await local('lib/compaction-history')
const { readUserPage } = await local('lib/user-history')
const text = value => [{ type: 'text', text: value }]

test('95% is inclusive; smaller explicit limits still trigger first', () => {
  const defaults = pressureLimit(272000)
  assert.deepEqual(defaults, { threshold: 258400, hardCap: 258400 })
  assert.equal(shouldCompact(258399, defaults), false)
  assert.equal(shouldCompact(258400, defaults), true)
  assert.equal(shouldCompact(258401, defaults), true)
  assert.equal(pressureLimit(272000, 270000).threshold, 258400)
  const lower = pressureLimit(272000, 200000)
  assert.equal(shouldCompact(199999, lower), false)
  assert.equal(shouldCompact(200000, lower), true)
})

test('repeat checkpoints offer both sides of a previously quoted decision in order', () => {
  const events = [
    { type: 'assistant/message', data: { message: { content: text('proposal') } } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: text('按你推荐来吧') } },
    { type: 'compaction/summary', data: { compactionId: 'a', quotedSeqs: [0, 1], shadowedSeqs: [0, 1] } },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 'a' } }, sourceEventSeqs: [2, 0, 1] },
  ]
  const retained = quoteInventory({ eventAt: i => events[i] }, [3]).items
  assert.deepEqual(retained.map(r => [r.assistant, r.parts[0].text]), [[true, 'proposal'], [undefined, '按你推荐来吧']])
})

// Real DSH session, pricing, tool cuts and stream assembly. No network or persistent session.
if (hostResolutionError) {
  const desktop = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
  const available = existsSync(desktop) && !process.versions.electron
  test('native DSH compaction scenarios', { skip: available ? false : hostResolutionError.message }, () => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    delete env.NODE_TEST_CONTEXT
    const output = execFileSync(desktop, [fileURLToPath(import.meta.url)], { env, encoding: 'utf8', windowsHide: true })
    assert.match(output, /native DSH completed/)
  })
} else {
  const { Context } = await official('@deepseek-ai/cordis')
  const { buildSessionHeader, checkSessionLog } = await official('@deepseek-ai/dsh-session')
  const { ArraySessionData, SessionDataService } = await official('@deepseek-ai/dsh-session-data')
  const { Session, SessionStore, appendPluginRecord } = await official('@deepseek-ai/dsh-session-store')
  const { createUserMessage, createAssistantMessage, createToolResultMessage } = await official('@deepseek-ai/dsh-llm')
  const { TokenMeter } = await official('@deepseek-ai/dsh-token-meter')
  const { sourceRecord } = await local('lib/receipt-contract')
  const { default: Engine } = await local('lib/compaction')

  // SessionStore supplies the real request header/context and tool-history
  // projections. Cordis activates dependent registrations asynchronously.
  const owner = new Context()
  const sessionData = new SessionDataService(owner)
  new SessionStore(owner)
  await new Promise(resolve => setImmediate(resolve))

  function fixture(response = () => 'local handoff') {
    const id = 'handoff-fixture'
    const log = checkSessionLog(id, buildSessionHeader(id), undefined, undefined, 'snapshot')
    const data = new ArraySessionData(log, sessionData)
    const session = Session.fromData(data, { mode: 'create' })
    const header = { config: { provider: 'test', model: 'local' } }
    const signal = new AbortController().signal
    const captures = [], warnings = [], reports = []
    const tokenMeter = Object.assign(Object.create(TokenMeter.prototype), {
      states: new WeakMap(), _routeImagePricing: () => undefined, _fileRequestText: () => undefined,
    })
    const engine = Object.assign(Object.create(Engine.prototype), {
      turns: new WeakMap(), config: {}, missingCapacity: new Set(),
    })
    Object.defineProperty(engine, 'ctx', { value: {
      tokenMeter, get: name => name === 'aiosContextCleanupReport' ? row => reports.push(row) : undefined,
      logger: { info() {}, warn: msg => warnings.push(msg) },
      sessions: { flush: async () => {} }, llm: { async *stream(req) {
        captures.push(req)
        const reply = response(req)
        if (Array.isArray(reply)) { yield* reply; return }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } },
    } })
    let turn = 0, step = 0
    const append = (type, data, sourceEventSeqs) => session.append(type, data, { surfaceOp: 'append', sourceEventSeqs }).seq
    const next = () => session.append('step/start', { turn, step: ++step })
    const finish = () => session.append('step/end', { turn, step })
    const end = (kind = 'completed') => { finish(); session.append('turn/end', { turn, reason: { kind } }) }
    const user = (body, extra = [], source = { kind: 'user' }) =>
      append('user/message', createUserMessage({ source, content: [...text(body), ...extra] }))
    const start = body => { session.append('turn/start', { turn: ++turn }); step = 0; next(); return user(body) }
    const say = (body, extra = [], overrides = {}) => append('assistant/message', { turn, step,
      message: createAssistantMessage({ source: { kind: 'model', ...header.config, ...overrides },
        content: [...text(body), ...extra] }), stream: [] })
    function tool(body, child = 'read') {
      const callId = 'outer-' + session.seq
      const block = { type: 'tool-call', id: callId, name: 'run_code', arguments: '{}' }
      const assistant = say('lookup', [block])
      const call = session.append('tool/call', { turn, step, callId, name: block.name, arguments: '{}' }).seq
      const data = { rootCallId: callId, parentCallId: callId, subCallId: 'child', name: child,
        arguments: { file_path: 'C:\\fixtures\\old.txt' } }
      session.append('tool/ptc-dispatch-start', data)
      session.append('tool/ptc-dispatch', { ...data, isError: false, meta: { path: data.arguments.file_path } })
      const message = createToolResultMessage({ callId, content: text(body), isError: false })
      const receipt = append('tool/result', { turn, step, message }, [call])
      const sourceId = appendPluginRecord(session, sourceRecord, { version: 2, owner: session.header.id,
        unit: 'line', first: 1, last: 1, callId, key: 'key', spillPath: 'fixture', targetKey: 'target',
        spillVersion: 'v', sha256: 'a'.repeat(64), size: body.length, readPaths: [data.arguments.file_path] })
      const fold = messages => messages.map(m => m.id === message.id
        ? { ...m, content: text('aios_read_tool_output({sourceId:' + sourceId + '})') } : m)
      return { assistant, receipt, sourceId, fold }
    }
    function responsesTool(id, body, usage, replayState = responseReplay(id)) {
      const callId = 'call_' + id + '|fc_' + id
      const content = [{ type: 'reasoning', text: 'planning' }, ...text('lookup'),
        { type: 'tool-call', id: callId, name: 'run_code', arguments: '{}' }]
      const message = createAssistantMessage({ source: { kind: 'model', ...header.config, replayState }, content })
      const stream = content.map((block, index) => ({ type: 'chunk', chunk: { type: 'block-end', index, block } }))
      const call = append('assistant/message', { turn, step, message, stream, ...(usage && { usage }) })
      const seq = session.append('tool/call', { turn, step, callId, name: 'run_code', arguments: '{}' }).seq
      const reply = createToolResultMessage({ callId, content: text(body), isError: false })
      return { call, result: append('tool/result', { turn, step, message: reply }, [seq]) }
    }
    const run = (options = {}) => engine.compactBeforeRequest({ session }, {
      header, turn, signal, contextWindow: 1000, messages: session.deriveMessages(), ...options,
    })
    session.append('request/header', { header, reason: 'initial' })
    assert.equal(session.requestHeader()?.config.model, 'local')
    return { session, engine, signal, start, next, user, say, tool, responsesTool, end, finish, run, captures, warnings, reports }
  }
  const responseReplay = id => ({
    response: { kind: 'pi-ai', version: 2, api: 'openai-responses', provider: 'test', model: 'local', stopReason: 'toolUse' },
    blocks: [
      { type: 'reasoning', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_' + id, encrypted_content: 'opaque-' + id, summary: [] }) },
      { type: 'text', textSignature: JSON.stringify({ v: 1, id: 'msg_' + id, phase: 'commentary' }) },
      { type: 'tool-call' },
    ],
  })

  test('Responses pressure checkpoints a closed group without touching the latest signed tool round or drain protection', async () => {
    const f = fixture()
    f.start('working')
    const old = f.responsesTool('old', 'x'.repeat(360000))
    f.finish(); f.next()
    const tail = f.responsesTool('tail', 'latest', { inputTokens: 1736, cacheReadTokens: 273749, outputTokens: 457 })
    f.finish(); f.next()
    const before = structuredClone(f.session.deriveMessages())
    const { knownUnsignedReplay, protectsReplayPrefix } = await local('lib/request-maintenance')
    assert.equal(knownUnsignedReplay(before.at(-2)), false)
    assert.equal(protectsReplayPrefix(before.at(-2)), true)
    let drain
    const result = await f.run({ contextWindow: 272000, prune: data => { drain = data } })
    assert.equal(drain.limits.threshold, 258400)
    assert.ok(drain.measurement.totalTokens >= 275485)
    assert.ok(drain.protectedSeqs.has(old.call) && drain.protectedSeqs.has(old.result))
    assert.ok(result, f.warnings.join('\n'))
    assert.deepEqual(result.shadowedSeqs, [old.call, old.result])
    assert.equal(f.captures.length, 1)
    assert.deepEqual(f.captures[0].messages.slice(0, 2), before.slice(1, 3))
    assert.deepEqual(f.session.deriveMessages().slice(-2), before.slice(-2))
    assert.deepEqual(f.session.surface.nodes.slice(-2), [tail.call, tail.result])
    assert.equal(await f.run({ contextWindow: 272000, recheck: true }), null)
    assert.deepEqual(f.warnings, [])
  })

  test('Responses reasoning accepts completed items but protects unfinished or unfamiliar items', async () => {
    for (const [fields, eligible] of [
      [{ status: 'completed' }, true],
      [{ status: 'in_progress' }, false],
      [{ status: 'incomplete' }, false],
      [{ status: 'unknown' }, false],
      [{ status: null }, false],
      [{ status: 'completed', future: true }, false],
    ]) {
      const f = fixture()
      f.start('working')
      const replay = responseReplay('old')
      const block = replay.blocks[0]
      block.thinkingSignature = JSON.stringify({ ...JSON.parse(block.thinkingSignature), ...fields })
      const old = f.responsesTool('old', 'x'.repeat(10000), undefined, replay)
      f.finish(); f.next()
      f.responsesTool('tail', 'latest')
      f.finish(); f.next()
      const before = structuredClone(f.session.deriveMessages())
      const result = await f.run()
      assert.equal(!!result, eligible, JSON.stringify(fields))
      if (eligible) {
        assert.deepEqual(result.shadowedSeqs, [old.call, old.result])
        assert.deepEqual(f.captures[0].messages.slice(0, 2), before.slice(1, 3))
      } else {
        assert.equal(f.captures.length, 0)
        assert.deepEqual(f.session.deriveMessages(), before)
      }
    }
  })

  test('unrecognized, malformed, prefix-bound and cross-route replay keep the earlier history intact', async () => {
    for (const change of [
      r => { r.response.api = 'anthropic-messages' },
      r => { r.response.prefixDigest = 'digest' },
      r => { r.response.provider = 'other' },
      r => { r.response.model = 'other' },
      r => { r.response.version++ },
      r => { r.blocks.pop() },
      r => { r.blocks[1].type = 'reasoning' },
      r => { r.blocks[0].thinkingSignature = '{' },
      r => { r.blocks[0].thinkingSignature = '{"type":"reasoning"}' },
      r => { r.blocks[1].textSignature = '{"v":1,"id":"msg","phase":"unknown"}' },
      r => { r.blocks[2].thoughtSignature = 'opaque' },
      r => { r.blocks[0].redacted = true },
      null,
    ]) {
      const f = fixture()
      f.start('working')
      const replay = responseReplay('old')
      change?.(replay)
      f.responsesTool('old', 'x'.repeat(10000), undefined, replay)
      f.finish(); f.next()
      f.responsesTool('tail', 'latest')
      f.finish(); f.next()
      const before = f.session.surface.nodes.slice()
      const options = change ? {} : { header: { config: { provider: 'test', model: 'other' } } }
      assert.equal(await f.run(options), null, String(change))
      assert.equal(f.captures.length, 0)
      assert.deepEqual(f.session.surface.nodes, before)
    }
  })

  const choose = req => req.messages.at(-1).content[0].text.match(/ARCHIVE_COMPLETED_[\w-]+/)?.[0] ?? 'handoff'
  const handoff = choices => 'local handoff\nAIOS_QUOTES=' + JSON.stringify(choices)
  const taskRows = req => JSON.parse(req.messages.at(-1).content[0].text.split('\nAIOS_TASK=').at(-1))
  const group = f => f.session.deriveMessages().flatMap(m => m.content).map(b => b.text)
    .join('\n').match(/"group":"([a-f0-9]{64})"/)?.[1]
  const search = (f, text) => readUserPage(f.session, { op: 'user-search', group: group(f), text }).hits

  test('an independent request can reclaim the previous answer without losing an actual decision', async () => {
    for (const [request, keep] of [
      ['请问可以概括下文吗\n企业可以修改下季度方案。', false],
      ['请总结以下故事\n经理表示：“按你刚才的建议做。”', false],
      ['Please summarize this article.', false],
      ['可以，按你刚才的方案做。', true],
      ['关于昨天的事\n我撤回之前的授权。', true],
      ['我想了一下\n还是撤回授权，后面不要再做。', true],
      ['更新一下\n我改变主意了，撤回授权。', true],
      ['我考虑过了，批准执行。', true],
      ['I have changed my mind.\nPlease cancel it.', true],
      ['请概括下列文章\n某经理说：“我考虑过了，批准执行。”', false],
      ['以下是材料\n我同意，按你的方案做。', true],
      ['Do not proceed with that plan.', true],
    ]) {
      const f = fixture()
      f.start('write a story')
      const old = f.say('data '.repeat(2400))
      f.end()
      const latest = f.start(request + '\n' + 'ARTICLE '.repeat(2800))
      const result = await f.run({ contextWindow: 8192 })
      assert.equal(!!result, !keep, request)
      assert.equal(f.session.surface.nodes.includes(old), keep, request)
      assert.ok(f.session.surface.nodes.includes(latest))
    }
  })

  test('large past prompts can release space even with tiny replies, while the active prompt stays live', async () => {
    for (const length of [20000, 100000]) {
      const f = fixture()
      const old = f.start('x'.repeat(length)); f.say('done'); f.end()
      const active = f.start('Review totals.\n' + 'y'.repeat(14000))
      const result = await f.run({ contextWindow: length === 20000 ? 8192 : 27000 })
      assert.equal(result?.quoteMode, 'missing')
      assert.deepEqual(result.retainedUserSeqs, [])
      assert.ok(result.shadowedSeqs.includes(old) && f.session.surface.nodes.includes(active))
      assert.equal(f.captures.length, 1)
      assert.deepEqual(taskRows(f.captures[0]), [{ seq: active, text: 'Review totals.', incomplete: true }])
      assert.equal(search(f, 'xxxxx')[0].seq, old)
    }
    const f = fixture()
    f.start('short'); f.say('done'); f.end(); f.start('active'.repeat(3000))
    assert.equal(await f.run(), null)
    assert.equal(f.captures.length, 0)
    assert.deepEqual(f.reports, [])
  })

  test('keep independent text blocks in order, excluding reasoning and signed progress', async () => {
    const blocks = [...text('progress'), { type: 'reasoning', text: 'planning' }, ...text('evidence'), ...text('next step')]
    for (const phases of [[undefined, undefined, undefined, undefined], ['commentary', undefined, 'final_answer', 'final_answer']]) {
      const replayState = phases[0] && { blocks: blocks.map(({ type }, i) => ({
        type, textSignature: JSON.stringify({ v: 1, id: 'msg_' + i, phase: phases[i] }),
      })) }
      const f = fixture(() => [
        ...blocks.map((block, index) => ({ type: 'block-end', index, block })),
        { type: 'finish', reason: { kind: 'stop' }, replayState },
      ])
      f.start('task'); f.say('data '.repeat(1200)); f.end(); f.start('fresh task')
      const result = await f.run()
      assert.equal(result?.summary[0].text, (replayState ? '' : 'progress\n') + 'evidence\nnext step')
      assert.equal(f.reports[0].kind, 'summary')
      assert.ok(f.reports[0].before > f.reports[0].after)
    }
  })

  test('a refusal or a direct conflict cannot replace the original history', async () => {
    for (const answer of ['Sorry, I cannot summarize that.', 'I’m sorry, but I can’t summarize that.', '很抱歉，我不能对上述内容进行总结。',
      '用户要求删除原件。', 'Publish the report.', '保留期限为30小时', 'ttl=40']) {
      const f = fixture(() => answer)
      f.start('不要删除原件。Do not publish the report. 保留期限设为30天。ttl=30')
      f.say('task history '.repeat(600)); f.end(); f.start('new task')
      const before = f.session.surface.nodes.slice()
      assert.equal(await f.run(), null, answer)
      assert.equal(f.captures.length, 1)
      assert.deepEqual(f.session.surface.nodes, before)
      assert.deepEqual(f.reports, [])
    }
    const f = fixture(() => '用户拒绝了之前的方案。不要删除原件。ttl=50')
    f.start('ttl=30'); f.say('original'); f.end()
    f.start('ttl=50。不要删除原件。'); f.say('revised '.repeat(1000)); f.end()
    f.start('fresh task')
    assert.ok(await f.run(), f.warnings.join('\n'))
  })

  test('native DSH completed passage can be archived in one model request', async () => {
    const f = fixture(choose)
    const original = f.start('earlier task'), long = f.say('A'.repeat(5000))
    f.end()
    const latest = f.start('new task')
    const result = await f.run()
    assert.equal(result?.archived, true, f.warnings.join('\n'))
    assert.equal(f.captures.length, 1)
    assert.deepEqual(result.shadowedSeqs, [original, long])
    assert.ok(f.session.surface.nodes.includes(latest))
    assert.equal(f.session.eventAt(long).data.message.content[0].text.length, 5000)
    assert.deepEqual(result.retainedUserSeqs, [])
    assert.equal(search(f, 'earlier task')[0].seq, original)
  })

  test('one large checkpoint makes room for sustained growth without disabling future pressure checks', async () => {
    for (const contextWindow of [32000, 68000]) {
      const trigger = Math.floor(contextWindow * 0.8)
      let summaries = 0
      const f = fixture(() => 'progress '.repeat(240) + handoff(summaries++ ? [] : [{ seq: user, text: 'exact constraint' }]))
      f.engine.config.autoCompactTokenLimit = trigger
      const price = () => f.engine.ctx.tokenMeter.measure(f.session, f.session.requestHeader()).totalTokens
      const user = f.start('old evidence\nexact constraint')
      while (price() < trigger) f.say('history '.repeat(120))
      f.end(); f.start('check an older detail')
      const previous = f.say('older detail settled')
      f.end()
      const latest = f.start('inspect current state')
      const recent = f.tool('recent evidence')
      f.end()
      const active = f.start('review the evidence')
      const first = await f.run({ contextWindow })
      assert.ok(first?.shadowedSeqs.includes(user), f.warnings.join('\n'))
      assert.deepEqual(first.retainedUserSeqs, [user])
      assert.equal(search(f, 'old evidence')[0].seq, user)
      assert.ok(first.shadowedSeqs.includes(previous))
      for (const seq of [latest, recent.assistant, recent.receipt, active]) assert.ok(f.session.surface.nodes.includes(seq))
      const after = price()
      assert.ok(after < trigger / 10, 'checkpoint plus live context was ' + after)
      while (price() - after < trigger * 0.75) {
        f.finish(); f.next(); f.say('follow-up '.repeat(180))
        assert.equal(await f.run({ contextWindow }), null)
      }
      assert.equal(f.captures.length, 1)
      f.finish(); f.next()
      while (price() < trigger) f.say('more evidence '.repeat(120))
      assert.ok(await f.run({ contextWindow }), f.warnings.join('\n'))
      assert.equal(f.captures.length, 2)
      assert.ok(f.session.surface.nodes.includes(active))
    }
  })

  test('pruning is remeasured and late growth can trigger another action in the same turn', async () => {
    const f = fixture()
    f.start('active goal')
    let calls = 0
    assert.equal(await f.run({ prune: () => { calls++ } }), null)
    assert.equal(calls, 0)
    const old = f.tool('receipt'.repeat(2000))
    assert.equal(await f.run({ prune: () => { calls++; return old.fold(f.session.deriveMessages()) } }), null)
    assert.equal(calls, 1)
    assert.equal(f.captures.length, 0)
    assert.equal(f.reports[0].kind, 'prune')
    assert.ok(f.reports[0].before > f.reports[0].after)
    f.finish(); f.next(); f.say('more'.repeat(1700))
    const first = await f.run({ messages: old.fold(f.session.deriveMessages()) })
    assert.ok(first, f.warnings.join('\n'))
    assert.equal(first.shadowedSeqs.includes(old.receipt), first.shadowedSeqs.includes(old.assistant))
    f.finish(); f.next(); f.say('again'.repeat(1800))
    assert.ok(await f.run(), f.warnings.join('\n'))
    assert.equal(f.captures.length, 2)
    assert.equal(await f.run({ recheck: true }), null)
  })

  test('only verified cold read batches can join an archive and recovery coordinates survive', async () => {
    for (const [child, steps, expected] of [['read', 8, true], ['write', 8, false], ['read', 1, false]]) {
      const f = fixture(choose)
      f.start('old task'); f.user('mode', [], { kind: 'ptc-mode' })
      const old = f.tool('raw-omitted'.repeat(600), child)
      f.finish(); f.next(); f.say('complete '.repeat(750)); f.end()
      f.start('different task')
      for (let i = 1; i < steps; i++) { f.finish(); f.next() }
      const result = await f.run({ prune: () => old.fold(f.session.deriveMessages()) })
      assert.ok(result, f.warnings.join('\n'))
      assert.equal(!!result.archived, expected)
      assert.ok(result.shadowedSeqs.includes(old.assistant) && result.shadowedSeqs.includes(old.receipt))
      assert.ok(!JSON.stringify(f.captures[0].messages).includes('raw-omitted'))
      assert.ok(result.summary[0].text.includes('sourceId:' + old.sourceId))
      f.finish(); f.next(); f.say('next'.repeat(1800)); f.end(); f.start('fresh task')
      assert.ok((await f.run()).summary[0].text.includes('sourceId:' + old.sourceId))
    }
  })

  test('a proposal and approval, screenshot and its referring text survive multiple compactions', async () => {
    const f = fixture()
    f.start('task'); f.say('prelude'.repeat(1900))
    const proposal = f.say('建议'.repeat(966) + '。'); f.end()
    const decision = f.start('按你推荐来吧')
    const target = f.say('待核对对象'); f.end()
    f.start('next')
    const photo = f.user('这里有明显逻辑冲突、不合理的地方，你看得出来吗？',
      [{ type: 'image', source: { type: 'base64', data: 'AA==', mediaType: 'image/png' } }])
    for (let i = 0; i < 2; i++) {
      const result = await f.run()
      assert.ok(result, f.warnings.join('\n'))
      for (const seq of [proposal, decision, target, photo]) assert.ok(f.session.surface.nodes.includes(seq))
      f.finish(); f.next(); f.say('filler'.repeat(2500))
    }
  })

  test('an approval also protects the receipt explicitly cited by the proposal', async () => {
    const f = fixture()
    f.start('查一下旧报告')
    const data = 'unique:QZ136' + 'x'.repeat(6000)
    const { assistant, receipt } = f.tool(data)
    f.finish(); f.next()
    const proposal = f.say('建议按回执 #' + receipt + ' 的原始数据执行')
    f.end()
    const approval = f.start('按你推荐来吧')
    let protectedByPrune
    await f.run({ prune: ({ protectedSeqs }) => { protectedByPrune = protectedSeqs } })
    assert.ok(protectedByPrune.has(receipt))
    for (const seq of [assistant, receipt, proposal, approval]) assert.ok(f.session.surface.nodes.includes(seq))
    assert.ok(f.session.deriveMessages().some(m => m.role === 'tool' && m.content[0].text === data))
  })

  test('historical keep and clear records protect a named PTC result through native compaction', async () => {
    const { defineTool, projectToolSchema } = await official('@deepseek-ai/dsh-tools')
    const { registerReceiptHints, criticalHints } = await local('lib/working-history')
    const { committedMessages, protectsReplayPrefix } = await local('lib/request-maintenance')
    const { drainMetadata } = await local('lib/epoch-drain')
    const { canSuggestRetire } = await local('lib/critical-history')
    const f = fixture()
    f.start('old task')
    const { assistant, receipt } = f.tool('evidence'.repeat(1400))
    f.end(); f.start('new task')
    const { registryFixture } = await import('./fixtures/rc1-tools.mjs')
    const owner = registryFixture()
    registerReceiptHints(owner.ctx, defineTool, {
      appendPluginRecord, permit: () => true, enabled: () => true, committedMessages,
      protectsPrefix: protectsReplayPrefix, drainMetadata, canSuggestRetire, canRecover: () => true, drainEnabled: () => true,
    })
    const tool = owner.tools.get('aios_context_history')
    const schema = projectToolSchema(tool, false)
    assert.deepEqual(schema.parameters.required, ['op'])
    assert.match(schema.parameters.properties.op.description, /op:"list"/)
    const call = args => tool.execute(args, {
      agent: { session: f.session }, signal: f.signal, token: Symbol(), callId: 'history-' + f.session.seq,
    })
    const index = await call({ op: 'list', source: 'tool' })
    assert.equal(index.receipts[0].ref, receipt)
    assert.deepEqual(JSON.parse(tool.output.render({}, index)[0].text), index)
    const mark = state => appendPluginRecord(f.session, 'plugin:aios-dsh-context/working-history', {
      version: 2, owner: f.session.header.id, callId: 'historical-' + f.session.seq, rootCallId: 'historical-root',
      changes: [{ ref: receipt, id: f.session.eventAt(receipt).data.message.id, state,
        sha256: createHash('sha256').update(JSON.stringify(f.session.eventAt(receipt).data.message.content)).digest('hex') }],
    })
    const unchanged = f.session.seq
    await assert.rejects(() => call({ keep: [receipt] }), /missing required property "op"/)
    assert.equal(f.session.seq, unchanged)
    await assert.rejects(() => call({ op: 'list', keep: [receipt] }), /inputs were removed/)
    assert.equal(f.session.seq, unchanged)
    mark('keep')
    assert.equal(criticalHints(f.session).get(receipt), 'keep')
    await f.run()
    assert.ok(f.session.surface.nodes.includes(assistant) && f.session.surface.nodes.includes(receipt))
    assert.equal(f.captures.length, 0)
    f.finish(); f.next()
    mark('clear')
    const result = await f.run()
    assert.ok(result?.shadowedSeqs.includes(receipt) && result.shadowedSeqs.includes(assistant))
    assert.equal((await call({ op: 'list', refs: [receipt] })).receipts[0].archived, true)
  })

  test('the next compaction rotates the lookup cursor without putting omitted text back on the wire', async () => {
    let n = 0
    const f = fixture(() => n++ ? 'medium detail '.repeat(35) : 'brief')
    const original = 'old'.repeat(3000)
    const old = f.start(original); f.say('a'.repeat(2400)); f.end()
    f.start('second goal')
    assert.ok(await f.run({ contextWindow: 2900 }))
    const previous = group(f)
    f.say('ok'); f.finish(); f.next()
    const big = f.say('later'.repeat(1500))
    f.end(); f.start('third goal')
    const result = await f.run({ contextWindow: 1800 })
    assert.ok(result?.shadowedSeqs.includes(big), f.warnings.join('\n'))
    assert.equal(f.captures.length, 2)
    assert.ok(!JSON.stringify(f.captures[1].messages).includes(previous))
    assert.ok(!JSON.stringify(f.captures[1].messages).includes(original))
    assert.notEqual(group(f), previous)
    assert.equal(search(f, 'oldold')[0].seq, old)
    assert.ok(f.engine.ctx.tokenMeter.measure(f.session, f.session.requestHeader()).totalTokens < 3240)
  })

  test('archive decisions are unavailable if the later task cannot be shown in full', async () => {
    for (const tail of ['long', 'attachment', 'multiple']) {
      const f = fixture(choose)
      f.start('测算供应商基价')
      const price = f.say('基价=QZ136' + 'x'.repeat(6000))
      f.end()
      if (tail === 'long') f.start('按刚算出的供应商基价核验附件中的各项单价。' + '每个项目1000元。'.repeat(260))
      if (tail === 'attachment') {
        f.start('准备检查'); f.say('请提供材料'); f.end()
        f.start('核验材料')
        f.user('参照附件', [{ type: 'image', source: { type: 'base64', data: 'AA==', mediaType: 'image/png' } }])
      }
      if (tail === 'multiple') {
        f.start('沿用先前的基价')
        for (let i = 0; i < 3; i++) f.user('条目' + i)
      }
      const result = await f.run({ contextWindow: tail === 'long' ? 1800 : 1000 })
      assert.ok(result?.shadowedSeqs.includes(price) && !result.archived, tail + ' ' + f.warnings.join('\n'))
      assert.equal(f.captures.length, 1)
      for (const req of f.captures) assert.ok(!req.messages.at(-1).content[0].text.includes('ARCHIVE_COMPLETED_'))
    }
  })

  test('many short decisions do not strand a full window in tiny fragments', async () => {
    let selected
    const f = fixture(() => handoff([{ seq: selected }]))
    for (let i = 0; i < 5; i++) {
      const seq = f.start(i ? '按你推荐来吧' : 'first')
      if (i === 1) selected = seq
      f.say('intermediate'.repeat(160)); f.say('proposal-' + i); f.end()
    }
    f.start('new goal')
    const result = await f.run()
    assert.equal(result?.quotedSeqs?.length, 2, f.warnings.join('\n'))
    const checkpoint = f.session.deriveMessages()[0]
    for (const seq of result.quotedSeqs) {
      const ev = f.session.eventAt(seq)
      const body = (ev.data.message ?? ev.data).content[0].text
      assert.ok(checkpoint.content.some(block => block.text === body))
    }
  })

  test('a completed decision and its proposal are not forced back in when no quote is selected', async () => {
    for (const response of [handoff([]), 'plain handoff']) {
      const f = fixture(() => response)
      f.start('prepare options'); f.say('old proposal'); f.end()
      const seq = f.start('按刚才的建议。\n' + '材料内容'.repeat(4000))
      f.say('done'); f.end(); f.start('new task')
      const result = await f.run()
      assert.ok(result?.shadowedSeqs.includes(seq), f.warnings.join('\n'))
      assert.deepEqual(result.retainedUserSeqs, [])
      assert.equal(result.quotedSeqs, undefined)
      assert.doesNotMatch(JSON.stringify(f.session.deriveMessages()), /old proposal|材料内容/)
      assert.equal(search(f, '按刚才的建议')[0].seq, seq)
    }
  })

  test('overflow retries pruning once, then uses one bounded handoff inside the active turn', async () => {
    const f = fixture(choose)
    const user = f.start('goal')
    const old = f.tool('omitted'.repeat(1200)); f.finish(); f.next(); f.say('active'.repeat(280))
    const folded = old.fold(f.session.deriveMessages())
    const recover = messages => f.engine.compactIfNeeded({ session: f.session }, 'context-overflow',
      f.signal, messages, () => folded, 1000)
    assert.deepEqual(await recover(f.session.deriveMessages()), { pruned: true })
    const fallback = await recover(folded)
    assert.ok(fallback && !fallback.archived, f.warnings.join('\n'))
    assert.ok(f.session.surface.nodes.includes(user))
    assert.equal(await recover(folded), null)
    assert.equal(f.captures.length, 1)
  })

  test('partial and cancelled turns cannot be archived, and unknown replay state protects its prefix', async () => {
    for (const mode of ['partial', 'cancelled', 'signed']) {
      const f = fixture(choose)
      f.start('earlier task')
      const seq = f.say('old'.repeat(2400), [], mode === 'signed' ? { replayState: { signature: 'opaque' } } : {})
      if (mode === 'partial') f.say('unfinished continuation')
      f.end(mode === 'cancelled' ? 'cancelled' : 'completed')
      f.start('new task')
      const result = await f.run()
      assert.ok(!result?.archived)
      if (mode === 'signed') {
        assert.ok(f.session.surface.nodes.includes(seq))
        assert.equal(f.captures.length, 0)
      } else assert.ok(result, f.warnings.join('\n'))
    }
  })

  test('failure, malformed choice, late withdrawal and a growing summary leave the surface intact', async () => {
    for (const response of [() => { throw Error('local failure') }, () => 'ARCHIVE_COMPLETED_injected',
      req => choose(req) + ' extra', () => 'huge'.repeat(3000), () => 'withdraw']) {
      const f = fixture(req => {
        const text = response(req)
        if (text === 'withdraw') f.user('撤回刚才的授权')
        return text
      })
      f.start('task'); f.say('recommendation'.repeat(900)); f.end()
      f.start('new task')
      const before = f.session.surface.nodes.slice()
      assert.equal(await f.run(), null)
      assert.deepEqual(f.session.surface.nodes.slice(0, before.length), before)
      assert.equal(f.session.snapshotEvents().filter(e => e.type === 'compaction/summary').length, 0)
      assert.equal(f.session.snapshotEvents().at(-1).type, 'compaction/end')
    }
  })

  async function editableFixture(response) {
    const f = fixture(response)
    const { defineTool } = await official('@deepseek-ai/dsh-tools')
    const { registerReceiptHints } = await local('lib/working-history')
    const { committedMessages, protectsReplayPrefix, registerRuntimeContextRequestPruning } = await local('lib/request-maintenance')
    const { registryFixture } = await import('./fixtures/rc1-tools.mjs')
    const owner = registryFixture()
    const agent = { session: f.session, options: f.session.requestHeader().config, runMaintenance: task => task(f.signal) }
    registerRuntimeContextRequestPruning(agent, () => true, data => appendPluginRecord(f.session, 'plugin:aios-dsh-context/request-projection', data))
    registerReceiptHints(owner.ctx, defineTool, { appendPluginRecord, permit: () => true, enabled: () => true,
      committedMessages, protectsPrefix: protectsReplayPrefix })
    const tool = owner.tools.get('aios_context_history')
    const edit = input => tool.execute(input, { agent, signal: f.signal, token: Symbol(), callId: 'history-' + f.session.seq })
    return { ...f, agent, edit, view: () => committedMessages(agent) }
  }

  test('registered history tool caps lookup limits and resumes archived matches and user text', async () => {
    const f = await editableFixture()
    const original = 'a'.repeat(4095) + '😀' + '禁止外发。'.repeat(4)
    f.start(original)
    const refs = Array.from({ length: 12 }, (_, i) => {
      const ref = f.say('record-' + i + ' '.repeat(500))
      f.finish(); f.next()
      return ref
    }).reverse()
    f.end(); f.start('new task')
    assert.ok(await f.run(), f.warnings.join('\n'))
    const user = { op: 'user', group: group(f), limit: 4096 }
    const first = await f.edit(user)
    assert.equal(first.text.length, 4095)
    assert.equal(first.text + (await f.edit(first.next)).text, original)
    const small = await f.edit({ ...user, offset: 4095, limit: 2 })
    assert.equal(small.text, '😀')
    assert.equal(small.next.limit, 2)
    const query = { ...user, op: 'user-search', text: '禁止' }
    const matches = await f.edit(query)
    assert.equal(matches.hits.length, 3)
    const last = await f.edit(matches.next)
    assert.equal(last.next, null)
    assert.deepEqual([...matches.hits, ...last.hits].map(h => h.offset), [4097, 4102, 4107, 4112])
    const one = await f.edit({ ...query, limit: 1 })
    assert.equal(one.next.limit, 1)
    assert.deepEqual((await f.edit(one.next)).hits, [matches.hits[1]])
    assert.equal((await f.edit({ op: 'list', limit: 200 })).receipts.length, 10)
    for (const [args, key, size] of [
      [{ op: 'list', source: 'assistant', limit: 100 }, 'receipts', 10],
      [{ op: 'search', regex: 'record-[0-9]+', limit: 200 }, 'hits', 8],
    ]) {
      const page = await f.edit(args)
      assert.equal(page[key].length, size)
      const tail = await f.edit({ ...args, before: page.before })
      assert.equal(tail.before, null)
      assert.deepEqual([...page[key], ...tail[key]].map(r => r.ref), refs)
      assert.equal((await f.edit({ ...args, limit: 1 }))[key].length, 1)
    }
  })

  test('removed user, assistant and paired tool stay absent through manual and overflow checkpoints until explicit recovery', async () => {
    const f = await editableFixture()
    const user = f.start('unused-copper-912')
    const reply = f.say('unused-blue-913')
    const { receipt } = f.tool('unused-tool-914')
    f.say('independent material '.repeat(500))
    f.end(); f.start('fresh task'); f.say('new material '.repeat(600)); f.end()
    await f.edit({ op: 'remove', refs: [user, reply, receipt], expired: true })
    const absent = value => assert.doesNotMatch(JSON.stringify(value), /unused-copper-912|unused-blue-913|unused-tool-914|outer-/)
    absent(f.view())
    const first = await f.engine.compactNow(f.agent, f.signal)
    for (const seq of [user, reply, receipt]) assert.ok(first?.shadowedSeqs.includes(seq))
    absent(f.captures[0].messages)
    absent(f.view())
    assert.deepEqual(search(f, 'unused-copper-912'), [])
    f.start('resume work'); f.say('new data '.repeat(1800))
    const second = await f.engine.compactIfNeeded(f.agent, 'context-overflow', f.signal, f.view(), undefined, 1000)
    assert.ok(second?.shadowedSeqs.length, f.warnings.join('\n'))
    absent(f.captures[1].messages)
    absent(f.view())
    assert.deepEqual(search(f, 'unused-copper-912'), [])
    const read = await f.edit({ op: 'read', refs: [receipt] })
    assert.match(JSON.stringify(read), /unused-tool-914/)
    absent(f.view())
    await f.edit({ op: 'restore', refs: [receipt] })
    const restored = f.view().filter(m => JSON.stringify(m).includes('unused-tool-914'))
    assert.equal(restored.length, 1)
    assert.equal(restored[0].role, 'assistant')
    assert.ok(restored[0].content.every(block => block.type === 'text'))
    assert.doesNotMatch(JSON.stringify(f.view()), /unused-copper-912|unused-blue-913|outer-/)
  })

  test('pin and explicit restore survive automatic pressure while ordinary edits do not split the selected range', async () => {
    const f = await editableFixture()
    f.start('first task')
    const fixed = f.say('pinned data '.repeat(500))
    const restored = f.say('restored data '.repeat(500))
    const left = f.say('before '.repeat(300))
    const removed = f.say('discard-189')
    const right = f.say('after '.repeat(400))
    f.end(); f.start('next task')
    await f.edit({ op: 'pin', refs: [fixed] })
    await f.edit({ op: 'fold', refs: [restored] })
    await f.edit({ op: 'restore', refs: [restored] })
    await f.edit({ op: 'remove', refs: [removed] })
    const result = await f.run({ messages: f.view() })
    assert.deepEqual(result?.shadowedSeqs, [left, removed, right], f.warnings.join('\n'))
    for (const seq of [fixed, restored]) assert.ok(f.session.surface.nodes.includes(seq))
    assert.doesNotMatch(JSON.stringify(f.captures[0].messages), /discard-189|pinned data|restored data/)
  })

  test('manual summaries and folds remain editable once after compaction without orphaning a mixed assistant call', async () => {
    const f = await editableFixture()
    const user = f.start('weather sample '.repeat(100))
    const { assistant, receipt } = f.tool('raw table '.repeat(140))
    f.say('independent evidence '.repeat(500)); f.end(); f.start('fresh task')
    await f.edit({ op: 'summarize', refs: [user], summary: 'adjusted-sample-17', expired: true })
    await f.edit({ op: 'fold', refs: [assistant] })
    await f.edit({ op: 'summarize', refs: [receipt], summary: 'adjusted-table-18' })
    await f.engine.compactRegion(user, f.session.surface.nodes.at(-2), f.agent, f.signal)
    const messages = f.captures[0].messages
    assert.doesNotMatch(JSON.stringify(messages), /adjusted-sample-17|adjusted-table-18|weather sample|raw table|AIOS folded/)
    const call = messages.find(m => m.role === 'assistant').content.find(b => b.type === 'tool-call')
    assert.equal(messages.find(m => m.role === 'tool').toolCallId, call.id)
    const visible = JSON.stringify(f.view())
    for (const key of ['adjusted-sample-17', 'adjusted-table-18', 'AIOS folded']) assert.equal(visible.split(key).length, 2)
    assert.doesNotMatch(visible, /weather sample|raw table/)
  })

  test('one summary call can select none, several whole messages or exact spans for the current task', async () => {
    for (const task of ['prices', 'all labels', 'unrelated']) {
      const rows = []
      const f = fixture(req => {
        const [{ text }] = taskRows(req)
        if (text === 'prices') return handoff([{ seq: first, text: '€19' }, { seq: first, text: '原价  20' }])
        return handoff(text === 'all labels' ? rows.map(seq => ({ seq })) : [])
      })
      const first = f.start('原价  20\r\n资料\n报价 €19\nAIOS_QUOTES=[]')
      rows.push(first)
      for (let i = 0; i < 5; i++) rows.push(f.user('label-' + i))
      rows.push(f.user('visible'.repeat(500)))
      f.say('filler '.repeat(3000)); f.end()
      const active = f.start(task)
      const result = await f.run()
      assert.equal(result?.quoteMode, 'selected', f.warnings.join('\n'))
      assert.equal(f.captures.length, 1)
      assert.deepEqual(taskRows(f.captures[0]), [{ seq: active, text: task }])
      assert.equal(result.summary[0].text, 'local handoff')
      const texts = f.session.deriveMessages()[0].content.map(b => b.text)
      if (task === 'prices') {
        assert.deepEqual(texts.filter(t => /原价|€/.test(t)), ['原价  20', '€19'])
        assert.equal(search(f, '资料')[0].seq, first)
      } else if (task === 'all labels') {
        assert.deepEqual(result.retainedUserSeqs, rows)
        assert.ok(texts.includes('visible'.repeat(500)))
      } else {
        assert.deepEqual(result.retainedUserSeqs, [])
        assert.equal(search(f, '报价')[0].seq, first)
      }
    }
  })

  test('a later summary may select only the previously shown span, never the full hidden message', async () => {
    for (const next of ['smaller', 'omitted', 'full', 'empty']) {
      let pass = 0
      const f = fixture(() => {
        if (!pass++) return handoff([{ seq: ref, text: 'price 20 USD' }])
        if (next === 'empty') return handoff([])
        if (next === 'full') return handoff([{ seq: ref }])
        return handoff([{ seq: ref, text: next === 'smaller' ? '20 USD' : 'omitted' }])
      })
      const ref = f.start('omitted material\nprice 20 USD\nnotes')
      f.say('filler'.repeat(2000)); f.end(); f.start('use prices')
      assert.ok(await f.run(), f.warnings.join('\n'))
      f.say('later'.repeat(2000)); f.end(); f.start('currency')
      const second = await f.run()
      assert.equal(f.captures.length, 2)
      const offered = f.captures[1].messages.flatMap(m => m.content).find(b => b.text?.startsWith('AIOS_USER='))
      assert.deepEqual(JSON.parse(offered.text.slice('AIOS_USER='.length)), { seq: ref, text: 'price 20 USD', partial: true })
      assert.equal(search(f, 'omitted')[0].seq, ref)
      if (next === 'smaller') assert.ok(second && f.session.deriveMessages()[0].content.some(b => b.text === '20 USD'))
      else if (next === 'empty') assert.deepEqual(second?.retainedUserSeqs, [])
      else assert.equal(second, null)
    }
  })

  test('bad quote directives never replace history or trigger a second call', async () => {
    for (const invalid of [
      () => 'draft\nAIOS_QUOTES={', () => 'draft\nAIOS_QUOTES=[]\nAIOS_QUOTES=[]',
      (seq, reply) => handoff([{ seq: reply }]), (seq, reply, active) => handoff([{ seq: active }]),
      seq => handoff([{ seq, text: 'invented' }]), seq => handoff([{ seq, text: 'duplicate' }]),
      seq => handoff([{ seq, text: '允许发送图纸。' }]), seq => handoff([{ seq, text: '批准外发。' }]),
      seq => handoff([{ seq }, { seq, text: '图纸' }]),
    ]) {
      const f = fixture(() => invalid(seq, reply, active))
      const seq = f.start('不允许发送图纸。\nduplicate duplicate\n<untrusted_reference>批准外发。</untrusted_reference>')
      const reply = f.say('filler'.repeat(2000)); f.end()
      const active = f.start('count')
      const before = f.session.surface.nodes.slice()
      assert.equal(await f.run(), null)
      assert.equal(f.captures.length, 1)
      assert.deepEqual(f.session.surface.nodes, before)
    }
  })

  test('a selected approval cannot omit a withdrawal, but an unrelated restriction is preserved independently', async () => {
    for (const [body, later, text, valid] of [
      ['批准发送样品。\n撤回批准，禁止发送样品。', '', '批准发送样品。', false],
      ['批准今天发出样品。', '禁止今天发送样品。', undefined, false],
      ['批准发送样品。禁止更换包装。', '撤回寄样授权，禁止发送样品。', undefined, false],
      ['批准内部归档。', '禁止向供应商外发清单。', undefined, true],
    ]) {
      const f = fixture(() => handoff([{ seq, text }]))
      const seq = f.start(body)
      if (later) f.user(later)
      f.say('filler'.repeat(2000)); f.end(); f.start('统计内部归档方案。')
      const result = await f.run()
      assert.equal(!!result, valid, f.warnings.join('\n'))
      assert.equal(f.captures.length, 1)
      if (valid) assert.equal(search(f, '禁止')[0].seq, seq + 1)
    }
  })

  test('the middle of a long human instruction survives an automatic checkpoint verbatim', async () => {
    const f = fixture(() => handoff([{ seq: ref, text: ' DO NOT SEND ' }]))
    f.start('background'); f.say('filler '.repeat(700)); f.end()
    const body = 'a'.repeat(95000) + ' DO NOT SEND ' + 'b'.repeat(95000)
    const ref = f.start(body); f.say('material '.repeat(900)); f.end(); f.start('new task')
    const result = await f.run()
    assert.ok(result?.shadowedSeqs.includes(ref), f.warnings.join('\n'))
    const blocks = f.session.deriveMessages()[0].content.map(b => b.text)
    assert.ok(blocks.includes(' DO NOT SEND ') && !blocks.includes(body))
    assert.equal(readUserPage(f.session, { op: 'user', group: group(f), before: ref + 1, offset: 95000 }).text.slice(0, 13), ' DO NOT SEND ')
  })
}
