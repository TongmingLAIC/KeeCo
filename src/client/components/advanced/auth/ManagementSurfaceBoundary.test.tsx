import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { hasManagementSurface, hasWebConsoleEntry } from '@keeco/shared/auth/managementSurface';
import { ManagementSurfaceBoundary } from '@keeco/components/advanced/auth/ManagementSurfaceBoundary';

const { requestLogin } = vi.hoisted(() => ({ requestLogin: vi.fn() }));
vi.mock('@keeco/shared/auth/authChallengeContext', () => ({
  useAuthChallenge: () => ({ requestLogin })
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('product surface boundary', () => {
  it.each(['web', 'desktop', 'mobile'])('uses backend management capability in %s', (surface) => {
    if (surface === 'desktop')
      vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    if (surface === 'mobile') vi.stubGlobal('__keecoNativeBridge', { request: () => undefined });
    const local = {
      kind: 'local-owner',
      productSurface: 'application' as const,
      managementAvailable: true
    };
    expect(hasManagementSurface(local)).toBe(true);
    expect(hasManagementSurface({ ...local, managementAvailable: false })).toBe(false);
    expect(hasManagementSurface({ productSurface: 'web', managementAvailable: false })).toBe(false);
  });
  it('opens shared login without mounting management and lets a cancelled login retry', () => {
    const value = { status: 'unauthenticated', user: null } as AuthContextValue;
    render(
      <AuthContext.Provider value={value}>
        <ManagementSurfaceBoundary>
          <div>管理内容</div>
        </ManagementSurfaceBoundary>
      </AuthContext.Provider>
    );
    expect(requestLogin).toHaveBeenCalledWith('manual');
    expect(screen.queryByText('管理内容')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(requestLogin).toHaveBeenCalledTimes(2);
  });
  it('keeps enterprise console deep links and catalog entries on the Web host', () => {
    const account = { productSurface: 'web' as const, managementAvailable: true };
    expect(hasWebConsoleEntry(account)).toBe(true);
    expect(hasWebConsoleEntry({ ...account, managementAvailable: false })).toBe(false);
    expect(hasWebConsoleEntry({ ...account, productSurface: 'application' })).toBe(false);
    expect(hasWebConsoleEntry({ ...account, kind: 'local-owner' })).toBe(false);
    vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    expect(hasWebConsoleEntry(account)).toBe(false);
  });

  it('requires an explicit backend capability', () => {
    expect(hasManagementSurface(null)).toBe(false);
    expect(hasManagementSurface({})).toBe(false);
    expect(hasManagementSurface({ productSurface: 'application' })).toBe(false);
    expect(hasManagementSurface({ productSurface: 'web' })).toBe(true);
  });

  it.each([
    ['Android tablet', 'Linux', 'Mozilla/5.0 (Linux; Android 14)', 5],
    ['iPhone', 'iPhone', 'Mozilla/5.0 (iPhone)', 5],
    ['iPad', 'MacIntel', 'Mozilla/5.0 (Macintosh)', 5],
    ['PC', 'Win32', 'Mozilla/5.0 (Windows NT 10.0)', 10]
  ] as const)(
    'does not turn %s device detection into an access restriction',
    (_, platform, userAgent, maxTouchPoints) => {
      vi.stubGlobal('navigator', { platform, userAgent, maxTouchPoints });
      expect(hasManagementSurface({ productSurface: 'web' })).toBe(true);
      expect(hasManagementSurface({ managementAvailable: false })).toBe(false);
    }
  );

  it.each(['application', undefined] as const)(
    'does not mount management content for %s even with admin roles',
    (productSurface) => {
      let mounts = 0;
      function Content() {
        mounts++;
        return <div>管理内容</div>;
      }
      const value = {
        status: 'authenticated',
        user: { productSurface, roles: ['system_admin'] }
      } as AuthContextValue;
      render(
        <AuthContext.Provider value={value}>
          <ManagementSurfaceBoundary>
            <Content />
          </ManagementSurfaceBoundary>
        </AuthContext.Provider>
      );
      expect(mounts).toBe(0);
      expect(screen.queryByText('管理内容')).toBeNull();
      expect(screen.getByRole('heading', { name: '当前入口不可用。' })).toBeTruthy();
      expect(screen.getByRole('link', { name: '返回首页' }).getAttribute('href')).toBe('/');
    }
  );

  it('mounts Web content without granting any resource permission', () => {
    const value = {
      status: 'authenticated',
      user: { productSurface: 'web', roles: [] }
    } as unknown as AuthContextValue;
    render(
      <AuthContext.Provider value={value}>
        <ManagementSurfaceBoundary>
          <div>后续权限检查</div>
        </ManagementSurfaceBoundary>
      </AuthContext.Provider>
    );
    expect(screen.getByText('后续权限检查')).toBeTruthy();
  });
});
