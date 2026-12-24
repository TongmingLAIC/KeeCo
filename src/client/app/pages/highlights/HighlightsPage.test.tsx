import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { HighlightView } from '@keeco/contracts';
import * as highlights from '@keeco/shared/api/highlights';
import HighlightsPage from './HighlightsPage';

function favorite(drifted: boolean | null, overrides: Partial<HighlightView> = {}): HighlightView {
  return {
    id: 'h1',
    scope: { kind: 'personal', id: 'me' },
    type: 'quote',
    actor: { kind: 'human', id: 'me', task: null, isMe: true },
    title: '设计结论',
    note: null,
    reason: null,
    excerpt: '旧的原话',
    source: {
      kind: 'session_item',
      id: 'i1',
      sessionId: 's1',
      projectId: null,
      available: true,
      locator: null
    },
    occurrence: null,
    currentStatus: null,
    status: 'active',
    revision: 1,
    excerptDrifted: drifted,
    featured: false,
    hiddenForMe: false,
    pinnedForMe: false,
    canDismiss: true,
    canEdit: true,
    canFeature: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    dismissedAt: null,
    ...overrides
  };
}

function renderPage(view: HighlightView) {
  vi.spyOn(highlights, 'listPersonalHighlights').mockResolvedValue({
    highlights: [view],
    total: 1,
    nextCursor: null
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <HighlightsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it('warns that a favorite excerpt no longer matches its source', async () => {
  renderPage(favorite(true));
  // The stored excerpt can outlive the text it was quoted from; the page must
  // say so rather than presenting the old wording as current. The session
  // list already renders this warning.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText(/原文已变化，以上引用是收藏时的原文。/)).toBeTruthy();
});

it('shows the live status a favorite carries, not only its frozen occurrence', async () => {
  renderPage(favorite(null, { type: 'authorization', currentStatus: '已到期' }));
  // A tool approval is valid when marked but can expire afterwards; the server
  // re-derives currentStatus. The session list renders it, so the favorites
  // page must too instead of showing a stale "still valid" fact.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText(/已到期/)).toBeTruthy();
});

it('shows when a favorite was marked, not only when it last changed', async () => {
  renderPage(
    favorite(null, {
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    })
  );
  // The session list shows the capture date; re-pinning or editing only moves
  // updatedAt. The favorites detail must keep the original "收藏于" time so a
  // freshly touched favorite does not read as if marked today.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText(/收藏于/)).toBeTruthy();
});

it('shows a favorite that is pinned for me or featured in a project', async () => {
  renderPage(favorite(null, { pinnedForMe: true, featured: true }));
  // The session list marks a pinned ("已为我置顶") and a project-featured
  // ("项目精选") favorite; the favorites page must not drop those flags while it
  // renders every other status of the same HighlightView.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText('已为我置顶')).toBeTruthy();
  expect(screen.getByText('项目精选')).toBeTruthy();
});

it('shows the evidence a favorite was formed from', async () => {
  renderPage(
    favorite(null, {
      evidence: [
        { itemId: 'e1', text: '用户的原话', role: 'user_message' },
        { itemId: 'e2', text: '助手的回答', role: 'assistant' }
      ]
    })
  );
  // A highlight can record the messages it was distilled from; the session list
  // offers them under 观点形成依据. The favorites page must not silently drop
  // them, or the reader loses the basis for the saved viewpoint.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText(/用户的原话/)).toBeTruthy();
  expect(screen.getByText(/助手的回答/)).toBeTruthy();
});

it('says whether a favorite decision was human-confirmed or only proposed', async () => {
  renderPage(
    favorite(null, {
      type: 'decision',
      occurrence: { confirmation: 'proposed' }
    })
  );
  // The session list detail tells a proposed decision apart from a
  // human-confirmed one (系统提议，尚未由人类确认); the favorites detail must not
  // drop that basis and read a proposal as settled.
  fireEvent.click(await screen.findByRole('button', { name: '设计结论' }));
  expect(await screen.findByText(/系统提议，尚未由人类确认/)).toBeTruthy();
});
