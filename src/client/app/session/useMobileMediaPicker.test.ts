import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useMobileMediaPicker } from './useMobileMediaPicker';

const pick = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: async () => ['media.pick', 'file.pick'],
  performMobileDeviceAction: pick
}));

afterEach(cleanup);

it('retries the failed native picker only in its own draft and commits a replacement after import', async () => {
  const imported = vi.fn();
  const replace = vi.fn();
  pick
    .mockRejectedValueOnce(new Error('无法读取文件，请选择不超过 16 MB 的文件。'))
    .mockResolvedValueOnce({ status: 'completed', attachmentId: 'chosen' });
  const { result, rerender } = renderHook(
    (scope: string) => useMobileMediaPicker(imported, false, scope),
    { initialProps: 'draft-a' }
  );
  await waitFor(() => expect(result.current.selectFile).toBeTruthy());
  act(() => result.current.selectFile?.(replace));
  await waitFor(() => expect(result.current.error).toContain('16 MB'));
  expect(replace).not.toHaveBeenCalled();
  rerender('draft-b');
  expect(result.current.error).toBe('');
  expect(result.current.retry).toBeUndefined();
  rerender('draft-a');
  act(() => result.current.retry?.());
  await waitFor(() => expect(replace).toHaveBeenCalledOnce());
  expect(imported).toHaveBeenCalledWith('chosen');
  expect(pick.mock.calls.map(([action]) => action)).toEqual(['file.pick', 'file.pick']);
  expect(result.current.error).toBe('');
});
