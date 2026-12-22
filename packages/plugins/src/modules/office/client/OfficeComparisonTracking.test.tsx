import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OfficeComparisonWatch, SessionDocumentReference } from '@keeco/contracts';
import { OfficeComparisonTracking } from './OfficeComparisonTracking';
import { comparisonEndpoint } from './comparisonFeed';
import { comparisonStatus, trackingReferences } from './comparisonTracking';
import { extendComparison, officeDraftReferences } from './officeAgentContext';

const { read, write } = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: read,
  apiRequest: write
}));

const references: SessionDocumentReference[] = [
  {
    selection: {
      documentId: 'source',
      name: '预算.xlsx',
      format: 'xlsx',
      sheetId: 's1',
      cell: 'D2',
      version: 1,
      digest: 'a'.repeat(64),
      label: 'private excerpt',
      attachmentId: 'private-id'
    },
    intent: 'analyze',
    comparisonRole: 'source',
    annotations: []
  },
  {
    selection: {
      documentId: 'target',
      name: '汇报.docx',
      format: 'docx',
      blockId: 'p2',
      version: 4,
      digest: 'b'.repeat(64),
      label: 'private paragraph'
    },
    intent: 'suggest',
    comparisonRole: 'target',
    annotations: []
  }
];
const watch: OfficeComparisonWatch = {
  id: 'watch',
  revision: 2,
  references: trackingReferences(references),
  heads: [
    { documentId: 'source', format: 'xlsx', version: 3, digest: 'c'.repeat(64) },
    { documentId: 'target', format: 'docx', version: 4, digest: 'b'.repeat(64) }
  ]
};
const ownerKey = JSON.stringify(['account', 'tenant', 'owner']);
const stage = vi.fn();

function panel(
  entries: SessionDocumentReference[] = [],
  { canStage = true, previewOpen = false } = {}
) {
  const client = new QueryClient();
  const view = (open: boolean) => (
    <QueryClientProvider client={client}>
      <OfficeComparisonTracking
        ownerKey={ownerKey}
        previewOpen={open}
        references={entries}
        canStage={canStage}
        onStage={stage}
        onFocus={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view(previewOpen));
  return (open: boolean) => rerender(view(open));
}

beforeEach(() => {
  read.mockReset().mockResolvedValue({ items: [watch] });
  write.mockReset().mockResolvedValue({ id: 'watch' });
  stage.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('does not check watches in plain chat and polls only while a document is open', async () => {
  vi.useFakeTimers();
  const setPreviewOpen = panel();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).not.toHaveBeenCalled();
  setPreviewOpen(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(29_999);
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(
    comparisonEndpoint,
    expect.objectContaining({ cache: 'no-store' })
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(read).toHaveBeenCalledTimes(2);
  setPreviewOpen(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
});

it('starts tracking only after confirmation and removes notes, excerpts and attachment handles', async () => {
  read.mockResolvedValue({ items: [] });
  panel(
    [
      {
        ...references[0]!,
        annotations: [
          {
            id: 'q',
            selection: references[0]!.selection,
            text: 'private comment',
            status: 'open',
            createdAt: '2026-12-14T00:00:00Z',
            updatedAt: '2026-12-14T00:00:00Z'
          }
        ]
      },
      references[1]!
    ],
    { canStage: false }
  );
  fireEvent.click(screen.getByText('持续跟踪'));
  const start = await screen.findByText('开始跟踪');
  await waitFor(() => expect(start.closest('button')?.disabled).toBe(false));
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(start);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(write).toHaveBeenCalledWith(comparisonEndpoint, {
    method: 'POST',
    body: { references: watch.references }
  });
  expect(JSON.stringify(write.mock.calls)).not.toContain('private');
});

it('stages current ranges only on request and keeps them read-only even after adding a selection', async () => {
  panel([], { previewOpen: true });
  fireEvent.click(await screen.findByText('1 组文档待复核'));
  await screen.findByText('v1 → v3');
  expect(stage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('按原位置放入只读草稿'));
  const next = stage.mock.calls[0]![0] as SessionDocumentReference[];
  expect(next[0]?.selection).toMatchObject({ cell: 'D2', version: 3, digest: 'c'.repeat(64) });
  const expanded = extendComparison(next, [
    ...next,
    { ...references[1]!, selection: { ...references[1]!.selection, blockId: 'p3' } }
  ]);
  expect(officeDraftReferences(expanded, 'edit').map((entry) => entry.intent)).toEqual([
    'analyze',
    'analyze',
    'analyze'
  ]);
  expect(write).not.toHaveBeenCalled();
});

it('advances only confirmed heads and refuses an automatic change to a draft', async () => {
  panel([], { canStage: false, previewOpen: true });
  fireEvent.click(await screen.findByText('1 组文档待复核'));
  expect((await screen.findByText('按原位置放入只读草稿')).closest('button')?.disabled).toBe(true);
  const ack = screen.getByText('标记已复核');
  await waitFor(() => expect(ack.closest('button')?.disabled).toBe(false));
  fireEvent.click(ack);
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('确认更新'));
  await waitFor(() =>
    expect(write).toHaveBeenCalledWith(comparisonEndpoint + '/watch', {
      method: 'PATCH',
      body: { expectedRevision: 2, references: comparisonStatus(watch)!.latest }
    })
  );
  expect(stage).not.toHaveBeenCalled();
});

it('offers an explicit range update for the same files, preserving their roles', async () => {
  const next = comparisonStatus(watch)!.latest;
  next[0]!.selection.cell = 'E5';
  panel(next, { canStage: false });
  fireEvent.click(await screen.findByText('1 组文档待复核'));
  await screen.findByText(/D2/);
  expect(screen.getByText(/E5/)).toBeTruthy();
  expect(screen.queryByText('开始跟踪')).toBeNull();
  expect(screen.queryByText('标记已复核')).toBeNull();
  fireEvent.click(screen.getByText('更新跟踪范围'));
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('确认更新'));
  await waitFor(() =>
    expect(write).toHaveBeenCalledWith(comparisonEndpoint + '/watch', {
      method: 'PATCH',
      body: { expectedRevision: 2, references: trackingReferences(next) }
    })
  );
});

it('hides all locations when access is lost and allows stopping without reading the files', async () => {
  panel([], { previewOpen: true });
  const open = await screen.findByText('1 组文档待复核');
  let finish!: () => void;
  read.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }).then(() => ({
      items: [{ id: 'watch', revision: 2, unavailable: true, heads: [], references: [] }]
    }))
  );
  fireEvent.click(open);
  expect(screen.queryByText(/预算.xlsx/)).toBeNull();
  finish();
  await screen.findByText('第 1 组暂不可访问');
  expect(screen.queryByText(/预算.xlsx/)).toBeNull();
  expect(screen.queryByText('按原位置放入只读草稿')).toBeNull();
  fireEvent.click(screen.getByText('停止跟踪'));
  const dialog = await screen.findByRole('dialog', { name: '停止跟踪这组文档？' });
  fireEvent.click(within(dialog).getByText('停止跟踪'));
  await waitFor(() =>
    expect(write).toHaveBeenCalledWith(comparisonEndpoint + '/watch', {
      method: 'DELETE',
      body: { expectedRevision: 2 }
    })
  );
});
