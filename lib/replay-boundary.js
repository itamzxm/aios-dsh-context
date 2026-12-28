function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
const piResponseFields = new Set([
	"kind",
	"version",
	"api",
	"provider",
	"model",
	"responseModel",
	"responseId",
	"providerThinkingLevel",
	"stopReason"
]);
const piThinkingFields = new Set([
	"reasoning",
	"reasoning_content",
	"reasoning_text"
]);
const piStopReasons = new Set([
	"stop",
	"length",
	"toolUse",
	"error",
	"aborted"
]);
export function knownUnsignedReplay(message) {
	const state = record(message.source.replayState);
	const response = record(state?.response);
	if (!state || Object.keys(state).length !== 2 || !response || response.model !== message.source.model || !Array.isArray(state.blocks) || state.blocks.length !== message.content.length) return false;
	const native = response.kind === "deepseek-messages" && response.version === 1 && Object.keys(response).length === 3;
	const pi = response.kind === "pi-ai" && response.version === 2 && response.api === "openai-completions" && Object.keys(response).every((key) => piResponseFields.has(key)) && typeof response.provider === "string" && response.provider.length > 0 && typeof response.stopReason === "string" && piStopReasons.has(response.stopReason) && [
		"responseModel",
		"responseId",
		"providerThinkingLevel"
	].every((key) => response[key] === void 0 || typeof response[key] === "string");
	if (!native && !pi) return false;
	return state.blocks.every((value, index) => {
		const block = record(value);
		if (!block || block.type !== "text" && block.type !== "reasoning" && block.type !== "tool-call" || block.type !== message.content[index]?.type) return false;
		const keys = Object.keys(block);
		return keys.length === 1 || pi && keys.length === 2 && block.type === "reasoning" && keys.includes("thinkingSignature") && typeof block.thinkingSignature === "string" && piThinkingFields.has(block.thinkingSignature);
	});
}
export function protectsReplayPrefix(message) {
	return message.role === "assistant" && message.source?.replayState !== void 0 && !knownUnsignedReplay(message);
}

// RC2 replays Responses signatures on their own blocks. Only checkpoint selection
// may cross these messages. Prefix-sensitive edits and image handling stay guarded.
const reasoningFields = new Set(['type', 'id', 'encrypted_content', 'summary', 'content', 'status'])
const nonempty = value => typeof value === 'string' && value.length > 0
function validSignature(type, signature) {
  if (!nonempty(signature)) return false
  let item
  try { item = JSON.parse(signature) } catch { return false }
  if (!record(item) || !nonempty(item.id)) return false
  if (type === 'text') {
    return item.v === 1 && Object.keys(item).every(key => ['v', 'id', 'phase'].includes(key))
      && (item.phase === undefined || item.phase === 'commentary' || item.phase === 'final_answer')
  }
  return item.type === 'reasoning' && nonempty(item.encrypted_content)
    && Object.keys(item).every(key => reasoningFields.has(key))
    && (item.status === undefined || item.status === 'completed')
    && (item.summary === undefined || Array.isArray(item.summary))
    && (item.content == null || Array.isArray(item.content))
}

export function isResponsesReplay(message) {
  const source = message.source
  const state = record(source?.replayState)
  const response = record(state?.response)
  if (source?.kind !== 'model' || !response || response.kind !== 'pi-ai' || response.version !== 2
    || response.api !== 'openai-responses' || Object.keys(state).length !== 2
    || !Object.keys(response).every(key => piResponseFields.has(key))
    || !['provider', 'model'].every(key => nonempty(response[key]) && response[key] === source[key])
    || !['responseModel', 'responseId', 'providerThinkingLevel'].every(key => !(key in response) || typeof response[key] === 'string')
    || !piStopReasons.has(response.stopReason) || !Array.isArray(state.blocks) || !Array.isArray(message.content)
    || state.blocks.length !== message.content.length || !state.blocks.length) return false
  for (const [index, block] of state.blocks.entries()) {
    if (!record(block) || block.type !== message.content[index]?.type) return false
    const keys = Object.keys(block)
    if (block.type === 'tool-call') {
      if (keys.length !== 1 && !(keys.length === 2 && nonempty(block.namespace))) return false
      continue
    }
    if (block.type !== 'text' && block.type !== 'reasoning') return false
    const signature = block.type === 'text' ? block.textSignature : block.thinkingSignature
    if (keys.length !== 2 || !validSignature(block.type, signature)) return false
  }
  return true
}
