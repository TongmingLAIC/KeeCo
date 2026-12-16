import { expect, it } from 'vitest';
import { createProductMeasurements } from './product';
import type { ProductMetricName } from '@keeco/contracts';

function setup() {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    }
  };
  let now = 1000;
  const samples: { name: ProductMetricName; value: number }[] = [];
  const options = {
    local: () => store,
    tab: () => store,
    now: () => now,
    emit: (name: ProductMetricName, value: number) => {
      samples.push({ name, value });
    }
  };
  return {
    samples,
    values,
    options,
    create: () => createProductMeasurements(options),
    advance: () => {
      now += 1500;
    }
  };
}

it('keeps the first open across reloads and reports one confirmed send without identity', () => {
  const f = setup();
  f.create().beginVisit();
  f.advance();
  const reloaded = f.create();
  reloaded.beginVisit();
  reloaded.firstMessageAccepted();
  f.create().firstMessageAccepted();
  expect(f.samples).toEqual([{ name: 'first_message_ms', value: 1500 }]);
});

it('deduplicates observations and only measures acknowledged handling, including reloads', () => {
  const f = setup();
  const first = f.create();
  first.begin('approval', 'private-call-identity');
  first.begin('approval', 'private-call-identity');
  f.advance();
  // A failed request does not call handled; reopening retains its original observation.
  const next = f.create();
  next.begin('approval', 'private-call-identity');
  next.handled('approval', 'private-call-identity');
  next.handled('approval', 'private-call-identity');
  next.handled('approval', 'not-observed');
  expect(f.samples).toEqual([
    { name: 'approval_shown', value: 1 },
    { name: 'approval_handled', value: 1 },
    { name: 'approval_wait_ms', value: 1500 }
  ]);
  expect(JSON.stringify(f.samples)).not.toContain('identity');
});

it('does not leak local keys and bounds persisted observations', () => {
  const f = setup();
  const subject = f.create();
  for (let index = 0; index < 600; index++) subject.begin('question', `local-${index}`);
  subject.begin('attention', 'opened-from-home');
  subject.handled('attention', 'opened-from-home');
  expect(JSON.parse(f.values.get('keeco.product-interventions.v1')!)).toHaveLength(512);
  expect(f.samples.slice(-2)).toEqual([
    { name: 'attention_opened', value: 1 },
    { name: 'attention_handled', value: 1 }
  ]);
  expect(JSON.stringify(f.samples)).not.toContain('local-');
});

it('never interrupts work when storage, malformed state or emission is unavailable', () => {
  const f = setup();
  f.values.set('keeco.product-interventions.v1', 'broken');
  expect(() => f.create().begin('approval', 'key')).not.toThrow();
  const subject = createProductMeasurements({
    ...f.options,
    local: () => {
      throw new Error('denied');
    },
    tab: () => {
      throw new Error('denied');
    }
  });
  expect(() => {
    subject.beginVisit();
    subject.firstMessageAccepted();
    subject.begin('question', 'key');
    subject.handled('question', 'key');
  }).not.toThrow();
  const throwing = createProductMeasurements({
    ...f.options,
    emit: () => {
      throw new Error('offline');
    }
  });
  expect(() => {
    throwing.beginVisit();
    throwing.firstMessageAccepted();
  }).not.toThrow();
});

it('measures each observed task once across reloads and counts distinct interventions including zero', () => {
  const f = setup();
  f.create().task('historical', 'succeeded');
  f.create().task('run-one', 'active');
  f.create().eligibleTask('run-one');
  f.create().begin('approval', 'approval-one', 'run-one');
  f.create().begin('approval', 'approval-one', 'run-one');
  f.create().begin('question', 'question-one');
  f.create().begin('question', 'question-one', 'run-one');
  f.create().begin('attention', 'home-one', 'run-one');
  f.create().task('run-one', 'succeeded');
  f.create().task('run-one', 'active');
  f.create().task('run-one', 'succeeded');
  f.create().task('run-two', 'active');
  f.create().eligibleTask('run-two');
  f.create().task('run-two', 'failed');
  expect(f.samples.filter((row) => row.name.startsWith('task_'))).toEqual([
    { name: 'task_succeeded', value: 1 },
    { name: 'task_interventions', value: 2 },
    { name: 'task_failed', value: 1 },
    { name: 'task_interventions', value: 0 }
  ]);
  expect(JSON.stringify(f.samples)).not.toMatch(/run-one|run-two|question-one/);
});

