import { describe, expect, it } from 'vitest';
import type { CallCorrelationRecord } from '@keeco/harness';
import {
  nativeProgressReminder,
  PROGRESS_REMINDER_SILENCE_MS
} from '../packages/execution-plane/dist/harness/progress-reminder.js';

const t0 = Date.parse('2026-11-26T00:00:00.000Z');
const at = (seconds: number) => new Date(t0 + seconds * 1000).toISOString();
/** One settled inference of run `run`: requested at `start`, durable at `end`. */
const step = (
  id: string,
  start: number,
  end: number,
  reply: {
    text?: string;
    tools?: string[];
    blocks?: NonNullable<CallCorrelationRecord['receipt']>['blocks'];
  } = {}
) =>
  ({
    runId: 'run',
    callId: `m:${id}`,
    attemptId: `a:${id}`,
    providerOrTool: 'model',
    kind: 'model',
    dispatchState: 'completed',
    intentRecordedAt: at(start),
    receiptRecordedAt: at(end),
    receipt: {
      outcome: 'succeeded',
      ...(reply.blocks ? { blocks: reply.blocks } : {}),
      result: {
        text: reply.text ?? '',
        toolCalls: (reply.tools ?? []).map((name, index) => ({
          id: `${id}:${index}`,
          name,
          arguments: '{}'
        }))
      }
    }
  }) as CallCorrelationRecord;
const reads = { tools: ['workspace.files.read'] };

describe('progress reminder', () => {
  it('excludes internal review steps when the ledger omits model requests', () => {
    const review = { ...step('r', 25, 45, { text: 'private' }), requestPurpose: 'tool-review' };
    expect(nativeProgressReminder('run', [review], t0 + 120_000)).toBeNull();
    const calls = [step('1', 0, 20, reads), review];
    expect(nativeProgressReminder('run', calls, t0 + 61_000)).toContain('61 seconds');
  });

  it('stays quiet while the task is short', () => {
    expect(PROGRESS_REMINDER_SILENCE_MS).toBe(60_000);
    expect(nativeProgressReminder('run', [step('1', 0, 20, reads)], t0 + 30_000)).toBeNull();
  });
  it('speaks once one silent inference follows a minute without a word to the user', () => {
    const calls = [step('1', 0, 20, reads), step('2', 25, 45, reads)];
    expect(nativeProgressReminder('run', calls, t0 + 59_000)).toBeNull();
    const reminder = nativeProgressReminder('run', calls, t0 + 61_000);
    expect(reminder).toContain('61 seconds');
    expect(reminder).toContain("in the user's language");
  });
  it('starts counting again from written text or a question', () => {
    const calls = [step('1', 0, 20, reads), step('2', 25, 45, { text: '找到了入口文件。' })];
    expect(nativeProgressReminder('run', calls, t0 + 120_000)).toBeNull();
    const later = [...calls, step('3', 50, 70, reads)];
    expect(nativeProgressReminder('run', later, t0 + 104_000)).toBeNull();
    expect(nativeProgressReminder('run', later, t0 + 105_000)).toContain('60 seconds');
    const asked = [step('1', 0, 20, reads), step('2', 25, 45, { tools: ['test.ask'] })];
    expect(
      nativeProgressReminder('run', asked, t0 + 120_000, undefined, new Set(['test.ask']))
    ).toBeNull();
    expect(nativeProgressReminder('run', asked, t0 + 120_000)).toContain('120 seconds');
  });
  it('counts public text alongside a lookup as communication', () => {
    const calls = [
      step('1', 0, 20, { text: '先看一下有哪些工具。', tools: ['tools.load'] }),
      step('2', 25, 45, reads)
    ];
    expect(nativeProgressReminder('run', calls, t0 + 61_000)).toBeNull();
    expect(nativeProgressReminder('run', calls, t0 + 80_000)).toContain('60 seconds');
  });
  it('starts counting again after a published reasoning summary', () => {
    const first = step('1', 0, 20, reads);
    const draft = { type: 'reasoning', text: '核对了两份资料。' } as const;
    const privateStep = step('2', 25, 45, { ...reads, blocks: [draft] });
    expect(nativeProgressReminder('run', [first, privateStep], t0 + 61_000)).toContain(
      '61 seconds'
    );
    const publicStep = step('2', 25, 45, { ...reads, blocks: [{ ...draft, publicSummary: true }] });
    const calls = [first, publicStep, step('3', 50, 70, reads)];
    expect(nativeProgressReminder('run', calls, t0 + 104_000)).toBeNull();
    expect(nativeProgressReminder('run', calls, t0 + 105_000)).toContain('60 seconds');
  });
  it('repeats no sooner than a full span after the previous reminder', () => {
    const calls = [
      step('1', 0, 20, reads),
      step('2', 25, 45, reads),
      step('3', 50, 70, reads),
      step('4', 75, 95, reads)
    ];
    const now = t0 + 100_000;
    expect(nativeProgressReminder('run', calls, now, t0 + 61_000)).toBeNull();
    expect(nativeProgressReminder('run', calls, now, t0 + 30_000)).toContain('100 seconds');
    // Steps 3 and 4 set out after that reminder, so it starts a new silence span.
    expect(nativeProgressReminder('run', calls, now, t0 + 61_000)).toBeNull();
    expect(nativeProgressReminder('run', calls, t0 + 122_000, t0 + 61_000)).toContain(
      '122 seconds'
    );
    // No inference has set out after that one: its request is assembled again as it was.
    expect(nativeProgressReminder('run', calls, t0 + 200_000, t0 + 96_000)).toContain(
      '200 seconds'
    );
  });
  it('reads only this run and only settled inferences', () => {
    const foreign = { ...step('x', 0, 20, reads), runId: 'other' } as CallCorrelationRecord;
    const { receipt: _receipt, ...intent } = step('y', 25, 45, reads);
    const unsettled: CallCorrelationRecord = { ...intent, dispatchState: 'in-flight' };
    expect(nativeProgressReminder('run', [foreign, unsettled], t0 + 120_000)).toBeNull();
  });
});
