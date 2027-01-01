import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InteractionDevicesPage from './InteractionDevicesPage';
import type { EnterpriseDevice } from '@keeco/shared/api/interactions';

import { ApiError } from '@keeco/shared/api/errors';
import { MemoryRouter } from 'react-router-dom';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';

const managed = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391';
function renderPage(entry = '/tenant/interaction-devices') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ManagementScopeContext.Provider value={{ tenantId: managed }}>
        <InteractionDevicesPage />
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
  enterpriseDevicesApi: {
    list: (...args: unknown[]) => api.list(...args),
    register: (...args: unknown[]) => api.register(...args),
    revoke: (...args: unknown[]) => api.revoke(...args)
  }
}));

const NODE_ID = '0192f6a1-dddd-7d4e-8a2c-4d5e6f7a8302';

const device = (overrides: Partial<EnterpriseDevice> = {}): EnterpriseDevice => ({
  id: '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8303',
  nodeId: NODE_ID,
  label: '前台 MacBook',
  tenantId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391',
  tenantName: '示例团队',
  tenantKind: 'team',
  createdAt: '2026-10-17T04:00:00Z',
  credentialActive: true,
  ...overrides
});

describe('TenantInteractionDevicesPage (slice ② enterprise devices)', () => {
  afterEach(() => {
    cleanup();
    api.list.mockReset();
    api.register.mockReset();
    api.revoke.mockReset();
  });

  it('renders the member-discovery rows with union semantics shown per row', async () => {
    api.list.mockResolvedValue({
      manageableTenantId: managed,
      devices: [
        device(),
        device({
          id: 'r2',
          tenantId: 'foreign',
          tenantName: '另一组织',
          tenantKind: 'organization'
        })
      ]
    });
    renderPage();
    await waitFor(() => expect(screen.getAllByText('前台 MacBook').length).toBe(2));
    expect(screen.getByText('示例团队')).toBeDefined();
    expect(screen.getByText('另一组织')).toBeDefined();
    expect(screen.getByText(/同一节点有两项企业授权/)).toBeDefined();
    const foreign = screen.getByText('另一组织').closest('tr')!;
    fireEvent.click(within(foreign).getByRole('button', { name: '查看详情' }));
    const detail = within(await screen.findByRole('dialog'));
    expect(detail.getByText('只读：由所属企业管理员管理')).toBeDefined();
    expect(detail.queryByRole('button', { name: '撤销设备' })).toBeNull();
  });

  it('registers with the nodeId and omits an empty label', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, devices: [] });
    api.register.mockResolvedValue({
      device: { id: 'x', nodeId: NODE_ID, tenantId: 't', createdAt: '2026-10-17T04:00:00Z' }
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '注册设备' }));
    fireEvent.change(screen.getByRole('textbox', { name: '节点 ID' }), {
      target: { value: ` ${NODE_ID} ` }
    });
    fireEvent.change(screen.getByRole('textbox', { name: '设备标注（可选）' }), {
      target: { value: '  ' }
    });
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith({ expectedTenantId: managed, nodeId: NODE_ID })
    );
    expect(await screen.findByText(/设备已注册/)).toBeDefined();
  });

  it('opens the registration detail with names first and ids as copy fields', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, devices: [device()] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '查看设备 前台 MacBook' }));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByRole('heading', { name: '前台 MacBook' })).toBeDefined();
    expect(drawer.getByText('示例团队 · 团队')).toBeDefined();
    expect(drawer.getByText(NODE_ID)).toBeDefined();
    expect(drawer.getByRole('button', { name: '撤销设备' })).toBeDefined();
  });

  it('opens registration with the node handed over from pairing', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, devices: [] });
    renderPage(`/tenant/interaction-devices?registerNode=${NODE_ID}`);
    const field = await screen.findByRole('textbox', { name: '节点 ID' });
    expect((field as HTMLInputElement).value).toBe(NODE_ID);
  });

  it('flags a registration whose node credential was revoked and keeps it revocable', async () => {
    api.list.mockResolvedValue({
      manageableTenantId: managed,
      devices: [device({ credentialActive: false })]
    });
    renderPage();
    expect(await screen.findByText('凭据已失效')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '查看设备 前台 MacBook' }));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText('凭据已失效')).toBeDefined();
    expect(drawer.getByText(/节点凭据已失效，成员无法使用该节点/)).toBeDefined();
    expect(drawer.getByRole('button', { name: '撤销设备' })).toBeDefined();
  });

  it('registers with a trimmed label when provided', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, devices: [] });
    api.register.mockResolvedValue({
      device: { id: 'x', nodeId: NODE_ID, tenantId: 't', createdAt: '2026-10-17T04:00:00Z' }
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '注册设备' }));
    fireEvent.change(screen.getByRole('textbox', { name: '节点 ID' }), {
      target: { value: NODE_ID }
    });
    fireEvent.change(screen.getByRole('textbox', { name: '设备标注（可选）' }), {
      target: { value: ' 前台 MacBook ' }
    });
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith({
        expectedTenantId: managed,
        nodeId: NODE_ID,
        label: '前台 MacBook'
      })
    );
  });

  it('retries a failed revocation on the same registration through the confirm modal', async () => {
    api.list.mockResolvedValue({ manageableTenantId: managed, devices: [device()] });
    api.revoke.mockRejectedValueOnce(new Error('服务暂不可用')).mockResolvedValueOnce({
      device: { id: device().id, nodeId: NODE_ID, revokedAt: '2026-10-17T05:00:00Z' }
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('前台 MacBook')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销设备' }));
    await waitFor(() => expect(screen.getByText('撤销设备 前台 MacBook？')).toBeDefined());
    fireEvent.click(screen.getByText('确认撤销'));
    expect(await screen.findByText('操作未完成，请重试。')).toBeDefined();
    const confirmation = within(
      screen.getByText('确认撤销').closest<HTMLElement>('[role="dialog"]')!
    );
    expect(confirmation.getByText('服务暂不可用')).toBeDefined();
    fireEvent.click(confirmation.getByRole('button', { name: /确\s*认/ }));
    await waitFor(() => expect(api.revoke).toHaveBeenNthCalledWith(2, NODE_ID, device().id));
    expect(await screen.findByText(/已撤销企业授权/)).toBeDefined();
  });

  it('discards denied rows permanently across a later network failure', async () => {
    api.list
      .mockResolvedValueOnce({ manageableTenantId: managed, devices: [device()] })
      .mockRejectedValueOnce(new ApiError(403, '权限已变更'))
      .mockRejectedValueOnce(new Error('断网'));
    renderPage();
    expect(await screen.findByText('前台 MacBook')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('无法加载企业共享设备')).toBeDefined();
    expect(screen.queryByText('前台 MacBook')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('断网')).toBeDefined();
    expect(screen.queryByText('前台 MacBook')).toBeNull();
    expect(screen.queryByRole('button', { name: '注册设备' })).toBeNull();
  });

  it('shows the load failure honestly — never a fake list', async () => {
    api.list.mockRejectedValue(new Error('tenant_not_eligible'));
    renderPage();
    await waitFor(() => expect(screen.getByText('无法加载企业共享设备')).toBeDefined());
    expect(screen.getByText(/tenant_not_eligible/)).toBeDefined();
    expect(screen.queryByText('前台 MacBook')).toBeNull();
    expect(screen.queryByText('你的企业尚无生效的共享设备')).toBeNull();
    api.list.mockResolvedValueOnce({ devices: [device()], manageableTenantId: null });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('前台 MacBook')).toBeDefined();
    expect(screen.queryByRole('button', { name: '注册设备' })).toBeNull();
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });
});
