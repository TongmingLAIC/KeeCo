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
  return stepMeta(entry!);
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
});
