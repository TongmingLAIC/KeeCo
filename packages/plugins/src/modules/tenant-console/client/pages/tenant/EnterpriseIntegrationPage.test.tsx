// @vitest-environment jsdom

import { App } from '@keeco/components/basic';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EnterpriseIntegrationPage from './EnterpriseIntegrationPage';

// The new access flow is exercised against real APIs in the isolated browser
// suite; these tests retain their provider-binding and email-domain boundary.
vi.mock('./EnterpriseAccessSettings', () => ({ default: () => null }));

const enterpriseState = vi.hoisted(() => ({
  settings: [] as Array<Record<string, unknown>>,
  canManage: true,
  refetchDomains: vi.fn(),
  domainError: null as { status: number; message: string } | null
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@keeco/shared/auth', () => ({
  useCan: (permission: string) => permission === 'user.create' && enterpriseState.canManage
}));

vi.mock('@keeco/shared/hooks', () => ({
  useEnterpriseAuthSettings: vi.fn(() => ({
    isLoading: false,
    error: null,
    data: enterpriseState.settings,
    refetch: vi.fn()
  })),
  useUpdateEnterpriseAuthSettings: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn() })),
  useTenantEmailDomains: vi.fn(() => ({
    isLoading: false,
    error: enterpriseState.domainError,
    data: ['example.com'],
    refetch: enterpriseState.refetchDomains
  })),
  useReplaceTenantEmailDomains: vi.fn(() => ({ isPending: false, mutateAsync: vi.fn() }))
}));

afterEach(() => {
  cleanup();
  enterpriseState.settings = [];
  enterpriseState.canManage = true;
  enterpriseState.domainError = null;
  enterpriseState.refetchDomains.mockReset();
});

describe('EnterpriseIntegrationPage responsibilities', () => {
  it('offers a new binding only for Feishu and explains the unavailable providers', () => {
    renderPage();

    expect(screen.getByRole('button', { name: '飞书' })).toBeTruthy();
    for (const provider of ['钉钉', '企业微信']) {
      expect(screen.queryByRole('button', { name: new RegExp(provider) })).toBeNull();
    }
    expect(screen.getByText(/钉钉企业登录与通讯录同步尚未接入/)).toBeTruthy();
    expect(screen.getByText(/企业微信企业登录尚未接入/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '飞书' }));
    expect(screen.getByRole('button', { name: '保存绑定' }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: '解除企业绑定' })).toBeNull();
  });

  it('shows the bound corp id with edit and unbind actions for a bound provider', () => {
    enterpriseState.settings = [
      {
        tenantId: 'tenant-a',
        provider: 'feishu',
        orgSyncProvider: 'feishu',
        enabled: true,
        corpId: 'cli_a1b2c3',
        clientId: '',
        redirectUri: '',
        scope: '',
        authUrl: '',
        tokenUrl: '',
        userInfoUrl: '',
        extraConfig: {},
        hasClientSecret: false
      }
    ];
    renderPage();

    expect(screen.getByText('cli_a1b2c3')).toBeTruthy();
    expect(screen.getByText('可发起同步')).toBeTruthy();
    expect(screen.getAllByText('暂不可用')).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: '飞书' }));
    expect(screen.getByDisplayValue('cli_a1b2c3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '解除企业绑定' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('不会解除个人账号自己的飞书登录方式。')).toBeTruthy();
  });

  it('keeps an existing DingTalk binding read-only and removable', () => {
    enterpriseState.settings = [
      { tenantId: 'tenant-a', provider: 'dingtalk', enabled: true, corpId: 'demo' }
    ];
    renderPage();
    expect(screen.getAllByText('登录不可用').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /钉钉/ }));
    expect(screen.getByText('demo')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存绑定' })).toBeNull();
    expect(screen.getByRole('button', { name: '解除企业绑定' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /团队与成员/ })).toBeNull();
  });

  it('renders the email domains card with current domains', () => {
    renderPage();

    expect(screen.getByRole('heading', { name: '允许登录邮箱域' })).toBeTruthy();
    expect(screen.getByText(/不改变个人账号/)).toBeTruthy();
    expect(screen.getByText('example.com')).toBeTruthy();
  });
});

it('keeps disabled legacy provider identifiers unbound and conceals edit operations for read-only users', () => {
  enterpriseState.settings = [
    { tenantId: 'tenant-a', provider: 'feishu', enabled: false, corpId: 'old-corp' }
  ];
  enterpriseState.canManage = false;
  renderPage();
  expect(screen.queryByText('old-corp')).toBeNull();
  expect(screen.queryByRole('button', { name: '飞书' })).toBeNull();
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
});
it('keeps the binding list usable and opens a retry page when rereading domains fails', async () => {
  enterpriseState.domainError = { status: 400, message: 'failed' };
  enterpriseState.refetchDomains
    .mockResolvedValueOnce({ error: enterpriseState.domainError })
    .mockImplementationOnce(async () => {
      enterpriseState.domainError = null;
      return { error: null };
    });
  renderPage();
  expect(screen.getByRole('button', { name: '飞书' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  expect(await screen.findByRole('heading', { level: 1, name: '邮箱域规则读取失败' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  expect(await screen.findByRole('button', { name: '编辑' })).toBeTruthy();
  expect(enterpriseState.refetchDomains).toHaveBeenCalledTimes(2);
});

it.each([
  [501, '当前部署未开放邮箱域规则，成员加入与登录不按邮箱域限制。'],
  [503, '邮箱域规则暂不可用']
] as const)(
  'isolates unavailable domain policy status %d from provider bindings',
  (status, text) => {
    enterpriseState.domainError = { status, message: 'unavailable' };
    renderPage();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    expect(screen.getByRole('button', { name: '飞书' })).toBeTruthy();
  }
);

function renderPage() {
  return render(
    <MemoryRouter
      initialEntries={['/console/enterprise-integration?tid=tenant-a&section=identity']}
    >
      <App>
        <EnterpriseIntegrationPage />
      </App>
    </MemoryRouter>
  );
}
