import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { saveOAuthAttempt, clearOAuthAttempt } from '@keeco/shared/auth/authProcessing';
import { setupI18n } from '@keeco/shared/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthProcessingPage,
  AuthProcessingStatus,
  FeishuAccountChoice
} from '@keeco/components/advanced/auth/AuthProcessingPage';
import { authApi } from '@keeco/shared/api/endpoints';
import { markSessionAbsent } from '@keeco/shared/api/session';

vi.mock('@keeco/shared/auth/useCurrentUser', () => ({
  useAuth: () => ({ completeExternalLogin: vi.fn() })
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const labels = {
  processingLabel: '正在进行统一身份认证',
  failedTitle: '统一身份认证失败',
  backLabel: '返回登录页'
};

describe('AuthProcessingStatus', () => {
  it('uses the full-page brand loading state during authentication', () => {
    const { container } = render(
      <AuthProcessingStatus error={null} onBack={() => undefined} {...labels} />
    );

    expect(screen.getByRole('status', { name: labels.processingLabel })).toBeTruthy();
    expect(container.querySelector('.brand-loading-page')).toBeTruthy();
    expect(screen.queryByText('正在完成登录')).toBeNull();
  });

  it('shows Feishu verification only while the callback is pending', async () => {
    setupI18n('zh-CN');
    saveOAuthAttempt('feishu', { state: 'expected', remember: false, returnTo: '/files' });
    let reject!: () => void;
    const callback = vi.spyOn(authApi, 'feishuCallback').mockReturnValue(
      new Promise((_, fail) => {
        reject = () => fail(new Error('denied'));
      })
    );
    try {
      render(
        <MemoryRouter initialEntries={['/auth/callback/feishu?state=expected&code=test']}>
          <Routes>
            <Route path="/auth/callback/:provider" element={<AuthProcessingPage />} />
          </Routes>
        </MemoryRouter>
      );
      await waitFor(() => expect(callback).toHaveBeenCalledOnce());
      expect(screen.getByRole('status', { name: '正在验证飞书身份' })).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => reject());
      expect(screen.queryByRole('status', { name: '正在验证飞书身份' })).toBeNull();
      expect(await screen.findByRole('button', { name: '返回登录' })).toBeTruthy();
    } finally {
      clearOAuthAttempt('feishu');
    }
  });

  it('shows only the failure reason and the return action when authentication fails', () => {
    const onBack = vi.fn();

    render(<AuthProcessingStatus error="登录状态已失效，请重新登录" onBack={onBack} {...labels} />);

    expect(screen.getByText(labels.failedTitle)).toBeTruthy();
    expect(screen.getByText('登录状态已失效，请重新登录')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: labels.backLabel }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});

describe('Feishu explicit account choice', () => {
  it.each([false, true])(
    'requires current account proof for binding (logout during submission: %s)',
    async (logout) => {
      let finish!: () => void;
      const complete = vi.spyOn(authApi, 'feishuComplete').mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve({ accountId: '019f5aa0-1234-7000-8000-123456789abc' });
        })
      );
      const onComplete = vi.fn().mockResolvedValue(undefined);
      render(
        <FeishuAccountChoice flowToken="synthetic-flow" onComplete={onComplete} onBack={() => {}} />
      );
      expect(complete).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: /注册/ })).toBeNull();
      fireEvent.change(screen.getByLabelText('已有账号邮箱'), {
        target: { value: 'person@example.test' }
      });
      fireEvent.change(screen.getByLabelText('账号密码'), {
        target: { value: 'Example-password-123' }
      });
      fireEvent.click(screen.getByRole('button', { name: '验证并关联已有账号' }));
      await waitFor(() =>
        expect(complete).toHaveBeenCalledWith({
          action: 'bind',
          flowToken: 'synthetic-flow',
          email: 'person@example.test',
          password: 'Example-password-123'
        })
      );
      if (logout) markSessionAbsent();
      await act(async () => finish());
      expect(onComplete).toHaveBeenCalledTimes(logout ? 0 : 1);
    }
  );
});
