// Keep the public string contract. Only the native worker response, before
// presentation or PTC, can set a status for this specific execution.
const statuses = new WeakMap()
export const FASTSH_RUN_MAX_OUTPUT_BYTES = 16_384
// Only accept worker annotations seen in a complete fastsh run trailer.
const runTrailer = /^\[(\d+)ms · (?:mixed|built-in|external)(?: · (?:via (?:cmd\.exe|Git Bash)|tip: built-in `which` instead of `where`))? · (timed out|exit (-?[1-9]\d*))\]$/
const key = exec => exec?.token && typeof exec.token === 'object' ? exec.token : exec
export const fastshStatus = exec => statuses.get(key(exec)) ?? null

export function inheritFastshStatus(exec, child) {
  const status = fastshStatus(child)
  if (status) statuses.set(key(exec), status)
  else statuses.delete(key(exec))
}

export function recordFastshStatus(exec, name, res, input = {}) {
  const id = key(exec)
  if (!id || typeof id !== 'object') return
  statuses.delete(id)
  if (!res.isError && name !== 'run_batch') return
  const text = res.text || ''
  const cap = input.max_output_bytes ?? FASTSH_RUN_MAX_OUTPUT_BYTES
  const tail = text.slice(text.lastIndexOf('\n') + 1)
  const full = !cap || Buffer.byteLength(text) < cap
  const info = { durationMs: null, hasOutput: text.length > tail.length }
  if (full && name === 'run_batch') {
    const m = /^\[(\d+)ms · (\d+) jobs?(?: · \d+ [a-z-]+(?:, \d+ [a-z-]+)*)? · (\d+) failed(?: · \d+ skipped)?\]$/.exec(tail)
    const total = input.jobs?.length ?? input.cmds?.length
    if (m && +m[2] === total && +m[3] > 0 && +m[3] <= total) {
      statuses.set(id, { ...info, status: 'batch', total, failed: +m[3], durationMs: +m[1] })
      return
    }
  }
  if (!res.isError) return
  const m = full && name === 'run' && runTrailer.exec(tail)
  if (m) {
    info.durationMs = +m[1]
    if (m[3]) info.exitCode = +m[3]
  }
  statuses.set(id, { ...info, status: !m ? 'error' : m[3] ? 'nonzero' : 'timeout' })
}
