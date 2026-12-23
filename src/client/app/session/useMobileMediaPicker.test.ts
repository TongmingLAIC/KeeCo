import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { describeMobileDevice } from '../../shared/api/mobileDevice';
import { useMobileMediaPicker } from './useMobileMediaPicker';

vi.mock('@keeco/shared/host/hostCapabilities', () => ({ hostCapability: () => true }));
const pick = vi.hoisted(() => vi.fn());
const copy = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/mobileDevice', () => ({
  describeMobileDevice: vi.fn(async () => ({
    shared: false,
    actions: [
      'media.pick',
      'file.pick',
      'camera.capture',
      'screen.record',
      'audio.record',
      'document.scan'
    ]
  })),
  performMobileDeviceAction: pick,
  importMobileFileCopy: copy
}));

afterEach(() => {
  cleanup();
  pick.mockReset();
  copy.mockReset();
  vi.mocked(describeMobileDevice).mockReset();
  vi.restoreAllMocks();
});

it('offers a new copy picker only after a failed original grant and an explicit choice', async () => {
  const imported = vi.fn();
  pick.mockRejectedValueOnce(new Error('无法持续读取原件', { cause: 'file_original_unavailable' }));
  copy.mockResolvedValueOnce({ status: 'completed', attachmentId: 'copied' });
  const { result } = renderHook(() => useMobileMediaPicker(imported, false, 'draft-a'));
  await waitFor(() => expect(result.current.selectFile).toBeTruthy());
  expect(result.current.importCopy).toBeUndefined();
  act(() => result.current.selectFile?.());
  await waitFor(() => expect(result.current.importCopy).toBeTruthy());
  expect(result.current.retry).toBeTruthy();
  expect(copy).not.toHaveBeenCalled();
  expect(imported).not.toHaveBeenCalled();
  act(() => result.current.importCopy?.());
  await waitFor(() => expect(imported).toHaveBeenCalledWith('copied'));
  expect(copy).toHaveBeenCalledOnce();
  expect(result.current.importCopy).toBeUndefined();
});

it('blocks a pending copy choice when only the photo picker is still granted', async () => {
  pick.mockRejectedValueOnce(new Error('无法持续读取原件', { cause: 'file_original_unavailable' }));
  const { result } = renderHook(() => useMobileMediaPicker(vi.fn(), false, 'draft-a'));
  await waitFor(() => expect(result.current.selectFile).toBeTruthy());
  act(() => result.current.selectFile?.());
  await waitFor(() => expect(result.current.importCopy).toBeTruthy());
  const revoked = result.current.importCopy!;
  vi.mocked(describeMobileDevice).mockResolvedValueOnce({ actions: ['media.pick'], shared: false });
  act(() => {
    window.dispatchEvent(new Event('keeco-ui-plugins-changed'));
  });
  await waitFor(() => expect(result.current.importCopy).toBeUndefined());
  act(revoked);
  expect(copy).not.toHaveBeenCalled();
  expect(pick).toHaveBeenCalledOnce();
});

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
  expect(result.current.importCopy).toBeUndefined();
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

