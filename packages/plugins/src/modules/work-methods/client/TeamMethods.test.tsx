import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TeamWorkspace } from './TeamMethods';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { kind: 'local-owner', ownerId: 'owner' } })
}));
const api = vi.hoisted(() => ({ scopes: vi.fn(), read: vi.fn(), save: vi.fn() }));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiQuery: async (path: string, options: { query?: unknown; signal?: AbortSignal }) => {
    if (path === '/api/v1/memory/scopes') return { scopes: await api.scopes() };
    if (path === '/api/v1/memory/document')
      return api.read(options.query, { signal: options.signal });
    throw new Error(path);
  },
  apiCommand: (path: string, input: unknown) => {
    if (path !== '/api/v1/memory/document') throw new Error(path);
    return api.save(input);
  }
}));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));

function page(scope = 'team-scope') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/market/methods?section=team&scope=' + scope]}>
        <TeamWorkspace />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  api.scopes.mockResolvedValue([{ kind: 'team', id: 'team-scope', label: 'team', writable: true }]);
  api.save.mockResolvedValue({ revision: 4, replayed: false });
});
it('does not read a personal or missing scope through a team link', async () => {
  api.scopes.mockResolvedValue([
    { kind: 'personal', id: 'owner', label: 'personal', writable: true }
  ]);
  page('owner');
  await screen.findByText('当前记忆范围不可用');
  expect(api.read).not.toHaveBeenCalled();
  expect(api.save).not.toHaveBeenCalled();
});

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

it('adds a team method without rewriting the existing Markdown or changing visibility', async () => {
  api.read.mockResolvedValue(teamMemory);
  page();
  fireEvent.click(await screen.findByRole('button', { name: '添加工作方法' }));
  const editor = within(screen.getByRole('dialog'));
  const save = editor.getByRole('button', { name: /保\s*存/ });
  expect(save.hasAttribute('disabled')).toBe(true);
  fireEvent.change(editor.getByLabelText('标题'), { target: { value: '证据核实' } });
  fireEvent.change(editor.getByLabelText('适用场景'), { target: { value: '投标, 项目评审' } });
  fireEvent.change(editor.getByLabelText('具体做法'), { target: { value: '第一步\n:::\n第二步' } });
  expect(save.hasAttribute('disabled')).toBe(true);
  fireEvent.change(editor.getByLabelText('具体做法'), {
    target: { value: '先核实。\n然后记录。' }
  });
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.save).toHaveBeenCalledWith({
      commandId: expect.any(String),
      expectedRevision: 4,
      enabled: false,
      private: false,
      scope: { kind: 'team', id: 'team-scope' },
      memory: {
        text:
          teamText +
          '\n\n:::keeco-method\n方法 · 证据核实\n场景 · 投标、项目评审\n\n先核实。\n然后记录。\n:::'
      }
    })
  );
});
it('locates an unchanged method again after a conflict and preserves the newer body and revision', async () => {
  const newer = '新段落\n\n' + teamText;
  api.read.mockResolvedValueOnce(teamMemory).mockResolvedValue({
    ...teamMemory,
    revision: 5,
    memory: { text: newer }
  });
  api.save.mockRejectedValueOnce(new Error('版本冲突'));
  page();
  fireEvent.click(await screen.findByRole('button', { name: '编辑交接复核' }));
  const editor = within(screen.getByRole('dialog'));
  fireEvent.change(editor.getByLabelText('具体做法'), {
    target: { value: '按交接清单逐项复核。' }
  });
  fireEvent.click(editor.getByRole('button', { name: /保\s*存/ }));
  fireEvent.click(await editor.findByRole('button', { name: '对照最新版本' }));
  fireEvent.click(await editor.findByRole('button', { name: '基于最新版本继续编辑' }));
  fireEvent.click(editor.getByRole('button', { name: /保\s*存/ }));
  await waitFor(() =>
    expect(api.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedRevision: 5,
        memory: { text: newer.replace('逐项核对。', '按交接清单逐项复核。') }
      })
    )
  );
});
it('keeps the draft without overwriting a concurrently changed team method', async () => {
  api.read.mockResolvedValueOnce(teamMemory).mockResolvedValue({
    ...teamMemory,
    revision: 5,
    memory: { text: teamText.replace('逐项核对。', '其他管理员的修改。') }
  });
  api.save.mockRejectedValueOnce(new Error('版本冲突'));
  page();
  fireEvent.click(await screen.findByRole('button', { name: '编辑交接复核' }));
  const editor = within(screen.getByRole('dialog'));
  fireEvent.change(editor.getByLabelText('具体做法'), { target: { value: '我的修改。' } });
  fireEvent.click(editor.getByRole('button', { name: /保\s*存/ }));
  fireEvent.click(await editor.findByRole('button', { name: '对照最新版本' }));
  const apply = await editor.findByRole('button', { name: '基于最新版本继续编辑' });
  expect(apply.hasAttribute('disabled')).toBe(true);
  expect(editor.getByDisplayValue('我的修改。')).toBeTruthy();
  expect(api.save).toHaveBeenCalledTimes(1);
});
it('removes just the selected method after confirmation', async () => {
  api.read.mockResolvedValue(teamMemory);
  page();
  fireEvent.click(await screen.findByRole('button', { name: '移除工作方法「周报」' }));
  expect(api.save).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /移\s*除/ }));
  await waitFor(() =>
    expect(api.save).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 4,
        memory: { text: teamText.replace(second, '') }
      })
    )
  );
});
it('shows an organization through its read-only team scope and lets a member find a method', async () => {
  api.scopes.mockResolvedValue([
    { kind: 'team', id: 'org-id', label: '示例企业', writable: false }
  ]);
  api.read.mockResolvedValue(teamMemory);
  page('org-id');
  const methods = within(await screen.findByRole('region', { name: '团队工作方法' }));
  expect(screen.getByRole('heading', { name: '示例企业' })).toBeTruthy();
  expect(api.read).toHaveBeenCalledWith(
    { kind: 'team', id: 'org-id' },
    { signal: expect.any(AbortSignal) }
  );
  expect(methods.getByText('周报')).toBeTruthy();
  expect(methods.queryByRole('button')).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '试点复盘' } });
  await waitFor(() => expect(methods.queryByText('周报')).toBeNull());
  expect(methods.getByText('逐项核对。')).toBeTruthy();
  expect(screen.queryByText('没有匹配的记忆')).toBeNull();
});
