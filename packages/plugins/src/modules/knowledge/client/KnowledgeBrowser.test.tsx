import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import { CompactKnowledgePanel, KnowledgeEntries } from './KnowledgeBrowser';

const queries = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: 'authenticated' }) }));
vi.mock('./hooks', () => ({ useKnowledgeBases: queries.list }));

afterEach(cleanup);

const base: KnowledgeBase = {
  id: 'kb-1',
  tenantId: 'tenant',
  name: '产品手册',
  description: '',
  kind: 'vector',
  visibility: 'private',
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

it('marks a failed knowledge base in the catalog row, as the detail does', () => {
  render(
    <KnowledgeEntries items={[{ ...base, status: 'failed' }]} layout="list" onOpen={() => {}} />
  );
  // The desktop detail and the compact detail both surface a provisioning/failed
  // status (配置中/失败); the catalog row must not present a failed base as healthy.
  expect(screen.getByText(/失败/)).toBeTruthy();
});

it('keeps the last update time in the compact detail, matching the desktop detail', () => {
  queries.list.mockReturnValue({
    data: [base],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  });
  const Frame = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  render(
    <MemoryRouter>
      <CompactKnowledgePanel
        Frame={Frame as never}
        LayoutSwitch={() => null}
        QueryMessage={({ children }: { children: React.ReactNode }) => <div>{children}</div>}
        onLocationChange={() => {}}
      />
    </MemoryRouter>
  );
  // The desktop detail shows 更新时间 via formatFullDateTime(base.updatedAt); the
  // compact detail must keep that fact instead of leaving only the doc count.
  fireEvent.click(screen.getByRole('button', { name: /产品手册/ }));
  expect(window.document.querySelector('time[datetime="2026-12-15T02:30:00Z"]')).not.toBeNull();
});

it('marks a disabled base in the compact detail, matching the desktop detail', () => {
  queries.list.mockReturnValue({
    data: [{ ...base, enabled: false }],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  });
  const Frame = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  render(
    <MemoryRouter>
      <CompactKnowledgePanel
        Frame={Frame as never}
        LayoutSwitch={() => null}
        QueryMessage={({ children }: { children: React.ReactNode }) => <div>{children}</div>}
        onLocationChange={() => {}}
      />
    </MemoryRouter>
  );
  // The desktop detail shows 状态: 已停用 for a disabled base; the compact detail
  // must not read as active by omitting the state.
  fireEvent.click(screen.getByRole('button', { name: /产品手册/ }));
  expect(screen.getByText(/已停用/)).toBeTruthy();
});

it('surfaces a failed base status in the compact detail, matching the desktop header', () => {
  queries.list.mockReturnValue({
    data: [{ ...base, status: 'failed' }],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  });
  const Frame = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  render(
    <MemoryRouter>
      <CompactKnowledgePanel
        Frame={Frame as never}
        LayoutSwitch={() => null}
        QueryMessage={({ children }: { children: React.ReactNode }) => <div>{children}</div>}
        onLocationChange={() => {}}
      />
    </MemoryRouter>
  );
  // The desktop header and mobile cover show a provisioning/failed status tag;
  // the compact detail must not read a failed base as healthy.
  fireEvent.click(screen.getByRole('button', { name: /产品手册/ }));
  expect(screen.getByText(/失败/)).toBeTruthy();
});

it('shows the visibility in the compact detail, matching the desktop detail', () => {
  queries.list.mockReturnValue({
    data: [{ ...base, visibility: 'tenant' }],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  });
  const Frame = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  render(
    <MemoryRouter>
      <CompactKnowledgePanel
        Frame={Frame as never}
        LayoutSwitch={() => null}
        QueryMessage={({ children }: { children: React.ReactNode }) => <div>{children}</div>}
        onLocationChange={() => {}}
      />
    </MemoryRouter>
  );
  // The desktop detail shows 可见范围 (企业共享/个人私有); the compact detail must
  // not drop who can see the base.
  fireEvent.click(screen.getByRole('button', { name: /产品手册/ }));
  expect(screen.getByText(/企业共享/)).toBeTruthy();
});

it('dates when the base was created in the compact detail, matching the desktop detail', () => {
  queries.list.mockReturnValue({
    data: [base],
    isLoading: false,
    error: null,
    refetch: vi.fn()
  });
  const Frame = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  render(
    <MemoryRouter>
      <CompactKnowledgePanel
        Frame={Frame as never}
        LayoutSwitch={() => null}
        QueryMessage={({ children }: { children: React.ReactNode }) => <div>{children}</div>}
        onLocationChange={() => {}}
      />
    </MemoryRouter>
  );
  // The desktop detail shows 创建时间 via formatFullDateTime(base.createdAt); the
  // compact detail must not drop when the base was created.
  fireEvent.click(screen.getByRole('button', { name: /产品手册/ }));
  expect(window.document.querySelector('time[datetime="2026-11-01T00:00:00Z"]')).not.toBeNull();
});