it.each([
  ['photo', 'camera.capture', { kind: 'photo' }],
  ['video', 'camera.capture', { kind: 'video' }],
  ['audio', 'audio.record', { seconds: 60 }],
  ['screen', 'screen.record', { seconds: 15 }],
  ['scan', 'document.scan', { format: 'pdf' }]
] as const)(
  'imports %s from the native plugin once and preserves the request on retry',
  async (key, action, input) => {
    const imported = vi.fn();
    pick
      .mockRejectedValueOnce(new Error('无法录制'))
      .mockResolvedValueOnce({ status: 'completed', attachmentId: 'chosen' });
    const { result } = renderHook(() => useMobileMediaPicker(imported, false, 'draft-a'));
    await waitFor(() => expect(result.current.nativeCapture?.[key]).toBeTruthy());
    act(() => {
      result.current.nativeCapture?.[key]?.();
      result.current.nativeCapture?.[key]?.();
    });
    await waitFor(() => expect(result.current.error).toBe('无法录制'));
    expect(imported).not.toHaveBeenCalled();
    act(() => result.current.retry?.());
    await waitFor(() => expect(imported).toHaveBeenCalledExactlyOnceWith('chosen'));
    expect(pick.mock.calls.map(([op, args]) => [op, args])).toEqual([
      [action, input],
      [action, input]
    ]);
  }
);
it('never adds an attachment after the person cancels capture', async () => {
  const imported = vi.fn();
  pick.mockResolvedValueOnce({ status: 'cancelled' });
  const { result } = renderHook(() => useMobileMediaPicker(imported, false, 'draft-a'));
  await waitFor(() => expect(result.current.nativeCapture?.photo).toBeTruthy());
  act(() => result.current.nativeCapture?.photo?.());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(pick).toHaveBeenCalledOnce();
  expect(imported).not.toHaveBeenCalled();
});

it('removes revoked sources while the composer stays open', async () => {
  const { result } = renderHook(() => useMobileMediaPicker(vi.fn(), false, 'draft-a'));
  await waitFor(() => expect(result.current.nativeCapture?.photo).toBeTruthy());
  const revoked = result.current.nativeCapture!.photo!;
  vi.mocked(describeMobileDevice).mockResolvedValueOnce({ actions: ['file.pick'], shared: false });
  act(() => {
    window.dispatchEvent(new Event('keeco-ui-plugins-changed'));
  });
  await waitFor(() => expect(result.current.nativeCapture?.photo).toBeUndefined());
  expect(result.current.selectPhotos).toBeUndefined();
  expect(result.current.selectFile).toBeTruthy();
  act(revoked);
  expect(pick).not.toHaveBeenCalled();
});

it.each(['file.pick', 'media.pick'])(
  'imports the complete %s selection in order before replacing',
  async (action) => {
    const events: string[] = [];
    pick.mockResolvedValue({ status: 'completed', attachmentIds: ['a', 'b', 'a', 'c'] });
    const { result } = renderHook(() =>
      useMobileMediaPicker(
        async (id) => {
          events.push(id);
        },
        false,
        'a'
      )
    );
    await waitFor(() => expect(result.current.selectFile).toBeTruthy());
    act(() => {
      if (action === 'file.pick') result.current.selectFile?.(() => events.push('replaced'));
      else result.current.selectPhotos?.();
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(pick).toHaveBeenCalledExactlyOnceWith(action, {}, expect.any(AbortSignal));
    expect(events).toEqual(action === 'file.pick' ? ['a', 'b', 'c', 'replaced'] : ['a', 'b', 'c']);
  }
);

const share = { actions: ['share.receive' as const, 'file.pick' as const], shared: true };

it.each([false, true])(
  'persists a consumed caption once across a partial import retry (remote: %s)',
  async (remote) => {
    vi.mocked(describeMobileDevice)
      .mockResolvedValueOnce(share)
      .mockResolvedValue({ ...share, shared: false });
    pick.mockResolvedValue({
      status: 'completed',
      attachmentIds: ['first', 'second', 'third'],
      data: { text: '附言' }
    });
    const add = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('离线'));
    const receive = vi.fn();
    const { result, rerender } = renderHook(
      (scope: string) => useMobileMediaPicker(add, false, scope, receive, { remote }),
      { initialProps: 'a' }
    );
    if (remote) {
      await waitFor(() => expect(result.current.incomingShare).toBeTruthy());
      expect(receive).not.toHaveBeenCalled();
      act(() => result.current.incomingShare?.receive());
    }
    await waitFor(() => expect(result.current.error).toBe('离线'));
    expect(result.current.unfinished).toBe(true);
    expect(receive).toHaveBeenCalledTimes(remote ? 0 : 1);
    rerender('b');
    expect(result.current.retry).toBeUndefined();
    rerender('a');
    act(() => result.current.retry?.());
    await waitFor(() => expect(result.current.unfinished).toBe(false));
    expect(receive).toHaveBeenCalledExactlyOnceWith('附言');
    expect(add.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'second', 'third']);
    expect(pick).toHaveBeenCalledExactlyOnceWith('share.receive', {}, expect.any(AbortSignal));
    expect(result.current.unfinished).toBe(false);
  }
);

