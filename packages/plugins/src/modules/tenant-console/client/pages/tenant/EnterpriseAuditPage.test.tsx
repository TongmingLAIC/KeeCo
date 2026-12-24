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

it.each([
  ['account.management_session.revoke', '退出管理控制台'],
  ['host.management_session.issue', '签发管理会话'],
  ['host.management_session.revoke', '撤销管理会话'],
  ['gateway.tenant_api_key.copy', '复制 API Key'],
  ['gateway.personal_api_key.copy', '复制个人 API Key'],
  ['gateway.tenant_api_key.rotation_link_rejected', 'API Key 轮换关联被拒绝'],
  ['identity.tenant_role.define', '更新企业角色'],
  ['identity.tenant_role.assign', '分配企业角色'],
  ['identity.channel_binding.bind', '绑定外部渠道账号'],
  ['identity.channel_binding.fail', '外部渠道绑定失败'],
  ['team_space.create', '创建团队空间'],
  ['team_space.invite', '邀请团队成员'],
  ['team_space.invitation.revoke', '撤销团队邀请'],
  ['team_space.join', '加入团队空间'],
  ['team_space.member.role', '修改团队成员角色'],
  ['team_space.member.remove', '移出团队空间成员'],
  ['creator_review.submit', '提交创作审核'],
  ['creator_review.approve', '通过创作审核'],
  ['creator_review.return', '退回创作审核'],
  ['creator_review.publish', '发布创作审核'],
  ['creator_review.approve-code', '批准代码创作审核'],
  ['creator_review.withdraw', '撤回创作审核'],
  ['account.personal_space.create', '创建个人空间'],
  ['account.context.leave', '退出企业'],
  ['account.closure.leave', '注销账号并退出企业'],
  ['host.owner.initialize', '初始化本机所有者'],
  ['peer.session.request', '对端会话请求']
])('names the %s audit action in Chinese instead of its raw code', async (action, title) => {
  vi.mocked(auditApi.tenant).mockResolvedValue({
    data: [{ ...record, action, resourceType: 'tenant' }],
    hasMore: false
  });
  renderAudit('/tenant/audit?tid=tenant-a');
  expect(await screen.findByRole('button', { name: title })).toBeTruthy();
});

it('names the audit resource type instead of printing its raw code', async () => {
  vi.mocked(auditApi.tenant).mockResolvedValue({
    data: [{ ...record, action: 'model.routing.update', resourceType: 'model' }],
    hasMore: false
  });
  renderAudit('/tenant/audit?tid=tenant-a');
  expect(await screen.findByRole('button', { name: '修改模型路由' })).toBeTruthy();
  expect(screen.getByText('模型')).toBeTruthy();
  expect(screen.queryByText('关联对象')).toBeNull();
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
