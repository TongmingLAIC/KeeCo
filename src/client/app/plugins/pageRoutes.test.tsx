import { Suspense } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { useEmbeddedSession } from '@keeco/shared/pluginUI/embeddedSession';
import { pluginPageRoute } from './pageRoutes';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

vi.mock('../session/SessionLayout', () => ({
  default: () => (
    <div data-testid="layout">
      <Outlet />
    </div>
  )
}));
vi.mock('../session/SessionPage', () => ({
  default: ({
    sessionId,
    embeddedConversation
  }: {
    sessionId: string;
    embeddedConversation: { heading: string };
  }) => (
    <div>
      {sessionId} {embeddedConversation.heading}
    </div>
  )
}));
afterEach(cleanup);

async function mount(page: PluginPageRoute) {
  const router = createMemoryRouter(
    [
      { path: '/tool', ...pluginPageRoute(page) },
      { path: '/forbidden', element: <div>Access denied</div> }
    ],
    { initialEntries: ['/tool'] }
  );
  const auth = { status: 'authenticated', user: { roles: ['member'] } } as AuthContextValue;
  await act(async () => {
    render(
      <AuthContext.Provider value={auth}>
        <Suspense fallback={null}>
          <RouterProvider router={router} />
        </Suspense>
      </AuthContext.Provider>
    );
  });
}

it('does not preload or mount a page when none of the declared permissions match', async () => {
  const load = vi.fn(async () => ({ default: () => null }));
  await mount({ path: '/tool', preload: true, load, requireAnyPermission: ['agent.manage'] });
  expect(await screen.findByText('Access denied')).toBeTruthy();
  expect(load).not.toHaveBeenCalled();
});

it('allows a matching secondary permission and provides the host conversation in the session layout', async () => {
  function PluginPage() {
    const session = useEmbeddedSession();
    return session('session-id', {
      heading: 'Workspace',
      greeting: 'Hello',
      onAdmissionBlocked: vi.fn()
    });
  }
  await mount({
    path: '/tool',
    load: async () => ({ default: PluginPage }),
    layout: 'session',
    requireAnyPermission: ['agent.manage', 'workflow.author']
  });
  const session = await screen.findByText('session-id Workspace');
  expect(screen.getByTestId('layout').contains(session)).toBe(true);
});