it.each([false, true])(
  'requires a fresh pending share after an explicit foreground refusal (waiting: %s)',
  async (waiting) => {
    vi.mocked(describeMobileDevice)
      .mockResolvedValueOnce(share)
      .mockResolvedValueOnce({ ...share, shared: waiting })
      .mockResolvedValue({ ...share, shared: false });
    pick
      .mockRejectedValueOnce(new Error('请返回 KeeCo 后重试。', { cause: 'foreground_required' }))
      .mockResolvedValueOnce({ status: 'completed', data: { text: '附言' } });
    const receive = vi.fn();
    const { result } = renderHook(() => useMobileMediaPicker(vi.fn(), false, 'a', receive));
    await waitFor(() => expect(result.current.error).toContain('请返回'));
    expect(Boolean(result.current.retry)).toBe(waiting);
    await act(async () => result.current.retry?.());
    expect(pick).toHaveBeenCalledTimes(waiting ? 2 : 1);
    expect(receive).toHaveBeenCalledTimes(waiting ? 1 : 0);
  }
);

it('never replays a consumed share when native import fails', async () => {
  vi.mocked(describeMobileDevice).mockResolvedValue(share);
  pick.mockRejectedValue(new Error('请重新分享'));
  const { result } = renderHook(() => useMobileMediaPicker(vi.fn(), false, 'a', vi.fn()));
  await waitFor(() => expect(result.current.error).toBe('请重新分享'));
  expect(result.current.retry).toBeUndefined();
  expect(pick).toHaveBeenCalledOnce();
});

it('rechecks the foreground share when an editable composer returns and when a picker closes', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  vi.mocked(describeMobileDevice).mockResolvedValue(share);
  const text = vi.fn();
  const add = vi.fn();
  const { result, rerender } = renderHook(
    (disabled: boolean) => useMobileMediaPicker(add, disabled, 'a', text),
    { initialProps: true }
  );
  expect(describeMobileDevice).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(pick).not.toHaveBeenCalled();
  pick.mockResolvedValueOnce({ status: 'completed', data: { text: 'first' } });
  rerender(false);
  await waitFor(() => expect(text).toHaveBeenCalledExactlyOnceWith('first'));
  expect(pick).toHaveBeenCalledOnce();
  let finishFile!: (value: unknown) => void;
  const file = new Promise((resolve) => {
    finishFile = resolve;
  });
  pick
    .mockReturnValueOnce(file)
    .mockResolvedValueOnce({ status: 'completed', attachmentIds: ['b'], data: { text: 'second' } });
  act(() => result.current.selectFile?.());
  act(() => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('keeco:share-available'));
    window.dispatchEvent(new Event('keeco:share-available'));
  });
  expect(pick).toHaveBeenCalledTimes(2);
  await act(async () => finishFile({ status: 'completed', attachmentId: 'a' }));
  expect(add.mock.calls).toEqual([['a'], ['b']]);
  expect(text.mock.calls).toEqual([['first'], ['second']]);
  expect(pick).toHaveBeenCalledTimes(3);
});

it('does not move a late native response to another account', async () => {
  vi.mocked(describeMobileDevice)
    .mockResolvedValueOnce(share)
    .mockResolvedValue({ ...share, shared: false });
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  pick.mockReturnValue(pending);
  const add = vi.fn();
  const text = vi.fn();
  const { rerender } = renderHook(
    (owner: string) => useMobileMediaPicker(add, false, 'new', text, { owner }),
    { initialProps: 'first' }
  );
  await waitFor(() => expect(pick).toHaveBeenCalledOnce());
  rerender('second');
  await act(async () =>
    finish({ status: 'completed', attachmentIds: ['id'], data: { text: 'private' } })
  );
  expect(add).not.toHaveBeenCalled();
  expect(text).not.toHaveBeenCalled();
});

