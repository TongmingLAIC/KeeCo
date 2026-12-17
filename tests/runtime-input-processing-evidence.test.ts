import { describe, it, expect } from 'vitest';
import { foldInputProcessing, isRunInputProcessed } from '@keeco/harness';
import { SessionSeq, type SessionEvent } from '@keeco/harness/runtime/session';
const message = (inputId: string) => ({ id: inputId, source: { kind: 'user', inputId } });
const events = (end: string, secondQueued = true): SessionEvent[] =>
  [
    {
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, inserted: [message('first')] }
    },
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }
    },
    ...(secondQueued
      ? [
          {
            type: 'agent/inbox/spliced',
            data: { target: 'next-turn', start: 0, inserted: [message('second')] }
          }
        ]
      : []),
    {
      type: 'turn/end',
      data: {
        turn: 1,
        reason: end === 'waiting-decision' ? { kind: end, decisionId: 'd' } : { kind: end }
      }
    }
  ].map((event, seq) => ({ ...event, seq, time: seq })) as unknown as SessionEvent[];
describe('CR01/CR05 durable processing evidence', () => {
  it.each([true, false])(
    'completed first turn excludes unclaimed second input, persisted splice=%s',
    (splice) => {
      const folded = foldInputProcessing(events('completed', splice));
      expect([...folded.completed.keys()]).toEqual(['first']);
      expect(folded.completed.has('second')).toBe(false);
      expect(folded.unresolved.size).toBe(0);
    }
  );
  it.each(['interrupted', 'forked', 'blocked', 'error', 'waiting-decision'])(
    'a turn ending in %s does not confirm processing',
    (reason) => {
      const folded = foldInputProcessing(events(reason));
      expect(folded.completed.size).toBe(0);
      expect([...folded.unresolved]).toEqual(['first']);
    }
  );
  it.each(['completed', 'continued', 'error'] as const)(
    'requires a successful settlement to acknowledge a stored wait (%s)',
    (outcome) => {
      const history = events('waiting-decision', false);
      history.push({
        type: 'decision/settled',
        seq: SessionSeq(history.length),
        time: history.length,
        data: { id: 'd', turn: 1, outcome }
      });
      const folded = foldInputProcessing(history);
      expect(folded.completed.has('first')).toBe(outcome === 'completed');
      expect(folded.unresolved.has('first')).toBe(outcome !== 'completed');
    }
  );
  it('rejects a missing event even when the remaining turn appears complete', () => {
    const incomplete = events('completed').filter((event) => event.seq !== 3);
    expect(() => foldInputProcessing(incomplete)).toThrow(
      'input_processing_requires_complete_history'
    );
  });
  it('legacy delivery is not processing proof', () => {
    expect(
      isRunInputProcessed({
        inputId: 'old',
        inputSeq: 1,
        role: 'user',
        content: 'old',
        createdAt: '',
        deliveredAt: 'old'
      })
    ).toBe(false);
  });
});
