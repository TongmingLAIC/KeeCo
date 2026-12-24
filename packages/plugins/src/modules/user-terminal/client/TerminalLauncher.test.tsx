import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
const api = vi.hoisted(() => ({ query: vi.fn(), command: vi.fn(), unavailable: [] as string[] }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { unavailableFeatures: api.unavailable } })
}));
vi.mock('@keeco/shared/api/client', () => ({ apiQuery: api.query, apiCommand: api.command }));
import { TerminalLauncher } from './TerminalLauncher';
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  api.unavailable = [];
});
it('does not expose or query local terminals when the host has no terminal owner', () => {
  api.unavailable = ['userTerminals'];
  const view = render(<TerminalLauncher target={{}} onOpen={() => true} />);
  expect(view.container.textContent).toBe('');
  expect(api.query).not.toHaveBeenCalled();
});
it.each([true, false])(
  'preserves uncertain creation requests and retries confirmed refusal (%s)',
  async (known) => {
    api.query.mockImplementation(async (path: string) =>
      path.endsWith('/environment')
        ? { available: true, directory: '/isolated', shells: [{ path: '/bin/zsh', name: 'zsh' }] }
        : { terminals: [] }
    );
    api.command.mockRejectedValueOnce(
      known
        ? new ApiError(429, 'capacity', { error: { code: 'terminal_limit' } })
        : new ApiError(0, 'network')
    );
    api.command.mockResolvedValueOnce({
      id: '019a1563-a123-7000-8000-000000000001',
      title: '终端'
    });
    const open = vi.fn(() => true);
    render(
      <App>
        <TerminalLauncher target={{}} onOpen={open} />
      </App>
    );
    expect(screen.queryByRole('alert')).toBeNull();
    const button = await screen.findByRole('button', { name: '新建终端' });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(api.command).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const first = api.command.mock.calls[0]![1].requestKey;
    const second = api.command.mock.calls[1]![1].requestKey;
    expect(first === second).toBe(!known);
  }
);

it.each(['unavailable', 'failed'])(
  'keeps an actionable retry when capability is %s',
  async (state) => {
    if (state === 'failed') api.query.mockRejectedValue(new ApiError(503, 'unavailable'));
    else api.query.mockResolvedValue({ available: false, shells: [], reason: 'unavailable' });
    render(<TerminalLauncher target={{}} onOpen={() => true} />);
    await waitFor(() => expect(api.query).toHaveBeenCalled());
    await screen.findByText('重新检查');
    expect(screen.getByRole('button', { name: '新建终端' }).hasAttribute('disabled')).toBe(true);
    api.query.mockResolvedValue({
      available: true,
      directory: '/isolated',
      shells: [{ path: '/bin/zsh', name: 'zsh' }]
    });
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '新建终端' }).hasAttribute('disabled')).toBe(false)
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  }
);

it('drops a stale refusal once a re-check starts', async () => {
  api.query.mockRejectedValueOnce(new ApiError(503, '重检前不可用'));
  render(<TerminalLauncher target={{}} onOpen={() => true} />);
  await screen.findByText('重检前不可用');
  api.query.mockImplementation(() => new Promise(() => {}));
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await waitFor(() => expect(screen.queryByText('重检前不可用')).toBeNull());
  expect(screen.getByText('正在检查本机终端…')).toBeTruthy();
});

it('reopens an existing terminal through a visible menu without creating another process', async () => {
  const info = { id: '019a1563-a123-7000-8000-000000000001', title: '构建终端', state: 'running' };
  api.query.mockImplementation(async (path: string) =>
    path.endsWith('/environment')
      ? { available: true, directory: '/isolated', shells: [{ path: '/bin/zsh', name: 'zsh' }] }
      : { terminals: [info] }
  );
  const open = vi.fn(() => true);
  render(<TerminalLauncher target={{}} onOpen={open} />);
  const menu = screen.getByRole('button', { name: '选择 shell 或打开已有终端' });
  await waitFor(() => expect(menu.hasAttribute('disabled')).toBe(false));
  fireEvent.click(menu);
  fireEvent.click(await screen.findByRole('menuitem', { name: '打开 构建终端' }));
  expect(open).toHaveBeenCalledWith(info);
  expect(api.command).not.toHaveBeenCalled();
});
