import { expect, it } from 'vitest';
import type {
  InvocationContext,
  ModelGenerateRequest,
  ModelStreamDelta
} from '@keeco/agent-runtime';
import { GovernedLlmAdapter } from '@keeco/execution-plane';
import { markAgentLoopRequest } from '@keeco/harness/runtime/models';
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  type StreamChunk,
  type ToolSchema
} from '@keeco/harness/runtime/types';
import { historyToolSchemaDigest } from '@keeco/agent-protocol';
import { anthropicTools } from '../packages/model-adapters/src/providers/transcript.js';
import { anthropicInput } from '../packages/model-adapters/src/providers/request-input.js';
import {
  encodeEntries,
  malformedEntryReason,
  plainText,
  toolDefinitionsText,
  toolDefinitionText,
  WireCallDecoder,
  wireTools
} from '../packages/execution-plane/src/harness/wire.js';

const schema = (name: string, deferLoading?: true): ToolSchema => ({
  name,
  description: `${name} description`,
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
  ...(deferLoading ? { deferLoading } : {})
});
it('keeps history readback pins intact when Messages omits the default schema dialect', () => {
  const original = {
    ...schema('session.evidence.read'),
    parameters: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { id: { type: 'string', pattern: '^abc' } },
      required: ['id'],
      additionalProperties: false
    }
  };
  const wire = wireTools([original]);
  const expected = historyToolSchemaDigest(original.parameters);
  expect(anthropicTools(wire.offered)[0]?.input_schema).toEqual({
    type: 'object',
    properties: original.parameters.properties,
    required: ['id'],
    additionalProperties: false
  });
  expect(historyToolSchemaDigest(wire.offered[0]!.inputSchema!)).toBe(expected);
  const other = {
    ...original,
    parameters: { ...original.parameters, $schema: 'http://json-schema.org/draft-07/schema#' }
  };
  expect(anthropicTools(wireTools([other]).offered)[0]?.input_schema).toEqual(other.parameters);
  const call = { name: 'session.evidence.read', arguments: '{"id":"abc"}' };
  expect(wire.decode(wire.encode(call))).toEqual(call);
});

const tools = [
  schema('tools.load'),
  schema('skill.search'),
  schema('plugins.search'),
  schema('project.files.read'),
  schema('mail.send', true)
];

it('offers one list and carries every other call through its entry', () => {
  const wire = wireTools(tools);
  expect(wire.offered.map((tool) => tool.id)).toEqual([
    'catalog.search',
    'project.files.read',
    'tools.call',
    'tools.load'
  ]);
  for (const call of [
    { name: 'project.files.read', arguments: '{"path":"a"}' },
    { name: 'mail.send', arguments: '{"path":"a, \\"b\\""}' },
    { name: 'plugins.search', arguments: '{"query":"x"}' }
  ])
    expect(wire.decode(wire.encode(call))).toEqual(call);
  expect(wire.encode({ name: 'mail.send', arguments: '{}' }).name).toBe('tools.call');
  // A malformed entry keeps its own name, so the host refuses it instead of guessing a target.
  for (const args of [
    '{"arguments":{}}',
    '{"name":"mail.send"}',
    '{"name":"mail.send","arguments":null}',
    '{"name":"mail.send","arguments":{},"path":"a"}'
  ]) {
    const malformed = { name: 'tools.call', arguments: args };
    expect(wire.decode(malformed)).toEqual(malformed);
  }
  expect(wire.decode({ name: 'mail!send', arguments: '{}' }).name).toBe('mail!send');
  expect(wire.decode({ name: 'mail_send', arguments: '{}' }).name).toBe('mail.send');
  expect(wire.decode({ name: 'tools_load', arguments: '{}' }).name).toBe('tools.load');
  expect(
    wire.decode({ name: 'tools_call', arguments: '{"name":"tools_load","arguments":{}}' }).name
  ).toBe('tools.load');
  // Two tools behind one written name: the host refuses instead of guessing.
  const twins = wireTools([...tools, schema('mail.send_all', true), schema('mail.send.all', true)]);
  expect(twins.decode({ name: 'mail_send_all', arguments: '{}' }).name).toBe('mail_send_all');
  expect(twins.decode({ name: 'mail.send.all', arguments: '{}' }).name).toBe('mail.send.all');
});

it('says how to correct a malformed entry and leaves real tool names alone', () => {
  expect(malformedEntryReason('tools.call')).toContain('arguments');
  expect(malformedEntryReason('catalog.search')).toContain('kind');
  expect(malformedEntryReason('mail.send')).toBeUndefined();
});

