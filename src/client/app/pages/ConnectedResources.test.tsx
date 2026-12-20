import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { ConnectedResources } from './ConnectedResources';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
let connected = true;
const mount = (kind: 'models' | 'agents' = 'models') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConnectedResources kind={kind} />
    </QueryClientProvider>
  );
  return client;
};
beforeEach(() => {
  connected = true;
  request.mockReset();
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection')
      return {
        mode: 'local',
        connections: [
          {
            id: 'connection',
            accountId: 'account',
            deviceId: 'device',
            baseUrl: 'https://enterprise.example.test',
            state: connected ? 'connected' : 'revoked',
            availability: connected ? 'available' : 'stopped'
          }
        ]
      };
    if (path.endsWith('/catalog'))
      return {
        models: [
          {
            id: 'model',
            name: '企业模型',
            source: { id: 'enterprise', name: '示例企业', kind: 'organization' }
          }
        ],
        agents: []
      };
    if (path.endsWith('/model'))
      return {
        text: '{"answer":"模型回答"}',
        receipts: [
          {
            requestId: 'request',
            fundingKind: 'enterprise',
            fundingOwnerId: 'enterprise',
            costDecimal: '0.001000000000',
            currency: 'CNY',
            totalTokens: 12
          }
        ]
      };
    throw Error(path);
  });
});
it('sends only the explicitly entered text to the selected resource and renders the authoritative receipt', async () => {
  mount();
  fireEvent.click(await screen.findByRole('link', { name: /企业模型/ }));
  fireEvent.change(screen.getByLabelText('输入内容'), { target: { value: '简短问题' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(await screen.findByText('模型回答')).toBeTruthy();
  expect(screen.getByText('扣减来源：企业 · 示例企业')).toBeTruthy();
  expect(screen.getByText('12 tokens · ¥0.001')).toBeTruthy();
  expect(request).toHaveBeenCalledWith('/api/v1/account/resources/model', {
    method: 'POST',
    tolerate401: true,
    body: {
      connectionId: 'connection',
      input: {
        tenantId: 'enterprise',
        resourceId: 'model',
        messages: [{ role: 'user', text: '简短问题' }]
      }
    }
  });
});
it('blocks a previously opened resource after the connection is revoked without falling back to a personal model', async () => {
  const client = mount();
  fireEvent.click(await screen.findByRole('link', { name: /企业模型/ }));
  fireEvent.change(screen.getByLabelText('输入内容'), { target: { value: '撤销后不发送' } });
  connected = false;
  await client.invalidateQueries({ queryKey: ['account-connection'] });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true)
  );
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(request.mock.calls.some(([path]) => path.endsWith('/model'))).toBe(false);
});

it('asks for one Agent operation and sends only the displayed approval digest', async () => {
  const base = request.getMockImplementation()!;
  let approved = false;
  request.mockImplementation(async (path, options) => {
    if (path.endsWith('/catalog'))
      return {
        models: [],
        agents: [
          {
            id: 'agent',
            name: '企业助手',
            source: { id: 'enterprise', name: '示例企业', kind: 'organization' }
          }
        ]
      };
    if (path.endsWith('/agent')) return { executionId: 'execution' };
    if (path.endsWith('/result'))
      return {
        status: approved ? 'succeeded' : 'running',
        output: approved ? '完成' : null,
        receipts: [],
        approvals: approved
          ? []
          : [
              {
                callId: 'call',
                name: 'session.resource.read',
                arguments: { document: '本次材料', resourceId: 'internal-resource' },
                requestDigest: 'digest'
              }
            ]
      };
    if (path.endsWith('/approval')) {
      approved = true;
      return { outcome: 'decided' };
    }
    return base(path, options);
  });
  mount('agents');
  fireEvent.click(await screen.findByRole('link', { name: /企业助手/ }));
  fireEvent.change(screen.getByLabelText('输入内容'), { target: { value: '分析本次材料' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(await screen.findByText('智能体请求执行：读取资料')).toBeTruthy();
  expect(screen.getByText('文档 · 本次材料')).toBeTruthy();
  const details = screen.getByText(/internal-resource/).closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText('查看技术详情'));
  expect(details.open).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: '允许本次操作' }));
  expect(await screen.findByText('完成')).toBeTruthy();
  expect(request).toHaveBeenCalledWith('/api/v1/account/resources/approval', {
    method: 'POST',
    tolerate401: true,
    body: {
      connectionId: 'connection',
      input: {
        executionId: 'execution',
        callId: 'call',
        requestDigest: 'digest',
        decision: 'approved'
      }
    }
  });
});

it('filters connected resources without changing the selected enterprise', async () => {
  mount();
  await screen.findByRole('link', { name: /企业模型/ });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索授权模型' }), {
    target: { value: '不存在的模型' }
  });
  expect(screen.queryByRole('link', { name: /企业模型/ })).toBeNull();
  expect(screen.getByText('没有找到匹配的授权资源。')).toBeTruthy();
});
