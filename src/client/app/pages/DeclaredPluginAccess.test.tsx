import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api';
import type { DeclaredProvider } from '@keeco/contracts';
import { DeclaredPluginConnections } from './DeclaredPluginAccess';

const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), request: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get,
  apiCommand: api.command,
  apiRequest: api.request
}));

const declarations: DeclaredProvider[] = ['mail', 'google-mail', 'microsoft-mail'].map((id) => ({
  id,
  title: id,
  authMethods: id === 'mail' ? ['secret-input'] : ['oauth-pkce'],
  authorizationScopes: id === 'microsoft-mail' ? ['offline_access'] : [],
  appTypes: ['personal'],
  clientTypes: id === 'google-mail' ? ['confidential', 'public'] : ['public'],
  scopes: Object.fromEntries(
    (id === 'mail' ? [] : ['read', 'draft', 'offline_access']).map((title) => [
      title,
      { title, dataClasses: [] }
    ])
  ),
  endpoints: { origins: [] }
}));
const providers = declarations.map((manifest) => ({
  providerId: manifest.id,
  alias: manifest.id,
  manifest,
  personalAppClientTypes: manifest.clientTypes,
  authMethods: manifest.authMethods.map((id) => ({ id, available: true })),
  connectors: []
}));

beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockImplementation(async (url: string) => {
    if (url.endsWith('/providers')) return { providers };
    if (url.endsWith('/apps')) return { apps: [] };
    return { connections: [] };
  });
  api.request.mockResolvedValue({ canceled: true });
});
afterEach(() => vi.restoreAllMocks());

function renderMail() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeclaredPluginConnections
        pkg={{
          packageKey: '@keeco/plugins/mail',
          builtin: 'mail',
          name: '邮箱',
          packageId: 'package',
          digest: 'digest',
          originalVersion: '1.0.0',
          components: [],
          declaredConnections: declarations
        }}
        installationId="installation"
      />
    </QueryClientProvider>
  );
}

async function addMailbox() {
  renderMail();
  fireEvent.click(await screen.findByRole('button', { name: '添加邮箱' }));
  expect(api.command).not.toHaveBeenCalled();
}

it('selects a provider before asking for credentials and clears the previous IMAP draft on back', async () => {
  api.command.mockResolvedValue({
    attemptId: 'attempt',
    status: 'pending',
    step: {
      kind: 'secret-form',
      fields: [
        { name: 'host', label: '服务器', secret: false },
        { name: 'password', label: '授权码', secret: true }
      ]
    }
  });
  await addMailbox();
  for (const name of [/Gmail/, /Outlook/, /QQ 邮箱/, /网易 163/]) {
    const logo = screen.getByRole('button', { name }).querySelector('img');
    expect(logo?.getAttribute('src')).toBeTruthy();
  }
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /其他邮箱/ }));
  expect(((await screen.findByPlaceholderText('imap.example.com')) as HTMLInputElement).value).toBe(
    ''
  );
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(screen.getByRole('button', { name: /QQ 邮箱/ }));
  expect(await screen.findByRole('link', { name: '打开 QQ 邮箱' })).toHaveProperty(
    'href',
    'https://mail.qq.com/'
  );
  expect(screen.queryByDisplayValue('imap.qq.com')).toBeNull();
  fireEvent.change(screen.getByLabelText('授权码'), { target: { value: 'first' } });
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(api.request).toHaveBeenCalledWith('/api/v1/connections/attempts/attempt', {
    method: 'DELETE'
  });
  fireEvent.click(screen.getByRole('button', { name: /网易 163/ }));
  expect(await screen.findByRole('link', { name: '打开网易邮箱' })).toHaveProperty(
    'href',
    'https://mail.163.com/'
  );
  expect(screen.queryByDisplayValue('imap.163.com')).toBeNull();
  expect((screen.getByLabelText('授权码') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('授权码'), { target: { value: 'second' } });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  expect(api.command).toHaveBeenLastCalledWith('/api/v1/connections/attempts/attempt/continue', {
    kind: 'secrets',
    values: { host: 'imap.163.com', password: 'second' }
  });
});

it.each([
  [/Microsoft/, 'microsoft-mail', 'https://login.microsoftonline.com/example'],
  [/Gmail/, 'google-mail', 'https://accounts.google.com/example']
] as const)('opens %s sign-in directly with a configured app', async (name, providerId, url) => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  api.command.mockResolvedValue({
    attemptId: 'attempt',
    status: 'pending',
    step: { kind: 'open-url', url }
  });
  await addMailbox();
  fireEvent.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener'));
  expect(api.command).toHaveBeenCalledExactlyOnceWith('/api/v1/connections/attempts', {
    providerId,
    authMethod: 'oauth-pkce',
    requestedScopes: ['read', 'draft', 'offline_access'],
    returnTo: { kind: 'plugin-detail' }
  });
});

