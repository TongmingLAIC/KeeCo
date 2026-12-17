import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ApiError, auditApi } from '@keeco/shared/api';
import IdentityAuditPage from './IdentityAuditPage';

vi.mock('@keeco/shared/api', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/api')>('@keeco/shared/api');
  return { ...actual, auditApi: { center: vi.fn() } };
});

function renderAudit(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={client}>
        <IdentityAuditPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
  return client;
}

it('opens read-only evidence and returns to the original filter and page', async () => {
  const center = vi.mocked(auditApi.center);
  center.mockResolvedValue({
    data: [
      {
        id: 'record-52',
        action: 'identity.member.create',
        resourceType: 'member',
        resourceId: 'member-11',
        createdAt: '2026-11-01T00:00:00Z'
      }
    ],
    hasMore: false
  });
  const client = renderAudit('/platform/audit?auditAction=identity.member.create&auditOffset=50');
  fireEvent.click(await screen.findByRole('button', { name: /identity.member.create/ }));
  const drawer = await screen.findByRole('dialog');
  expect(drawer.textContent).toContain('record-52');
  expect(drawer.textContent).toContain('未记录');
  expect(drawer.textContent).not.toContain('系统');
  fireEvent.click(within(drawer).getByRole('button', { name: /关闭|Close/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(center).toHaveBeenLastCalledWith({
    limit: 50,
    offset: 50,
    action: 'identity.member.create'
  });
  fireEvent.click(screen.getByRole('button', { name: /identity.member.create/ }));
  fireEvent.click(await screen.findByRole('button', { name: '按此对象筛选' }));
  await waitFor(() =>
    expect(center).toHaveBeenLastCalledWith({
      limit: 50,
      offset: 0,
      resourceType: 'member',
      resourceId: 'member-11'
    })
  );
  expect(screen.getByText('对象 ID')).toBeTruthy();
  expect(screen.getAllByText('member-11').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: '返回原查询' }));
  await waitFor(() =>
    expect(center).toHaveBeenLastCalledWith({
      limit: 50,
      offset: 50,
      action: 'identity.member.create'
    })
  );
  expect(screen.queryByRole('button', { name: '返回原查询' })).toBeNull();
  client.clear();
});

it('keeps a draft private until submitting the additional audit filters', async () => {
  const center = vi.mocked(auditApi.center).mockResolvedValue({ data: [], hasMore: false });
  const client = renderAudit('/platform/audit?auditOffset=50');
  await screen.findByText('暂无身份与授权记录。');
  const editTenant = async () => {
    fireEvent.click(screen.getByRole('button', { name: '更多筛选' }));
    const form = within(await screen.findByRole('dialog'));
    const field = form.getByPlaceholderText('输入完整企业 ID') as HTMLInputElement;
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: ' tenant-1 ' } });
    return form;
  };
  const first = await editTenant();
  fireEvent.click(first.getByRole('button', { name: /取\s*消/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(center).toHaveBeenLastCalledWith({ limit: 50, offset: 50 });
  const second = await editTenant();
  fireEvent.click(second.getByRole('button', { name: /筛\s*选/ }));
  await waitFor(() =>
    expect(center).toHaveBeenLastCalledWith({ limit: 50, offset: 0, tenantId: 'tenant-1' })
  );
  client.clear();
});

it('shows no match separately from an empty audit list', async () => {
  const center = vi.mocked(auditApi.center);
  center.mockResolvedValue({ data: [], hasMore: false });
  const client = renderAudit('/platform/audit?auditAction=identity.roles.replace');
  expect(await screen.findByText('没有匹配当前条件的记录。')).toBeTruthy();
  expect(screen.queryByText('审计记录加载失败')).toBeNull();
  expect(screen.queryByText('暂无身份与授权记录。')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: '清除筛选' })[0]!);
  await waitFor(() => expect(center).toHaveBeenLastCalledWith({ limit: 50, offset: 0 }));
  expect(await screen.findByText('暂无身份与授权记录。')).toBeTruthy();
  client.clear();
});

it('shows platform permission denial without audit records', async () => {
  vi.mocked(auditApi.center).mockRejectedValue(
    new ApiError(403, '无权查看审计记录', {
      error: { code: 'forbidden', message: '无权查看审计记录' }
    })
  );
  const client = renderAudit('/platform/audit?auditAction=identity.roles.replace');
  expect(await screen.findByText('无权查看')).toBeTruthy();
  expect(screen.getByText('你没有查看平台审计的权限。企业审计权限不能替代平台权限。')).toBeTruthy();
  expect(screen.queryByText('暂无身份与授权记录。')).toBeNull();
  expect(screen.queryByText('没有匹配当前条件的记录。')).toBeNull();
  expect(screen.getByRole('button', { name: '返回首页' })).toBeTruthy();
  client.clear();
});

it('shows a read failure without the internal diagnostic', async () => {
  vi.mocked(auditApi.center).mockRejectedValue(
    new ApiError(503, 'private database diagnostic', {
      error: { code: 'audit_unavailable', message: 'private database diagnostic' }
    })
  );
  const client = renderAudit('/platform/audit');
  expect(await screen.findByText('审计记录加载失败')).toBeTruthy();
  expect(screen.getByText('暂时无法获取记录，请稍后重试。')).toBeTruthy();
  expect(screen.queryByText('private database diagnostic')).toBeNull();
  expect(screen.queryByText('暂无身份与授权记录。')).toBeNull();
  const calls = vi.mocked(auditApi.center).mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(vi.mocked(auditApi.center).mock.calls.length).toBe(calls + 1));
  client.clear();
});
