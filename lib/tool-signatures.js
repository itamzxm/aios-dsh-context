// Compact notation for the JSON Schema subset enforced by DSH. Keep prose
// next to its field, but outside the call shape so it cannot obscure the keys.
import { official } from '../host.js'
const { assertSupportedJsonSchema } = await official('@deepseek-ai/dsh-tools')
const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const key = name => identifier.test(name) ? name : JSON.stringify(name)

export function purpose(description) {
  return typeof description === 'string' ? description.trim() : ''
}

function shape(node, path, notes) {
  const description = purpose(node.description)
  const label = node.title && node.title !== path && node.title !== description ? node.title : ''
  const info = [label, description]
  if (Object.hasOwn(node, 'default')) info.push('default=' + JSON.stringify(node.default))
  if (node.examples?.length) info.push('e.g. ' + JSON.stringify(node.examples))
  const note = info.filter(Boolean).join(' ')
  if (note) notes.push((path || 'args') + ': ' + note)

  if (node.oneOf) return 'oneOf(' + node.oneOf.map((item, i) =>
    shape(item, path + '[' + i + ']', notes)).join(',') + ')'
  if (Object.hasOwn(node, 'const') && node.enum) return JSON.stringify(node)
  if (Object.hasOwn(node, 'const')) return JSON.stringify(node.const)
  if (node.enum) return node.enum.map(value => JSON.stringify(value)).join('|')
  if (node.type === 'array') {
    const item = node.items ? shape(node.items, path + '[]', notes) : 'JsonValue'
    return (node.items?.enum ? '(' + item + ')' : item) + '[]'
  }
  if (node.type === 'object') {
    const required = new Set(node.required)
    const fields = Object.entries(node.properties ?? {}).map(([name, field]) => {
      const fieldPath = path ? path + '.' + key(name) : key(name)
      return key(name) + (required.has(name) ? ':' : '?:') + shape(field, fieldPath, notes)
    })
    if (!fields.length && node.additionalProperties !== false) {
      return !path && node.additionalProperties === undefined ? '{}' : 'Record<string,JsonValue>'
    }
    if (node.additionalProperties === true) fields.push('[key:string]:JsonValue')
    return '{' + fields.join(',') + '}'
  }
  return node.type ?? 'JsonValue'
}

function signature(schema, path, notes) {
  if (schema == null) return 'unknown'
  // Use the actual host's boundary. Unknown extensions, including constraints
  // on a union or map, must travel intact instead of becoming open records.
  try {
    assertSupportedJsonSchema(schema)
  } catch {
    return JSON.stringify(schema)
  }
  return shape(schema, path, notes)
}

function declaration(tool) {
  const notes = []
  const name = identifier.test(tool.name) ? 'tools.' + tool.name : 'tools[' + key(tool.name) + ']'
  const args = signature(tool.parameters, '', notes)
  // The SDK substitutes program images for the ordinary JSON return value.
  const output = tool.name === 'read_image' ? 'Image'
    : (tool.name === 'cua' ? 'Image|' : '') + signature(tool.output?.schema, 'result', notes)
  const description = purpose(tool.description)
  return { name, args, output, description: description === tool.name ? '' : description, notes }
}

function format({ name, args, output, description, notes }) {
  const row = name + ': ' + args + ' → ' + output + (description ? ' · ' + description : '')
  return notes.length ? row + '\n  ' + notes.join('\n  ') : row
}

// Group pages are independently readable. Only share definitions between
// declarations that are guaranteed to appear together in the same prompt.
export function ptcRow(tool) {
  return format(declaration(tool))
}

export function ptcRows(tools) {
  const rows = tools.map(declaration).sort((a, b) => a.name.localeCompare(b.name))
  const outputs = new Map(), descriptions = new Map(), fields = new Map(), common = new Map()
  function collect(groups, key, row) {
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  for (const row of rows) {
    // Key by the entire shape, never by a similar tool or field name.
    const prior = outputs.get(row.output)
    if (!prior) outputs.set(row.output, row.name)
    else if (row.output.length > prior.length + 2) row.output = '同 ' + prior
    if (row.description) {
      row.sentences = row.description.split(/(?<=[.?!])(?= [A-Z])|(?<=[。！？])/u)
      collect(descriptions, row.sentences.at(-1), row)
    }
    for (const note of row.notes) collect(fields, note, row)
  }
  // Only a verbatim suffix of complete sentences can be moved together.
  // Keep each tool's distinct purpose and every conditional field note.
  for (const group of descriptions.values()) {
    if (group.length < 2) continue
    const first = group[0].sentences
    let n = 1
    while (n < first.length && group.every(r => r.sentences.at(-1 - n) === first.at(-1 - n))) n++
    const suffix = first.slice(-n).join('')
    const names = group.map(r => r.name).join('、')
    if (suffix.length * (group.length - 1) <= names.length + 4) continue
    for (const row of group) row.description = row.description.slice(0, -suffix.length)
    collect(common, names, suffix.trim())
  }
  for (const [note, group] of fields) {
    if (group.length < 2) continue
    const names = group.map(r => r.name).join('、')
    if (note.length * (group.length - 1) <= names.length + 4) continue
    for (const row of group) row.notes.splice(row.notes.indexOf(note), 1)
    collect(common, names, note)
  }
  return [...rows.map(format), ...Array.from(common, ([names, notes]) => names + ' 共用\n  ' + notes.join('\n  '))]
}
