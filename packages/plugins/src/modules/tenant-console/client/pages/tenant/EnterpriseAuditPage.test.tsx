import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ApiError, auditApi } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import EnterpriseAuditPage from './EnterpriseAuditPage';

vi.mock('@keeco/shared/api', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/api')>('@keeco/shared/api');
  return { ...actual, auditApi: { center: vi.fn(), tenant: vi.fn() } };
});

vi.mock('@keeco/shared/hooks', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/hooks')>('@keeco/shared/hooks');
  return {
    ...actual,
    useMembersGovernance: () => ({
      data: {
        members: [
          {
            id: 'user-lin',
            accountId: '019a1234-5678-7000-8000-000000000001',
            email: 'linxiao@example.com',
            displayName: '林晓'
          }
        ],
        teams: []
      }
    })
  };
});

const record = {
  id: '019a1234-5678-7000-8000-000000000005',
  tenantId: 'tenant-a',
  tenantName: '星河科技',
  actorId: '019a1234-5678-7000-8000-000000000001',
  actorEmail: 'linxiao@example.com',
  action: 'enterprise_code.issue',
  resourceType: 'enterprise_code',
  resourceId: '019a1234-5678-7000-8000-000000000003',
  expiresAt: '2026-11-07T03:30:00.000Z',
  createdAt: '2026-11-06T03:30:00.000Z'
};

function renderAudit(entry = '/tenant/audit?tid=tenant-a&auditAction=enterprise_code.issue') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={client}>
        <EnterpriseAuditPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
  return client;
}

it('names management sessions and shows unknown action codes only once', async () => {
  vi.mocked(auditApi.tenant).mockResolvedValue({
    data: [
      { ...record, action: 'account.management_session.issue', resourceType: 'management_session' },
      { ...record, id: '019a1234-5678-7000-8000-000000000006', action: 'future.event' }
    ],
    hasMore: false
  });
  renderAudit('/tenant/audit?tid=tenant-a');
  expect(await screen.findByRole('button', { name: '进入管理控制台' })).toBeTruthy();
  expect(screen.getByText('管理会话')).toBeTruthy();
  expect(screen.getAllByText('future.event')).toHaveLength(1);
});

it('reads one enterprise action exactly and restores that filter after the record', async () => {
  const tenant = vi.mocked(auditApi.tenant);
  tenant.mockImplementation(async (params) =>
    params?.id ? { data: [record], hasMore: false } : { data: [record], hasMore: false }
  );
  const client = renderAudit(
    '/tenant/audit?tid=tenant-a&auditAction=enterprise_code.issue&auditOffset=50'
  );
  expect(await screen.findByRole('button', { name: '生成成员邀请' })).toBeTruthy();
  expect(screen.getByText('enterprise_code.issue')).toBeTruthy();
  expect(screen.getByText(/成员停用与删除、资源授权和登录设置的修改不在此记录/)).toBeTruthy();
  expect(auditApi.center).not.toHaveBeenCalled();
  expect(tenant).toHaveBeenLastCalledWith({
    limit: 50,
    offset: 50,
    action: 'enterprise_code.issue'
  });
  expect(screen.getByText('林晓')).toBeTruthy();
  expect(screen.getByText('企业邀请码')).toBeTruthy();
  expect(screen.getByText('019a…0003')).toBeTruthy();
  expect(screen.queryByText(record.resourceId)).toBeNull();
  expect(screen.getByText(/当前第 2 页 · 每页最多 50 条/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /删除|修改|导出|清空/ })).toBeNull();
  const row = screen.getByRole('button', { name: '生成成员邀请' });
  fireEvent.click(row);
  const drawer = await screen.findByRole('dialog');
  expect(within(drawer).getByText('审计记录详情')).toBeTruthy();
  expect(await screen.findByText('星河科技')).toBeTruthy();
  expect(within(drawer).getByText('linxiao@example.com')).toBeTruthy();
  expect(within(drawer).getByRole('heading', { name: /审计记录详情.*生成成员邀请/ })).toBeTruthy();
  expect(screen.getByText(record.actorId)).toBeTruthy();
  expect(screen.getByText(record.resourceId)).toBeTruthy();
  expect(screen.getByText(record.id)).toBeTruthy();
  expect(within(drawer).getByText(formatFullDateTime(record.createdAt))).toBeTruthy();
  const expires = formatFullDateTime(record.expiresAt);
  expect(screen.getByText(`生成成员邀请；有效至 ${expires.slice(0, 16)}。`)).toBeTruthy();
  expect(screen.getByText('邀请密钥原文不在审计详情中展示。')).toBeTruthy();
  expect(screen.queryByText('SECRET-CODE')).toBeNull();
  expect(tenant).toHaveBeenLastCalledWith({ id: record.id, limit: 1 });
  fireEvent.click(within(drawer).getByRole('button', { name: /Close|关闭/ }));
  await waitFor(() => expect(screen.queryByText(record.actorId)).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(screen.getByRole('heading', { name: '审计日志' })).toBeTruthy();
  expect(screen.getByDisplayValue('enterprise_code.issue')).toBeTruthy();
  client.clear();
});

