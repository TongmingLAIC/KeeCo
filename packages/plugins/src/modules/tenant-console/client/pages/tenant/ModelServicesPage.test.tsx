import { renderWithQueryClient } from '@keeco/shared/test/renderWithQueryClient';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useCan } from '@keeco/shared/auth';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { apiGet } from '@keeco/shared/api/client';
import ModelServicesPage from './ModelServicesPage';

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({ useCan: vi.fn(() => true) }));
vi.mock('@keeco/shared/hooks', () => ({
  useUpdateGatewaySecurityPolicy: () => ({ mutateAsync: save, isPending: false })
}));
vi.mock('@keeco/shared/hooks/modelServices', () => ({
  useModelServices: () => ({
    data: {
      builtin: [{ service: { id: 'example', title: '示例服务', version: '1.0', endpoints: [] } }],
      installed: [],
      disabled: ['existing']
    }
  })
}));
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn()
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('retains the selected service and affected connections for retry without changing other disabled services', async () => {
  vi.mocked(apiGet).mockResolvedValue({ data: { connections: { example: 3 } } });
  save.mockRejectedValueOnce(new Error('保存未完成')).mockResolvedValueOnce({});
  renderWithQueryClient(
    <App>
      <MemoryRouter>
        <ManagementScopeContext.Provider value={{ tenantId: 'org', kind: 'organization' }}>
          <ModelServicesPage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </App>
  );
  const toggle = await screen.findByRole('switch', { name: '停用示例服务' });
  await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
  expect(apiGet).toHaveBeenCalledWith('/api/v1/model-services/connections', {
    query: { enterpriseId: 'org' }
  });
  fireEvent.click(toggle);
  const dialog = within(await screen.findByRole('dialog', { name: '停用模型服务' }));
  expect(dialog.getByText(/3 个连接将无法使用/)).toBeTruthy();
  expect(dialog.getByText('示例服务')).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: '确认停用' }));
  await screen.findByText('保存未完成');
  fireEvent.click(dialog.getByRole('button', { name: '确认停用' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '停用模型服务' })).toBeNull());
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith({ disabledModelServices: ['example', 'existing'] });
});

it('does not fetch or claim zero connections when only policy management is granted', async () => {
  vi.mocked(useCan).mockImplementation((permission) => permission !== 'model.manage');
  renderWithQueryClient(
    <App>
      <MemoryRouter>
        <ManagementScopeContext.Provider value={{ tenantId: 'org', kind: 'organization' }}>
          <ModelServicesPage />
        </ManagementScopeContext.Provider>
      </MemoryRouter>
    </App>
  );
  fireEvent.click(await screen.findByRole('switch', { name: '停用示例服务' }));
  const dialog = await screen.findByRole('dialog', { name: '停用模型服务' });
  expect(dialog.textContent).toContain('已保存的连接可能受影响');
  expect(dialog.textContent).not.toContain('暂无使用此服务的连接');
  expect(apiGet).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