it('only decodes the entries and catalog kinds offered in this request', () => {
  const wire = wireTools([schema('skill.search')]);
  const hidden = { name: 'catalog.search', arguments: '{"kind":"agent"}' };
  const omitted = { name: 'tools.call', arguments: '{"name":"mail.send","arguments":{}}' };
  expect(wire.decode(hidden)).toEqual(hidden);
  expect(wire.preview(hidden)).toBeUndefined();
  expect(wire.decode(omitted)).toEqual(omitted);
  expect(wire.preview(omitted)).toEqual(omitted);
  expect(wire.decode({ name: 'catalog.search', arguments: '{"kind":"skill"}' }).name).toBe(
    'skill.search'
  );
});

it('writes a long text of a result as it is, and nothing the host did not write', () => {
  const body = 'line "one"\n'.repeat(60);
  const receipt = 'Receipt callId: "call_1"';
  expect(plainText(JSON.stringify({ path: 'a', text: body }) + receipt)).toBe(
    `{"path":"a","text":"(below)"} ${receipt}\n\n${body}`
  );
  const spaced = `{ "text": ${JSON.stringify(body)} }`;
  expect(plainText(spaced)).toBe(spaced);
  const literal = JSON.stringify({ title: '(below)', text: body });
  expect(plainText(literal)).toBe(literal);
  // The dispatch check compares a sealed result with its digest.
  const result = { role: 'tool' as const, content: JSON.stringify({ text: body }) };
  const entries = ['sealed', 'open'].map((toolCallId) => ({ ...result, toolCallId }));
  const [sealed, open] = encodeEntries(entries, wireTools(tools), new Set(['sealed']));
  expect(sealed!.content).toBe(result.content);
  expect(open!.content).toContain('(below)');
});

it.each([1, 3, 1000])('streams the arguments of the real tool in pieces of %i', (size) => {
  const decoder = new WireCallDecoder(wireTools(tools));
  const text = '{"name": "mail.send", "arguments": {"path": "a\\"}b", "n": [1, {"x": 2}]}}';
  const seen: ModelStreamDelta[] = [
    decoder.onDelta({ toolCall: { index: 0, id: 'c', name: 'tools.call' } })
  ];
  for (let i = 0; i < text.length; i += size)
    seen.push(decoder.onDelta({ toolCall: { index: 0, arguments: text.slice(i, i + size) } }));
  seen.push(
    decoder.onDelta({
      toolCallComplete: { index: 0, id: 'c', name: 'tools.call', arguments: text }
    })
  );
  const parts = seen.flatMap((delta) => delta.toolCall ?? []);
  expect(parts.every((part) => part.name === 'mail.send')).toBe(true);
  expect(parts.map((part) => part.arguments ?? '').join('')).toBe(
    '{"path": "a\\"}b", "n": [1, {"x": 2}]}'
  );
  expect(seen.at(-1)?.toolCallComplete).toMatchObject({
    name: 'mail.send',
    arguments: '{"path": "a\\"}b", "n": [1, {"x": 2}]}'
  });
});

const text = (value: string) => [{ type: 'text' as const, text: value }];
const user = (value: string) =>
  createUserMessage({ source: { kind: 'user' }, content: text(value) });
const context = (sections: { name: string; text: string }[]) =>
  createUserMessage({
    source: { kind: 'runtime-context', form: 'snapshot', sections },
    content: text(
      `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${sections
        .map((section) => section.text)
        .join('\n\n')}`
    )
  });
const notice = (name: string, value: string) =>
  createUserMessage({
    source: { kind: 'runtime-notice', version: 1, name },
    content: text(value)
  });
const call = (id: string, name: string, args = '{}') =>
  createAssistantMessage({
    source: { provider: 'route', model: 'model' },
    content: [{ type: 'tool-call', id: id as never, name, arguments: args }]
  });
const result = (id: string, value: string) =>
  createToolResultMessage({ callId: id as never, content: text(value), isError: false });

