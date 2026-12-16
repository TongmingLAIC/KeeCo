import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import AppRoot from './App';
import { useAppSitePreferences } from './sitePreferences';

// This suite isolates appearance preferences; onboarding has its own identity/router tests.
vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return { ...actual, useAuth: () => ({ user: null }) };
});

vi.mock('./onboarding/ModelSetupGuide', () => ({ default: () => null }));

vi.mock('./session/SessionCommandCatalog', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}));

vi.mock('@keeco/components/advanced/auth/AuthChallenge', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/components/advanced/auth/AuthChallenge')>();
  return {
    ...actual,
    AuthChallengeProvider: ({ children }: { children: ReactNode }) => <>{children}</>
  };
});

function PreferencesProbe() {
  const {
    themeMode,
    themePackageId,
    customThemeColor,
    fontId,
    fontSize,
    setThemePackageId,
    setCustomThemeColor,
    setFontId,
    setFontSize
  } = useAppSitePreferences();
  return (
    <div>
      <output>
        {themeMode}:{themePackageId}:{customThemeColor}:{fontId}:{fontSize}
      </output>
      <button type="button" onClick={() => setThemePackageId('deepsea')}>
        切换深海主题
      </button>
      <button
        type="button"
        onClick={() => {
          setCustomThemeColor('#123456');
          setThemePackageId('custom');
        }}
      >
        切换自定义主题
      </button>
      <button type="button" onClick={() => setFontId('songti')}>
        切换宋体
      </button>
      <button type="button" onClick={() => setFontSize(3)}>
        放大字号
      </button>
    </div>
  );
}

function renderRoot() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route element={<AppRoot />}>
            <Route path="/" element={<PreferencesProbe />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('AppRoot site preferences', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(['light', 'dark'])('applies the same %s appearance in Web and desktop', (mode) => {
    function mountAppearance() {
      window.localStorage.clear();
      window.localStorage.setItem('tlaic.app.themeMode', mode);
      const view = renderRoot();
      const root = view.container.querySelector<HTMLElement>('.app-root')!;
      expect(root.classList.contains(`theme-${mode}`)).toBe(true);
      expect(root.style.getPropertyValue('--keeco-font-body')).toBe('14px');
      expect(root.style.getPropertyValue('--keeco-color-bg-container')).toBeTruthy();
      const styles = Object.fromEntries(
        Array.from(root.style, (name) => [name, root.style.getPropertyValue(name)])
      );
      view.unmount();
      return styles;
    }

    const web = mountAppearance();
    vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    expect(mountAppearance()).toEqual(web);
  });

  it('persists theme package, font and size preferences and drops the legacy palette keys', async () => {
    window.localStorage.setItem('tlaic.app.themePalette', '{"primary":"#7C3AED"}');
    window.localStorage.setItem('tlaic.app.themePaletteVersion', 'login-violet-v1');

    renderRoot();

    await waitFor(() => expect(screen.getByText('system:black:#3264d6:yahei:2')).toBeTruthy());
    expect(window.localStorage.getItem('tlaic.app.themePalette')).toBeNull();
    expect(window.localStorage.getItem('tlaic.app.themePaletteVersion')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '切换深海主题' }));
    fireEvent.click(screen.getByRole('button', { name: '切换宋体' }));
    fireEvent.click(screen.getByRole('button', { name: '放大字号' }));

    await waitFor(() => expect(screen.getByText('system:deepsea:#3264d6:songti:3')).toBeTruthy());
    expect(window.localStorage.getItem('tlaic.app.themePackageId')).toBe('deepsea');
    expect(window.localStorage.getItem('tlaic.app.fontId')).toBe('songti');
    expect(window.localStorage.getItem('tlaic.app.fontSize')).toBe('3');

    cleanup();
    renderRoot();
    await waitFor(() => expect(screen.getByText('system:deepsea:#3264d6:songti:3')).toBeTruthy());
  });

  it.each(['deepsea', 'rainbow'])('migrates a legacy %s preference to black', async (id) => {
    window.localStorage.setItem('tlaic.app.themePackageId', id);

    renderRoot();

    await waitFor(() => expect(screen.getByText('system:black:#3264d6:yahei:2')).toBeTruthy());
    expect(window.localStorage.getItem('tlaic.app.themePackageId')).toBe('black');
  });

  it('restores a stored theme package and coerces dark-only packages in light mode', async () => {
    window.localStorage.setItem('tlaic.app.themePackageId', 'starry');

    renderRoot();

    await waitFor(() => expect(screen.getByText('system:black:#3264d6:yahei:2')).toBeTruthy());
    expect(window.localStorage.getItem('tlaic.app.themePackageId')).toBe('black');

    cleanup();
    window.localStorage.setItem('tlaic.app.themePackageId', 'forest');
    renderRoot();

    await waitFor(() => expect(screen.getByText('system:forest:#3264d6:yahei:2')).toBeTruthy());
  });

  it('persists and restores a custom primary color theme', async () => {
    renderRoot();

    fireEvent.click(await screen.findByRole('button', { name: '切换自定义主题' }));

    await waitFor(() => expect(screen.getByText('system:custom:#123456:yahei:2')).toBeTruthy());
    expect(window.localStorage.getItem('tlaic.app.themePackageId')).toBe('custom');
    expect(window.localStorage.getItem('tlaic.app.customThemeColor.v1')).toBe('#123456');

    cleanup();
    renderRoot();

    await waitFor(() => expect(screen.getByText('system:custom:#123456:yahei:2')).toBeTruthy());
  });
  it('loads changed appearance from another window and applies it to the document', async () => {
    renderRoot();
    act(() => {
      localStorage.setItem('tlaic.app.themeMode', 'dark');
      localStorage.setItem('tlaic.app.themePackageId', 'forest');
      localStorage.setItem('tlaic.app.fontId', 'songti');
      localStorage.setItem('tlaic.app.fontSize', '3');
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    await waitFor(() => expect(screen.getByText('dark:forest:#3264d6:songti:3')).toBeTruthy());
    expect(document.documentElement.classList.contains('theme-dark')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--app-primary')).toBe('#4ade80');
  });
});
