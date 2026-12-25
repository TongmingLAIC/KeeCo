import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSessionAttachments } from './useSessionAttachments';
import {
  clearAllSessionDrafts,
  loadSessionAttachmentRefs,
  saveSessionAttachmentRefs
} from './sessionDraft';
const api = vi.hoisted(() => ({ get: vi.fn(), upload: vi.fn(), discard: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({
  getAgentAttachment: api.get,
  discardUnsentOriginal: api.discard,
  uploadAgentAttachment: api.upload
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});
const view = {
  id: 'server-file',
  name: '保留.txt',
  mediaType: 'text/plain',
  sizeBytes: 12,
  status: 'ready'
};
it('keeps a system-selected attachment in its originating draft without uploading it again', async () => {
  api.get.mockResolvedValue(view);
  const { result, rerender } = renderHook(
    ({ scope }: { scope: `project:${string}` }) =>
      useSessionAttachments({ userId: 'owner', scope, scopeKey: scope }),
    { initialProps: { scope: 'project:a' as `project:${string}` } }
  );
  await waitFor(() => expect(result.current.restoreSettled).toBe(true));
  const importIntoOriginal = result.current.importAttachment;
  rerender({ scope: 'project:b' });
  await act(async () => {
    await importIntoOriginal(view.id);
  });
  expect(loadSessionAttachmentRefs('owner', 'project:a')[0]?.fileId).toBe(view.id);
  expect(loadSessionAttachmentRefs('owner', 'project:b')).toEqual([]);
  expect(result.current.attachments).toEqual([]);
  expect(api.upload).not.toHaveBeenCalled();
});
it('does not resurrect a cleared draft when a system picker returns after sign-out', async () => {
  api.get.mockResolvedValue(view);
  const { result } = renderHook(() =>
    useSessionAttachments({ userId: 'owner', scope: 'new', scopeKey: 'a' })
  );
  const importIntoOriginal = result.current.importAttachment;
  clearAllSessionDrafts('owner');
  await act(async () => {
    await importIntoOriginal(view.id);
  });
  expect(loadSessionAttachmentRefs('owner', 'new')).toEqual([]);
  expect(api.get).not.toHaveBeenCalled();
});
it('does not autosave an empty guest list over account attachments while authentication restores', async () => {
  const refs = [{ fileId: 'server-file', name: '保留.txt', mimeType: 'text/plain', sizeBytes: 12 }];
  saveSessionAttachmentRefs('owner', 'new', refs);
  api.get.mockResolvedValue(view);
  const { result, rerender } = renderHook(
    ({ userId }: { userId: string | undefined }) => {
      const attachments = useSessionAttachments({
        userId,
        scope: 'new',
        scopeKey: userId ?? 'guest',
        restoreRefs: () => loadSessionAttachmentRefs(userId, 'new')
      });
      useEffect(() => {
        if (attachments.restoreSettled)
          saveSessionAttachmentRefs(userId, 'new', attachments.uploadedRefs);
      }, [userId, attachments.restoreSettled, attachments.uploadedRefs]);
      return attachments;
    },
    { initialProps: { userId: undefined as string | undefined } }
  );
  await waitFor(() => expect(result.current.restoreSettled).toBe(true));
  rerender({ userId: 'owner' });
  await waitFor(() => expect(result.current.attachments[0]?.state).toBe('ready'));
  expect(loadSessionAttachmentRefs('owner', 'new')).toEqual(refs);
});
it('does not restore a signed-out owner’s draft from a late upload', async () => {
  let complete!: (value: unknown) => void;
  api.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const { result, unmount } = renderHook(() =>
    useSessionAttachments({ userId: 'owner', scope: 'project:a', scopeKey: 'a' })
  );
  let uploading!: Promise<void>;
  act(() => {
    uploading = result.current.handleFiles([new File(['draft'], '保留.txt')]);
  });
  unmount();
  clearAllSessionDrafts('owner');
  await act(async () => {
    complete(view);
    await uploading;
  });
  expect(loadSessionAttachmentRefs('owner', 'project:a')).toEqual([]);
});
it('keeps late upload receipts in the originating project after unmount', async () => {
  let complete!: (value: unknown) => void;
  api.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const { result, unmount } = renderHook(() =>
    useSessionAttachments({ userId: 'owner', scope: 'project:a', scopeKey: 'a' })
  );
  let uploading!: Promise<void>;
  act(() => {
    uploading = result.current.handleFiles([new File(['draft'], '保留.txt')]);
  });
  unmount();
  await act(async () => {
    complete(view);
    await uploading;
  });
  expect(loadSessionAttachmentRefs('owner', 'project:a')[0]?.fileId).toBe('server-file');
  expect(loadSessionAttachmentRefs('owner', 'project:b')).toEqual([]);
});
it('retains unavailable restored references for retry instead of deleting them on autosave', async () => {
  const refs = [{ fileId: 'server-file', name: '保留.txt', mimeType: 'text/plain', sizeBytes: 12 }];
  api.get.mockRejectedValue(new Error('offline'));
  saveSessionAttachmentRefs('owner', 'project:a', refs);
  const { result } = renderHook(() =>
    useSessionAttachments({
      userId: 'owner',
      scope: 'project:a',
      scopeKey: 'a',
      restoreRefs: () => refs
    })
  );
  await waitFor(() => expect(result.current.restoreSettled).toBe(true));
  expect(result.current.attachments[0]?.state).toBe('error');
  expect(result.current.uploadedRefs).toEqual(refs);
  act(() => result.current.removeAttachment(result.current.attachments[0]!.localId));
  expect(result.current.uploadedRefs).toEqual([]);
});
it('releases only explicitly removed new originals, keeping submitted files intact', async () => {
  api.discard.mockResolvedValue({});
  api.upload
    .mockResolvedValueOnce({ ...view, originalFile: true })
    .mockResolvedValueOnce({ ...view, id: 'sent', originalFile: true });
  const { result } = renderHook(() =>
    useSessionAttachments({ userId: 'owner', scope: 'project:a', scopeKey: 'a' })
  );
  await act(async () => {
    await result.current.handleFiles([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
  });
  const [draft, sent] = result.current.attachments;
  act(() => result.current.removeAttachment(draft!.localId));
  act(() => result.current.removeMany([sent!.localId]));
  expect(api.discard).toHaveBeenCalledExactlyOnceWith(view.id);
});
it('does not resurrect a removed file when upload completes', async () => {
  api.discard.mockResolvedValue({});
  let complete!: (value: unknown) => void;
  api.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const { result } = renderHook(() =>
    useSessionAttachments({ userId: 'owner', scope: 'project:a', scopeKey: 'a' })
  );
  let uploading!: Promise<void>;
  act(() => {
    uploading = result.current.handleFiles([new File(['draft'], '保留.txt')]);
  });
  act(() => result.current.removeAttachment(result.current.attachments[0]!.localId));
  await act(async () => {
    complete({ ...view, originalFile: true });
    await uploading;
  });
  expect(api.discard).toHaveBeenCalledExactlyOnceWith(view.id);
  expect(result.current.attachments).toEqual([]);
  expect(loadSessionAttachmentRefs('owner', 'project:a')).toEqual([]);
});

it.each(['success', 'failure'])(
  'releases removed restoration work before a late %s without resurrecting it',
  async (outcome) => {
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    api.get.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    const refs = ['first', 'second'].map((fileId) => ({
      fileId,
      name: `${fileId}.txt`,
      mimeType: 'text/plain',
      sizeBytes: 12
    }));
    const { result } = renderHook(() =>
      useSessionAttachments({
        userId: 'owner',
        scope: 'new',
        scopeKey: 'owner:new',
        restoreRefs: () => refs
      })
    );
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('first'));
    act(() => result.current.removeAttachment(result.current.attachments[0]!.localId));
    expect(result.current.restoreSettled).toBe(false);
    act(() => result.current.removeAttachment(result.current.attachments[0]!.localId));
    expect(result.current.restoreSettled).toBe(true);
    expect(result.current.attachments).toEqual([]);
    await act(async () => (outcome === 'success' ? finish(view) : fail(new Error('offline'))));
    expect(result.current.attachments).toEqual([]);
    expect(result.current.uploadedRefs).toEqual([]);
    expect(api.get).toHaveBeenCalledTimes(1);
  }
);

it.each(['account', 'scope', 'same-scope-reload'])(
  'fences old restore completion when changing %s',
  async (change) => {
    const completions: ((value: unknown) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => completions.push(resolve)));
    const { result, rerender } = renderHook(
      ({ userId, scope }: { userId: string; scope: import('./sessionDraft').SessionDraftScope }) =>
        useSessionAttachments({
          userId,
          scope,
          scopeKey: `${userId}:${scope}`,
          restoreRefs: () => [
            {
              fileId: `${userId}:${scope}`,
              name: '保留.txt',
              mimeType: 'text/plain',
              sizeBytes: 12
            }
          ]
        }),
      { initialProps: { userId: 'owner', scope: 'new' } }
    );
    await waitFor(() => expect(completions).toHaveLength(1));
    if (change === 'same-scope-reload')
      act(() =>
        window.dispatchEvent(
          new CustomEvent('keeco-session-attachments-changed', {
            detail: { userId: 'owner', scope: 'new' }
          })
        )
      );
    else
      rerender({
        userId: change === 'account' ? 'other' : 'owner',
        scope: change === 'scope' ? 'project:b' : 'new'
      });
    await waitFor(() => expect(completions).toHaveLength(2));
    const pendingId = result.current.attachments[0]!.localId;
    await act(async () => completions[0]!({ ...view, name: '旧附件.txt' }));
    expect(result.current.restoreSettled).toBe(false);
    expect(result.current.attachments[0]!.localId).toBe(pendingId);
    expect(result.current.attachments[0]!.state).toBe('uploading');
    await act(async () => completions[1]!(view));
    expect(result.current.restoreSettled).toBe(true);
    expect(result.current.attachments[0]!.name).toBe('保留.txt');
  }
);

it('removing a restore does not settle an unrelated in-flight upload', async () => {
  let upload!: (value: unknown) => void;
  api.get.mockImplementation(() => new Promise(() => {}));
  api.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        upload = resolve;
      })
  );
  const { result } = renderHook(() =>
    useSessionAttachments({
      userId: 'owner',
      scope: 'new',
      scopeKey: 'owner:new',
      restoreRefs: () => [{ fileId: 'old', name: 'old.txt', mimeType: 'text/plain', sizeBytes: 12 }]
    })
  );
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  const restoreId = result.current.attachments[0]!.localId;
  let uploading!: Promise<void>;
  act(() => {
    uploading = result.current.handleFiles([new File(['new'], 'new.txt')]);
  });
  act(() => result.current.removeAttachment(restoreId));
  expect(result.current.restoreSettled).toBe(true);
  expect(result.current.attachments).toHaveLength(1);
  expect(result.current.attachments[0]!.state).toBe('uploading');
  await act(async () => {
    upload(view);
    await uploading;
  });
  expect(result.current.attachments[0]!.state).toBe('ready');
});

it('keeps unsupported attachments visible with a clear error on import and restore', async () => {
  api.get.mockResolvedValue({ ...view, status: 'failed', textExtractionStatus: 'failed' });
  const open = () =>
    renderHook(() =>
      useSessionAttachments({
        userId: 'owner',
        scope: 'new',
        scopeKey: 'a',
        restoreRefs: () => loadSessionAttachmentRefs('owner', 'new')
      })
    );
  const initial = open();
  await act(async () => initial.result.current.importAttachment(view.id));
  expect(initial.result.current.attachments[0]?.error).toContain('换用支持的格式');
  initial.unmount();
  const restored = open();
  await waitFor(() => expect(restored.result.current.restoreSettled).toBe(true));
  expect(restored.result.current.attachments[0]?.error).toContain('换用支持的格式');
  expect(restored.result.current.submitRefs).toHaveLength(0);
});
