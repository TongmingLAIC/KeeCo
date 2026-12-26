import { App } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LinkeeMemWorkspace from '@keeco/plugins/memory/client/LinkeeMemWorkspace';
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/plugins/memory/client', () => ({
  useMemoryLibraries: () => ({ libraries: { data: { connections: [] } } })
}));

const api = vi.hoisted(() => ({ scopes: vi.fn(), read: vi.fn(), save: vi.fn() }));
vi.mock('@keeco/plugins/memory/client/api/scopedMemory', () => ({ scopedMemoryApi: api }));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));

const kinds = ['personal', 'global', 'team', 'agent', 'project'] as const;
const kindLabels = {
  personal: '个人记忆',
  global: '全局记忆',
  team: '团队记忆',
  agent: '智能体记忆',
  project: '项目记忆'
} as const;

function page(section = 'personal', scope = section + '-scope') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter
        initialEntries={['/memory/personal?section=' + section + (scope ? '&scope=' + scope : '')]}
      >
        <App>
          <LinkeeMemWorkspace librariesOnly={false} />
        </App>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  api.scopes.mockResolvedValue(
    kinds.map((kind) => ({ kind, id: kind + '-scope', label: kind, writable: kind !== 'global' }))
  );
  api.read.mockResolvedValue({
    memory: { text: '# 正文\n\n先写结论' },
    revision: 3,
    enabled: true,
    private: false,
    updatedAt: '2026-10-11T00:00:00Z'
  });
  api.save.mockResolvedValue({ revision: 4, replayed: false });
});
it.each(kinds)(
  '%s opens the scoped Markdown directly and respects the write grant',
  async (kind) => {
    page(kind);
    await screen.findByRole('heading', { name: '正文' });
    expect(api.read).toHaveBeenCalledWith(
      { kind, id: kind + '-scope' },
      { signal: expect.any(AbortSignal) }
    );
    expect(
      screen.getByRole('heading', {
        name: ['personal', 'global'].includes(kind) ? kindLabels[kind] : kind
      })
    ).toBeTruthy();
    expect(screen.getAllByText('先写结论').length).toBeGreaterThan(0);
    expect(screen.getByText(/用于会话/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加记忆' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '记忆标题' })).toBeNull();
    if (kind === 'global') {
      expect(screen.queryByRole('button', { name: '编辑记忆' })).toBeNull();
      expect(screen.getByRole('button', { name: '版本历史' }).hasAttribute('disabled')).toBe(false);
      return;
    }
    fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
    fireEvent.change(screen.getByLabelText('记忆正文'), {
      target: { value: '# 正文\n\n更新同一份 Markdown' }
    });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /保\s*存/ }));
    await waitFor(() =>
      expect(api.save).toHaveBeenCalledWith({
        commandId: expect.any(String),
        expectedRevision: 3,
        scope: { kind, id: kind + '-scope' },
        memory: { text: '# 正文\n\n更新同一份 Markdown' },
        enabled: true,
        private: false
      })
    );
  }
);
const method = ':::keeco-method\n方法 · 交接复核\n场景 · 试点复盘、交接检查\n\n逐项核对。\n:::';
const second = ':::keeco-method\n方法 · 周报\n场景 · 进度汇报\n\n先写结论。\n:::';
const teamText = '# 约定\n\n' + method + '\n\n保留其他正文。\n\n' + second;
const teamMemory = {
  revision: 4,
  enabled: false,
  private: false,
  updatedAt: null,
  memory: { text: teamText }
};

