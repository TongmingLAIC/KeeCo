import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { HighlightView } from '@keeco/contracts';
import * as highlights from '@keeco/shared/api/highlights';
import HighlightsPage from './HighlightsPage';

function favorite(drifted: boolean | null): HighlightView {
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
    dismissedAt: null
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
