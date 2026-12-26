import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../../shared/api/errors';
import { PluginOnlineConfiguration } from './PluginOnlineConfiguration';

const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('../../../shared/api/client', () => ({ apiGet: api.get, apiCommand: api.command }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function mount() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PluginOnlineConfiguration configurationKey="foundation" tenantId="enterprise" />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '在线配置' }));
}
it('keeps existing secrets blank, saves only changed fields with the current version, and shows restart status', async () => {
  const base = {
    scope: 'platform',
    writable: true,
    title: '数据库连接',
    schema: {
      type: 'object',
      properties: {
        connectionString: { type: 'string', title: '数据库连接地址', writeOnly: true },
        maxConnections: { type: 'integer', title: '连接池上限', minimum: 1, maximum: 50 }
      }
    },
    values: { maxConnections: 5 },
    effectiveValues: { maxConnections: 5 },
    configuredFields: [],
    secretFieldsSet: ['connectionString'],
    controlVersion: 3,
    applyOutcome: 'applied'
  };
  api.get.mockResolvedValue(base);
  api.command.mockImplementation(async () => {
    const result = {
      ...base,
      values: { maxConnections: 8 },
      configuredFields: ['maxConnections'],
      controlVersion: 4,
      applyOutcome: 'restart-required'
    };
    api.get.mockResolvedValue(result);
    return result;
  });
  mount();
  expect(await screen.findByText(/平台范围/)).toBeTruthy();
  expect((screen.getByLabelText('数据库连接地址') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByRole('spinbutton', { name: '连接池上限' }), {
    target: { value: '8' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith(
      '/api/v1/plugin-configuration/online/foundation',
      {
        values: { maxConnections: 8 },
        expectedControlVersion: 3,
        validateOnly: false
      },
      { query: { tenantId: 'enterprise' } }
    )
  );
  expect(await screen.findByText('已保存 · 当前进程待重启')).toBeTruthy();
  expect(screen.getByText('配置已保存，需要重启；当前仍使用原配置。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停用' })).toBeNull();
});
it('shows denied or unavailable configuration without an editable form', async () => {
  api.get.mockRejectedValue(new Error('没有平台配置权限'));
  mount();
  expect(await screen.findByText('没有平台配置权限')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存配置' })).toBeNull();
});
it('names a plugin management problem code in the UI language instead of the English detail', async () => {
  api.get.mockRejectedValue(
    new ApiError(
      403,
      'Plugin management permission is required. [plugin_management_permission_denied]',
      {
        code: 'plugin_management_permission_denied',
        error: 'Plugin management permission is required. [plugin_management_permission_denied]'
      }
    )
  );
  mount();
  expect(await screen.findByText(/需要插件管理权限/)).toBeTruthy();
  expect(screen.queryByText(/Plugin management permission is required/)).toBeNull();
});

it('shows the tenant callback URL from the application configuration without revealing secrets', async () => {
  api.get.mockResolvedValue({
    scope: 'tenant',
    writable: true,
    configured: true,
    title: 'Telegram',
    callbackPath: '/integrations/telegram/tenants/enterprise/events',
    schema: {
      type: 'object',
      properties: {
        verificationToken: { type: 'string', title: 'Webhook secret', writeOnly: true }
      }
    },
    values: {},
    effectiveValues: {},
    configuredFields: [],
    secretFieldsSet: ['verificationToken'],
    controlVersion: 1,
    applyOutcome: 'applied'
  });
  mount();
  expect(
    await screen.findByText(
      new URL('/integrations/telegram/tenants/enterprise/events', window.location.origin).href
    )
  ).toBeTruthy();
  expect((screen.getByLabelText('Webhook secret') as HTMLInputElement).value).toBe('');
  expect(screen.getByText('凭据已保存 · 后续操作使用')).toBeTruthy();
});
