import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { wordmarkUrl } from '@keeco/shared/productBrand';
import { PersonalWelcomeFlow } from './PersonalWelcomeFlow';
import * as apiClient from '@keeco/shared/api/client';
import { selfMaasProvidersApi } from '@keeco/shared/api';

function setViewport(mobile: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: mobile && query.includes('max-width: 767px'),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  );
}
beforeEach(() => {
  setViewport(false);
  vi.spyOn(selfMaasProvidersApi, 'list').mockResolvedValue({ data: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(defaultEnterpriseOrigin?: string, defaultEnterpriseName?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const session = defaultEnterpriseOrigin
    ? ({
        user: { kind: 'local-owner', defaultEnterpriseOrigin, defaultEnterpriseName }
      } as AuthContextValue)
    : null;
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={session}>
        <MemoryRouter>
          <PersonalWelcomeFlow
            signedIn
            modelState="empty"
            storageKey="navigation"
            onDismiss={() => {}}
            onStart={() => {}}
          />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}
it('allows touch dismissal after a model check failure so device connection stays reachable', () => {
  const dismiss = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PersonalWelcomeFlow
          dialog
          signedIn
          modelState="error"
          storageKey="dismiss-error"
          onDismiss={dismiss}
          onStart={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: /close|关闭/i }));
  expect(dismiss).toHaveBeenCalledOnce();
  expect(selfMaasProvidersApi.list).not.toHaveBeenCalled();
});
it('opens personal choices without requesting credentials until model configuration is selected', () => {
  mount();
  expect(screen.queryByLabelText('API Key')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '个人使用' }));
  expect(screen.getByRole('button', { name: '连接设备' })).toBeTruthy();
  expect(selfMaasProvidersApi.list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '配置模型' }));
  expect(screen.getByRole('region', { name: '模型供应商' })).toBeTruthy();
});
it('keeps a preset key draft after going back to personal choices', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: '个人使用' }));
  fireEvent.click(screen.getByRole('button', { name: '配置模型' }));
  fireEvent.click(screen.getByRole('button', { name: 'DeepSeek' }));
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'draft-not-submitted' } });
  fireEvent.click(screen.getByRole('button', { name: '上一步' }));
  fireEvent.click(screen.getByRole('button', { name: '配置模型' }));
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('draft-not-submitted');
});

it.each([false, true])(
  'opens packaged site authorization directly and waits for consent (mobile=%s)',
  async (mobile) => {
    setViewport(mobile);
    const browser = vi.spyOn(window, 'open').mockImplementation(() => null);
    const origin = 'https://enterprise.example.test';
    const request = vi.spyOn(apiClient, 'apiRequest').mockImplementation(async (path) => {
      if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
      if (path.endsWith('/start'))
        return { verificationUrl: origin + '/device/authorize', userCode: 'ABCD-1234-EFGH-5678' };
      return { state: 'pending' };
    });
    mount(origin, '示例中心');
    const enter = () =>
      fireEvent.click(
        screen.getByRole('button', { name: mobile ? '使用企业资源' : '连接企业资源' })
      );
    enter();
    await screen.findByRole('button', { name: '登录并确认' });
    expect(screen.queryByRole('button', { name: '连接此站点' })).toBeNull();
    expect(screen.getByRole('heading', { name: '示例中心' })).toBeTruthy();
    const details = screen.getByRole('button', { name: '查看服务地址' });
    expect(screen.getByText(origin).hidden).toBe(true);
    fireEvent.click(details);
    expect(screen.getByText(origin).hidden).toBe(false);
    fireEvent.click(details);
    expect(screen.getByText(origin).hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '使用已有邀请' }));
    expect(screen.getByLabelText(mobile ? '邀请链接或连接码' : '连接码或企业邀请')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    enter();
    const login = await screen.findByRole('button', { name: '登录并确认', busy: false });
    expect(request.mock.calls.every(([path]) => path === '/api/v1/account/connection')).toBe(true);
    expect(browser).not.toHaveBeenCalled();
    fireEvent.click(login);
    await waitFor(() =>
      expect(browser).toHaveBeenCalledWith(
        origin + '/device/authorize#code=ABCD-1234-EFGH-5678',
        '_blank',
        'noopener,noreferrer'
      )
    );
    expect(request).toHaveBeenCalledWith('/api/v1/account/connection/authorization/start', {
      method: 'POST',
      body: { origin }
    });
  }
);

