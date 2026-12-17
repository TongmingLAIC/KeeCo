import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DocumentCollaborationState } from '@keeco/contracts';
import { useEffect } from 'react';
import {
  OfficePreviewProvider,
  useOfficePreview
} from '@keeco/plugins/documents/client/OfficePreview';
import {
  DocumentCollaborationSync,
  useDocumentCollaborationSync
} from './DocumentCollaborationSync';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('../../shared/api/client', async (original) => ({
  ...(await original<typeof import('../../shared/api/client')>()),
  apiGet: api.get,
  apiRequest: api.request
}));
const selection = {
  documentId: 'doc',
  version: 1,
  digest: 'a'.repeat(64),
  format: 'docx' as const,
  name: '报告.docx',
  label: '第一段',
  blockId: 'p1'
};
const note = (text: string): DocumentCollaborationState => ({
  annotations: [
    {
      id: 'note',
      selection,
      text,
      status: 'open',
      createdAt: '2026-10-03T00:00:00.000Z',
      updatedAt: '2026-10-03T00:00:00.000Z'
    }
  ],
  submitted: [{ id: 'note', selection, updatedAt: '2026-10-03T00:00:00.000Z' }]
});
let saved: { revision: number; state: DocumentCollaborationState };
beforeEach(() => {
  localStorage.clear();
  saved = { revision: 1, state: note('服务端批注') };
  api.get.mockImplementation(async () => structuredClone(saved));
  api.request.mockImplementation(async (_url, { body }) => {
    if (body.expectedRevision !== saved.revision) throw new Error('conflict');
    saved = { revision: saved.revision + 1, state: body.state };
    return { revision: saved.revision };
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function Controls() {
  const office = useOfficePreview();
  const sync = useDocumentCollaborationSync();
  return (
    <>
      <output aria-label="批注状态">{JSON.stringify(office.officeCollaborationState)}</output>
      <output aria-label="协作就绪">{String(sync.ready)}</output>
      <button onClick={() => office.restoreOfficeCollaborationState?.('doc', note('本地修改'))}>
        修改批注
      </button>
      <button onClick={() => void sync.saveNow().catch(() => {})}>立即保存</button>
      <section aria-label="文档面板">{sync.notice}</section>
    </>
  );
}
function mount() {
  return render(
    <OfficePreviewProvider>
      <DocumentCollaborationSync documentId="doc">
        <Controls />
      </DocumentCollaborationSync>
    </OfficePreviewProvider>
  );
}

it('preserves conversation and file-browser state while replacing only the document sync worker', async () => {
  const page = (documentId?: string) => (
    <OfficePreviewProvider>
      <DocumentCollaborationSync documentId={documentId}>
        <input aria-label="保留的草稿" defaultValue="" />
        <Controls />
      </DocumentCollaborationSync>
    </OfficePreviewProvider>
  );
  const view = render(page());
  const input = screen.getByLabelText('保留的草稿');
  fireEvent.change(input, { target: { value: '继续讨论' } });
  view.rerender(page('doc'));
  const panel = within(screen.getByRole('region', { name: '文档面板' }));
  expect(panel.getByRole('status').classList.contains('status-notice--overlay')).toBe(true);
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  expect(panel.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText('保留的草稿')).toBe(input);
  expect(input).toHaveProperty('value', '继续讨论');
  view.rerender(page('another-document'));
  await waitFor(() =>
    expect(api.get).toHaveBeenCalledWith('/api/v1/documents/another-document/collaboration')
  );
  expect(screen.getByLabelText('保留的草稿')).toBe(input);
  expect(input).toHaveProperty('value', '继续讨论');
});

it('does not fetch or save annotations for a read-only phone preview', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  mount();
  expect(screen.getByLabelText('协作就绪').textContent).toBe('true');
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('立即保存'));
  await act(async () => {});
  expect(api.request).not.toHaveBeenCalled();
});

it('restores notes and submitted snapshots and saves against the server revision', async () => {
  const view = mount();
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  expect(screen.getByLabelText('批注状态').textContent).toContain('服务端批注');
  expect(screen.getByLabelText('批注状态').textContent).toContain('submitted');
  fireEvent.click(screen.getByText('修改批注'));
  fireEvent.click(screen.getByText('立即保存'));
  await waitFor(() => expect(saved.revision).toBe(2));
  expect(api.request.mock.calls[0]?.[1].body.expectedRevision).toBe(1);
  view.unmount();
  mount();
  await waitFor(() => expect(screen.getByLabelText('批注状态').textContent).toContain('本地修改'));
  expect(api.request).toHaveBeenCalledTimes(1);
});

it('retains local edits on a conflict and never overwrites a foreign update during retry', async () => {
  mount();
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  saved = { revision: 2, state: note('其他窗口的修改') };
  fireEvent.click(screen.getByText('修改批注'));
  fireEvent.click(screen.getByText('立即保存'));
  await screen.findByRole('alert');
  expect(screen.getByLabelText('批注状态').textContent).toContain('本地修改');
  fireEvent.click(screen.getByText('重试'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('其他窗口更新'));
  expect(api.request).toHaveBeenCalledTimes(1);
  expect(saved.state.annotations[0]?.text).toBe('其他窗口的修改');
  fireEvent.click(screen.getByText('重新加载服务端记录'));
  expect(screen.getByLabelText('批注状态').textContent).toContain('本地修改');
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() =>
    expect(screen.getByLabelText('批注状态').textContent).toContain('其他窗口的修改')
  );
  expect(screen.getByLabelText('协作就绪').textContent).toBe('true');
});

it('reconciles a successful write whose response was lost without duplicating it', async () => {
  mount();
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  api.request.mockImplementationOnce(async (_url, { body }) => {
    saved = { revision: 2, state: body.state };
    throw new Error('connection lost');
  });
  fireEvent.click(screen.getByText('修改批注'));
  fireEvent.click(screen.getByText('立即保存'));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('重试'));
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  fireEvent.click(screen.getByText('立即保存'));
  await act(async () => {
    await Promise.resolve();
  });
  expect(api.request).toHaveBeenCalledTimes(1);
  expect(saved.revision).toBe(2);
});

it('recovers a failed local draft after a full remount and saves it against the unchanged baseline', async () => {
  function Workspace() {
    const office = useOfficePreview();
    useEffect(() => {
      office.setOfficeCollaborationId('draft-recovery');
    }, [office.setOfficeCollaborationId]);
    return (
      <DocumentCollaborationSync documentId="doc">
        <Controls />
      </DocumentCollaborationSync>
    );
  }
  const view = render(
    <OfficePreviewProvider>
      <Workspace />
    </OfficePreviewProvider>
  );
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  api.request.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByText('修改批注'));
  fireEvent.click(screen.getByText('立即保存'));
  await screen.findByRole('alert');
  expect(localStorage.getItem('keeco.document.review-draft.v1:draft-recovery:doc')).toContain(
    '本地修改'
  );
  view.unmount();
  render(
    <OfficePreviewProvider>
      <Workspace />
    </OfficePreviewProvider>
  );
  await waitFor(() => expect(screen.getByLabelText('批注状态').textContent).toContain('本地修改'));
  await waitFor(() => expect(screen.getByLabelText('协作就绪').textContent).toBe('true'));
  fireEvent.click(screen.getByText('立即保存'));
  await waitFor(() => expect(saved.revision).toBe(2));
  expect(saved.state.annotations[0]?.text).toBe('本地修改');
  expect(localStorage.getItem('keeco.document.review-draft.v1:draft-recovery:doc')).toBeNull();
});
