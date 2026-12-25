import { expect, it } from 'vitest';
import { sessionContextTranscript, type RunSessionContext } from '@keeco/agent-runtime';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage
} from '@keeco/harness/runtime/types';
import {
  replaySession,
  type RecordedRequest
} from '../packages/execution-plane/src/harness/session-replay.js';

const route = { provider: 'route', model: 'model' };
const text = (value: string) => [{ type: 'text' as const, text: value }];
const id = 'call_0123456789';
const shown = '{"title":"plan"}';

const request = {
  messages: [
    createUserMessage({ source: { kind: 'user' }, content: text('read the plan') }),
    createAssistantMessage({
      source: route,
      content: [
        { type: 'reasoning', text: 'I need the file.' },
        { type: 'tool-call', id: id as never, name: 'files.read', arguments: '{"path": "a"}' }
      ]
    } as never),
    createToolResultMessage({
      callId: id as never,
      content: [...text(shown), ...text(`Receipt callId: "${id}"`)],
      isError: false
    })
  ],
  tools: [{ name: 'files.read', description: 'Read.', parameters: { type: 'object' } }]
} as unknown as RecordedRequest;

const receipt = (content: string) =>
  JSON.stringify({
    traceReference: `native-call:one:tool:${id}`,
    trace: {
      callId: `tool:${id}`,
      runId: 'one',
      tool: 'files.read',
      outcome: 'succeeded',
      result: { isError: false, content: text(content) },
      invocation: { id, name: 'files.read', arguments: '{"path": "a"}' }
    },
    truncated: false
  });
const sections = (content: string) =>
  [
    {
      role: 'input',
      sourceItemId: 'input:1',
      inputId: '1',
      runId: null,
      seq: 0,
      text: 'read the plan'
    },
    {
      role: 'notice',
      sourceItemId: 'call:1',
      inputId: null,
      runId: 'one',
      seq: 2,
      text: receipt(content)
    },
    {
      role: 'agent',
      sourceItemId: 'message:1',
      inputId: null,
      runId: 'one',
      seq: 3,
      text: 'It is a plan.'
    }
  ] as unknown as RunSessionContext['sections'];

const replay = (content: string, load: () => Promise<RecordedRequest | undefined>) =>
  replaySession({
    sections: sections(content),
    given: sessionContextTranscript(sections(content)),
    route,
    load
  });

it('begins with the text the earlier turn sent', async () => {
  const { entries } = await replay(shown, async () => request);
  expect(entries).toEqual([
    { role: 'user', content: 'read the plan' },
    {
      role: 'assistant',
      content: '',
      reasoning: 'I need the file.',
      toolCalls: [{ id, name: 'files.read', arguments: '{"path": "a"}' }]
    },
    { role: 'tool', toolCallId: id, content: `${shown}Receipt callId: "${id}"` },
    { role: 'assistant', content: 'It is a plan.' }
  ]);
});

it('shows only the current section where the earlier request differs or may not be read', async () => {
  const current = [
    { role: 'user', content: 'read the plan' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id, name: 'files.read', arguments: '{"path": "a"}' }]
    },
    { role: 'tool', toolCallId: id, content: 'withdrawn' },
    { role: 'assistant', content: 'It is a plan.' }
  ];
  expect((await replay('withdrawn', async () => request)).entries).toEqual(current);
  expect((await replay('withdrawn', async () => undefined)).entries).toEqual(current);
});

it('never restores a listing without its receipt or arguments omitted by the current view', async () => {
  for (const [name, args] of [
    ['agent.search', '{"query":"private"}'],
    ['files.read', '{"path":"private"}']
  ] as const) {
    const { entries } = await replay(shown, async () => ({
      ...request,
      messages: request.messages.map((message) =>
        message.role === 'assistant'
          ? {
              ...message,
              content: message.content.map((block) =>
                block.type === 'tool-call' ? { ...block, name, arguments: args } : block
              )
            }
          : message
      )
    }));
    expect(JSON.stringify(entries)).not.toContain('private');
    expect(entries[1]!.toolCalls).toEqual([{ id, name: 'files.read', arguments: '{"path": "a"}' }]);
  }
});

it('repeats a load together with the definitions it brought', async () => {
  const loaded = `${shown}\n\nTool definitions. Call each through tools.call with its name and arguments.\n{"name":"mail.send"}`;
  const { entries } = await replay(shown, async () => ({
    ...request,
    messages: request.messages.map((message) =>
      message.role === 'tool' ? { ...message, content: text(loaded) } : message
    )
  }));
  expect(entries[2]).toEqual({ role: 'tool', toolCallId: id, content: loaded });
});

it('shows one copy of a result whose call id may repeat', async () => {
  const short = JSON.parse(JSON.stringify(sections(shown)).replaceAll(id, 'call_0'));
  const given = sessionContextTranscript(short);
  const { entries } = await replaySession({
    sections: short,
    given,
    route,
    load: async () => undefined
  });
  const history = given[1]!.toolCalls![0]!.id;
  expect(entries[1]!.toolCalls![0]!.id).toBe(history);
  expect(entries[2]).toEqual({ role: 'tool', toolCallId: history, content: shown });
});
