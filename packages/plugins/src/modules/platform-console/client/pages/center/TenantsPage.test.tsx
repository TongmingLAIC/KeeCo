import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Grid } from '@keeco/components/basic';
import TenantsPage from './TenantsPage';

const { tenant, quota, suspend, create, rename, updateQuota } = vi.hoisted(() => ({
  tenant: {
    id: 'company-1',
    name: '示例科技',
    tenantIdentifier: 'demo-tech',
    enterpriseDomain: 'demo.example.com',
    managerEmails: ['ops@demo.example.com'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    summary: {
      activeMembers: 6,
      runningInstances: 2,
      queuedInstances: 0,
      monthlyCostCents: 1050,
      monthlyTokens: 300
    }
  },
  quota: {
    tenantId: 'company-1',
    monthlyTokenLimit: 50000,
    monthlyCostLimitCents: 20000,
    billingCycleDay: 3,
    maxUsers: 100,
    maxInstances: 10,
    maxRunningInstances: 5
  },
  suspend: vi.fn(),
  create: vi.fn(),
  rename: vi.fn(),
  updateQuota: vi.fn()
}));

const table = vi.hoisted(() => vi.fn());
const grants = vi.hoisted(() => ({ scopes: [] as { tenantId: string }[], reload: vi.fn() }));
vi.mock('@keeco/shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => grants
}));
vi.mock('@keeco/shared/auth', () => ({
  useCurrentUser: () => ({ id: 'platform-admin' }),
  useCan: (permission: string) => permission === 'tenant.manage'
}));
vi.mock('@keeco/shared/hooks', () => ({
  useTenantsTable: table,
  useCenterTenantQuota: () => ({ data: quota, isLoading: false }),
  useCenterAudit: () => ({}),
  useCreateTenant: () => ({ mutateAsync: create }),
  useSuspendTenant: () => ({ mutateAsync: suspend }),
  useUpdateTenant: () => ({ mutateAsync: rename }),
  useUpdateCenterTenantQuota: () => ({ mutateAsync: updateQuota })
}));

function open(search = '?detail=company-1') {
  const router = createMemoryRouter([{ path: '/platform/workspaces', element: <TenantsPage /> }], {
    initialEntries: ['/platform/workspaces' + search]
  });
  render(<RouterProvider router={router} />);
  return router;
}