it('keeps an unmatched action distinct from a read failure', async () => {
  const tenant = vi.mocked(auditApi.tenant);
  tenant.mockResolvedValue({ data: [], hasMore: false });
  const client = renderAudit('/tenant/audit?tid=tenant-a&auditAction=enterprise_code.revoke');
  expect(await screen.findByText('暂无匹配记录')).toBeTruthy();
  expect(screen.getByText('当前企业、当前动作下没有返回记录。')).toBeTruthy();
  expect(screen.queryByText('审计记录加载失败')).toBeNull();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '清除动作筛选' }));
  await waitFor(() => expect(tenant).toHaveBeenLastCalledWith({ limit: 50, offset: 0 }));
  expect(await screen.findByText(/^当前企业没有返回记录。这里记录成员邀请/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('动作代码（完整匹配）'), {
    target: { value: ' enterprise_code.issue ' }
  });
  await waitFor(() =>
    expect(tenant).toHaveBeenLastCalledWith({
      limit: 50,
      offset: 0,
      action: 'enterprise_code.issue'
    })
  );
  client.clear();
});

it('clears records when the enterprise audit permission is missing', async () => {
  const tenant = vi.mocked(auditApi.tenant);
  tenant.mockRejectedValue(
    new ApiError(403, '无权查看审计记录', {
      error: { code: 'forbidden', message: '无权查看审计记录' }
    })
  );
  const client = renderAudit();
  expect(await screen.findByText('无法查看审计记录')).toBeTruthy();
  expect(
    screen.getByText('当前账号没有该企业的审计查看权限。请联系企业管理员核对角色。')
  ).toBeTruthy();
  expect(screen.queryByText('暂无匹配记录')).toBeNull();
  expect(screen.queryByText('林晓')).toBeNull();
  expect(screen.queryByLabelText('动作代码（完整匹配）')).toBeNull();
  expect(screen.getByRole('link', { name: '返回首页' }).getAttribute('href')).toBe(
    '/tenant?tid=tenant-a'
  );
  client.clear();
});

it('does not keep a failed page or offer another page', async () => {
  vi.mocked(auditApi.tenant).mockRejectedValue(
    new ApiError(503, 'private database diagnostic', {
      error: { code: 'audit_unavailable', message: 'private database diagnostic' }
    })
  );
  const client = renderAudit();
  expect(await screen.findByText('审计记录加载失败')).toBeTruthy();
  expect(screen.getByText('未能读取当前页；这不表示没有审计记录。')).toBeTruthy();
  expect(screen.queryByText('private database diagnostic')).toBeNull();
  expect(screen.queryByText('暂无匹配记录')).toBeNull();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(screen.getByDisplayValue('enterprise_code.issue')).toBeTruthy();
  const calls = vi.mocked(auditApi.tenant).mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(vi.mocked(auditApi.tenant).mock.calls.length).toBe(calls + 1));
  client.clear();
});
