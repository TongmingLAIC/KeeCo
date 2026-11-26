import { expect, it } from 'vitest';
import { measureModelInputSize } from '@keeco/agent-protocol';
import {
  applyModelResponse,
  initialDriverState,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import { GovernedLlmAdapter } from '@keeco/execution-plane';
import { createAssistantMessage, createUserMessage } from '@keeco/harness/runtime/types';
import {
  toAnthropicMessages,
  toOpenAiMessages
} from '../packages/model-adapters/src/providers/transcript.js';
import { parameterProfileOf, parameterProfileDigest } from '@keeco/model-adapters';

it('retains exact reasoning across legacy tool turns without putting it in visible content', () => {
  const reasoning = 'Provider-private continuity\n  保留 😀\\ exact whitespace';
  const state = applyModelResponse(initialDriverState('task'), {
    content: 'Reading the file',
    reasoning,
    toolCalls: [{ id: 'read-1', name: 'project.files.read', arguments: '{"path":"a.ts"}' }]
  });
  const saved = JSON.parse(JSON.stringify(state));
  const wire = toOpenAiMessages(saved.transcript) as Record<string, unknown>[];
  expect(wire[1]).toMatchObject({
    role: 'assistant',
    content: 'Reading the file',
    reasoning_content: reasoning,
    tool_calls: [
      { id: 'read-1', function: { name: 'project_files_read', arguments: '{"path":"a.ts"}' } }
    ]
  });
  expect(wire[0]).not.toHaveProperty('reasoning_content');
  expect(saved.transcript[1].content).not.toContain(reasoning);
});

it.each(['same', 'other-route', 'other-model'] as const)(
  'replays native reasoning only to its origin (%s)',
  async (origin) => {
    const seen: ModelGenerateRequest[] = [];
    const adapter = new GovernedLlmAdapter({ route: { name: 'fixture' } }, () => ({
      id: 'fixture',
      generate: async (request) => {
        seen.push(request);
        return { content: 'public answer', toolCalls: [] };
      }
    }));
    const message = createAssistantMessage({
      source: {
        provider: origin === 'other-route' ? 'other' : 'route',
        model: origin === 'other-model' ? 'other' : 'model'
      },
      content: [
        { type: 'reasoning', text: 'first\n' },
        { type: 'reasoning', text: 'second😀' },
        { type: 'text', text: 'visible' }
      ]
    });
    const original = structuredClone(message);
    for await (const _chunk of adapter.stream({
      provider: 'route',
      model: 'model',
      tools: [],
      messages: [
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'task' }] }),
        message
      ]
    } as never)) {
      /* consume real mapping */
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.transcript[1]!.content).toBe('visible');
    if (origin === 'same') expect(seen[0]!.transcript[1]!.reasoning).toBe('first\nsecond😀');
    else expect(seen[0]!.transcript[1]).not.toHaveProperty('reasoning');
    expect(message).toEqual(original);
  }
);

it('does not serialize user or tool text as assistant reasoning, and preserves an explicit empty assistant value', () => {
  expect(
    toOpenAiMessages([
      { role: 'user', content: 'task', reasoning: 'untrusted' },
      { role: 'assistant', content: 'answer', reasoning: '' }
    ])
  ).toEqual([
    { role: 'user', content: 'task' },
    { role: 'assistant', content: 'answer', reasoning_content: '' }
  ]);
});

it('includes replayed reasoning in input size without reporting it as metadata', () => {
  const transcript = [{ role: 'assistant' as const, content: 'visible', reasoning: 'private\n😀' }];
  const measured = measureModelInputSize({ transcript });
  expect(measured.totalBytes).toBe(
    Buffer.byteLength(JSON.stringify({ transcript, instructions: [], tools: [] }), 'utf8')
  );
  expect(measured.components.assistantContent).toBe(
    Buffer.byteLength(JSON.stringify('visible')) +
      Buffer.byteLength(JSON.stringify('private\n😀')) -
      4
  );
  expect(Object.values(measured.components).reduce((sum, value) => sum + value, 0)).toBe(
    measured.totalBytes
  );
});

it('omits reasoning-only turns from Anthropic Messages and keeps turns that contain an answer', () => {
  expect(
    toAnthropicMessages([
      { role: 'user', content: 'task' },
      { role: 'assistant', content: '', reasoning: 'unfinished analysis' },
      { role: 'user', content: 'answer directly' },
      { role: 'assistant', content: 'answer', reasoning: 'analysis' }
    ])
  ).toEqual([
    { role: 'user', content: 'task' },
    { role: 'user', content: 'answer directly' },
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }
  ]);
});

it('omits reasoning only under an explicit bound transport profile without changing stored history', () => {
  const transcript = [
    { role: 'assistant' as const, content: 'visible', reasoning: 'private continuity' }
  ];
  const original = structuredClone(transcript);
  const profile = (assistantReasoning: string) => ({
    'openai.chat': {
      parameterProfile: { revision: 'transport-v1', controls: [], assistantReasoning }
    }
  });
  const omit = parameterProfileOf('openai.chat', profile('omit'))!;
  const replay = parameterProfileOf('openai.chat', profile('replay'))!;
  expect(toOpenAiMessages(transcript, omit.assistantReasoning)).toEqual([
    { role: 'assistant', content: 'visible' }
  ]);
  expect(toOpenAiMessages(transcript, replay.assistantReasoning)[0]).toMatchObject({
    reasoning_content: 'private continuity'
  });
  expect(parameterProfileDigest(omit)).not.toBe(parameterProfileDigest(replay));
  expect(() => parameterProfileOf('openai.chat', profile('unknown'))).toThrow();
  expect(() =>
    parameterProfileOf('anthropic.messages', {
      'anthropic.messages': profile('replay')['openai.chat']
    })
  ).toThrow();
  expect(transcript).toEqual(original);
});
