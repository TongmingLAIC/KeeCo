import { currentCapabilityId } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
/** Reads a tool call's arguments while the model is still writing them. The
 * text is provisional: the recorded call replaces it, so nothing here is
 * treated as a fact about what the tool did. */
import { officeCallReceipt, presentCall } from './callPresentation';

export interface DraftString {
  /** Nearest property name holding the value (array items use the array's). */
  key?: string;
  value: string;
  complete: boolean;
  inCommands?: true;
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
};

function readString(raw: string, start: number): { value: string; end: number; complete: boolean } {
  let value = '';
  let index = start;
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === '"') return { value, end: index, complete: true };
    if (char !== '\\') {
      value += char;
      index += 1;
      continue;
    }
    const next = raw[index + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = raw.slice(index + 2, index + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      value += String.fromCharCode(parseInt(hex, 16));
      index += 6;
      continue;
    }
    value += ESCAPES[next] ?? next;
    index += 2;
  }
  return { value, end: raw.length, complete: false };
}

/** Every string value in a possibly unterminated JSON text, in order. */
export function partialJsonStrings(raw: string): DraftString[] {
  const strings: DraftString[] = [];
  const containers: { kind: 'object' | 'array'; key?: string; inCommands: boolean }[] = [];
  let expectKey = false;
  let key: string | undefined;
  let index = 0;
  while (index < raw.length) {
    const char = raw[index]!;
    const top = containers.at(-1);
    if (char === '"') {
      const read = readString(raw, index + 1);
      if (top?.kind === 'object' && expectKey) {
        key = read.value;
        expectKey = false;
      } else {
        strings.push({
          ...((top?.kind === 'array' ? top.key : key) !== undefined
            ? { key: top?.kind === 'array' ? top.key : key }
            : {}),
          ...(top?.inCommands ? { inCommands: true } : {}),
          value: read.value,
          complete: read.complete
        });
      }
      if (!read.complete) break;
      index = read.end + 1;
      continue;
    }
    if (char === '{' || char === '[') {
      containers.push({
        kind: char === '{' ? 'object' : 'array',
        inCommands: top?.inCommands === true || key === 'commands',
        ...(top?.kind === 'array' ? { key: top.key } : key !== undefined ? { key } : {})
      });
      expectKey = char === '{';
    } else if (char === '}' || char === ']') {
      containers.pop();
      expectKey = false;
    } else if (char === ',') {
      expectKey = containers.at(-1)?.kind === 'object';
    }
    index += 1;
  }
  return strings;
}

const ENCODED_KEYS = ['commands', 'arguments', 'input', 'params'];
const NAME_KEYS = ['title', 'sourceName', 'filename', 'fileName', 'name', 'path', 'file_path'];
const QUERY_KEYS = ['query', 'q', 'url', 'command', 'cmd', 'question'];
const BODY_KEYS = [
  'replacement',
  'content',
  'text',
  'html',
  'markdown',
  'body',
  'code',
  'source',
  'patch',
  'new_string',
  'jsonl'
];

export interface ToolDraftFacts {
  operation?: string;
  name?: string;
  documentId?: string;
  query?: string;
  /** The longest text being written, e.g. a page's source. */
  body?: string;
}

export function readToolDraft(raw: string, office = false): ToolDraftFacts {
  const strings: DraftString[] = [];
  let body: string | undefined;
  const visit = (text: string, depth: number, inCommands = false) => {
    for (const entry of partialJsonStrings(text)) {
      const nested = entry.value.trimStart();
      // Office commands are JSON encoded inside a string argument.
      if (
        depth < 2 &&
        entry.key !== undefined &&
        ENCODED_KEYS.includes(entry.key) &&
        (nested.startsWith('[') || nested.startsWith('{'))
      )
        visit(entry.value, depth + 1, inCommands || !!entry.inCommands || entry.key === 'commands');
      else {
        // Command operands describe sheet/slide edits; only the envelope identifies the file.
        if (!office || (!inCommands && !entry.inCommands)) strings.push(entry);
        if (entry.key && BODY_KEYS.includes(entry.key) && entry.value.length > (body?.length ?? 0))
          body = entry.value;
      }
    }
  };
  visit(raw, 0);
  const first = (keys: string[], complete = true) =>
    strings.find(
      (entry) =>
        entry.key !== undefined &&
        keys.includes(entry.key) &&
        (!complete || entry.complete) &&
        entry.value.trim()
    )?.value;
  const operation = first(['operation']);
  const name = first(NAME_KEYS);
  const documentId = first(['documentId']);
  const query = first(QUERY_KEYS, false);
  return {
    ...(operation ? { operation } : {}),
    ...(name ? { name: name.trim().slice(0, 160) } : {}),
    ...(documentId ? { documentId } : {}),
    ...(query ? { query: query.trim().slice(0, 160) } : {}),
    ...(body ? { body } : {})
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const text = (bytes / 1024).toFixed(1);
    if (Number(text) < 1024) return `${text} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface ToolDraftView {
  /** The operation being prepared before a durable dispatch exists. */
  headline: string;
  /** Same icon category as the recorded call. */
  category: string;
  target?: string;
  body?: string;
  size?: string;
  lines?: number;
}

/** User-facing description of a call being written. `nameOf` resolves an
 * existing document id to its file name from this session's receipts. */
export function describeToolDraft(
  tool: string | undefined,
  raw: string,
  nameOf?: (documentId: string) => string | undefined
): ToolDraftView {
  if (!raw) {
    const { label, category } = presentCall({ tool });
    return { headline: interfaceCopy('正在准备{{v0}}', { v0: label }), category };
  }
  const office = !!officeCallReceipt({ tool });
  const facts = readToolDraft(raw, office);
  const { label, category } = presentCall({
    tool,
    status: 'running',
    detail: JSON.stringify({
      parameters: JSON.stringify(
        facts.operation ? { operation: facts.operation, arguments: {} } : {}
      )
    })
  });
  const discovery = tool === 'tools.load' || tool === 'capabilities.search';
  const fileWrite =
    !!tool &&
    (['office.use', 'plugin.keeco-office'].includes(tool) ||
      [
        'files.write',
        'write_file',
        'apply_patch',
        'workspace.files.write',
        'workspace.files.edit'
      ].includes(currentCapabilityId(tool)));
  const target = discovery
    ? undefined
    : facts.documentId && office
      ? nameOf?.(facts.documentId)
      : (facts.name ?? (facts.documentId ? nameOf?.(facts.documentId) : undefined) ?? facts.query);
  // Text arguments also occur in meeting notes, memory, messages and approvals.
  // A streamed argument is not evidence of a file write or a completed action.
  const writing = fileWrite && facts.body !== undefined && facts.body.length > 0;
  return {
    headline: writing
      ? interfaceCopy('正在准备写入')
      : interfaceCopy('正在准备{{v0}}', { v0: label }),
    category: writing ? 'edit' : category,
    ...(target ? { target } : {}),
    ...(writing
      ? {
          body: facts.body,
          size: formatBytes(new TextEncoder().encode(facts.body).length),
          lines: facts.body!.split('\n').length
        }
      : {})
  };
}