describe('platform tenant actions', () => {
  beforeEach(() => {
    table.mockReset().mockReturnValue({ data: { data: [tenant] }, isPending: false });
    grants.scopes = [{ tenantId: '' }, { tenantId: tenant.id }];
  });

  it('offers one creation action on first use and keeps the empty list after cancellation', async () => {
    table.mockReturnValue({ data: { data: [] }, isPending: false });
    open('');
    expect(screen.getByText('创建第一个企业')).toBeTruthy();
    expect(screen.queryByLabelText('搜索企业名称或 ID')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建企业' }));
    const form = within(await screen.findByRole('dialog'));
    fireEvent.click(form.getByRole('button', { name: '取消' }));
    expect(screen.getByText('创建第一个企业')).toBeTruthy();
  });

  it('keeps the search and columns in place during the first read', ({ onTestFinished }) => {
    const viewport = vi.spyOn(Grid, 'useBreakpoint').mockReturnValue({ lg: true });
    onTestFinished(() => viewport.mockRestore());
    table.mockReturnValue({ isPending: true, isFetching: true });
    open('');
    expect(screen.getByLabelText('搜索企业名称或 ID')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /企业名称/ })).toBeTruthy();
    expect(screen.getByRole('status').querySelector('.loading-logo')).toBeTruthy();
    expect(screen.queryByText('创建第一个企业')).toBeNull();
  });

  it('retains rows and retries the failed list during a recoverable refresh', () => {
    const refetch = vi.fn();
    table.mockReturnValue({ data: { data: [tenant] }, error: { status: 503 }, refetch });
    open('');
    expect(screen.getByText(tenant.name)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('keeps a pending search when a status filter is selected immediately', ({
    onTestFinished
  }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const router = open('?page=3');
    fireEvent.change(screen.getByLabelText('搜索企业名称或 ID'), { target: { value: '示例' } });
    fireEvent.click(screen.getByRole('button', { name: '正常' }));
    act(() => {
      vi.advanceTimersByTime(301);
    });
    const query = new URLSearchParams(router.state.location.search);
    expect(query.get('q')).toBe('示例');
    expect(query.get('status')).toBe('active');
    expect(query.has('page')).toBe(false);
  });

  it('drops cached rows, drawer identity and console actions on access loss', async () => {
    table.mockReturnValue({
      data: { data: [tenant] },
      error: { status: 403, message: '访问受限' }
    });
    open();
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('暂无查看详情的权限')).toBeTruthy();
    expect(screen.queryByText(tenant.name)).toBeNull();
    expect(dialog.queryByText('进入控制台')).toBeNull();
    expect(dialog.queryByText('修改名称')).toBeNull();
    expect(dialog.queryByText('重试')).toBeNull();
    expect(dialog.getByRole('button', { name: '返回企业列表' })).toBeTruthy();
  });

  it('hides both console links when only a different enterprise is accessible', async () => {
    grants.scopes = [{ tenantId: '' }, { tenantId: 'company-2' }];
    open();
    await screen.findByRole('button', { name: '修改名称' });
    expect(screen.queryByRole('link', { name: '控制台', hidden: true })).toBeNull();
    expect(screen.queryByRole('link', { name: '进入控制台' })).toBeNull();
  });

  it('consumes the creation link and opens the returned enterprise', async () => {
    create.mockResolvedValueOnce(tenant);
    const router = open('?create=1');
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: tenant.name } });
    fireEvent.click(dialog.getByRole('button', { name: '创建企业' }));
    expect(await screen.findByText('企业已创建')).toBeTruthy();
    expect(router.state.location.search).toBe('');
    expect(screen.getByRole('link', { name: '进入控制台' }).getAttribute('href')).toBe(
      '/console?tid=company-1'
    );
  });

  it('keeps the old name when discarding and shows the saved name after a successful rename', async () => {
    rename.mockResolvedValueOnce({ ...tenant, name: '示例集团' });
    const router = open('?q=示例&detail=company-1');
    fireEvent.click(await screen.findByRole('button', { name: '修改名称' }));
    const form = within(await screen.findByRole('dialog'));
    fireEvent.change(form.getByRole('textbox'), { target: { value: '示例集团' } });
    fireEvent.click(form.getByRole('button', { name: '取消' }));
    expect(await screen.findByText('放弃修改企业名称？')).toBeTruthy();
    expect(screen.getByText('保留名称')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('企业名称已更新')).toBeTruthy();
    expect(router.state.location.search).toContain('view=renamed');
    expect(screen.getByText('示例集团')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回企业列表' }));
    expect(router.state.location.search).not.toContain('detail');
    expect(router.state.location.search).not.toContain('view');
    expect(new URLSearchParams(router.state.location.search).get('q')).toBe('示例');
  });

  it('requires explicit acknowledgement and removes console access after freezing', async () => {
    open();
    expect(screen.queryByText('查看全部审计')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '冻结企业' }));
    const form = within(await screen.findByRole('dialog'));
    fireEvent.change(form.getByRole('textbox'), { target: { value: '合同暂停' } });
    fireEvent.click(form.getByRole('button', { name: '确认冻结' }));
    expect(await screen.findByText('请确认影响范围')).toBeTruthy();
    expect(suspend).not.toHaveBeenCalled();
    fireEvent.click(form.getByRole('switch'));
    expect(form.getByText('开启')).toBeTruthy();
    fireEvent.click(form.getByRole('button', { name: '确认冻结' }));
    expect(await screen.findByText('冻结后的企业详情')).toBeTruthy();
    expect(suspend).toHaveBeenCalledWith({
      id: tenant.id,
      body: { reason: '合同暂停', acknowledged: true }
    });
    expect(screen.queryByRole('link', { name: '进入控制台' })).toBeNull();
  });

  it('shows the tenant identifier, enterprise domain and manager emails in the record details', async () => {
    open();
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByText(/标识与时间/));
    expect(dialog.getByText('demo-tech')).toBeTruthy();
    expect(dialog.getByText('demo.example.com')).toBeTruthy();
    expect(dialog.getByText('ops@demo.example.com')).toBeTruthy();
  });

  it('saves the quota in cents and uses the server response for the result', async () => {
    updateQuota.mockResolvedValueOnce({ ...quota, billingCycleDay: 5 });
    open();
    fireEvent.click(await screen.findByRole('button', { name: '调整配额' }));
    const form = within(await screen.findByRole('dialog'));
    fireEvent.change(form.getByRole('textbox'), { target: { value: '预算更新' } });
    fireEvent.click(form.getByRole('switch'));
    fireEvent.click(form.getByRole('button', { name: '保存配额' }));
    expect(await screen.findByText('示例科技配额已更新')).toBeTruthy();
    expect(screen.getByText('每月 5 日')).toBeTruthy();
    expect(screen.queryByText('查看记录')).toBeNull();
    expect(updateQuota).toHaveBeenCalledWith({
      id: tenant.id,
      body: {
        reason: '预算更新',
        acknowledged: true,
        billingCycleDay: 3,
        monthlyCostLimitCents: 20000,
        monthlyTokenLimit: 50000
      }
    });
  });
});
