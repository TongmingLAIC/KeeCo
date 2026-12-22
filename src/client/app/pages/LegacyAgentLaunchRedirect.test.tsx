import { render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, matchRoutes, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import * as transport from '@keeco/shared/api/mobileNativeTransport';
import { applicationRoutes } from '../routes';

const hooks = vi.hoisted(() => ({ auth: vi.fn(), catalog: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: hooks.auth }));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({ useAgentCatalog: hooks.catalog }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function mountLaunch(entry: string) {
  const route = matchRoutes(applicationRoutes, entry)!.at(-1)!.route;
  const router = createMemoryRouter([route, { path: '*', element: null }], {
    initialEntries: [entry]
  });
  render(<RouterProvider router={router} />);
  return router;
}

it('keeps the agent launch URL while a guest signs in', async () => {
  hooks.auth.mockReturnValue({ status: 'unauthenticated', user: null });
  hooks.catalog.mockReturnValue({});
  const entry = '/aaas/launch?id=grant';
  const router = mountLaunch(entry);

  expect(await screen.findByText('登录后启动智能体')).toBeTruthy();
  expect(screen.getByRole('button', { name: '登录 KeeCo' })).toBeTruthy();
  expect(hooks.catalog).toHaveBeenCalledWith(undefined, { enabled: false });
  expect(router.state.location.pathname + router.state.location.search).toBe(entry);
});

it.each([
  ['/market/agents/launch', false, false, '/market/agents'],
  ['/market/agents/launch/unknown', false, true, '/market/agents'],
  ['/market/agents/launch/tenant', true, true, '/market/agents?agent=grant'],
  ['/market/agents/launch/other?id=grant', false, true, '/session']
] as const)('resolves %s through the installed routes', async (entry, mobile, enabled, to) => {
  vi.spyOn(transport, 'hasMobileNativeCarrier').mockReturnValue(mobile);
  hooks.auth.mockReturnValue({ status: 'authenticated' });
  hooks.catalog.mockReturnValue({
    data: [{ id: 'grant', tenantAgentId: 'tenant', name: '助手' }]
  });
  const router = mountLaunch(entry);
  await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'));
  const { pathname, search, state } = router.state.location;
  expect(pathname + search).toBe(to);
  expect(hooks.catalog).toHaveBeenCalledWith(undefined, { enabled });
  if (to === '/session') expect(state.mentionAgent).toMatchObject({ id: 'grant', name: '助手' });
});
