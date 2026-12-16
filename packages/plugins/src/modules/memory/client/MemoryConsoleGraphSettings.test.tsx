import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import type { MemoryConsoleGraphAccess } from '../public';
import { MemoryConsoleGraphSettings } from './MemoryConsoleGraphSettings';

vi.mock('@keeco/shared/api/client', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
const endpoint = 'https://memory.example/admin/graph?full=1&workspace=team-a';
const target = { endpoint, profile: 'team-a', revision: 'r1' };
const base = '/api/v1/standard-plugins/mcp-registrations/test/console-graph';

function openSettings() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryConsoleGraphSettings identity="owner" installationId="test" />
    </QueryClientProvider>
  );
  expect(apiGet).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('只读控制台图谱授权'));
}

it('confirms the resolved workspace and exact request before granting or revoking console graph access', async () => {
  let grant: MemoryConsoleGraphAccess['grant'] = null;
  vi.mocked(apiGet)
    .mockReset()
    .mockImplementation(async () => ({ target, grant }) as never);
  vi.mocked(apiCommand)
    .mockReset()
    .mockImplementation(async (_path, body) => {
      grant =
        (body as { action: string }).action === 'authorize'
          ? { id: 'grant-1', endpoint, profile: target.profile, active: true }
          : null;
      return { ok: true } as never;
    });
  openSettings();
  await screen.findByText('GET ' + endpoint);
  expect(screen.getByText('team-a')).toBeTruthy();
  const input = screen.getByLabelText<HTMLInputElement>('控制台 Bearer 令牌');
  expect(input.type).toBe('password');
  expect(input.value).toBe('');
  const button = screen.getByRole('button', { name: '授权读取图谱' });
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.change(input, { target: { value: 'separate-console-example' } });
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByText('已授权读取此工作区的图谱');
  expect(apiCommand).toHaveBeenCalledWith(base, {
    action: 'authorize',
    ...target,
    expectedId: null,
    token: 'separate-console-example'
  });
  fireEvent.click(await screen.findByRole('button', { name: '更换控制台令牌' }));
  expect(screen.getByLabelText<HTMLInputElement>('控制台 Bearer 令牌').value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '撤销只读图谱授权' }));
  const dialog = await screen.findByRole('dialog', { name: '撤销只读图谱授权？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '撤销授权' }));
  await screen.findByText('已撤销只读图谱授权');
  expect(apiCommand).toHaveBeenLastCalledWith(base, { action: 'revoke', expectedId: 'grant-1' });
  await screen.findByText('未授权');
});

it('clears entered credentials on a stale approval or when closing the disclosure', async () => {
  vi.mocked(apiGet)
    .mockReset()
    .mockResolvedValue({
      target,
      grant: {
        id: 'old',
        endpoint,
        profile: target.profile,
        active: false
      }
    } as never);
  vi.mocked(apiCommand)
    .mockReset()
    .mockRejectedValue(new ApiError(409, 'Conflict', { error: { code: 'console_grant_changed' } }));
  openSettings();
  const warning = await screen.findByText('图谱授权已失效，请重新确认当前工作区和读取地址。');
  expect(warning).toBeTruthy();
  const token = () => screen.getByLabelText<HTMLInputElement>('控制台 Bearer 令牌');
  fireEvent.change(token(), { target: { value: 'temporary-console-example' } });
  fireEvent.click(screen.getByRole('button', { name: '授权读取图谱' }));
  await screen.findByText('连接或授权已变更，请重新核对工作区和读取地址。');
  expect(token().value).toBe('');
  expect(apiGet).toHaveBeenCalledTimes(2);
  fireEvent.change(token(), { target: { value: 'unsubmitted-example' } });
  const details = screen.getByText('只读控制台图谱授权').parentElement!;
  fireEvent.click(screen.getByText('只读控制台图谱授权'));
  fireEvent(details, new Event('toggle'));
  expect(screen.queryByLabelText('控制台 Bearer 令牌')).toBeNull();
  fireEvent.click(screen.getByText('只读控制台图谱授权'));
  await screen.findByLabelText('控制台 Bearer 令牌');
  expect(token().value).toBe('');
});

it.each([
  [
    'https://platform.tlaic.ac.cn/linkeemem-admin/api/workspaces/team-a/view/graph?full=1',
    'LinkeeMemAdmin 登录会话令牌',
    '填写管理员登录 LinkeeMemAdmin 时由登录接口返回的 token。会话过期后，请重新登录并在此更换令牌。'
  ],
  [
    'https://platform.tlaic.ac.cn/linkeemem/admin/graph?full=1&workspace=team-a',
    'LinkeeMem 个人库共享令牌',
    '填写打开 LinkeeMem 个人控制台时使用的共享令牌。'
  ]
])('identifies the required credential when replacing a grant for %s', async (url, label, help) => {
  const registered = { ...target, endpoint: url };
  vi.mocked(apiGet)
    .mockReset()
    .mockResolvedValue({
      target: registered,
      grant: { id: 'grant-1', profile: registered.profile, endpoint: url, active: true }
    } as never);
  vi.mocked(apiCommand)
    .mockReset()
    .mockRejectedValue(
      new ApiError(409, 'Conflict', { error: { code: 'console_graph_unavailable' } })
    );
  openSettings();
  fireEvent.click(await screen.findByRole('button', { name: '更换控制台令牌' }));
  const input = screen.getByLabelText<HTMLInputElement>(label);
  expect(input.value).toBe('');
  expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(help);
  fireEvent.change(input, { target: { value: 'fixture-invalid-token' } });
  fireEvent.click(screen.getByRole('button', { name: '授权读取图谱' }));
  await screen.findByText('无法授权读取图谱，请核对工作区、令牌和服务版本后重新输入令牌。');
  expect(input.value).toBe('');
  expect(apiCommand).toHaveBeenCalledWith(base, {
    ...registered,
    action: 'authorize',
    expectedId: 'grant-1',
    token: 'fixture-invalid-token'
  });
});

it('allows the installer to revoke the saved graph grant while the workspace is offline', async () => {
  let grant: MemoryConsoleGraphAccess['grant'] = {
    id: 'offline',
    profile: target.profile,
    endpoint,
    active: false
  };
  vi.mocked(apiGet)
    .mockReset()
    .mockImplementation(async () => ({ target: null, grant }) as never);
  vi.mocked(apiCommand)
    .mockReset()
    .mockImplementation(async () => {
      grant = null;
      return { ok: true } as never;
    });
  openSettings();
  await screen.findByText('GET ' + endpoint);
  expect(screen.queryByLabelText('控制台 Bearer 令牌')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销只读图谱授权' }));
  const dialog = await screen.findByRole('dialog', { name: '撤销只读图谱授权？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '撤销授权' }));
  await screen.findByText('已撤销只读图谱授权');
  expect(apiCommand).toHaveBeenCalledWith(base, { action: 'revoke', expectedId: 'offline' });
});
