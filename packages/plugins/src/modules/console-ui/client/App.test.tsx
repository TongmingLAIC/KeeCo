import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import AdminApp from './index';

function renderRoot(pathname = '/') {
  return render(
    <MemoryRouter initialEntries={[pathname]}>
      <AdminApp />
    </MemoryRouter>
  );
}

const primary = () => document.documentElement.style.getPropertyValue('--admin-color-primary');

describe('admin shared appearance preferences', () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  it.each(['/tenant', '/console/models', '/platform', '/center/workspaces'])(
    'scopes the default management palette to %s',
    async (path) => {
      const management = renderRoot(path);
      await waitFor(() => expect(primary()).toBe('#1549ed'));
      management.unmount();
      renderRoot();
      await waitFor(() => expect(primary()).toBe('#171717'));
    }
  );

  it.each(['light', 'dark'])(
    'restores custom color without overwriting the app selection in %s mode',
    async (mode) => {
      localStorage.setItem('tlaic.app.themeMode', mode);
      localStorage.setItem('tlaic.app.themePackageId', 'custom');
      localStorage.setItem('tlaic.app.customThemeColor.v1', '#7c3aed');
      const view = renderRoot('/tenant');
      await waitFor(() => expect(primary()).toBe('#7c3aed'));
      expect(localStorage.getItem('tlaic.app.themePackageId')).toBe('custom');
      view.unmount();
      renderRoot();
      await waitFor(() => expect(primary()).toBe('#7c3aed'));
    }
  );

  it('follows shared settings changed in another window, including custom color edits', async () => {
    renderRoot();
    await waitFor(() => expect(primary()).toBe('#171717'));
    act(() => {
      localStorage.setItem('tlaic.app.themePackageId', 'custom');
      localStorage.setItem('tlaic.app.customThemeColor.v1', '#be185d');
      window.dispatchEvent(new StorageEvent('storage', { key: 'tlaic.app.themePackageId' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'tlaic.app.customThemeColor.v1' }));
    });
    await waitFor(() => expect(primary()).toBe('#be185d'));
    act(() => {
      localStorage.setItem('tlaic.app.customThemeColor.v1', '#15803d');
      window.dispatchEvent(new StorageEvent('storage', { key: 'tlaic.app.customThemeColor.v1' }));
    });
    await waitFor(() => expect(primary()).toBe('#15803d'));
  });
});
