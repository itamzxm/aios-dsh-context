import { AsyncLocalStorage } from 'node:async_hooks'
import { official } from '../host.js'

const fullDigest = /^sha256:([0-9a-f]{64})$/
const previewSize = /; request preview (\d+)x(\d+)px\./
const unsignedPiThinkingFields = new Set(['reasoning', 'reasoning_content', 'reasoning_text'])
const normalizedPrefix = ' Normalized copy (read-only; may be resized or re-encoded): '
const redundantDimensions = ' Source dimensions, format, and byte size may differ.'

function hasBoundReplay(messages, allowKnownReasoning) {
  return messages.some(message => message.role === 'assistant' && Array.isArray(message.content)
    && message.content.some(block => {
      if (block.type === 'redactedThinking') return true
      if (block.type === 'thinking') return !allowKnownReasoning || message.api !== 'openai-completions'
        || (block.thinkingSignature !== undefined && !unsignedPiThinkingFields.has(block.thinkingSignature))
      return block.thinkingSignature !== undefined
    }))
}

function shorterReference(ref) {
  const match = fullDigest.exec(String(ref?.attachmentId))
  return match && { ...ref, attachmentId: 'sha256:' + match[1].slice(0, 10) }
}

function shorterExplanation(text, access) {
  if (!access) return text.replace(/ It may be resized or re-encoded; source dimensions, format, and byte size may differ\.$/,
    ' Preview may differ from the original.')
  const marker = normalizedPrefix + JSON.stringify(access.readonlyPath)
  const beginning = text.lastIndexOf(marker)
  const end = text.lastIndexOf(redundantDimensions)
  // Match the host suffix around the exact quoted path; a file or display
  // name can contain the same English words and must stay byte-for-byte.
  if (beginning < 0 || end < beginning + marker.length) return text
  return text.slice(0, beginning) + ' Read-only normalized copy (may differ from original): '
    + text.slice(beginning + normalizedPrefix.length, end) + text.slice(end + redundantDimensions.length)
}

/** Shorten the host's own descriptor without editing image bytes or recovery paths. */
export function compactRequestImageHandles(context, imageFacts, { requestImageHandleText, offloadedImageText }, allowKnownReasoning = false) {
  const { messages } = context
  if (!Array.isArray(messages) || !imageFacts.length || hasBoundReplay(messages, allowKnownReasoning)) return context
  const omitted = new Map()
  for (const { ref, access, offloaded } of imageFacts) {
    if (!offloaded) continue
    const shorter = shorterReference(ref)
    if (!shorter) continue
    const text = offloadedImageText(ref, access)
    const known = omitted.get(text)
    if (known) known.expected++
    else omitted.set(text, { expected: 1, actual: 0, compact: shorterExplanation(offloadedImageText(shorter, access), access) })
  }
  // Count exact typed-origin placeholders first. A user-authored lookalike, a
  // nonstandard serializer, or a missing occurrence leaves the text untouched.
  for (const message of messages) if (Array.isArray(message.content)) {
    for (const block of message.content) if (block.type === 'text' && omitted.has(block.text)) omitted.get(block.text).actual++
  }
  let projected
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user' && message.role !== 'toolResult' || !Array.isArray(message.content)) continue
    let content
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]
      if (block?.type !== 'text') continue
      const placeholder = omitted.get(block.text)
      if (placeholder && placeholder.actual === placeholder.expected) {
        content ??= [...message.content]
        content[i] = { ...block, text: placeholder.compact }
        continue
      }
      if (message.content[i + 1]?.type !== 'image' || !block.text.startsWith('Image ')) continue
      const size = previewSize.exec(block.text)
      if (!size) continue
      const version = { width: Number(size[1]), height: Number(size[2]) }
      for (const { ref, access, offloaded } of imageFacts) {
        if (offloaded) continue
        const shorter = shorterReference(ref)
        if (!shorter || block.text !== requestImageHandleText(ref, version, access)) continue
        const compact = shorterExplanation(requestImageHandleText(shorter, version, access), access)
        content ??= [...message.content]
        content[i] = { ...block, text: compact }
        break
      }
    }
    if (content) {
      projected ??= [...messages]
      projected[index] = { ...message, content }
    }
  }
  return projected ? { ...context, messages: projected } : context
}

