import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import { KnowledgeEntries } from './KnowledgeBrowser';

vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: 'authenticated' }) }));

afterEach(cleanup);

const base: KnowledgeBase = {
  id: 'kb-1',
  tenantId: 'tenant',
  name: '产品手册',
  description: '',
  kind: 'vector',
  config: {},
  engineType: 'ragflow',
  engineDatasetId: 'ds-1',
  engineConfig: {},
  status: 'ready',
  itemCount: 12,
  enabled: true,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-12-15T02:30:00Z'
};

it('shows when a knowledge base was last updated, matching the desktop list', () => {
  render(<KnowledgeEntries items={[base]} layout="list" onOpen={() => {}} />);
  // The desktop knowledge list shows updatedAt as its "最近更新" column and
  // sorts by it; the shared entries list must keep that fact instead of
  // dropping it and leaving only the document count.
  const node = window.document.querySelector('time[datetime="2026-12-15T02:30:00Z"]');
  expect(node).not.toBeNull();
  expect(screen.getByText('产品手册')).toBeTruthy();
});
