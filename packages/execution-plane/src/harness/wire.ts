/**
 * How a session with a fixed tool list is written for the model.
 *
 * Providers cache a request by its longest unchanged beginning, and the tool list
 * comes first. So the list stays the same for a whole session: tools loaded later
 * are described in the conversation and called through one entry, and the catalog
 * searches share another. Everything else in the host keeps the real tool names:
 * a call is decoded before anything authorizes, reviews or records it.
 */
import { catalogAssetKind, catalogSearchTool, sessionToolLoader } from '@keeco/contracts';
import type { DriverTranscriptEntry, ModelResponse, ModelStreamDelta } from '@keeco/agent-runtime';
import { stableStringify } from '@keeco/agent-runtime';
import type { ModelToolSpec } from '@keeco/agent-protocol';
import type { ToolSchema } from '@keeco/harness/runtime/types';

export const CALL_ENTRY = 'tools.call';
export const SEARCH_ENTRY = 'catalog.search';

interface Call {
  readonly name: string;
  readonly arguments: string;
}

/** One definition as the conversation carries it. The same text identifies it later, also when
 * the schema was read back from a stored request. */
export function toolDefinitionText(tool: Pick<ToolSchema, 'name' | 'description' | 'parameters'>) {
  return `{"name":${JSON.stringify(tool.name)},"description":${JSON.stringify(tool.description)},"parameters":${stableStringify(tool.parameters)}}`;
}

/** Host facts about newly callable tools. They describe an interface and grant nothing. */
export function toolDefinitionsText(definitions: readonly string[]) {
  return [
    `Tool definitions. Call each through ${CALL_ENTRY} with its name and arguments.`,
    ...definitions
  ].join('\n');
}

const callEntry: ModelToolSpec = {
  id: CALL_ENTRY,
  description:
    'Call a tool whose definition was loaded into this conversation. name is its exact name and arguments follows its parameters. Permissions and approvals are those of the named tool.',
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string' }, arguments: { type: 'object' } },
    required: ['name', 'arguments'],
    additionalProperties: false
  }
};

const searchKinds = new Map<string, string>(
  catalogAssetKind.options.map((kind) => [catalogSearchTool(kind), kind])
);

function searchEntry(searches: readonly ToolSchema[]): ModelToolSpec {
  const { properties, ...schema } = searches[0]!.parameters as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    id: SEARCH_ENTRY,
    description:
      'Find KeeCo resources of one kind by name or purpose and check whether they can be used here. Not for files, messages or the web.',
    inputSchema: {
      ...schema,
      properties: {
        kind: { type: 'string', enum: searches.map(({ name }) => searchKinds.get(name)!).sort() },
        ...properties
      },
      required: ['kind', ...(schema.required ?? [])]
    }
  };
}

/** An entry reaches the host under its own name only when its target could not be read. */
export function malformedEntryReason(name: string): string | undefined {
  if (name === CALL_ENTRY)
    return 'tools.call 的参数格式不对，本次未执行。请传 {"name":"工具的准确名称","arguments":{…}}，arguments 按该工具的定义填写。';
  if (name === SEARCH_ENTRY)
    return 'catalog.search 的 kind 不可用，本次未执行。请使用当前工具定义中列出的 kind。';
  return;
}

const isObject = (text: string) => {
  try {
    const value: unknown = JSON.parse(text);
    return !!value && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
};

/** Positions of the top-level values of a JSON object that may still be arriving. */
function topLevelValues(text: string): Map<string, { start: number; end?: number }> {
  const values = new Map<string, { start: number; end?: number }>();
  let i = text.indexOf('{') + 1;
  if (!i || text.slice(0, i - 1).trim()) return values;
  const space = () => {
    while (i < text.length && /[\s,:]/.test(text[i]!)) i++;
  };
  /** Moves past one value. False when it is not complete yet. */
  const skip = (): boolean => {
    let depth = 0;
    let quoted = false;
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (quoted) {
        if (c === '\\') i++;
        else if (c === '"') {
          quoted = false;
          if (!depth) return (i++, true);
        }
      } else if (c === '"') quoted = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        if (!depth) return true;
        if (!--depth) return (i++, true);
      } else if (!depth && /[\s,]/.test(c)) return true;
    }
    return false;
  };
  for (;;) {
    space();
    if (text[i] !== '"') return values;
    const from = i;
    if (!skip()) return values;
    let key: unknown;
    try {
      key = JSON.parse(text.slice(from, i));
    } catch {
      return values;
    }
    space();
    if (i >= text.length) return values;
    const value: { start: number; end?: number } = { start: i };
    values.set(String(key), value);
    if (!skip()) return values;
    value.end = i;
  }
}

