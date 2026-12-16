import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ProfileLayout from './ProfileLayout';

vi.mock('@keeco/shared/branding', () => ({
  useBranding: () => ({
    profile: {
      productShortName: '星澜',
      productName: '星澜智能',
      companyName: '星澜科技',
      companyShortName: '星澜',
      assets: { logo_mark: { revision: 3 } }
    }
  }),
  resolveBrandingAsset: () => '/brand/mark.png'
}));

vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return {
    ...actual,
    useAuth: () => ({
      user: { roles: ['tenant_admin', 'system_admin'] }
    })
  };
});

afterEach(cleanup);

describe('ProfileLayout', () => {
  it('keeps the personal center navigation separate from management plugins', () => {
    render(
      <MemoryRouter initialEntries={['/profile']}>
        <Routes>
          <Route element={<ProfileLayout />}>
            <Route path="/profile" element={<div>个人中心内容</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('个人中心内容')).toBeTruthy();
    const brand = screen.getByRole('link', { name: '返回桌面' });
    expect(brand.textContent).toContain('星澜');
    expect(brand.querySelector('img')?.getAttribute('src')).toBe('/brand/mark.png');
    expect(screen.getByRole('banner')).toBeTruthy();
    const navigation = screen.getByRole('navigation', { name: '网站功能导航' });
    expect(within(navigation).getByRole('link', { name: '桌面' })).toBeTruthy();
    expect(within(navigation).queryByRole('link', { name: '控制台' })).toBeNull();
    expect(within(navigation).queryByRole('link', { name: '平台管理' })).toBeNull();
    expect(within(navigation).getByRole('link', { name: '文档中心' })).toBeTruthy();
  });
});
