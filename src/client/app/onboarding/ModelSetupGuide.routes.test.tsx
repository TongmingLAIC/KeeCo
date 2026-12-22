import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import ModelSetupGuide from './ModelSetupGuide';
import { profileRoutes } from '../settings/profileRoutes';
const readiness = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({
  user: { kind: 'account', accountId: 'cloud-account', ownerId: undefined as string | undefined }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: auth.user })
}));
vi.mock('./modelReadiness', () => ({
  checkModelReadiness: readiness,
  startupModelKey: () => ['startup'],
  startupSetupDismissed: () => false,
  dismissStartupSetup: () => {}
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it.each([
  '/',
  '/session/existing',
  '/market/models',
  '/session/existing?device=computer&pairing=pair&grant=grant',
  '/?homeDevice=computer',
  '/memory/personal',
  '/profile/devices',
  '/settings/models?tab=services',
  '/profile/model-access'
])('does not interrupt %s with local model setup', (path) => {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        handle: { surface: 'app' },
        element: (
          <>
            <ModelSetupGuide />
            <p>当前内容</p>
          </>
        )
      }
    ],
    { initialEntries: [path] }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  expect(screen.getByText('当前内容')).toBeTruthy();
  expect(readiness).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['account', 'local-owner'])('opens explicit model setup for %s', async (kind) => {
  auth.user = {
    kind,
    accountId: kind === 'account' ? 'cloud-account' : '',
    ownerId: kind === 'local-owner' ? 'host-owner' : undefined
  };
  readiness.mockResolvedValue({ status: 'empty' });
  const state = { settingsReturnTo: '/projects' };
  const router = createMemoryRouter(
    [
      {
        handle: { surface: 'app' },
        element: (
          <>
            <ModelSetupGuide />
            <Outlet />
          </>
        ),
        children: [...profileRoutes, { path: '/settings/models', element: null }]
      }
    ],
    {
      initialEntries: [
        { pathname: '/profile/model-access', search: '?setup=model&tab=services', state }
      ]
    }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  await waitFor(() => expect(router.state.location.pathname).toBe('/settings/models'));
  expect(readiness).toHaveBeenCalledOnce();
  await act(() => vi.dynamicImportSettled());
  expect(await screen.findByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /close|关闭/i }));
  await waitFor(() => expect(router.state.location.search).toBe('?tab=services'));
  expect(router.state.location.state).toEqual(state);
  expect(screen.queryByRole('dialog')).toBeNull();
});