export interface WireTools {
  /** The tool list of the request. */
  readonly offered: ModelToolSpec[];
  encode(call: Call): Call;
  /** The real call, or the same one when it is not in a form that names a tool. */
  decode(call: Call): Call;
  /** The tool behind a streamed call, and how much of its arguments has arrived. */
  preview(call: Call): Call | undefined;
}

export const wireName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function wireTools(tools: readonly ToolSchema[]): WireTools {
  const listed = tools.filter((tool) => tool.deferLoading !== true);
  const searches = listed.filter((tool) => searchKinds.has(tool.name));
  const direct = listed.filter((tool) => !searchKinds.has(tool.name));
  const offered: ModelToolSpec[] = [
    ...direct.map((tool) => ({
      id: tool.name,
      description: tool.description,
      inputSchema: tool.parameters
    })),
    ...(searches.length ? [searchEntry(searches)] : []),
    ...(direct.some((tool) => tool.name === sessionToolLoader) ? [callEntry] : [])
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  const ids = new Set(offered.map((tool) => tool.id));
  // Some protocols allow no dots in a name, and a model may repeat any name that way.
  const names = new Set([...tools.map((tool) => tool.name), ...ids]);
  const aliases = new Map<string, string | undefined>();
  for (const name of names)
    aliases.set(wireName(name), aliases.has(wireName(name)) ? undefined : name);
  const named = (name: string) => (names.has(name) ? name : (aliases.get(name) ?? name));
  const inner = (text: string) => {
    const values = topLevelValues(text);
    const at = values.get('name');
    if (at?.end === undefined) return;
    try {
      const name: unknown = JSON.parse(text.slice(at.start, at.end));
      if (typeof name === 'string' && name)
        return { name: named(name), args: values.get('arguments') };
    } catch {
      // Not a name yet, or not one at all.
    }
    return;
  };
  return {
    offered,
    encode(call) {
      const kind = searchKinds.get(call.name);
      if (kind && searches.some((tool) => tool.name === call.name)) {
        const rest = call.arguments.trim();
        return {
          name: SEARCH_ENTRY,
          arguments: isObject(rest)
            ? JSON.stringify({ kind, ...(JSON.parse(rest) as object) })
            : JSON.stringify({ kind })
        };
      }
      if (ids.has(call.name) || !ids.has(CALL_ENTRY)) return call;
      const args = isObject(call.arguments) ? call.arguments : JSON.stringify(call.arguments);
      return {
        name: CALL_ENTRY,
        arguments: `{"name":${JSON.stringify(call.name)},"arguments":${args}}`
      };
    },
    decode(received) {
      const call = { ...received, name: named(received.name) };
      if (call.name === SEARCH_ENTRY && isObject(call.arguments)) {
        const { kind, ...rest } = JSON.parse(call.arguments) as Record<string, unknown>;
        const tool = searches.find(({ name }) => searchKinds.get(name) === kind);
        return tool ? { name: tool.name, arguments: JSON.stringify(rest) } : call;
      }
      if (call.name !== CALL_ENTRY || !ids.has(CALL_ENTRY)) return call;
      if (!isObject(call.arguments)) return call;
      const target = inner(call.arguments);
      if (!target?.args || Object.keys(JSON.parse(call.arguments)).length !== 2) return call;
      const args = call.arguments.slice(target.args.start, target.args.end);
      // Some models write the arguments as a string of JSON.
      const body = args.startsWith('"') ? String(JSON.parse(args)) : args;
      return isObject(body) ? { name: target.name, arguments: body } : call;
    },
    preview(received) {
      const call = { ...received, name: named(received.name) };
      if (call.name === SEARCH_ENTRY) {
        const at = topLevelValues(call.arguments).get('kind');
        const kind = at?.end !== undefined && call.arguments.slice(at.start, at.end);
        const tool = searches.find(({ name }) => `"${searchKinds.get(name)}"` === kind);
        return tool ? { name: tool.name, arguments: '' } : undefined;
      }
      if (call.name !== CALL_ENTRY || !ids.has(CALL_ENTRY)) return call;
      const target = inner(call.arguments);
      if (!target?.args) return;
      return {
        name: target.name,
        arguments:
          call.arguments[target.args.start] === '{'
            ? call.arguments.slice(target.args.start, target.args.end)
            : ''
      };
    }
  };
}

/** Where a value of a result stands when its text follows the result. */
const BELOW = '(below)';
const RECEIPT = /Receipt callId: "[^"\n]{1,256}"$/;

