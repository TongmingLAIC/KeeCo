// The upstream compiler stops where it cannot prove a tool, and it describes tools in its own
// vocabulary. This file is the seam between that output and the runtime contract: it shapes
// what the compiler kept into runtime entries and asks the runtime's own validator, never a
// second set of rules, whether each entry can be executed.
import { createHash } from 'node:crypto';

// Request keys of the runtime contract (runtime/contract.mjs validateRequest). The multipart
// contract is the compiler's own vocabulary for everything else, so only its exact form passes.
const REQUEST_KEYS = new Set(['method', 'path', 'body', 'query']);
// Compiler bookkeeping that does not change what goes on the wire.
const IGNORED = new Set(['cache_bust', 'timeout_ms']);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// The methods the runtime contract accepts (runtime/contract.mjs validateRequest).
const METHOD = /^(GET|POST|PUT|PATCH|DELETE)$/;
const READING = new Set(['GET', 'HEAD']);
const UNRESOLVED = '\u0000';

/** The runtime-shaped entry of an extracted tool. `blocking` names what the compiler knows
 * about the request but the runtime cannot execute; it is empty when the entry is the whole
 * request. `reads` tells a read node may use the tool without proving its effect. */
export function runtimeEntry(tool) {
  const request = tool?.request ?? {};
  const kept = {};
  for (const key of REQUEST_KEYS) if (request[key] !== undefined) kept[key] = request[key];
  if (request.encoding === 'form-data') kept.encoding = request.encoding;
  if (request.native_fields !== undefined) kept.native_fields = request.native_fields;
  const blocking = [];
  for (const [key, value] of Object.entries(request)) {
    if (key in kept || IGNORED.has(key)) continue;
    if (key === 'query_encoding' && value !== 'jquery') continue;
    // The compiler's response projection wraps the body in `data`; entries here read the body
    // itself, so dependency pointers are rewritten to match.
    if (key === 'response') continue;
    blocking.push(key);
  }
  return {
    entry: { name: tool?.name, request: kept },
    blocking,
    reads: READING.has(request.method)
  };
}

/** Turns `${name}` into the runtime's `{name}`; any other expression leaves a marker. */
function placeholder(text) {
  return text.replace(/\$\{([^}]*)\}/g, (_, expression) =>
    IDENTIFIER.test(expression.trim()) ? `{${expression.trim()}}` : UNRESOLVED
  );
}

// Splits a request line before the first `?` that is outside a `${…}` expression.
function splitLine(line) {
  let depth = 0;
  for (let index = 0; index < line.length; index++) {
    const mark = line[index];
    if (mark === '{') depth++;
    else if (mark === '}') depth--;
    else if (mark === '?' && depth === 0) return [line.slice(0, index), line.slice(index + 1)];
  }
  return [line, ''];
}

/** A catalog entry for a call the compiler could not resolve, built from the request line it
 * kept as source text. Only a plain template literal or string becomes a draft; anything else
 * returns null and the author reads the source. */
export function draftEntry(call, method) {
  if (typeof method !== 'string' || !METHOD.test(method)) return null;
  if (!call || !Array.isArray(call.arguments)) return null;
  const text = String(call.arguments[0] ?? '').trim();
  const quoted = /^['"]/.test(text) && text.length > 1 && text.at(-1) === text[0];
  if (!(text.startsWith('`') && text.endsWith('`') && text.length > 1) && !quoted) return null;
  const [location, search] = splitLine(text.slice(1, -1));
  const path = placeholder(location);
  if (path.includes(UNRESOLVED) || !path.startsWith('/') || path.startsWith('//')) return null;
  if (/[?#\\\s{}]/.test(path.replaceAll(/\{[A-Za-z_$][\w$]*\}/g, ''))) return null;
  const query = {};
  for (const pair of search ? search.split('&') : []) {
    const at = pair.indexOf('=');
    const key = at > 0 ? placeholder(pair.slice(0, at)) : '';
    const value = at > 0 ? pair.slice(at + 1) : '';
    const argument = /^\$\{([^}]*)\}$/.exec(value);
    if (!key || key.includes(UNRESOLVED)) return null;
    if (argument) {
      if (!IDENTIFIER.test(argument[1].trim())) return null;
      query[key] = { arg: argument[1].trim() };
    } else if (value.includes('${')) return null;
    else {
      try {
        query[key] = { literal: decodeURIComponent(value) };
      } catch {
        return null;
      }
    }
  }
  const request = { method, path, ...(Object.keys(query).length ? { query } : {}) };
  // A second argument is the payload; the runtime sends it as one structured body value.
  if (!READING.has(method) && call.arguments.length > 1) request.body = { arg: 'body' };
  const route = path
    .replaceAll(/\{([^}]+)\}/g, '$1')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex').slice(0, 8);
  return { entry: { name: `${method.toLowerCase()}_${route}_${digest}`, request } };
}

/** Adds `runtime` to every extracted tool, a `draft` to every unresolved call whose request line
 * is plain, and makes dependency pointers address the raw response body: the runtime entries
 * here never carry the compiler's `data` projection. */
export function reconcile(extracted, validateRequest) {
  const verdict = (request) => {
    try {
      validateRequest(request);
      return { compatible: true };
    } catch (error) {
      return { compatible: false, reason: String(error?.message ?? error) };
    }
  };
  for (const tool of extracted.tools ?? []) {
    const { entry, blocking, reads } = runtimeEntry(tool);
    const checked = verdict(entry.request);
    tool.runtime = {
      entry,
      reads,
      blocking,
      compatible: checked.compatible && !blocking.length,
      ...(blocking.length
        ? { reason: 'the runtime cannot execute ' + blocking.join(', ') }
        : checked.reason
          ? { reason: checked.reason }
          : {})
    };
  }
  for (const item of extracted.interfaces ?? []) {
    const draft = draftEntry(item.call, item.method);
    if (draft) item.draft = { ...draft, ...verdict(draft.entry.request) };
  }
  for (const dependency of extracted.dependencies ?? [])
    if (typeof dependency.outputPointer === 'string')
      dependency.outputPointer = dependency.outputPointer.replace(/^\/data(?=\/|$)/, '');
  return extracted;
}
