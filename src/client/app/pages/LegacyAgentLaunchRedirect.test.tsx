import { render, waitFor } from '@testing-library/react';
import { createMemoryRouter, matchRoutes, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import * as transport from '@keeco/shared/api/mobileNativeTransport';
import { applicationRoutes } from '../routes';

const hooks = vi.hoisted(() => ({ signedIn: vi.fn(), catalog: vi.fn() }));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: hooks.signedIn }));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({ useAgentCatalog: hooks.catalog }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  ['/aaas/launch?id=grant', false, false, false, '/'],
  ['/market/agents/launch', true, false, false, '/market/agents'],
  ['/market/agents/launch/unknown', true, false, true, '/market/agents'],
  ['/market/agents/launch/tenant', true, true, true, '/market/agents?agent=grant'],
  ['/market/agents/launch/other?id=grant', true, false, true, '/session']
] as const)(
  'resolves %s through the installed routes',
  async (entry, signedIn, mobile, enabled, to) => {
    vi.spyOn(transport, 'hasMobileNativeCarrier').mockReturnValue(mobile);
    hooks.signedIn.mockReturnValue(signedIn);
    hooks.catalog.mockReturnValue({
      data: [{ id: 'grant', tenantAgentId: 'tenant', name: '助手' }]
    });
    const route = matchRoutes(applicationRoutes, entry)!.at(-1)!.route;
    const router = createMemoryRouter([route, { path: '*', element: null }], {
      initialEntries: [entry]
    });
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'));
    const { pathname, search, state } = router.state.location;
    expect(pathname + search).toBe(to);
    expect(hooks.catalog).toHaveBeenCalledWith(undefined, { enabled });
    if (to === '/session') expect(state.mentionAgent).toMatchObject({ id: 'grant', name: '助手' });
  }
);
