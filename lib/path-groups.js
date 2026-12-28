const MIN_BASE_LENGTH = 5;
const MIN_SAVED_CHARS = 16;
const JSON_INDENT = "  ";
const MAX_JSON_INDENT_CHARS = 10;

// Reject date/timestamp prefixes (e.g. "2026/12/", "12/08/") or purely numeric
// slash segments so calendar dates in command/table outputs are never grouped as
// filesystem path groups.
export const isDateLikePrefix = value => typeof value === "string"
  && /^(?:\d{4}[/\\]\d{1,2}[/\\](?:\d{1,2}[/\\]?)?|\d{1,2}[/\\]\d{1,2}[/\\](?:\d{2,4}[/\\]?)?)$/.test(value.trim());

export const isDecisionField = key => /error|warn|fail|deni|conflict|diagnost|reject|exception|mismatch|missing|blocked|skip|critical|exclud|invalid|severity|ambiguous|unsafe/i.test(key);
export const isDiscoveryField = key => /(?:files|paths|md)$/i.test(key) && !isDecisionField(key);

function sharedDirectory(first, second) {
  let end = 0;
  for (let i = 0; i < Math.min(first.length, second.length) && first[i] === second[i]; i++) {
    if (first[i] === "/" || first[i] === "\\") end = i + 1;
  }
  const base = first.slice(0, end);
  return isDateLikePrefix(base) ? "" : base;
}

function qualifiesGroup(base, rawText, replacementText) {
  return base.length >= MIN_BASE_LENGTH && !isDateLikePrefix(base)
    && rawText.length - replacementText.length >= MIN_SAVED_CHARS;
}

function parseGrepSection(lines, start, known) {
  const path = lines[start];
  if (!known.has(path)) return undefined;
  let end = start + 1;
  while (end < lines.length && !known.has(lines[end]) && /^Line \d+:/.test(lines[end])) end++;
  if (end === start + 1) return undefined;
  return { path, matchLines: lines.slice(start + 1, end), end };
}

// Group consecutive entries only: glob/grep order can carry modification-time or relevance information.
export function groupPathLines(lines, known) {
  const out = [];
  for (let i = 0; i < lines.length;) {
    const firstSec = parseGrepSection(lines, i, known);
    if (firstSec) {
      const sections = [firstSec];
      let base = "";
      let cursor = firstSec.end;
      while (cursor < lines.length) {
        const gap = lines[cursor] === "" ? 1 : 0;
        const nextSec = parseGrepSection(lines, cursor + gap, known);
        if (!nextSec) break;
        if (sections.length === 1) {
          base = sharedDirectory(firstSec.path, nextSec.path);
          if (!base || firstSec.path === base || nextSec.path === base) break;
        } else if (!nextSec.path.startsWith(base) || nextSec.path === base) {
          break;
        }
        sections.push(nextSec);
        cursor = nextSec.end;
      }
      if (sections.length >= 2) {
        const groupEnd = sections[sections.length - 1].end;
        const rawSlice = lines.slice(i, groupEnd);
        const replacement = ["路径组 " + base];
        for (let s = 0; s < sections.length; s++) {
          if (s > 0 && lines[sections[s - 1].end] === "") replacement.push("");
          const sec = sections[s];
          replacement.push("  " + sec.path.slice(base.length));
          for (const mLine of sec.matchLines) replacement.push(mLine);
        }
        if (qualifiesGroup(base, rawSlice.join("\n"), replacement.join("\n"))) {
          for (const line of replacement) out.push(line);
          i = groupEnd;
          continue;
        }
      }
      for (let k = i; k < firstSec.end; k++) out.push(lines[k]);
      i = firstSec.end;
      continue;
    }

    const first = lines[i];
    const next = lines[i + 1];
    const base = known.has(first) && known.has(next) ? sharedDirectory(first, next) : "";
    if (!base || first === base || next === base) {
      out.push(first);
      i++;
      continue;
    }
    let end = i + 2;
    while (end < lines.length && known.has(lines[end]) && lines[end].startsWith(base) && lines[end] !== base) end++;
    const group = lines.slice(i, end);
    const replacement = ["路径组 " + base, ...group.map(path => "  " + path.slice(base.length))];
    if (qualifiesGroup(base, group.join("\n"), replacement.join("\n"))) {
      for (const line of replacement) out.push(line);
      i = end;
    } else {
      // Advance by 1 so a deeper subgroup starting at i + 1 is still evaluated.
      out.push(first);
      i++;
    }
  }
  return out.join("\n");
}

