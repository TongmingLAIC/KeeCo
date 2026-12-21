import { automationSignals, ownerReviewAutomation } from '@keeco/execution-plane';
import { expect, it } from 'vitest';

it('never rates a record above the trust its source declares', () => {
  const signals = automationSignals(
    async () => [],
    'sqlite',
    async () => null,
    { 'inbox.mail@1': { trust: 'external', read: async () => [] } }
  );
  expect(signals.trust('todos.due@1', [{ id: 'a' }])).toBe('owner');
  expect(signals.trust('todos.feishu-changes@1', [{ trust: 'owner' }])).toBe('external');
  expect(signals.trust('todos.due@1', [{ id: 'a' }, { id: 'b', trust: 'member' }])).toBe('member');
  expect(signals.trust('sessions.waiting@1', [{ id: 'a', trust: 'owner' }])).toBe('member');
  expect(signals.trust('inbox.mail@1', [{ id: 'a', trust: 'owner' }])).toBe('external');
  expect(signals.trust('unknown@1', [])).toBe('external');
  expect(() =>
    automationSignals(
      async () => [],
      'sqlite',
      async () => null,
      { 'todos.due@1': { trust: 'owner', read: async () => [] } }
    )
  ).toThrow('Duplicate owner signal todos.due@1');
});

it('grants an owner-review run tools only over content the owner wrote', () => {
  const signals = automationSignals(
    async () => [],
    'sqlite',
    async () => null
  );
  const review = ownerReviewAutomation(async () => [], signals, ['items.read', 'items.reschedule']);
  const work = (reviewTools: string[]) => ({ input: { reviewTools } }) as never;
  const context = (source: string, records: object[]) => JSON.stringify([{ source, records }]);
  const asked = ['items.read', 'items.reschedule', 'personal.todos'];
  expect(review.reviewTools(work(asked), context('todos.due@1', [{ id: 'a' }]))).toEqual([
    'items.read',
    'items.reschedule'
  ]);
  expect(
    review.reviewTools(work(asked), context('todos.due@1', [{ id: 'a', trust: 'external' }]))
  ).toEqual([]);
  expect(review.reviewTools(work(asked), context('sessions.waiting@1', [{ id: 'a' }]))).toEqual([]);
  expect(review.reviewTools(work(asked), context('todos.feishu-changes@1', [{ id: 'a' }]))).toEqual(
    []
  );
  expect(review.reviewTools(work(asked), context('unknown@1', []))).toEqual([]);
});