it.each(['team', 'personal'])(
  'preserves stored Markdown in %s memory without an extension',
  async (kind) => {
    api.read.mockResolvedValue(teamMemory);
    page(kind);
    await screen.findByRole('heading', { name: '约定' });
    expect(screen.getByText(/方法 · 交接复核/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
    expect((screen.getByLabelText('记忆正文') as HTMLTextAreaElement).value).toBe(teamText);
  }
);
it('offers only the first write when the scope has never stored a revision', async () => {
  api.read.mockResolvedValue({
    memory: { text: '' },
    revision: 0,
    enabled: true,
    private: false,
    updatedAt: null
  });
  page();
  expect(await screen.findByRole('button', { name: '添加记忆' })).toBeTruthy();
  expect(screen.queryByRole('list', { name: '文件列表' })).toBeNull();
  expect(screen.queryByText('更多操作')).toBeNull();
  expect(screen.queryByRole('button', { name: '版本历史' })).toBeNull();
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.getByRole('button', { name: '添加记忆' })).toBeTruthy();
});
it('searches the open document, keeping the matching heading and clearing the query in place', async () => {
  page();
  await screen.findByRole('heading', { name: '正文' });
  const search = screen.getByRole('searchbox', { name: '搜索记忆' });
  fireEvent.change(search, { target: { value: '结论' } });
  expect(screen.getByRole('heading', { name: '正文' })).toBeTruthy();
  expect(screen.getByText('先写结论')).toBeTruthy();
  fireEvent.change(search, { target: { value: '不存在的词' } });
  expect(screen.getByText('没有匹配的记忆')).toBeTruthy();
  expect(screen.queryByText('先写结论')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
  expect(screen.getByText('先写结论')).toBeTruthy();
});
it('never substitutes a different project for an unavailable concrete link', async () => {
  page('project', 'unavailable');
  expect(await screen.findByText('当前记忆范围不可用')).toBeTruthy();
  expect(api.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
  expect(await screen.findByRole('link', { name: 'project' })).toBeTruthy();
  expect(api.read).not.toHaveBeenCalled();
});
it('retains a draft on failure and sends the revision that the user edited', async () => {
  api.save.mockRejectedValue(new Error('保存失败'));
  page();
  await screen.findByRole('heading', { name: '正文' });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '保留草稿' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /保\s*存/ }));
  await screen.findByRole('alert');
  expect((screen.getByLabelText('记忆正文') as HTMLTextAreaElement).value).toBe('保留草稿');
  expect(api.save.mock.calls[0]![0]).toHaveProperty('expectedRevision', 3);
});
it('explains an absent team without requiring organization membership', async () => {
  api.scopes.mockResolvedValue([
    { kind: 'personal', id: 'own', label: '个人记忆', writable: true }
  ]);
  page('team', '');
  expect((await screen.findByText('尚未加入团队')).closest('.content-state--fill')).toBeTruthy();
  // Scopes are the list state's selector, not sibling tabs of the content types.
  fireEvent.click(screen.getByRole('button', { name: '全部记忆' }));
  expect(await screen.findByRole('link', { name: '个人记忆' })).toBeTruthy();
});
it('lets the user compare the latest revision and merge without losing a conflicting draft', async () => {
  api.save.mockRejectedValueOnce(new Error('版本冲突'));
  page();
  await screen.findByRole('heading', { name: '正文' });
  fireEvent.click(screen.getByRole('button', { name: '编辑记忆' }));
  fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '我的草稿' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /保\s*存/ }));
  await screen.findByRole('alert');
  api.read.mockResolvedValueOnce({
    memory: { text: '另一份修改' },
    revision: 4,
    enabled: true,
    private: false,
    updatedAt: null
  });
  fireEvent.click(screen.getByRole('button', { name: '对照最新版本' }));
  await screen.findByText('另一份修改');
  fireEvent.click(screen.getByRole('button', { name: '基于最新版本继续编辑' }));
  expect((screen.getByLabelText('记忆正文') as HTMLTextAreaElement).value).toBe('我的草稿');
  fireEvent.change(screen.getByLabelText('记忆正文'), {
    target: { value: '另一份修改\n我的草稿' }
  });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /保\s*存/ }));
  await waitFor(() =>
    expect(api.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedRevision: 4, memory: { text: '另一份修改\n我的草稿' } })
    )
  );
});
it('restores the selected resource from the URL after remounting the page', async () => {
  api.scopes.mockResolvedValue([
    { kind: 'project', id: 'first', label: '项目甲', writable: true },
    { kind: 'project', id: 'second', label: '项目乙', writable: true }
  ]);
  const view = page('project', '');
  const card = await screen.findByRole('link', { name: '项目乙' });
  expect(api.read).not.toHaveBeenCalled();
  fireEvent.click(card);
  await waitFor(() =>
    expect(api.read).toHaveBeenLastCalledWith(
      { kind: 'project', id: 'second' },
      { signal: expect.any(AbortSignal) }
    )
  );
  fireEvent.click(await screen.findByRole('button', { name: '返回列表' }));
  expect(await screen.findByRole('link', { name: '项目乙' })).toBe(document.activeElement);
  view.unmount();
  api.read.mockClear();
  page('project', 'second');
  await screen.findByRole('heading', { name: '正文' });
  expect(api.read).toHaveBeenCalledWith(
    { kind: 'project', id: 'second' },
    { signal: expect.any(AbortSignal) }
  );
  expect(api.read).not.toHaveBeenCalledWith({ kind: 'project', id: 'first' }, expect.anything());
});

it('marks a private memory in the document header, matching the recall preview', async () => {
  api.read.mockResolvedValue({
    memory: { text: '# 正文\n\n只给我看' },
    revision: 3,
    enabled: true,
    private: true,
    updatedAt: '2026-10-11T00:00:00Z'
  });
  page();
  await screen.findByRole('heading', { name: '正文' });
  // The recall preview and call records mark a private memory with "私密"; the
  // document header must not present it as an ordinary shared memory.
  expect(screen.getByText(/私密/)).toBeTruthy();
});

it('keeps a cleared document’s history reachable without offering an empty recall preview', async () => {
  api.read.mockResolvedValue({
    memory: { text: '' },
    revision: 4,
    enabled: false,
    private: true,
    updatedAt: null
  });
  page();
  expect(await screen.findByRole('button', { name: '版本历史' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '使用预览' })).toBeNull();
});
