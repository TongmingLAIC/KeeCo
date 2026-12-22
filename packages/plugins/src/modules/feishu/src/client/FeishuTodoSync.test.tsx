import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand } from '@keeco/shared/api/client';
import type { FeishuPermissionReport } from '@keeco/contracts';
import { FeishuTodoSync } from './FeishuTodoSync';
import { syncPath, useFeishuTodoSync } from './useFeishuTodoSync';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { kind: 'account', accountId: 'my-account', tenantId: 'tenant' }
  })
}));
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn() }));
const installation = '0195fda1-af62-7c09-9c4a-c67ac6bb3353';
const connectionId = 'connection-test';
const item = { todoId: 'my-todo', title: 'My private task', guid: 'test_guid' };
const local = { title: item.title, completed: false, due: null };
const report: FeishuPermissionReport = {
  selectedId: connectionId,
  identities: [],
  features: [],
  scopeTitles: {},
  platform: { status: 'unavailable' },
  userBinding: { connectionId, appId: 'test', authMethod: 'oauth-pkce', grantedScopes: [] },
  account: { status: 'active', label: 'Test', scopes: ['task:task:read', 'task:task:writeonly'] }
};
function Runtime() {
  useFeishuTodoSync();
  return <FeishuTodoSync installation={installation} report={report} />;
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});
it('requires comparison and explicit conflict choices before polling, and stops on request', async () => {
  const command = vi.mocked(apiCommand);
  let enabled = false;
  command.mockImplementation(async (_path, payload) => {
    switch ((payload as { action: string }).action) {
      case 'list':
        return {
          candidates: [item],
          links: enabled ? [{ ...item, connectionId, status: 'synced', id: 'a' }] : []
        };
      case 'preview':
        return {
          version: 'approved',
          local,
          feishu: { ...local, title: 'Remote task' },
          merged: local,
          conflicts: ['title']
        };
      case 'apply':
        enabled = true;
        return { enabled };
      case 'tick':
        return { enabled };
      case 'disable':
        enabled = false;
        return { enabled };
      default:
        throw Error('Unexpected call');
    }
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Runtime />
    </QueryClientProvider>
  );
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '管理同步' }));
  fireEvent.click(await screen.findByRole('button', { name: '核对差异' }));
  const confirm = await screen.findByRole('button', { name: '确认并开启双向同步' });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole('switch', { name: '允许本机后台同步' })).toBeNull();
  expect(enabled).toBe(false);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '标题' }));
  fireEvent.click(await screen.findByText('保留飞书的值'));
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(syncPath(installation), {
      action: 'apply',
      todoId: item.todoId,
      connectionId,
      choice: { title: 'feishu' },
      version: 'approved'
    })
  );
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      syncPath(installation),
      { action: 'tick' },
      { signal: expect.any(AbortSignal) }
    )
  );
  expect(JSON.stringify(localStorage)).not.toContain(item.title);
  expect(JSON.stringify(localStorage)).not.toContain(connectionId);
  fireEvent.click(await screen.findByRole('button', { name: '停止同步' }));
  await waitFor(() => expect(JSON.stringify(localStorage)).not.toContain(installation));
  expect(command).toHaveBeenCalledWith(syncPath(installation), { action: 'disable', id: 'a' });
  fireEvent.focus(window);
  expect(
    command.mock.calls.filter(([, input]) => (input as { action: string }).action === 'tick')
  ).toHaveLength(1);
});
it('FS-R009: reviews a missing task link and restores it without starting synchronization', async () => {
  const command = vi.mocked(apiCommand);
  let restored = false;
  command.mockImplementation(async (_path, payload) => {
    switch ((payload as { action: string }).action) {
      case 'list':
        return {
          candidates: restored ? [item] : [],
          links: [
            {
              id: 'pair',
              todoId: item.todoId,
              guid: item.guid,
              connectionId,
              restorable: !restored,
              status: 'unavailable'
            }
          ]
        };
      case 'preview-link':
        return {
          version: 'reviewed',
          localTitle: item.title,
          remoteTitle: '核对预算',
          guid: item.guid
        };
      case 'restore-link':
        restored = true;
        return { enabled: true, changed: true };
      case 'tick':
        return { enabled: true };
      default:
        throw Error('Unexpected call');
    }
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Runtime />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '管理同步' }));
  const review = await screen.findByRole('button', { name: '恢复飞书任务链接' });
  expect(screen.queryByText(item.title)).toBeNull();
  fireEvent.click(review);
  const confirm = await screen.findByRole('button', { name: '确认恢复链接' });
  expect(screen.getByText(/核对预算/)).toBeTruthy();
  expect(screen.getByText(/My private task/)).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(restored).toBe(false);
  fireEvent.click(confirm);
  await screen.findByRole('button', { name: '核对差异' });
  expect(command).toHaveBeenCalledWith(syncPath(installation), {
    action: 'restore-link',
    id: 'pair',
    connectionId,
    version: 'reviewed'
  });
  expect(
    command.mock.calls.map(([, payload]) => (payload as { action: string }).action)
  ).not.toContain('apply');
});

it('enables background work only when the host offers it and the user opts in', async () => {
  const command = vi.mocked(apiCommand);
  command
    .mockResolvedValueOnce({ links: [], candidates: [item] })
    .mockResolvedValueOnce({
      version: 'preview',
      local,
      feishu: local,
      merged: local,
      conflicts: [],
      background: false
    })
    .mockResolvedValue({ enabled: false, links: [], candidates: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Runtime />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '管理同步' }));
  fireEvent.click(await screen.findByRole('button', { name: '核对差异' }));
  const toggle = await screen.findByRole('switch', { name: '允许本机后台同步' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '确认并开启双向同步' }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(syncPath(installation), {
      action: 'apply',
      todoId: item.todoId,
      connectionId,
      choice: {},
      background: true,
      version: 'preview'
    })
  );
});
