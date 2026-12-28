#!/usr/bin/env node
// Fake fastsh MCP worker for crash-accounting probes.
// FAKE_MODE: crash-on-call (default) | crash-on-initialize | ok | hang-on-call
const MODE = process.env.FAKE_MODE || 'crash-on-call'
const LOG = process.env.FAKE_LOG || ''
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
const pid = process.pid
function note(evt) {
  if (!LOG) return
  try { appendFileSync(LOG, JSON.stringify({ pid, evt, t: Date.now() }) + '\n') } catch {}
}
note('spawn')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    note('recv:' + msg.method)
    if (msg.method === 'initialize') {
      if (MODE === 'crash-on-initialize') { note('exit:init'); process.exit(1) }
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-fastsh', version: '0.0.0' } },
      }) + '\n')
      continue
    }
    if (msg.method === 'notifications/initialized') continue
    if (msg.method === 'tools/call') {
      if (MODE === 'hang-on-call') { note('hang:call'); continue }
      if (MODE === 'fail-first-n') {
        const stateFile = process.env.FAKE_STATE
        let n = 0
        try { n = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')).n : 0 } catch {}
        n += 1
        writeFileSync(stateFile, JSON.stringify({ n }))
        const budget = Number(process.env.FAKE_FAIL_CALLS || 2)
        if (n <= budget) { note('exit:call-n'); process.exit(1) }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'fake-ok-after-' + n }] } }) + '\n')
        continue
      }
      if (MODE === 'ok') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'fake-ok' }] } }) + '\n')
        continue
      }
      note('exit:call')
      process.exit(1)
    }
  }
})
process.stdin.on('end', () => process.exit(0))