it('checks a hot share once and lets only the visible composer consume it', async () => {
  vi.mocked(describeMobileDevice).mockResolvedValue({ ...share, shared: false });
  const add = vi.fn();
  const text = vi.fn();
  const hidden = renderHook(() =>
    useMobileMediaPicker(add, false, 'hidden', text, { active: () => false })
  );
  renderHook(() => useMobileMediaPicker(add, false, 'visible', text));
  await act(async () => {});
  vi.mocked(describeMobileDevice).mockResolvedValue(share);
  pick.mockResolvedValue({ status: 'completed', attachmentId: 'id' });
  await act(async () => window.dispatchEvent(new Event('keeco:share-available')));
  expect(pick).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledExactlyOnceWith('id');
  expect(text).not.toHaveBeenCalled();
  expect(hidden.result.current.busy).toBe(false);
});

it('exports only the current local draft once, keeps the files and never offers an automatic retry', async () => {
  const files = [1, 2].map((n) => ({
    fileId: '019a15af-3605-7400-91ec-ffc8191cc66' + n,
    name: 'demo.txt',
    sizeBytes: 20,
    mimeType: 'text/plain'
  }));
  const add = vi.fn();
  const describe = vi.mocked(describeMobileDevice);
  describe.mockResolvedValue({ actions: ['files.export'], shared: false });
  const { result, rerender } = renderHook(
    ({ remote, shareFiles, owner }) =>
      useMobileMediaPicker(add, false, 'draft', undefined, { owner, remote, shareFiles }),
    { initialProps: { remote: false, shareFiles: files, owner: 'owner' } }
  );
  await waitFor(() => expect(result.current.exportAttachments).toBeTypeOf('function'));
  expect(result.current.shareAttachments).toBeUndefined();
  pick.mockResolvedValue({ status: 'completed', data: { total: 2, exported: 2 } });
  await act(async () => {
    result.current.exportAttachments?.();
    result.current.exportAttachments?.();
  });
  expect(pick).toHaveBeenCalledExactlyOnceWith(
    'files.export',
    { attachmentId: files[0]!.fileId, additionalAttachmentIds: [files[1]!.fileId] },
    expect.any(AbortSignal)
  );
  expect(result.current.exportNotice).toMatchObject({
    tone: 'success',
    message: '已导出 2 个附件'
  });
  pick.mockResolvedValueOnce({ status: 'completed', data: { total: 3, exported: 3 } });
  await act(async () => result.current.exportAttachments?.());
  expect(result.current.exportNotice?.tone).toBe('warning');
  pick.mockResolvedValueOnce({ status: 'completed', data: { total: 2, exported: 1 } });
  await act(async () => result.current.exportAttachments?.());
  expect(result.current.exportNotice?.tone).toBe('warning');
  pick.mockRejectedValueOnce(new Error('请先核对目标文件夹', { cause: 'file_export_incomplete' }));
  await act(async () => result.current.exportAttachments?.());
  expect(result.current.exportNotice).toMatchObject({
    tone: 'warning',
    message: '请先核对目标文件夹'
  });
  expect(result.current.retry).toBeUndefined();
  pick.mockResolvedValueOnce({ status: 'cancelled' });
  await act(async () => result.current.exportAttachments?.());
  expect(result.current.exportNotice?.message).toBe('已取消导出');
  expect(add).not.toHaveBeenCalled();
  act(() => result.current.dismissExport());
  expect(result.current.exportNotice).toBeUndefined();
  const stale = result.current.exportAttachments!;
  for (const shareFiles of [
    files.map((f) => ({ ...f, sizeBytes: 0 })),
    files.map((f) => ({ ...f, sizeBytes: 9 * 1024 * 1024 })),
    [files[0]!, files[0]!]
  ]) {
    rerender({ remote: false, shareFiles, owner: 'owner' });
    act(() => result.current.exportAttachments?.());
    expect(result.current.exportNotice?.tone).toBe('warning');
  }
  for (const shareFiles of [files.slice(0, 1), Array(9).fill(files[0])]) {
    rerender({ remote: false, shareFiles, owner: 'owner' });
    expect(result.current.exportAttachments).toBeUndefined();
  }
  rerender({ remote: true, shareFiles: files, owner: 'owner' });
  expect(result.current.exportAttachments).toBeUndefined();
  expect(result.current.exportNotice).toBeUndefined();
  act(stale);
  expect(pick).toHaveBeenCalledTimes(5);
  await act(async () => {});
});

