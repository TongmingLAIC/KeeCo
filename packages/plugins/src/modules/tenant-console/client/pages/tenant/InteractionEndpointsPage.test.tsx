import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InteractionEndpointsPage from './InteractionEndpointsPage';
import type { EnterpriseAttachEndpoint } from '@keeco/shared/api/interactions';

import { MemoryRouter } from 'react-router-dom';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';

const managed = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391';
function renderPage() {
  return render(
    <MemoryRouter>
      <ManagementScopeContext.Provider value={{ tenantId: managed }}>
        <InteractionEndpointsPage />
      </ManagementScopeContext.Provider>
    </MemoryRouter>
  );
}

const api = vi.hoisted(() => ({
  list: vi.fn(),
  register: vi.fn(),
  revoke: vi.fn()
}));

vi.mock('@keeco/shared/api/interactions', () => ({
  enterpriseAttachApi: {
    list: (...args: unknown[]) => api.list(...args),
    register: (...args: unknown[]) => api.register(...args),
    revoke: (...args: unknown[]) => api.revoke(...args)
  }
}));

const endpoint = (overrides: Partial<EnterpriseAttachEndpoint> = {}): EnterpriseAttachEndpoint => ({
  id: '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8301',
  ref: 'team-browser',
  tenantId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391',
  tenantName: '示例组织',
  tenantKind: 'organization',
  createdAt: '2026-10-17T04:00:00Z',
  ...overrides
});

describe('TenantInteractionEndpointsPage (slice ② enterprise attach endpoints)', () => {
  afterEach(() => {
    cleanup();
    api.list.mockReset();
    api.register.mockReset();
    api.revoke.mockReset();
  });

  it('renders the member-discovery rows with tenant attribution', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, endpoints: [endpoint()] });
    renderPage();
    await waitFor(() => expect(screen.getByText('team-browser')).toBeDefined());
    expect(screen.getByText('示例组织')).toBeDefined();
    expect(screen.getByTitle('组织')).toBeDefined();
  });

  it('registers with trimmed values, then refreshes and confirms', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, endpoints: [] });
    api.register.mockResolvedValue({
      endpoint: { id: 'x', ref: 'team-browser', tenantId: 't', createdAt: '2026-10-17T04:00:00Z' }
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '注册端点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '引用名称' }), {
      target: { value: ' team-browser ' }
    });
    fireEvent.change(screen.getByPlaceholderText('http(s)/ws(s) 端点 URL'), {
      target: { value: ' http://127.0.0.1:9222 ' }
    });
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith({
        expectedTenantId: managed,
        ref: 'team-browser',
        url: 'http://127.0.0.1:9222'
      })
    );
    expect(await screen.findByText(/端点 team-browser 已注册生效/)).toBeDefined();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('shows the honest 403 when a non-admin attempts to register', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, endpoints: [] });
    api.register
      .mockRejectedValueOnce(new Error('只有企业管理员可注册企业端点。'))
      .mockResolvedValueOnce({});
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '注册端点' }));
    fireEvent.change(screen.getByRole('textbox', { name: '引用名称' }), {
      target: { value: 'team-browser' }
    });
    fireEvent.change(screen.getByPlaceholderText('http(s)/ws(s) 端点 URL'), {
      target: { value: 'http://127.0.0.1:9222' }
    });
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByText(/只有企业管理员可注册企业端点/)).toBeDefined());
    expect((screen.getByRole('textbox', { name: '引用名称' }) as HTMLInputElement).value).toBe(
      'team-browser'
    );
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    expect(await screen.findByText(/已注册生效/)).toBeDefined();
  });

  it('revokes through the confirm modal and reports a failed sweep as a warning', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, endpoints: [endpoint()] });
    api.revoke.mockResolvedValue({
      endpoint: { id: endpoint().id, ref: 'team-browser', revokedAt: '2026-10-17T05:00:00Z' },
      sweep: 'failed'
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('team-browser')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销端点' }));
    await waitFor(() => expect(screen.getByText('撤销端点 team-browser？')).toBeDefined());
    fireEvent.click(screen.getByText('确认撤销'));
    await waitFor(() =>
      expect(api.revoke).toHaveBeenCalledWith('0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8301')
    );
    expect(await screen.findByText(/已打开资源的清理失败/)).toBeDefined();
    expect(screen.getByText(/后续访问将被拒绝/)).toBeDefined();
  });

  it('shows the load failure honestly — never a fake list', async () => {
    api.list.mockRejectedValue(new Error('account_resolution_required'));
    renderPage();
    await waitFor(() => expect(screen.getByText('无法加载企业浏览器端点')).toBeDefined());
    expect(screen.getByText(/account_resolution_required/)).toBeDefined();
    expect(screen.queryByText('team-browser')).toBeNull();
    expect(screen.queryByText('你的企业尚无生效的浏览器端点')).toBeNull();
  });
});
