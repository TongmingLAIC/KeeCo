import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand, apiRequest } from '@keeco/shared/api/client';
import { ExternalAuthorization } from './ExternalAuthorization';

vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn(), apiRequest: vi.fn() }));
vi.mock('@keeco/shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(['device-code', 'oauth-pkce', 'client-credentials'] as const)(
  'preserves user grants on calendar renewal and keeps the app identity separate (%s)',
  async (authMethod) => {
    const user = authMethod !== 'client-credentials';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const scope = 'calendar:calendar.event:update';
    const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABC';
    vi.mocked(apiCommand).mockResolvedValue({
      attemptId: 'renew',
      status: 'pending',
      requestedScopes: [scope],
      step:
        authMethod === 'device-code'
          ? { kind: 'show-code', userCode: 'ABC', verificationUri: url, intervalSec: 60 }
          : { kind: 'confirm', title: 'Confirm', description: 'Feishu' }
    });
    vi.mocked(apiRequest).mockResolvedValue({ canceled: true });
    render(
      <ExternalAuthorization
        onClose={vi.fn()}
        onAuthorized={vi.fn()}
        appId="app"
        connectionId="original"
        authMethod={authMethod}
        requestedScopes={authMethod === 'oauth-pkce' ? [scope, 'offline_access'] : [scope]}
      />
    );
    if (authMethod === 'device-code') {
      const target = await screen.findByRole('link', { name: '打开飞书 App' });
      expect(new URL(target.getAttribute('href')!).searchParams.get('url')).toBe(url);
    } else await screen.findByText('Confirm');
    expect(open).not.toHaveBeenCalled();
    expect(apiCommand).toHaveBeenCalledWith('/api/v1/connections/attempts', {
      providerId: 'feishu',
      authMethod,
      appId: 'app',
      connectionId: 'original',
      requestedScopes: user ? [scope, 'offline_access'] : [scope],
      ...(user && { includeGrantedScopes: true }),
      returnTo: { kind: 'plugin-detail' }
    });
  }
);
