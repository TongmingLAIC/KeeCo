import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SessionCreationView, SessionOptimizationView } from '@keeco/contracts';
import { useSessionProgressNotices as useNotices } from './useSessionProgressNotices';
import { authoringProgress } from '@keeco/plugins/authoring/client/session/useSessionAuthoring';
function useSessionProgressNotices(input: typeof empty) {
  return useNotices({ scope: input.scope, sources: authoringProgress(input, 'zh-CN') });
}

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);
const empty = {
  scope: 'account:session-one',
  creations: [] as SessionCreationView[],
  creationsLoaded: true,
  optimizations: [] as SessionOptimizationView[],
  optimizationsLoaded: true
};
const creation = (state: string, version: number, id = 'task'): SessionCreationView => ({
  id,
  command: 'skill-creator',
  state,
  version,
  artifacts: []
});

it('suppresses ordinary progress after dismissal and reminds once for each confirmation and completion', () => {
  const { result, rerender } = renderHook(useSessionProgressNotices, { initialProps: empty });
  const update = (job: SessionCreationView) => rerender({ ...empty, creations: [job] });
  update(creation('drafting', 1));
  expect(result.current.notices).toHaveLength(1);
  act(() => result.current.dismiss());
  update(creation('testing', 2));
  update(creation('tested', 3));
  expect(result.current.notices).toHaveLength(0);
  const confirmation = { id: 'confirm-one', digest: 'digest-one', expiresAt: '', accepted: false };
  update({ ...creation('awaiting_confirmation', 4), confirmation });
  expect(result.current.notices).toHaveLength(1);
  act(() => result.current.dismiss());
  update({ ...creation('awaiting_confirmation', 5), confirmation });
  expect(result.current.notices).toHaveLength(0);
  update({
    ...creation('awaiting_confirmation', 6),
    confirmation: { ...confirmation, id: 'confirm-two' }
  });
  expect(result.current.notices).toHaveLength(1);
  act(() => result.current.dismiss());
  update(creation('publishing', 7));
  expect(result.current.notices).toHaveLength(0);
  update(creation('published', 8));
  expect(result.current.notices).toHaveLength(1);
  act(() => result.current.dismiss());
  update(creation('published', 9));
  expect(result.current.notices).toHaveLength(0);
});

it.each(['agent', 'skill'] as const)(
  'mutes %s optimization progress but reminds on review and settlement',
  (kind) => {
    const job: SessionOptimizationView = {
      id: 'task',
      kind,
      state: 'running',
      version: 1,
      origin: { requirement: '优化' },
      budget: { maxIterations: 2, maxModelCalls: 10, maxTokens: 1000, maxWallTimeMs: 10000 },
      usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
      candidates: [],
      cancelRequested: false
    };
    const { result, rerender } = renderHook(useSessionProgressNotices, { initialProps: empty });
    const update = (next: SessionOptimizationView) => rerender({ ...empty, optimizations: [next] });
    update(job);
    act(() => result.current.dismiss());
    update({ ...job, version: 2, usage: { ...job.usage, calls: 1 } });
    expect(result.current.notices).toHaveLength(0);
    const review = { id: 'review-one', digest: 'digest', expiresAt: '' };
    update({ ...job, state: 'reviewing', version: 3, review });
    expect(result.current.notices).toHaveLength(1);
    act(() => result.current.dismiss());
    update({ ...job, state: 'reviewing', version: 4, review });
    expect(result.current.notices).toHaveLength(0);
    update({ ...job, state: 'reviewing', version: 5, review: { ...review, id: 'review-two' } });
    expect(result.current.notices).toHaveLength(1);
    act(() => result.current.dismiss());
    update({ ...job, state: 'adopting', version: 6 });
    expect(result.current.notices).toHaveLength(0);
    update({ ...job, state: 'adopted', version: 7 });
    expect(result.current.notices).toHaveLength(1);
    act(() => result.current.dismiss());
    update({ ...job, state: 'adopted', version: 8 });
    expect(result.current.notices).toHaveLength(0);
  }
);

it('scopes dismissal to each task and session, and preserves it across remount without replaying history', () => {
  const first = renderHook(useSessionProgressNotices, { initialProps: empty });
  first.rerender({ ...empty, creations: [creation('drafting', 1)] });
  act(() => first.result.current.dismiss());
  first.rerender({
    ...empty,
    creations: [creation('testing', 2), creation('drafting', 1, 'other')]
  });
  expect(first.result.current.notices.map((notice) => notice.key)).toEqual(['creation:other']);
  first.unmount();
  const second = renderHook(useSessionProgressNotices, {
    initialProps: { ...empty, creations: [creation('published', 3)] }
  });
  expect(second.result.current.notices).toHaveLength(0);
  second.rerender({ ...empty, creations: [creation('published', 4)] });
  expect(second.result.current.notices).toHaveLength(0);
  second.rerender({ ...empty, creations: [creation('drafting', 5)] });
  expect(second.result.current.notices).toHaveLength(0);
  second.rerender({ ...empty, creations: [creation('published', 6)] });
  expect(second.result.current.notices).toHaveLength(1);
  second.rerender({ ...empty, scope: 'account:session-two' });
  second.rerender({ ...empty, scope: 'account:session-two', creations: [creation('drafting', 1)] });
  expect(second.result.current.notices).toHaveLength(1);
});