export async function registerRequestImageHandles(ctx, permit = () => true, { knownUnsignedReplay } = {}) {
  const [{ PiAiAdapter }, imageHelpers] = await Promise.all([
    official('@deepseek-ai/dsh-llm-pi-ai'), official('@deepseek-ai/dsh-llm'),
  ])
  const contextOfCall = new AsyncLocalStorage()
  const installed = new Map()
  let active = true

  function install(adapter) {
    if (!(adapter instanceof PiAiAdapter) || installed.has(adapter)) return
    const { config } = adapter
    if (typeof config?.profiles !== 'function' || typeof adapter.stream !== 'function'
      || typeof adapter.prepareCall !== 'function' || Object.isFrozen(config)) return
    const originalProfiles = config.profiles, originalStream = adapter.stream, originalPrepare = adapter.prepareCall
    const wrappedMaps = new WeakMap()

    function profiles() {
      const original = originalProfiles.call(this)
      if (!(original instanceof Map)) return original
      const cached = wrappedMaps.get(original)
      if (cached) return cached
      const profiles = new Map()
      for (const [provider, profile] of original) {
        const piProvider = profile.piProvider
        if (typeof piProvider?.streamSimple !== 'function') { profiles.set(provider, profile); continue }
        const adapted = { ...piProvider, streamSimple(model, context, options) {
          const scope = contextOfCall.getStore()
          let next = context
          // The installed Anthropic route binds its replay digest before this
          // seam. Keep that protocol, and any unverified future API, untouched.
          if (active && model.api === 'openai-completions' && scope?.provider === provider && scope.model === model.id) {
            try { next = compactRequestImageHandles(context, scope.facts, imageHelpers, scope.allowKnownReasoning) }
            catch { /* The original request remains complete. */ }
          }
          return piProvider.streamSimple(model, next, options)
        } }
        profiles.set(provider, { ...profile, piProvider: adapted })
      }
      wrappedMaps.set(original, profiles)
      return profiles
    }

    function withImageFacts(original, options) {
      if (!active || !permit(options)) return original
      const facts = []
      let allowKnownReasoning = false
      try {
        const attachments = config.resolveAttachments?.()
        if (!attachments) return original
        for (const message of options.messages ?? []) {
          if (message.role === 'assistant'
            && (message.source?.replayState !== undefined || message.content?.some(block => block.type === 'reasoning'))) {
            if (typeof knownUnsignedReplay !== 'function' || !knownUnsignedReplay(message)) return original
            allowKnownReasoning = true
          }
          for (const block of message.content ?? []) {
            if (block.type !== 'image' || !fullDigest.test(String(block.attachment?.attachmentId))) continue
            facts.push({ ref: block.attachment, access: config.resolveImageAccess?.(attachments, block.attachment), offloaded: block.offloaded === true })
          }
        }
      } catch { return original }
      if (!facts.length) return original
      const scope = { provider: options.provider, model: options.model, facts, allowKnownReasoning }
      return {
        [Symbol.asyncIterator]() {
          const iterator = original[Symbol.asyncIterator]()
          return {
            next: (...args) => contextOfCall.run(scope, () => iterator.next(...args)),
            return: (...args) => contextOfCall.run(scope, () => iterator.return?.(...args) ?? Promise.resolve({ done: true })),
            throw: (error) => contextOfCall.run(scope, () => iterator.throw?.(error) ?? Promise.reject(error)),
          }
        },
      }
    }

    function stream(options) {
      return withImageFacts(originalStream.call(this, options), options)
    }

    async function prepareCall(...args) {
      const prepared = await originalPrepare.apply(this, args)
      if (!prepared || typeof prepared.stream !== 'function') return prepared
      return { ...prepared, stream(options) { return withImageFacts(prepared.stream(options), options) } }
    }

    try {
      config.profiles = profiles
      adapter.stream = stream
      adapter.prepareCall = prepareCall
    } catch {
      if (config.profiles === profiles) config.profiles = originalProfiles
      if (adapter.stream === stream) adapter.stream = originalStream
      if (adapter.prepareCall === prepareCall) adapter.prepareCall = originalPrepare
      return
    }
    installed.set(adapter, () => {
      if (config.profiles === profiles) config.profiles = originalProfiles
      if (adapter.stream === stream) adapter.stream = originalStream
      if (adapter.prepareCall === prepareCall) adapter.prepareCall = originalPrepare
    })
  }

  function refresh() {
    const registrations = ctx.get('llm')?.adapters
    if (!(registrations instanceof Map)) return
    const live = new Set([...registrations.values()].map(registration => registration.adapter))
    for (const [adapter, dispose] of installed) if (!live.has(adapter)) { dispose(); installed.delete(adapter) }
    for (const adapter of live) install(adapter)
  }
  refresh()
  const off = ctx.on('llm/adapters-updated', refresh, { global: true })
  ctx.effect(() => () => { active = false; off(); for (const dispose of installed.values()) dispose(); installed.clear() })
}
