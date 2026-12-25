import type { MonitorStep, MonitorTimeline } from '@keeco/contracts';
import { describe, expect, it } from 'vitest';
import { sequence, stepMeta } from './MonitorStep';

const runId = 'run';
const startedAt = '2026-12-14T12:00:00Z';

function metaFor(step: MonitorStep): string | undefined {
  const page: MonitorTimeline = {
    runId,
    sessionId: 'session',
    createdAt: startedAt,
    usageVisible: false,
    steps: [step]
  };
  const [entry] = sequence([page], runId);
  return stepMeta(entry!) ?? '';
}

describe('stepMeta', () => {
  it.each([
    ['delegation.updated', 'child'],
    ['delivery.receipt', 'delivery'],
    ['graph.sealed', 'planning'],
    ['run.refused', 'run'],
    ['call.side-effect-unknown', 'run'],
    ['input.queued', 'input']
  ] as const)('names the %s event instead of leaking its raw ledger code', (type, phase) => {
    const meta = metaFor({
      id: type,
      runId,
      startedAt,
      phase,
      name: type,
      event: {
        eventId: type,
        seq: '1',
        type,
        occurredAt: startedAt,
        process: { version: 1, kind: 'notice', role: 'progress', status: 'succeeded', runId }
      }
    } as MonitorStep);
    expect(meta).not.toBe(type);
    expect(meta ?? '').not.toContain(type);
  });

  it.each([
    ['checkpoint.saved', 'persist', undefined],
    ['context.compaction.started', 'compaction', 'context.compaction'],
    ['context.compaction.progress', 'compaction', 'context.compaction'],
    ['context.compaction.finished', 'compaction', 'context.compaction'],
    ['question.none', 'question', undefined],
    ['question.dependencies', 'question', undefined],
    ['question.run', 'question', undefined]
  ] as const)(
    'names the server-composed %s step instead of leaking its raw name',
    (name, phase, eventType) => {
      const meta = metaFor({
        id: name,
        runId,
        startedAt,
        phase,
        name,
        status: phase === 'question' ? 'asked' : phase === 'compaction' ? 'compacted' : undefined,
        ...(eventType
          ? {
              event: {
                eventId: name,
                seq: '1',
                type: eventType,
                occurredAt: startedAt,
                process: {
                  version: 1,
                  kind: 'notice',
                  role: 'progress',
                  status: 'succeeded',
                  runId
                }
              }
            }
          : {})
      } as MonitorStep);
      expect(meta).not.toBe(name);
      expect(meta).not.toContain(name);
    }
  );

  it('names an unknown step status in Chinese instead of leaking its raw code', () => {
    const meta = metaFor({
      id: 'future-status',
      runId,
      startedAt,
      phase: 'run',
      status: 'future_status'
    } as MonitorStep);
    expect(meta).toContain('其他状态');
    expect(meta).not.toContain('future_status');
  });
});