it('requires both the sharing plugin and explicit multi-share capability for local draft files', async () => {
  const files = [1, 2].map((n) => ({
    fileId: '019a15af-3605-7400-91ec-ffc8191cc66' + n,
    name: n + '.txt',
    sizeBytes: 20,
    mimeType: 'text/plain'
  }));
  const complete = { actions: ['file.share' as const], multiShare: true, shared: false };
  const onShareError = vi.fn();
  const add = vi.fn();
  const describe = vi.mocked(describeMobileDevice);
  describe.mockResolvedValue({ ...complete, multiShare: false });
  pick.mockResolvedValue({ status: 'opened' });
  const { result, rerender } = renderHook(
    ({ remote, shareFiles }) =>
      useMobileMediaPicker(add, false, 'a', undefined, { remote, shareFiles, onShareError }),
    { initialProps: { remote: false, shareFiles: files } }
  );
  await act(async () => {});
  expect(result.current.shareAttachments).toBeUndefined();
  describe.mockResolvedValue({ ...complete, actions: [] });
  await act(async () => window.dispatchEvent(new Event('keeco-ui-plugins-changed')));
  expect(result.current.shareAttachments).toBeUndefined();
  describe.mockResolvedValue(complete);
  await act(async () => window.dispatchEvent(new Event('keeco-ui-plugins-changed')));
  expect(pick).not.toHaveBeenCalled();
  await act(async () => result.current.shareAttachments?.());
  expect(pick).toHaveBeenCalledExactlyOnceWith(
    'file.share',
    { attachmentId: files[0]!.fileId, additionalAttachmentIds: [files[1]!.fileId] },
    expect.any(AbortSignal)
  );
  expect(add).not.toHaveBeenCalled();
  const revoked = result.current.shareAttachments!;
  describe.mockResolvedValue({ ...complete, multiShare: false });
  await act(async () => window.dispatchEvent(new Event('keeco-ui-plugins-changed')));
  expect(result.current.shareAttachments).toBeUndefined();
  act(revoked);
  expect(pick).toHaveBeenCalledOnce();
  describe.mockResolvedValue(complete);
  await act(async () => window.dispatchEvent(new Event('keeco-ui-plugins-changed')));
  rerender({ remote: true, shareFiles: files });
  expect(result.current.shareAttachments).toBeUndefined();
  rerender({ remote: false, shareFiles: files.slice(0, 1) });
  expect(result.current.shareAttachments).toBeUndefined();
  rerender({
    remote: false,
    shareFiles: files.map((file) => ({ ...file, sizeBytes: 9 * 1024 * 1024 }))
  });
  act(() => result.current.shareAttachments?.());
  expect(onShareError).toHaveBeenLastCalledWith(expect.stringContaining('16 MiB'));
  expect(pick).toHaveBeenCalledOnce();
});

it('does not import a foreign platform picker even if advertised by the bridge', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  const { result } = renderHook(() => useMobileMediaPicker(vi.fn(), false, 'draft'));
  await waitFor(() => expect(result.current.nativeCapture?.photo).toBeTruthy());
  expect(result.current.nativeCapture?.scan).toBeUndefined();
  expect(pick).not.toHaveBeenCalled();
});
