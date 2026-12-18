import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import PlatformSandboxesPage from './PlatformSandboxesPage';

const lane = {
  sandboxId: 'local',
  kind: 'execution-lane',
  provider: 'os-isolated-process',
  status: 'active',
  capabilities: ['local.echo']
};

const checks = ['os-isolation', 'network-policy', 'cleanup'].map((name) => ({
  name,
  status: 'ok'
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mountLane(diagnose: () => Response) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input), location.origin);
    switch (url.pathname) {
      case '/api/center/v1/sandboxes':
        return Response.json({ sandboxes: [lane] });
      case '/api/center/v1/sandboxes/detail':
        return Response.json(lane);
      case '/api/center/v1/sandboxes/diagnose':
        return diagnose();
      default:
        throw new Error(url.pathname);
    }
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/center/sandboxes']}>
      <QueryClientProvider client={client}>
        <PlatformSandboxesPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

it('keeps the last success separate from a failed diagnostic and retries the selected lane', async () => {
  let attempts = 0;
  mountLane(() =>
    ++attempts === 2
      ? Response.json({ error: { code: 'unavailable' } }, { status: 503 })
      : Response.json({ sandboxId: lane.sandboxId, checks })
  );
  fireEvent.click(await screen.findByRole('button', { name: '运行诊断' }));
  await screen.findByText('全部检查已通过');
  fireEvent.click(within(screen.getByRole('dialog')).getByText('关闭'));
  fireEvent.click(await screen.findByRole('button', { name: '运行诊断' }));
  await screen.findByText('未能获取本次诊断结果');
  expect(screen.getByText('最近成功')).toBeTruthy();
  expect(screen.queryByText('全部检查已通过')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新诊断' }));
  await screen.findByText('全部检查已通过');
  expect(attempts).toBe(3);
});

it('rejects incomplete check results and lets the user return to the list', async () => {
  mountLane(() => Response.json({ sandboxId: lane.sandboxId, checks: checks.slice(1) }));
  fireEvent.click(await screen.findByRole('button', { name: '运行诊断' }));
  await screen.findByText('未能获取本次诊断结果');
  expect(screen.queryByText('最近成功')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
  await screen.findByRole('button', { name: '查看详情 · 运行方式' });
});

it('hides execution details after access is denied', async () => {
  mountLane(() => Response.json({ error: { code: 'forbidden' } }, { status: 403 }));
  fireEvent.click(await screen.findByRole('button', { name: '查看详情 · 运行方式' }));
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: '运行诊断' })
  );
  await screen.findByText('当前账号没有查看权限');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('运行方式')).toBeNull();
});
