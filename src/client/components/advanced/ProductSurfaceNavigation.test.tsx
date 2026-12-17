import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ProductSurfaceNavigation } from './ProductSurfaceNavigation';

afterEach(cleanup);

describe('ProductSurfaceNavigation', () => {
  it('lays out the shared site functions as direct links', () => {
    render(<ProductSurfaceNavigation current="profile" locale="zh-CN" />);

    const navigation = screen.getByRole('navigation', { name: '网站功能导航' });
    expect(within(navigation).getByRole('link', { name: '桌面' }).getAttribute('href')).toBe('/');
    expect(within(navigation).getByRole('link', { name: '个人中心' }).getAttribute('href')).toBe(
      '/profile'
    );
    expect(within(navigation).getByRole('link', { name: '文档中心' }).getAttribute('href')).toBe(
      '/docs/'
    );
    expect(within(navigation).getByRole('link', { name: '系统设置' }).getAttribute('href')).toBe(
      '/settings?section=appearance'
    );
    expect(
      within(navigation).getByRole('link', { name: '个人中心' }).getAttribute('aria-current')
    ).toBe('page');
  });

  it('localizes the shared site functions', () => {
    render(<ProductSurfaceNavigation current="app" locale="en-US" />);
    const navigation = screen.getByRole('navigation', { name: 'Website navigation' });
    expect(within(navigation).queryByRole('link', { name: 'Console' })).toBeNull();
    expect(within(navigation).queryByRole('link', { name: 'Platform' })).toBeNull();
    expect(within(navigation).getByRole('link', { name: 'Documentation' })).toBeTruthy();
  });
});