async function send(messages: unknown[], offered: ToolSchema[], response?: object) {
  const seen: ModelGenerateRequest[] = [];
  const adapter = new GovernedLlmAdapter(
    { route: { name: 'fixture' } },
    () => ({
      id: 'fixture',
      generate: async (request) => {
        seen.push(request);
        return { content: 'done', toolCalls: [], ...response };
      }
    }),
    async () => ({ modelIdentifier: 'model', keepsToolList: true }) as InvocationContext
  );
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.stream(
    markAgentLoopRequest({
      provider: 'route',
      model: 'model',
      tools: offered,
      messages,
      sessionId: 's'
    } as never)
  ))
    chunks.push(chunk);
  return { request: seen[0]!, chunks };
}

it('keeps the beginning of every request of a turn and moves changing facts to the end', async () => {
  const standing = { name: 'available_skills', text: '{"available_skills":[]}' };
  const start = [
    user('task'),
    context([standing, { name: 'goal', text: 'goal one' }]),
    call('1', 'tools.load', '{"names":["mail.send"]}'),
    result('1', 'loaded')
  ];
  const added = createDeveloperMessage({
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'mail.send' }]
  } as never);
  const first = await send([...start, added, notice('keeco-lookup:r', 'look once')], tools, {
    content: null,
    toolCalls: [
      { id: '2', name: 'tools.call', arguments: '{"name":"mail.send","arguments":{"path":"a"}}' }
    ]
  });
  const second = await send(
    [
      ...start,
      added,
      notice('keeco-lookup:r', 'look once'),
      call('2', 'mail.send', '{"path":"a"}'),
      result('2', 'sent'),
      context([standing, { name: 'goal', text: 'goal two' }])
    ],
    tools
  );
  expect(second.request.tools).toEqual(first.request.tools);
  const stable = first.request.transcript.slice(0, first.request.stableEntries);
  expect(stable).toHaveLength(5);
  expect(stable.at(-1)?.content).toBe(toolDefinitionsText([toolDefinitionText(tools.at(-1)!)]));
  expect(second.request.transcript.slice(0, stable.length)).toEqual(stable);
  expect(second.request.transcript.map((entry) => entry.content)).not.toContain('look once');
  expect(second.request.transcript.at(-3)?.toolCalls).toEqual([
    { id: '2', name: 'tools.call', arguments: '{"name":"mail.send","arguments":{"path":"a"}}' }
  ]);
  expect(second.request.transcript.at(-1)?.content).toContain('goal two');
  // The host sees the real tool, never the entry it came through.
  expect(first.chunks.find((chunk) => chunk.type === 'block-end')).toMatchObject({
    block: { type: 'tool-call', name: 'mail.send', arguments: '{"path":"a"}' }
  });
});

it('marks the repeated beginning where a provider caches only on request', () => {
  const call = (id: string) => ({
    role: 'assistant' as const,
    content: '',
    toolCalls: [{ id, name: 'read', arguments: '{}' }]
  });
  const result = (id: string) => ({ role: 'tool' as const, toolCallId: id, content: id });
  const request = {
    instructions: ['rules'],
    tools: [{ id: 'read' }, { id: 'write' }],
    transcript: [
      { role: 'user' as const, content: 'task' },
      call('1'),
      result('1'),
      call('2'),
      result('2'),
      { role: 'user' as const, content: 'changing facts' }
    ],
    stableEntries: 5
  } as unknown as ModelGenerateRequest;
  const marked = (value: unknown) => JSON.stringify(value).includes('cache_control');
  const body = anthropicInput(request, 'model');
  expect(marked(body['system'])).toBe(true);
  expect((body['tools'] as unknown[]).map(marked)).toEqual([false, true]);
  expect(marked(request.tools)).toBe(false);
  const resumed = anthropicInput({ ...request, stableEntries: 0 }, 'model');
  expect(resumed['tools']).toEqual(body['tools']);
  expect(marked(resumed['messages'])).toBe(false);
  expect(resumed['system']).toEqual(body['system']);
  const first = anthropicInput({ ...request, stableEntries: 1 }, 'model');
  const content = (wire: Record<string, unknown>) =>
    (wire['messages'] as { content: unknown }[])[0]!.content;
  expect(content(first)).toMatchObject([
    { type: 'text', text: 'task', cache_control: { type: 'ephemeral' } }
  ]);
  expect(content(body)).toEqual([{ type: 'text', text: 'task' }]);
  expect(content(resumed)).toEqual(content(body));
  expect((body['messages'] as unknown[]).map(marked)).toEqual([
    false,
    false,
    true,
    false,
    true,
    false
  ]);
  const { stableEntries: _stable, ...once } = request;
  expect(marked(anthropicInput(once as ModelGenerateRequest, 'model'))).toBe(false);
});