it('counts confirmed problem feedback once for an observed final successful task, including reloads', () => {
  const f = setup();
  const s = f.create();
  s.task('question-parent', 'active');
  s.eligibleTask('question-parent');
  s.continueTask('question-parent', 'final');
  s.taskProblemReported('final');
  s.task('final', 'succeeded');
  s.taskProblemReported('question-parent');
  expect(f.samples.some((row) => row.name === 'task_succeeded_reported_problem')).toBe(false);
  s.taskProblemReported('final');
  f.create().taskProblemReported('final');
  s.taskProblemReported('historical');
  for (const outcome of ['failed', 'canceled'] as const) {
    s.task(outcome, 'active');
    s.eligibleTask(outcome);
    s.task(outcome, outcome);
    s.taskProblemReported(outcome);
  }
  s.excludeTask('background');
  s.taskProblemReported('background');
  expect(f.samples.filter((row) => row.name === 'task_succeeded_reported_problem')).toEqual([
    { name: 'task_succeeded_reported_problem', value: 1 }
  ]);
  expect(JSON.stringify(f.samples)).not.toContain('final');
});

it('requires both an acknowledged user stop and a canceled run to count abandonment in either order', () => {
  const f = setup();
  const s = f.create();
  for (const key of ['stopped', 'raced', 'system-cancel', 'completed']) {
    s.task(key, 'active');
    s.eligibleTask(key);
  }
  s.taskCancelAccepted('stopped');
  expect(f.samples.some((row) => row.name === 'task_abandoned')).toBe(false);
  s.task('stopped', 'canceled');
  s.task('raced', 'canceled');
  s.taskCancelAccepted('raced');
  s.taskCancelAccepted('raced');
  s.task('system-cancel', 'canceled');
  s.taskCancelAccepted('completed');
  s.task('completed', 'succeeded');
  expect(f.samples.filter((row) => row.name === 'task_abandoned')).toHaveLength(2);
  expect(f.samples.filter((row) => row.name === 'task_canceled')).toHaveLength(3);
});

it('waits for authoritative input classification before emitting a terminal task sample', () => {
  const f = setup();
  const subject = f.create();
  subject.task('unknown-origin', 'active');
  subject.task('unknown-origin', 'succeeded');
  expect(f.samples).toEqual([]);
  subject.eligibleTask('unknown-origin');
  subject.task('unknown-origin', 'succeeded');
  expect(f.samples).toEqual([
    { name: 'task_succeeded', value: 1 },
    { name: 'task_interventions', value: 0 }
  ]);
});

it('bounds task retention and excludes expired or malformed observations', () => {
  const f = setup();
  for (let i = 0; i < 150; i++) f.create().task(`run-${i}`, 'active');
  expect(JSON.parse(f.values.get('keeco.product-tasks.v2')!)).toHaveLength(128);
  const before = f.samples.length;
  f.create().task('run-0', 'succeeded');
  expect(f.samples).toHaveLength(before);
  f.values.set(
    'keeco.product-tasks.v2',
    JSON.stringify([
      {
        key: 'expired',
        runs: ['expired'],
        currentRun: 'expired',
        at: -31 * 86400000,
        outcome: 'active',
        interventions: [],
        cancelRequested: false,
        abandoned: false
      },
      {
        key: 'invalid',
        runs: ['invalid'],
        currentRun: 'invalid',
        at: 1000,
        outcome: 'active',
        interventions: -1,
        cancelRequested: false,
        abandoned: false
      }
    ])
  );
  f.create().task('expired', 'succeeded');
  f.create().task('invalid', 'failed');
  expect(f.samples).toHaveLength(before);
});

it('keeps task counts distinct after the general observation window fills and marks overflow honestly', () => {
  const f = setup();
  const subject = f.create();
  subject.begin('approval', 'first', 'run');
  subject.eligibleTask('run');
  for (let i = 0; i < 512; i++) subject.begin('attention', `home-${i}`);
  subject.begin('approval', 'first', 'run');
  subject.task('run', 'succeeded');
  expect(f.samples.filter((row) => row.name === 'task_interventions')).toEqual([
    { name: 'task_interventions', value: 1 }
  ]);
  for (let i = 0; i < 513; i++) subject.begin('question', `many-${i}`, 'large');
  subject.eligibleTask('large');
  subject.task('large', 'succeeded');
  expect(f.samples.at(-1)).toEqual({ name: 'task_interventions_unavailable', value: 1 });
});

it('excludes an over-capacity continuation chain rather than reporting its final slice as a whole task', () => {
  const f = setup();
  const subject = f.create();
  subject.task('run-0', 'active');
  subject.eligibleTask('run-0');
  for (let index = 1; index <= 129; index++)
    subject.continueTask(`run-${index - 1}`, `run-${index}`);
  subject.task('run-129', 'active');
  subject.eligibleTask('run-129');
  subject.task('run-129', 'succeeded');
  expect(f.samples).toEqual([]);
});
