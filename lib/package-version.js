// Package version, read once so the settings page can show exactly which build
// is answering without re-reading the manifest per request.
import { readFileSync } from 'node:fs'

export const packageVersion = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? null
  } catch {
    return null
  }
})()
