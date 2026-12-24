import { afterEach, expect, it, vi } from 'vitest';
import { NO_RESULT_EVIDENCE } from '@keeco/contracts';
import { readObservation } from '../packages/execution-plane/src/harness/tools.js';
import { memoryHistoryValue } from '../packages/plugins/src/libraries/evidence/receipt.js';
import { enforceToolFailureLimit, toolLoopReminder } from '@keeco/harness';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';

afterEach(() => {
  vi.useRealTimers();
});

function fixture(slow = false) {
  const session = Session.create(SessionId('observations'));
  session.append('turn/start', { turn: 1 });
  let step = 0;
  if (slow) vi.useFakeTimers({ toFake: ['Date'] });
  function batch(...results: (number | 'failed' | 'changed' | 'navigation')[]) {
    const position = { turn: 1, step: ++step };
    session.append('step/start', position);
    const calls = results.map((result, i) => ({
      type: 'tool-call' as const,
      id: ToolCallId(`call-${step}-${i}`),
      name: result === 'changed' ? 'update' : result === 'navigation' ? 'tools.load' : 'inspect',
      arguments: JSON.stringify({ item: slow ? result : 1 })
    }));
    session.append(
      'assistant/message',
      {
        ...position,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'test', model: 'test' },
          content: calls
        })
      },
      { surfaceOp: 'append' }
    );
    if (slow) vi.setSystemTime(Date.now() + 6000);
    calls.forEach(({ id, name, arguments: args }, i) => {
      const result = results[i];
      session.append('tool/call', { ...position, callId: id, name, arguments: args });
      session.append(
        'tool/result',
        {
          ...position,
          ...(typeof result === 'number'
            ? { observation: result.toString(16).padStart(64, '0') }
            : result === 'navigation'
              ? { observation: NO_RESULT_EVIDENCE }
              : {}),
          message: createToolResultMessage({
            callId: id,
            isError: result === 'failed',
            content: [{ type: 'text', text: slow ? `preview ${id}` : 'same preview' }]
          })
        },
        { surfaceOp: 'append' }
      );
    });
    session.append('step/end', position);
    enforceToolFailureLimit(session, position, new AbortController().signal);
    return toolLoopReminder(session.workingEvents());
  }
  return { session, batch };
}

it('recognizes a slow cycle of six reads across failed steps and changing receipt locators', () => {
  const { batch } = fixture(true);
  for (let i = 0; i < 6; i++) expect(batch(i)).toBeNull();
  expect(batch(0, 'failed')).toContain('evidence you already have');
  for (let i = 1; i < 18; i++) {
    if (i % 3 === 0) batch('failed');
    batch(i % 6);
  }
  expect(() => batch(0)).toThrow('tool_loop_exhausted');
});

it('uses the full observation despite identical previews', () => {
  const { batch } = fixture();
  for (let i = 0; i < 25; i++) expect(batch(0, i)).toBeNull();
  for (let i = 0; i < 18; i++) batch(0, 0, 0);
  expect(batch(0, 25)).toBeNull();
  expect(batch(0, 25)).toContain('evidence you already have');
});

it('counts a wide parallel batch once per step regardless of receipt order', () => {
  const { batch } = fixture(true);
  const keys = Array.from({ length: 16 }, (_, index) => index);
  for (let i = 0; i < 19; i++) batch(...keys.reverse());
  expect(() => batch(...keys)).toThrow('tool_loop_exhausted');
});

it('starts a fresh evidence window after a change or new instruction', () => {
  const { session, batch } = fixture();
  batch(1);
  expect(batch(1)).toContain('evidence you already have');
  expect(batch(1, 'changed')).toBeNull();
  expect(batch(1)).toBeNull();
  session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Read again.' }]
    }),
    { surfaceOp: 'append' }
  );
  expect(batch(1)).toBeNull();
});

it('a new query alone is not evidence, while a different target or result is', () => {
  const read = readObservation('files.list').observation!;
  const first = read({ query: 'old', parentId: 'a' }, { data: [1] });
  expect(read({ query: 'new', parentId: 'a' }, { data: [1] })).toBe(first);
  expect(read({ query: 'new', parentId: 'b' }, { data: [1] })).not.toBe(first);
  expect(read({ query: 'new', parentId: 'a' }, { data: [2] })).not.toBe(first);
  expect(readObservation('tools.load').observation!({}, { loadedTools: ['files.list'] })).toBe(
    NO_RESULT_EVIDENCE
  );
  expect(readObservation('plugins.search').observation!({}, { items: [] })).toBe(
    NO_RESULT_EVIDENCE
  );
});

it('counts navigation across tools once per step and resets on new evidence', () => {
  const { batch } = fixture(true);
  batch('navigation', 'navigation');
  batch('navigation');
  expect(batch('navigation')).toContain('no resource evidence');
  expect(batch('navigation', 1)).toBeNull();
  for (let i = 0; i < 5; i++) batch('navigation', 1);
  expect(() => batch('navigation')).toThrow('tool_loop_exhausted');
});

it('accepts a recorded read with its fingerprint and refuses any other content in that field', () => {
  const value = { sources: [] };
  const recorded = (observation: unknown) =>
    JSON.stringify({
      outcome: 'succeeded',
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(value) }],
        observation,
        value
      }
    });
  for (const observation of ['a'.repeat(64), NO_RESULT_EVIDENCE])
    expect(memoryHistoryValue(recorded(observation))).toEqual(value);
  for (const observation of ['unverified text', 1, { text: 'extra' }])
    expect(() => memoryHistoryValue(recorded(observation))).toThrow(
      'memory_history_envelope_unsupported'
    );
});
