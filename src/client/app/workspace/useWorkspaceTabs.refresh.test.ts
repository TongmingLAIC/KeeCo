import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const refresh = vi.hoisted(() => ({ epoch: 0 }));
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return {
    ...react,
    // Fast Refresh retains state but invalidates memo caches, even for unchanged deps.
    useMemo: <T>(factory: () => T, deps?: readonly unknown[]) =>
      react.useMemo(factory, [...(deps ?? []), refresh.epoch])
  };
});
import { useWorkspaceTabs } from './useWorkspaceTabs';

it('keeps the workspace interactive after memo invalidation without reviving old async actions', () => {
  const { result, rerender } = renderHook(() => useWorkspaceTabs('refresh'));
  act(() => {
    result.current.open({ key: 'changes', kind: 'changes', title: '产物与变更' }, { full: true });
    result.current.openTool('goals');
    result.current.setRatio(0.65);
  });
  const before = result.current;
  refresh.epoch += 1;
  rerender();
  expect(result.current.tabs).toEqual(before.tabs);
  expect(result.current.active).toBe(before.active);
  expect(result.current.full).toBe(true);
  expect(result.current.ratio).toBe(0.65);
  expect(result.current.scopeToken).not.toBe(before.scopeToken);
  expect(before.isCurrent()).toBe(false);
  expect(result.current.isCurrent()).toBe(true);
  act(() => before.closeMany(before.tabs.map((tab) => tab.key)));
  expect(result.current.tabs).toEqual(before.tabs);
  act(() => result.current.select('changes'));
  expect(result.current.active).toBe('changes');
  act(() => result.current.hide());
  expect(result.current.active).toBeNull();
  act(() => result.current.select(result.current.resumeKey!));
  expect(result.current.active).toBe('changes');
});