it('restores offline access for an existing Microsoft mailbox even when its access token omits that scope', async () => {
  const row = {
    providerId: 'microsoft-mail',
    connectionId: 'existing',
    displayLabel: 'owner@example.org',
    appId: 'app',
    externalAccountId: 'external',
    authMethod: 'oauth-pkce',
    status: 'active',
    grantedScopes: ['read', 'draft'],
    enabledOperations: [],
    credentialRevision: 1,
    expiresAt: null
  };
  api.get.mockImplementation(async (url: string) =>
    url.endsWith('/providers') ? { providers } : { connections: [row] }
  );
  api.command.mockRejectedValue(new Error('test reauth'));
  renderMail();
  const more = await screen.findByRole('button', { name: /owner@example.org.*更多操作/ });
  expect(screen.getByRole('button', { name: '添加邮箱' })).toBeTruthy();
  fireEvent.click(more);
  const renew = await screen.findByRole('button', { name: '重新授权' });
  await waitFor(() => expect(renew.hasAttribute('disabled')).toBe(false));
  fireEvent.click(renew);
  expect(await screen.findByText('test reauth')).toBeTruthy();
  expect(api.command).toHaveBeenCalledWith(
    '/api/v1/connections/attempts',
    expect.objectContaining({
      providerId: row.providerId,
      connectionId: row.connectionId,
      requestedScopes: ['offline_access', 'read', 'draft']
    })
  );
});

it('offers an explicit Gmail app password fallback without prompting for developer credentials', async () => {
  api.command
    .mockRejectedValueOnce(new ApiError(409, 'missing', { error: { code: 'app_missing' } }))
    .mockResolvedValueOnce({
      attemptId: 'attempt',
      status: 'pending',
      step: {
        kind: 'secret-form',
        fields: [
          { name: 'email', label: '邮箱地址', secret: false },
          { name: 'host', label: '服务器', secret: false },
          { name: 'password', label: '授权码', secret: true }
        ]
      }
    });
  await addMailbox();
  fireEvent.click(screen.getByRole('button', { name: /Gmail/ }));
  const fallback = await screen.findByRole('button', { name: '使用应用专用密码' });
  expect(screen.queryByLabelText('客户端 ID')).toBeNull();
  expect(api.command).toHaveBeenCalledTimes(1);
  fireEvent.click(fallback);
  expect(await screen.findByRole('link', { name: '生成应用专用密码' })).toHaveProperty(
    'href',
    'https://myaccount.google.com/apppasswords'
  );
  fireEvent.change(screen.getByLabelText('邮箱地址'), { target: { value: 'user@gmail.com' } });
  fireEvent.change(screen.getByLabelText('应用专用密码'), {
    target: { value: 'abcd efgh ijkl mnop' }
  });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  expect(api.command).toHaveBeenLastCalledWith('/api/v1/connections/attempts/attempt/continue', {
    kind: 'secrets',
    values: { email: 'user@gmail.com', host: 'imap.gmail.com', password: 'abcdefghijklmnop' }
  });
});

it('keeps Outlook on browser sign-in when the product app is missing', async () => {
  api.command.mockRejectedValueOnce(
    new ApiError(409, 'missing', { error: { code: 'app_missing' } })
  );
  await addMailbox();
  fireEvent.click(screen.getByRole('button', { name: /Outlook/ }));
  expect(await screen.findByText('暂时无法使用 Microsoft 登录')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: '使用应用专用密码' })).toBeNull();
});

it('only shows the callback when a developer opts into registering a Google web client', async () => {
  api.command
    .mockRejectedValueOnce(new ApiError(409, 'missing', { error: { code: 'app_missing' } }))
    .mockRejectedValueOnce(new Error('test registration failed'));
  await addMailbox();
  fireEvent.click(screen.getByRole('button', { name: /Google/ }));
  fireEvent.click(await screen.findByRole('button', { name: '开发者选项' }));
  const redirect = location.origin + '/api/v1/connections/oauth/callback';
  expect(await screen.findByText(redirect)).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '机密客户端' }));
  fireEvent.change(screen.getByLabelText('客户端 ID'), { target: { value: 'test-client' } });
  fireEvent.change(screen.getByLabelText('客户端秘密'), { target: { value: 'test-value' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并连接' }));
  expect(api.command).toHaveBeenLastCalledWith('/api/v1/connections/apps', {
    providerId: 'google-mail',
    appType: 'personal',
    clientType: 'confidential',
    clientId: 'test-client',
    clientSecret: 'test-value',
    redirectUris: [redirect]
  });
  expect(await screen.findByText('test registration failed')).toBeTruthy();
});