function renderList(paths, known) {
  if (!Array.isArray(paths) || !paths.length || !paths.every(path => known.has(path))) return;
  const raw = paths.join("\n");
  const grouped = groupPathLines(paths, known);
  if (grouped !== raw) return grouped;
}

function isKnownGrepMatch(match, known) {
  return match && typeof match === "object" && typeof match.path === "string" && known.has(match.path)
    && Number.isInteger(match.lineNumber) && typeof match.line === "string";
}

function renderGrepMatches(matches, known) {
  if (!matches.every(match => {
    const keys = Object.keys(match);
    return keys.length === 3 && keys.includes("path") && keys.includes("lineNumber") && keys.includes("line");
  })) return;
  const rawLines = [];
  let previousPath;
  for (const match of matches) {
    if (match.path !== previousPath) {
      if (rawLines.length) rawLines.push("");
      rawLines.push(match.path);
      previousPath = match.path;
    }
    rawLines.push(`Line ${match.lineNumber}: ${match.line}`);
  }
  const raw = rawLines.join("\n");
  const grouped = groupPathLines(rawLines, known);
  if (grouped !== raw) return grouped;
}

// Match PTC renderJsonValue so deeply nested compact JSON (depth >= 5) aligns with text.startsWith.
export function renderPtcJson(value) {
  const chunks = [];
  const tasks = [{ kind: "value", value, depth: 0, compact: false }];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === "text") {
      chunks.push(task.text);
      continue;
    }
    const current = task.value;
    if (current === null || typeof current === "boolean" || typeof current === "number") {
      chunks.push(String(current));
      continue;
    }
    if (typeof current === "string") {
      chunks.push(JSON.stringify(current));
      continue;
    }
    const compact = task.compact || (task.depth + 1) * 2 > MAX_JSON_INDENT_CHARS;
    const childDepth = task.depth + 1;
    if (Array.isArray(current)) {
      chunks.push("[");
      if (current.length === 0) {
        chunks.push("]");
        continue;
      }
      tasks.push({ kind: "text", text: compact ? "]" : `\n${JSON_INDENT.repeat(task.depth)}]` });
      for (let index = current.length - 1; index >= 0; index--) {
        tasks.push({ kind: "value", value: current[index], depth: childDepth, compact });
        tasks.push({
          kind: "text",
          text: compact ? (index === 0 ? "" : ",") : `${index === 0 ? "\n" : ",\n"}${JSON_INDENT.repeat(childDepth)}`,
        });
      }
      continue;
    }
    const keys = Object.keys(current);
    chunks.push("{");
    if (keys.length === 0) {
      chunks.push("}");
      continue;
    }
    tasks.push({ kind: "text", text: compact ? "}" : `\n${JSON_INDENT.repeat(task.depth)}` + "}" });
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      tasks.push({ kind: "value", value: current[key], depth: childDepth, compact });
      tasks.push({
        kind: "text",
        text: compact
          ? `${index === 0 ? "" : ","}${JSON.stringify(key)}:`
          : `${index === 0 ? "\n" : ",\n"}${JSON_INDENT.repeat(childDepth)}${JSON.stringify(key)}: `,
      });
    }
  }
  return chunks.join("");
}

function groupValue(value, known, allowPathArray = true) {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const list = allowPathArray ? renderList(value, known) : undefined;
    if (list) return list;
    if (value.length && value.every(match => isKnownGrepMatch(match, known))) {
      return renderGrepMatches(value, known);
    }
    let changed = false;
    const rendered = value.map(item => {
      const g = groupValue(item, known, false);
      if (g !== undefined) {
        changed = true;
        return g;
      }
      return renderPtcJson(item);
    });
    return changed ? rendered.join("\n\n") : undefined;
  }
  const keys = Object.keys(value);
  if (keys.length === 2 && typeof value.root === "string" && Array.isArray(value.paths)) {
    const list = renderList(value.paths, known);
    return list ? "搜索根目录 " + JSON.stringify(value.root) + "\n" + list : undefined;
  }
  let changed = false;
  const parts = [];
  for (const key of keys) {
    const prop = value[key];
    if (key === "root" && typeof prop === "string" && Array.isArray(value.paths)) {
      parts.push("搜索根目录 " + JSON.stringify(prop));
      continue;
    }
    const groupedProp = isDecisionField(key) ? undefined : groupValue(prop, known, isDiscoveryField(key));
    if (groupedProp !== undefined) {
      changed = true;
      parts.push(keys.length === 1 ? groupedProp : `${key}:\n${groupedProp}`);
    } else {
      parts.push(`${key}: ${renderPtcJson(prop)}`);
    }
  }
  return changed ? parts.join("\n") : undefined;
}

