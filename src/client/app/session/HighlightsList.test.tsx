import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HighlightView } from '@keeco/contracts';
const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../shared/api/highlights', async (original) => ({
  ...(await original<typeof import('../../shared/api/highlights')>()),
  listProjectHighlights: mocks.list
}));
import { HighlightsList } from './HighlightsList';
let client: QueryClient;
beforeEach(() => {
  mocks.list.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  cleanup();
  client.clear();
});
const mount = () =>
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <HighlightsList scope={{ kind: 'project', id: 'server-project' }} />
      </MemoryRouter>
    </QueryClientProvider>
  );
it('replaces type and status dropdowns with accessible text tabs and preserves recovery filters', async () => {
  mocks.list.mockResolvedValue({ highlights: [], total: 0, nextCursor: null });
  mount();
  await screen.findByText('还没有项目收藏');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('全部类型')).toBeNull();
  expect(screen.queryByText('当前收藏')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '已隐藏' }));
  await screen.findByText('暂无匹配的收藏');
  expect(mocks.list).toHaveBeenLastCalledWith(
    'server-project',
    expect.objectContaining({ hidden: 'hidden', status: 'active' })
  );
  fireEvent.click(screen.getByRole('tab', { name: '已取消' }));
  await screen.findByText('暂无匹配的收藏');
  expect(mocks.list).toHaveBeenLastCalledWith(
    'server-project',
    expect.objectContaining({ hidden: 'all', status: 'dismissed' })
  );
});
it('does not present a failed request as an empty collection and retries successfully', async () => {
  mocks.list
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue({ highlights: [], total: 0, nextCursor: null });
  mount();
  await screen.findByRole('alert');
  expect(screen.queryByText('0 条')).toBeNull();
  expect(screen.queryByText(/暂无匹配的收藏/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('还没有项目收藏');
  expect(screen.getByText('0 条')).toBeTruthy();
});
it('keeps origin and source search filters after simplifying the toolbar', async () => {
  mocks.list.mockResolvedValue({ highlights: [], total: 0, nextCursor: null });
  mount();
  await screen.findByText('还没有项目收藏');
  fireEvent.click(screen.getByRole('button', { name: '系统发现' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索收藏夹' }), {
    target: { value: '  原文内容  ' }
  });
  await waitFor(() =>
    expect(mocks.list).toHaveBeenLastCalledWith(
      'server-project',
      expect.objectContaining({ origin: 'system', q: '原文内容' })
    )
  );
});

function driftedView(): HighlightView {
  return {
    id: 'hl1',
    scope: { kind: 'project', id: 'server-project' },
    type: 'decision',
    actor: { kind: 'human', id: 'u1', task: null, name: '我', isMe: true },
    title: '发布前先灰度',
    note: null,
    reason: null,
    excerpt: '先在小范围灰度一周，确认稳定后再全量发布。',
    source: {
      kind: 'session_item',
      id: 'item1',
      sessionId: 's1',
      projectId: 'server-project',
      available: true,
      locator: { itemId: 'item1', quote: '先在小范围灰度一周' }
    },
    occurrence: null,
    currentStatus: null,
    status: 'active',
    revision: 1,
    // The stored quote no longer appears in the source text.
    excerptDrifted: true,
    featured: false,
    hiddenForMe: false,
    pinnedForMe: false,
    canDismiss: true,
    canEdit: true,
    canFeature: false,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    dismissedAt: null
  };
}

it('marks an excerpt whose source text has drifted instead of presenting it as current', async () => {
  mocks.list.mockResolvedValue({ highlights: [driftedView()], total: 1, nextCursor: null });
  mount();
  // The excerpt is still shown, but the person must see it no longer matches the
  // live source, otherwise the quote reads as the source's current wording.
  expect(await screen.findByText('原文已变化')).toBeTruthy();
});

it('does not mark an excerpt whose source text still matches', async () => {
  mocks.list.mockResolvedValue({
    highlights: [{ ...driftedView(), excerptDrifted: false }],
    total: 1,
    nextCursor: null
  });
  mount();
  await screen.findByText('发布前先灰度');
  expect(screen.queryByText('原文已变化')).toBeNull();
});

it('keeps the highlight’s last update time in the detail dialog, matching the collection page', async () => {
  const updatedAt = '2026-12-19T08:15:00.000Z';
  mocks.list.mockResolvedValue({
    highlights: [{ ...driftedView(), updatedAt }],
    total: 1,
    nextCursor: null
  });
  mount();
  fireEvent.click(await screen.findByText('发布前先灰度'));
  // Editing the title/note moves updatedAt past createdAt; the detail dialog
  // must show when it was last changed, not just when it was collected.
  await waitFor(() =>
    expect(document.querySelector(`time[datetime="${updatedAt}"]`)).not.toBeNull()
  );
});

it('shows when a cancelled highlight was dismissed', async () => {
  mocks.list.mockResolvedValue({
    highlights: [
      {
        ...driftedView(),
        status: 'dismissed',
        dismissedAt: '2026-12-17T09:30:00.000Z'
      }
    ],
    total: 1,
    nextCursor: null
  });
  mount();
  fireEvent.click(screen.getByRole('tab', { name: '已取消' }));
  // "已取消" says the state; the moment it happened is separate durable state a
  // reviewer needs when recovering the item.
  expect(await screen.findByText(/取消于/)).toBeTruthy();
});
