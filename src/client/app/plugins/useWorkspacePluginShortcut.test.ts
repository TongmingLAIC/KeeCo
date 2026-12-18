import { act, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { useWorkspacePluginShortcut } from './useWorkspacePluginShortcut';

const user = vi.hoisted(() => ({ accountId: 'one' }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user }) }));
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  user.accountId = 'one';
});

it('keeps the workspace shortcut scoped to the current account and package', () => {
  const { result, rerender } = renderHook(useWorkspacePluginShortcut, {
    initialProps: 'boards',
    wrapper: App
  });
  expect(result.current?.checked).toBe(false);
  act(() => result.current!.onChange(true));
  expect(result.current?.checked).toBe(true);
  rerender('meetings');
  expect(result.current?.checked).toBe(false);
  user.accountId = 'two';
  rerender('boards');
  expect(result.current?.checked).toBe(false);
  user.accountId = 'one';
  rerender('boards');
  expect(result.current?.checked).toBe(true);
  user.accountId = '';
  rerender('boards');
  expect(result.current).toBeNull();
});

it('keeps the saved value and shows a retry message if storage refuses the write', async () => {
  const { result } = renderHook(() => useWorkspacePluginShortcut('boards'), { wrapper: App });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  act(() => result.current!.onChange(true));
  expect(await screen.findByText('设置未保存，请检查本机存储后重试。')).toBeTruthy();
  expect(result.current?.checked).toBe(false);
  act(() => result.current!.onChange(true));
  expect(result.current?.checked).toBe(true);
});
