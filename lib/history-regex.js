import { parentPort, workerData } from 'node:worker_threads'

try {
  const pattern = new RegExp(workerData.regex, 'u')
  if (pattern.test('')) throw Error()
  const refs = []
  for (const [ref, body] of workerData.rows) {
    const match = pattern.exec(body)
    if (!match) continue
    if (!match[0].length) throw Error()
    refs.push([ref, match.index])
  }
  parentPort.postMessage({ refs })
} catch {
  parentPort.postMessage({ error: 'Invalid regex or empty match.' })
}