it('accepts a complete enterprise invitation and rejects a bare service address', async () => {
  const origin = 'https://enterprise.example.test';
  const request = vi.spyOn(apiClient, 'apiRequest').mockImplementation(async (path) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/start')) {
      return {
        verificationUrl: origin + '/device/authorize',
        userCode: 'ABCD-1234-EFGH-5678',
        expiresAt: '2030-10-18T23:00:00Z'
      };
    }
    return { state: 'pending' };
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '连接企业资源' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '使用已有邀请' }));
  const input = screen.getByLabelText('连接码或企业邀请');
  fireEvent.change(input, {
    target: { value: origin + '/' }
  });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  const error = screen.getByRole('alert');
  expect(error.textContent).toContain('连接内容无效，请粘贴完整的连接码或企业邀请链接。');
  expect(input.getAttribute('aria-describedby')).toBe(error.id);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(request).not.toHaveBeenCalled();

  fireEvent.change(input, {
    target: { value: origin + '/device/authorize#enterprise=ABCD-EFGH-JKMN' }
  });
  expect(input.getAttribute('aria-invalid')).toBe('false');
  expect(input.hasAttribute('aria-describedby')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  expect((await screen.findByRole('link', { name: '登录并确认' })).getAttribute('href')).toBe(
    origin + '/device/authorize#code=ABCD-1234-EFGH-5678&enterprise=ABCD-EFGH-JKMN'
  );
  expect(request).toHaveBeenCalledWith('/api/v1/account/connection/authorization/start', {
    method: 'POST',
    body: { origin }
  });
});

it('localizes the welcome choices and updates them without starting model setup', async () => {
  try {
    await act(() => i18n.changeLanguage('en-US'));
    mount();
    expect(screen.getByRole('heading', { name: 'Welcome to KeeCo' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Personal use' })).toBeTruthy();
    expect(screen.getByText('Use your own model or connect an existing device')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Personal use' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect device' }));
    expect(screen.getByText('Open “Device card” on the other device')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Connection code' })).toBeTruthy();
    await act(() => i18n.changeLanguage('zh-CN'));
    expect(screen.getByRole('textbox', { name: '连接码' })).toBeTruthy();
    expect(selfMaasProvidersApi.list).not.toHaveBeenCalled();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

it('keeps a mobile provider draft on back and rejects invalid organization invitations locally', () => {
  setViewport(true);
  mount();
  expect(screen.getByRole('img', { name: 'KeeCo' }).getAttribute('src')).toBe(wordmarkUrl);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('个人使用');
  click('在本机配置模型');
  click('DeepSeek');
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'draft-not-submitted' } });
  click('上一步');
  click('在本机配置模型');
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('draft-not-submitted');
  click('上一步');
  click('上一步');
  click('使用企业资源');
  fireEvent.change(screen.getByLabelText('邀请链接或连接码'), { target: { value: 'invalid' } });
  click('继续');
  expect(screen.getByRole('alert').textContent).toContain('连接内容无效');
  const request = vi.spyOn(apiClient, 'apiRequest');
  const link = 'https://workspace.example.com/device/authorize#enterprise=ABCD-EFGH-JKMN';
  fireEvent.change(screen.getByLabelText('邀请链接或连接码'), { target: { value: link } });
  click('继续');
  expect(screen.getByText('workspace.example.com')).toBeTruthy();
  expect(screen.queryByText(/ABCD-EFGH-JKMN/)).toBeNull();
  click('取消');
  expect((screen.getByLabelText('邀请链接或连接码') as HTMLInputElement).value).toBe(link);
  expect(request).not.toHaveBeenCalled();
});
