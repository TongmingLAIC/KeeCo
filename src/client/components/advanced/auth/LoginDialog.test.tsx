import { readStyles } from '@keeco/shared/test/readStyles';
import path from 'node:path';
import { App, ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { overlayWidth } from '@keeco/components/basic/Overlays';
import { LoginDialog } from '@keeco/components/advanced/auth/LoginDialog';
import { authApi } from '@keeco/shared/api/index';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { setupI18n } from '@keeco/shared/i18n';

vi.mock('@keeco/shared/auth/useCurrentUser', () => ({
  useAuth: () => ({ login: vi.fn() })
}));

function renderDialog(onClose = () => undefined) {
  return render(
    <MemoryRouter>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <App>
          <LoginDialog open onClose={onClose} appearance="light" />
        </App>
      </ConfigProvider>
    </MemoryRouter>
  );
}

describe('LoginDialog', () => {
  beforeEach(() => {
    setupI18n('zh-CN');
    vi.spyOn(authApi, 'getAuthMode').mockResolvedValue({ mode: 'managed' });
    vi.spyOn(authApi, 'getLoginConfig').mockResolvedValue({
      hostId: 'host',
      hostname: 'example.test',
      displayName: 'KeeCo',
      passwordEnabled: true,
      emailOtpEnabled: false,
      feishuEnabled: true,
      feishuReady: true,
      dingtalkEnabled: false,
      dingtalkReady: false,
      wecomEnabled: false,
      wecomReady: false
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the responsive overlay width contract', () => {
    renderDialog();

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('tm-login-dialog');
    expect(dialog.style.width).toBe(overlayWidth('compact'));
    expect(dialog.className).toContain('keeco-overlay-modal');
  });

  it.each(['desktop', 'mobile'])(
    'keeps %s sign-in centered with one primary action',
    async (layout) => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: layout === 'mobile' && query === MOBILE_FORM_QUERY,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn()
      }));
      renderDialog();

      expect(await screen.findByRole('button', { name: '使用飞书登录' })).toBeTruthy();
      const dialog = screen.getByRole('dialog');
      expect(dialog.classList.contains('keeco-overlay-floating')).toBe(layout === 'mobile');
      expect(screen.getByRole('img', { name: '登录 KeeCo' })).toBeTruthy();
      expect(dialog.className).not.toMatch(/keeco-overlay-(sheet|form|screen)/);
      expect(screen.getByLabelText('邮箱或用户名').closest('form')?.className).toContain(
        'ant-form-vertical'
      );
      expect(screen.getByLabelText('密码').getAttribute('autocomplete')).toBe('current-password');
      const remember = screen.getByRole('checkbox', { name: '在此设备上保持登录' });
      const forgot = screen.getByRole('button', { name: '忘记密码？' });
      expect(remember.closest('.tm-login-options')?.contains(forgot)).toBe(true);
      expect(screen.getByRole('heading', { name: '登录' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '切换界面语言' })).toBeNull();
      expect(dialog.querySelector('footer')).toBeNull();
      expect(screen.getByRole('button', { name: '登录' }).getAttribute('type')).toBe('submit');
      expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    }
  );

  it('keeps the close control outside the scrollable login body', () => {
    const onClose = vi.fn();
    renderDialog(onClose);

    const closeButton = screen.getByRole('button', { name: /close|关闭/i });
    expect(closeButton.closest('.ant-modal-body')).toBeNull();
    fireEvent.click(closeButton);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('caps form width and lets short viewports scroll inside the current modal container', () => {
    const css = readStyles(path.join(__dirname, 'LoginPage.css'));
    const overlay = readStyles(path.join(__dirname, '../../basic/Overlays.css'));
    expect(overlay).toMatch(/max-height:\s*calc\(100dvh/);
    expect(overlay).toMatch(/\.ant-modal-body[^}]*overflow:\s*auto/s);
    expect(css).not.toMatch(/max-width:\s*min\(30rem/);
  });

  it('binds dialog accents to the live console theme tokens', () => {
    const css = readStyles(path.join(__dirname, 'LoginPage.css'));
    const dialogBlock = css.slice(css.indexOf('.tm-login-screen.tm-login-screen--dialog'));

    expect(dialogBlock).toContain('--tm-login-primary: var(--keeco-color-primary');
    expect(dialogBlock).toContain('--app-primary: var(--keeco-color-primary');
    expect(dialogBlock).not.toContain('width: 24rem');
  });
});
