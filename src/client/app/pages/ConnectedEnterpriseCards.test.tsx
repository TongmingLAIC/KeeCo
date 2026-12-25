import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { ConnectedEnterpriseCards } from './ConnectedEnterpriseCards';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const mount = (enterprises = [{ id: 'enterprise', name: '测试企业' }]) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectedEnterpriseCards
        connection={{
          id: 'connection',
          accountId: 'person',
          deviceId: 'device',
          baseUrl: 'https://example.test',
          state: 'connected',
          availability: 'available',
          enterprises
        }}
      />
    </QueryClientProvider>
  );
it('shows inline enterprise resources and service billing links without billing requests', async () => {
  request.mockImplementation(async (path) =>
    path.endsWith('/summary')
      ? {
          enterprises: [
            {
              tenantId: 'enterprise',
              tenantName: '测试企业',
              kind: 'organization',
              status: 'not_configured',
              usage: [{ currency: 'CNY', tokens: '105', cost: '0.0025', calls: '1' }]
            }
          ]
        }
      : {
          models: [
            {
              id: 'model',
              name: '授权模型',
              providerName: '提供方',
              source: { id: 'enterprise', name: '测试企业', kind: 'organization' }
            }
          ],
          agents: []
        }
  );
  const { container } = mount();
  expect(container.querySelectorAll('.loading-logo')).toHaveLength(1);
  expect(screen.getByRole('button', { name: '刷新测试企业资源' }).hasAttribute('disabled')).toBe(
    true
  );
  expect(await screen.findByRole('button', { name: '模型1' })).toBeTruthy();
  expect(screen.queryByText('未设置企业额度')).toBeNull();
  expect(request.mock.calls.some(([path]) => path.endsWith('/summary'))).toBe(false);
  expect(await screen.findByText('授权模型')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: '在企业服务查看测试企业的 Token 用量' }).getAttribute('href')
  ).toBe('https://example.test/profile/token');
  expect(
    screen.getByRole('link', { name: '在企业服务查看测试企业的费用账单' }).getAttribute('href')
  ).toBe('https://example.test/profile/billing');
  fireEvent.click(screen.getByRole('button', { name: '智能体0' }));
  expect(screen.getByText('暂无获授权的智能体')).toBeTruthy();
});
it('does not invent an empty balance when remote reads fail', async () => {
  request.mockRejectedValue(Error('offline'));
  mount();
  expect(await screen.findByText('授权资源暂时无法读取')).toBeTruthy();
  expect(screen.queryByText('本月暂无已完成的企业资源调用')).toBeNull();
});

it('removes cached grants after a failed refresh', async () => {
  request.mockResolvedValue({
    models: [
      {
        id: 'model',
        name: '已撤回前的模型',
        source: { id: 'enterprise', name: '测试企业', kind: 'organization' }
      }
    ],
    agents: []
  });
  mount();
  expect(await screen.findByText('已撤回前的模型')).toBeTruthy();
  request.mockRejectedValue(Error('authorization unavailable'));
  fireEvent.click(screen.getByRole('button', { name: '刷新测试企业资源' }));
  await waitFor(() => expect(screen.queryByText('已撤回前的模型')).toBeNull());
  expect(screen.getByText('授权资源暂时无法读取')).toBeTruthy();
});

it('names every granted resource kind and an unknown kind in Chinese', async () => {
  request.mockResolvedValue({
    models: [],
    speechModels: [{ id: 'voice', name: '授权语音模型', source: { id: 'enterprise' } }],
    agents: [],
    mcp: [{ id: 'mcp', name: '授权 MCP', source: { id: 'enterprise' } }],
    directories: [{ id: 'dir', name: '企业通讯录条目', source: { id: 'enterprise' } }],
    agentGroups: [
      {
        id: '0192f6a1-aaaa-7d4e-8a2c-4d5e6f7a8390',
        name: '授权智能体群',
        version: 1,
        members: [],
        source: { id: 'enterprise', name: '测试企业', kind: 'organization' }
      }
    ],
    futureKind: [{ id: 'future', name: '未来资源', source: { id: 'enterprise' } }]
  });
  mount();
  expect(await screen.findByRole('button', { name: '语音模型1' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'MCP 服务1' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '企业通讯录1' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '智能体群1' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '其他资源1' })).toBeTruthy();
  expect(screen.queryByText('speechModels')).toBeNull();
  expect(screen.queryByText('futureKind')).toBeNull();
});

it('resets the resource filter and search when switching enterprises', async () => {
  request.mockResolvedValue({
    models: [{ id: 'm', name: '第二企业模型', source: { id: 'second' } }],
    agents: [{ id: 'a', name: '第一企业智能体', source: { id: 'enterprise' } }]
  });
  mount([
    { id: 'enterprise', name: '第一企业' },
    { id: 'second', name: '第二企业' }
  ]);
  await screen.findByRole('button', { name: '智能体1' });
  fireEvent.click(screen.getByRole('button', { name: '智能体1' }));
  fireEvent.change(screen.getByLabelText('搜索第一企业授权资源'), { target: { value: '无匹配' } });
  expect(screen.getByText('没有匹配的资源')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '第二企业' }));
  expect(await screen.findByText('第二企业模型')).toBeTruthy();
  expect((screen.getByLabelText('搜索第二企业授权资源') as HTMLInputElement).value).toBe('');
  expect(screen.getByRole('button', { name: '模型1' }).getAttribute('aria-pressed')).toBe('true');
});
