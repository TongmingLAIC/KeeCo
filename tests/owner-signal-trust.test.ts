import { automationSignals, ownerReviewAutomation } from '@keeco/execution-plane';
import { expect, it } from 'vitest';

it('never rates a record above the trust its source declares', () => {
  const signals = automationSignals(
    async () => [],
    'sqlite',
    async () => null,
    { 'inbox.mail@1': { trust: 'external', read: async () => [] } }
  );
  const goals = 'sessions.goal-state@1';
  expect(signals.trust(goals, [{ id: 'a' }])).toBe('owner');
  expect(signals.trust(goals, [{ id: 'a' }, { id: 'b', trust: 'member' }])).toBe('member');
  expect(signals.trust('sessions.waiting@1', [{ id: 'a', trust: 'owner' }])).toBe('member');
  expect(signals.trust('inbox.mail@1', [{ id: 'a', trust: 'owner' }])).toBe('external');
  expect(signals.trust('unknown@1', [])).toBe('external');
  expect(() =>
    automationSignals(
      async () => [],
      'sqlite',
      async () => null,
      { 'sessions.goal-state@1': { trust: 'owner', read: async () => [] } }
    )
  ).toThrow('Duplicate owner signal sessions.goal-state@1');
});

it('grants an owner-review run tools only over content the owner wrote', () => {
  const signals = automationSignals(
    async () => [],
    'sqlite',
    async () => null,
    { 'inbox.mail@1': { trust: 'external', read: async () => [] } }
  );
  const review = ownerReviewAutomation(async () => [], signals, ['items.read', 'items.reschedule']);
  const work = (reviewTools: string[]) => ({ input: { reviewTools } }) as never;
  const context = (source: string, records: object[]) => JSON.stringify([{ source, records }]);
  const asked = ['items.read', 'items.reschedule', 'os.reminders.create'];
  expect(review.reviewTools(work(asked), context('sessions.goal-state@1', [{ id: 'a' }]))).toEqual([
    'items.read',
    'items.reschedule'
  ]);
  expect(
    review.reviewTools(
      work(asked),
      context('sessions.goal-state@1', [{ id: 'a', trust: 'external' }])
    )
  ).toEqual([]);
  expect(review.reviewTools(work(asked), context('sessions.waiting@1', [{ id: 'a' }]))).toEqual([]);
  expect(review.reviewTools(work(asked), context('inbox.mail@1', [{ id: 'a' }]))).toEqual([]);
  expect(review.reviewTools(work(asked), context('unknown@1', []))).toEqual([]);
});
