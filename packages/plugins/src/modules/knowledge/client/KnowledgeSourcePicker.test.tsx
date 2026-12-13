import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import { KnowledgeSourcePicker } from './KnowledgeSourcePicker';

const queries = vi.hoisted(() => ({ list: vi.fn(), refetch: vi.fn() }));
vi.mock('@keeco/shared/hooks', () => ({ useKnowledgeBases: queries.list }));
vi.mock('@keeco/plugins/knowledge/client/hooks', () => ({
  useKnowledgeBases: queries.list
}));

function base(id: string, name: string, enabled = true): KnowledgeBase {
  return {
    id,
    name,
    tenantId: 'tenant',
    kind: 'vector',
    description: '',
    visibility: 'tenant',
    config: {},
    engineConfig: {},
    engineType: 'ragflow',
    engineDatasetId: `ds-${id}`,
    status: 'ready',
    enabled,
    itemCount: 1,
    createdAt: '',
    updatedAt: ''
  };
}

beforeEach(() => {
  queries.list.mockReset().mockImplementation((scope: string) => ({
    data:
      scope === 'tenant'
        ? [base('shared', '产品手册'), base('disabled', '停用资料', false)]
        : [base('private', '个人笔记')],
    isLoading: false,
    error: null,
    refetch: queries.refetch
  }));
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('loads both scopes on demand and selects platform identities while disabling unavailable indexes', async () => {
  const onChange = vi.fn();
  const view = render(
    <MemoryRouter>
      <KnowledgeSourcePicker value={[]} onChange={onChange} open={false} onOpenChange={vi.fn()} />
    </MemoryRouter>
  );
  expect(queries.list).toHaveBeenCalledWith('tenant', { enabled: false });
  expect(screen.queryByRole('combobox')).toBeNull();
  view.rerender(
    <MemoryRouter>
      <KnowledgeSourcePicker value={[]} onChange={onChange} open onOpenChange={vi.fn()} />
    </MemoryRouter>
  );
  const picker = screen.getByRole('combobox', { name: '本次对话使用的知识库' });
  fireEvent.mouseDown(picker);
  await waitFor(() => expect(queries.list).toHaveBeenCalledWith('self', { enabled: true }));
  fireEvent.click(await screen.findByText('停用资料（暂不可检索）'));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('个人笔记'));
  expect(onChange).toHaveBeenCalledWith(['private'], expect.anything());
  expect(screen.getByRole('link', { name: '管理知识库' }).getAttribute('href')).toBe('/knowledge');
});

it('keeps a failed selection visible and permits retrying a list failure', () => {
  queries.refetch.mockReset();
  queries.list.mockReturnValue({
    data: [],
    isLoading: false,
    error: new Error('unavailable'),
    refetch: queries.refetch
  });
  render(
    <MemoryRouter>
      <KnowledgeSourcePicker
        value={['missing-kb']}
        onChange={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />
    </MemoryRouter>
  );
  expect(screen.getByRole('button', { name: 'missing-kb' })).toBeTruthy();
  fireEvent.click(screen.getByText('重新加载'));
  expect(queries.refetch).toHaveBeenCalledTimes(2);
});

it('shows only removable references outside the picker and clearing the last one restores automatic scope', () => {
  const onChange = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <MemoryRouter>
      <KnowledgeSourcePicker
        value={['shared']}
        onChange={onChange}
        open={false}
        onOpenChange={onOpenChange}
      />
    </MemoryRouter>
  );
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('link', { name: '管理知识库' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '产品手册' }));
  expect(onOpenChange).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByLabelText('移除知识库 产品手册'));
  expect(onChange).toHaveBeenCalledWith([]);
});