/** A long text inside a JSON result reads and copies better as it is than escaped. */
export function plainText(content: string): string {
  if (!content.startsWith('{') || content.includes(JSON.stringify(BELOW))) return content;
  const receipt = RECEIPT.exec(content)?.[0] ?? '';
  const json = receipt ? content.slice(0, -receipt.length) : content;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return content;
  }
  // Only a result this host wrote may be written again.
  if (JSON.stringify(value) !== json) return content;
  let longest: { holder: Record<string, unknown>; key: string; text: string } | undefined;
  const visit = (holder: Record<string, unknown>, depth: number) => {
    for (const [key, item] of Object.entries(holder)) {
      if (typeof item === 'string') {
        if (item.length > (longest?.text.length ?? 255)) longest = { holder, key, text: item };
      } else if (item && typeof item === 'object' && depth < 4)
        visit(item as Record<string, unknown>, depth + 1);
    }
  };
  visit(value as Record<string, unknown>, 0);
  if (!longest || JSON.stringify(longest.text).length - longest.text.length < 16) return content;
  longest.holder[longest.key] = BELOW;
  return `${JSON.stringify(value)}${receipt && ` ${receipt}`}\n\n${longest.text}`;
}

/** The JSON behind what `plainText` wrote. Undefined when the content is something else. */
export function resultJson(content: string): unknown {
  const at = content.indexOf('\n\n');
  const head = (at < 0 ? content : content.slice(0, at)).replace(RECEIPT, '');
  try {
    return JSON.parse(head, (_key, value: unknown) =>
      at >= 0 && value === BELOW ? content.slice(at + 2) : value
    );
  } catch {
    return;
  }
}

/** The same exchange with every call written the way this session's tool list expects it. */
export function encodeEntries(
  entries: readonly DriverTranscriptEntry[],
  tools: WireTools,
  /** Results whose text the host has sealed by digest. */
  sealed: ReadonlySet<string> = new Set()
): DriverTranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.toolCalls)
      return {
        ...entry,
        toolCalls: entry.toolCalls.map((call) => ({ ...call, ...tools.encode(call) }))
      };
    if (entry.role !== 'tool') return entry;
    const { toolName: _name, ...result } = entry;
    return result.contentParts || sealed.has(result.toolCallId!)
      ? result
      : { ...result, content: plainText(result.content) };
  });
}

/** Turns the calls of one streamed response into the tools they are for. */
export class WireCallDecoder {
  private readonly calls = new Map<
    number,
    { id?: string; name?: string; text: string; sent: number; opened: boolean }
  >();

  constructor(private readonly tools: WireTools) {}

  onDelta(delta: ModelStreamDelta): ModelStreamDelta {
    if (delta.reset) this.calls.clear();
    const { toolCall, toolCallComplete, ...rest } = delta;
    const next: ModelStreamDelta = rest;
    if (toolCall) {
      let call = this.calls.get(toolCall.index);
      if (!call) this.calls.set(toolCall.index, (call = { text: '', sent: 0, opened: false }));
      if (toolCall.id !== undefined) call.id = toolCall.id;
      if (toolCall.name !== undefined) call.name = toolCall.name;
      call.text += toolCall.arguments ?? '';
      const known =
        call.name === undefined
          ? undefined
          : this.tools.preview({ name: call.name, arguments: call.text });
      if (known) {
        const addition = known.arguments.slice(call.sent);
        if (addition || !call.opened)
          next.toolCall = {
            index: toolCall.index,
            ...(call.id === undefined ? {} : { id: call.id }),
            name: known.name,
            arguments: addition
          };
        call.sent = known.arguments.length;
        call.opened = true;
      }
    }
    if (toolCallComplete) {
      const complete = { ...toolCallComplete, ...this.tools.decode(toolCallComplete) };
      // The consumer joins a completion to a call it has already seen.
      if (!this.calls.get(complete.index)?.opened)
        next.toolCall = { index: complete.index, id: complete.id, name: complete.name };
      next.toolCallComplete = complete;
    }
    return next;
  }

  response(response: ModelResponse): ModelResponse {
    return {
      ...response,
      toolCalls: response.toolCalls.map((call) => ({ ...call, ...this.tools.decode(call) }))
    };
  }
}