export function groupedText(text, known) {
  // PTC returns either a rendered JSON value or text/log lines. Keep other fields
  // and mixed log output verbatim unless their whole path list is recognized.
  let value;
  if (/^\s*[[{]/.test(text)) {
    try { value = JSON.parse(text); } catch { /* May be a text log. */ }
  }
  let grouped = value !== undefined ? groupValue(value, known) : undefined;
  grouped ??= groupPathLines(text.split("\n"), known);
  return grouped.length < text.length ? grouped : text;
}

export function registerPathGroups(ctx, isDiscoveryPreview = () => false, permit = () => true, enabled = () => true) {
  // Root token lifetime bounds the index even if the program is cancelled.
  const nested = new WeakMap();
  ctx.on("tools/post-execute", async (exec, result, next) => {
    const decision = await next();
    if (!enabled()) return decision;
    if (decision.kind !== "accept" || Object.hasOwn(decision, "value") || result.isError
      || isDiscoveryPreview(decision.content)) return decision;
    if (!exec.agent || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {})) return decision;
    let known;
    if (exec.name === "glob" && Array.isArray(result.value?.paths)) {
      known = exec.parent ? nested.get(exec.parent.token) : new Set();
      if (!known && exec.parent) nested.set(exec.parent.token, known = new Set());
      for (const path of result.value.paths) {
        if (typeof path === "string" && !/[\r\n]/.test(path)) known.add(path);
      }
      if (exec.parent) return decision;
    } else if (exec.name === "grep" && Array.isArray(result.value?.matches)) {
      known = exec.parent ? nested.get(exec.parent.token) : new Set();
      if (!known && exec.parent) nested.set(exec.parent.token, known = new Set());
      for (const match of result.value.matches) {
        if (typeof match?.path === "string" && !/[\r\n]/.test(match.path)) known.add(match.path);
      }
      if (exec.parent) return decision;
    } else if (exec.name === "run_code") {
      known = nested.get(exec.token);
    }
    if (!known?.size) return decision;
    const original = decision.content ?? result.content;
    const content = original.map(block => {
      if (block.type !== "text") return block;
      const text = block.text;
      if (exec.name === "run_code") {
        const value = result.value?.result;
        if (value !== undefined && typeof value !== "string") {
          const start = (result.value.logs ?? []).join("\n").length;
          const offset = start ? start + 1 : 0;
          const json = renderPtcJson(value);
          if (text.startsWith(json, offset)) {
            const groupedVal = groupValue(value, known);
            const nextResult = groupedVal && groupedVal.length < json.length ? groupedVal : json;
            const nextText = text.slice(0, offset) + nextResult + text.slice(offset + json.length);
            return nextText === text ? block : { ...block, text: nextText };
          }
        }
        // For scoped REPL group only a direct inspection of a search; mixed
        // prints, transformations and sandbox notices are kept byte-for-byte.
        if (original.length === 1 && !decision.content && !result.value?.outputTruncated
          && !result.value?.sandbox?.denied && Array.isArray(result.value?.logs)
          && result.value.logs.join("") === text
          && /^\s*inspect\s*\(\s*await\s+tools\.(?:glob|grep)\s*\(\s*\{[^{}]*\}\s*\)\s*\)\s*;?\s*$/.test(exec.arguments?.code)) {
          const projected = groupPathLines(text.split("\n"), known)
          if (projected.length < text.length) return { ...block, text: projected }
        }
        return block;
      }
      const nextText = groupedText(text, known);
      return nextText === text ? block : { ...block, text: nextText };
    });
    return content.some((block, i) => block !== original[i]) ? { ...decision, content } : decision;
  }, { global: true, prepend: true });
}
