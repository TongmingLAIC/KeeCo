import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileBytesPreviewContext } from '@keeco/shared/pluginUI/filePreviews';
import { fileBytesPreviewFor } from '../plugins/filePreviews';
import { ApiError } from '@keeco/shared/api/errors';
import { SessionFileReader } from './SessionFileReader';
import type { ArtifactReference } from './ArtifactPane';
import type { RemoteSessionTarget } from './SessionAccess';

const api = vi.hoisted(() => ({
  listSessionDeliveries: vi.fn(),
  describeSessionResource: vi.fn(),
  readSessionResourceBlob: vi.fn(),
  readSessionResourceText: vi.fn(),
  readSessionResourceSnapshot: vi.fn(),
  downloadSessionResource: vi.fn()
}));
const { openOfficePreview, useRemoteSession } = vi.hoisted(() => ({
  openOfficePreview: vi.fn(),
  useRemoteSession: vi.fn()
}));
vi.mock('./SessionAccess', async (original) => ({
  ...(await original<typeof import('./SessionAccess')>()),
  useSessionApi: () => api,
  useRemoteSession
}));
vi.mock('@keeco/shared/pluginUI/sessionDocuments', () => ({
  useSessionDocuments: () => ({ available: true, open: openOfficePreview })
}));
vi.mock('@keeco/plugins/documents/client/OfficeBytesPreview', () => ({
  OfficeBytesPreview: ({ bytes, format }: { bytes: Uint8Array; format: string }) => (
    <output aria-label="文档字节">{format + ':' + bytes.join(',')}</output>
  )
}));
const target: RemoteSessionTarget = {
  sessionId: '019a1234-0000-7000-8000-000000000004',
  deviceId: '019a1234-0000-7000-8000-000000000001',
  pairingId: '019a1234-0000-7000-8000-000000000002',
  grantId: '019a1234-0000-7000-8000-000000000003'
};
const document = { resourceId: 'document:pc-only', versionRef: 'v2' };
function Browse({ initial }: { initial?: ArtifactReference }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <main aria-label="会话消息" />
      {open && (
        <SessionFileReader
          sessionId={target.sessionId}
          scope="owner-session"
          focus={initial}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
function show(initial?: ArtifactReference) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <FileBytesPreviewContext.Provider value={fileBytesPreviewFor}>
        <Browse initial={initial} />
      </FileBytesPreviewContext.Provider>
    </QueryClientProvider>
  );
  return client;
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('recovers a transient first read, retains an indexed file during outages, and fences a denied response', async () => {
  const version = 'a'.repeat(64);
  const entry = (i: number) => ({
    sessionId: target.sessionId,
    resourceId: 'project-file-call:item-' + i,
    versionRef: 'v' + i + ':' + version,
    projectFilePath: 'docs/概要.md',
    sourceRef: 'item-' + i,
    linkId: 'item-' + i,
    relation: 'artifact_delivery',
    linkedAt: '2026-01-01T00:00:00Z',
    unlinkedAt: null
  });
  api.listSessionDeliveries
    .mockRejectedValueOnce(new ApiError(503, 'offline'))
    .mockResolvedValueOnce({ links: [entry(2), entry(1)] });
  const client = show();
  const row = await screen.findByRole('button', { name: '概要.md' }, { timeout: 4000 });
  expect(screen.getAllByRole('button', { name: '概要.md' })).toEqual([row]);
  expect(api.describeSessionResource).not.toHaveBeenCalled();
  api.listSessionDeliveries.mockRejectedValue(new ApiError(503, 'offline'));
  await act(async () => {
    await client.refetchQueries();
  });
  expect(screen.getByRole('button', { name: '概要.md' })).toBe(row);
  api.listSessionDeliveries.mockRejectedValue(new ApiError(403, 'revoked'));
  await act(async () => {
    await client.refetchQueries();
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: '概要.md' })).toBeNull());
  expect(screen.getByText('文件列表读取失败')).toBeTruthy();
  api.listSessionDeliveries.mockRejectedValue(new ApiError(503, 'offline'));
  await act(async () => {
    await client.refetchQueries();
  });
  expect(screen.queryByRole('button', { name: '概要.md' })).toBeNull();
}, 15000);
it('opens a versioned document listed by the paired device with no artifact in the loaded timeline', async () => {
  useRemoteSession.mockReturnValue(target);
  const linked = {
    ...document,
    sessionId: target.sessionId,
    relation: 'artifact_delivery',
    linkedAt: '2026-01-01T00:00:00Z',
    unlinkedAt: null
  };
  api.listSessionDeliveries.mockResolvedValue({
    links: [
      linked,
      { ...linked, resourceId: 'not-in-session', sessionId: 'unrelated' },
      { ...linked, resourceId: 'removed', unlinkedAt: linked.linkedAt },
      { ...linked, versionRef: 'v1' }
    ]
  });
  api.describeSessionResource.mockResolvedValue({
    name: '电脑里的报告.docx',
    contentLength: 3,
    digest: 'sha256:digest',
    documentId: 'pc-only',
    documentVersion: 2
  });
  api.readSessionResourceBlob.mockResolvedValue(new Blob([new Uint8Array([80, 75, 3])]));
  show();
  const row = await screen.findByRole('button', { name: /电脑里的报告.docx/ });
  // The row already fetched the description; it must show the same size the
  // artifact pane lists instead of the name alone.
  expect(within(row).getByText(/3 B/)).toBeTruthy();
  expect(api.listSessionDeliveries).toHaveBeenCalledWith(target.sessionId, expect.any(AbortSignal));
  expect(api.describeSessionResource).toHaveBeenCalledTimes(1);
  expect(api.describeSessionResource).toHaveBeenCalledWith(
    target.sessionId,
    document.resourceId,
    'v2'
  );
  fireEvent.click(row);
  expect((await screen.findByLabelText('文档字节')).textContent).toBe('docx:80,75,3');
  expect(api.readSessionResourceSnapshot).not.toHaveBeenCalled();
  expect(openOfficePreview).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '在文档区打开' })).toBeNull();
  expect(screen.queryByRole('button', { name: '继续修改' })).toBeNull();
  const detail = screen.getByRole('dialog');
  const back = within(detail).getByRole('button', { name: '返回文件列表' });
  expect(within(detail).getAllByRole('button')).toEqual([back]);
  expect(
    within(detail)
      .getAllByText('电脑里的报告.docx')
      .filter((el) => !el.closest('[hidden]'))
  ).toHaveLength(1);
  fireEvent.click(back);
  expect(await screen.findByRole('button', { name: /电脑里的报告.docx/ })).toBe(row);
  fireEvent.click(screen.getByRole('button', { name: '返回会话' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.downloadSessionResource).not.toHaveBeenCalled();
});
it.each(['local', 'remote'])(
  'opens a pinned %s timeline file directly and retries a denied read in place',
  async (location) => {
    useRemoteSession.mockReturnValue(location === 'remote' ? target : undefined);
    api.describeSessionResource.mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce({
      name: '记录.md',
      digest: 'sha256:digest',
      contentLength: 10
    });
    api.readSessionResourceText.mockResolvedValue('远端只读记录');
    show(document);
    const messages = screen.getByRole('main', { name: '会话消息' });
    messages.scrollTop = 200;
    expect(await screen.findByText('无法读取这份文件，请检查资源权限后重试。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByText('远端只读记录')).toBeTruthy());
    expect(api.listSessionDeliveries).not.toHaveBeenCalled();
    expect(api.readSessionResourceText).toHaveBeenCalledWith(
      target.sessionId,
      document.resourceId,
      document.versionRef,
      expect.any(AbortSignal)
    );
    const detail = screen.getByRole('dialog');
    const back = within(detail).getByRole('button', { name: '返回会话' });
    expect(within(detail).getAllByRole('button')).toEqual([back]);
    fireEvent.click(back);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(messages.scrollTop).toBe(200);
  }
);
