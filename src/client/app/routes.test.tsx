import { Suspense } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createMemoryRouter,
  matchRoutes,
  RouterProvider,
  type RouteObject
} from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { AuthChallengeContext } from '@keeco/shared/auth/authChallengeContext';
import {
  marketAgentEditorPath,
  marketWorkflowEditorPath,
  marketWorkflowsPath
} from '../shared/menu/marketRoutes';
import { createTenantConsoleRoutes } from '@keeco/plugins/tenant-console/client/routes';
import { createPlatformConsoleRoutes } from '@keeco/plugins/platform-console/client/routes';
import { applicationRoutes, router } from './routes';
import { SettingsCenter } from './settings/SettingsCenter';
import { SettingsPanelGate } from './settings/settingsPanelRoute';
import { resolveManagementRoute } from './workspace/menu/resolve';

function findSurfaceRoute(
  routes: RouteObject[] | undefined,
  surface: string
): RouteObject | undefined {
  for (const route of routes ?? []) {
    if ((route.handle as { surface?: string } | undefined)?.surface === surface) return route;
    const nested = findSurfaceRoute(route.children, surface);
    if (nested) return nested;
  }
  return undefined;
}

describe('application routes', () => {
  it.each([
    '/automations?tab=runs',
    '/permission-control?tab=grants',
    '/files/meetings',
    '/files/sources',
    '/starmap'
  ])('offers guest sign-in at %s before loading account data', async (entry) => {
    const requestLogin = vi.fn();
    const guest = { status: 'unauthenticated', user: null } as AuthContextValue;
    const app = createMemoryRouter(applicationRoutes, { initialEntries: [entry] });
    render(
      <AuthContext.Provider value={guest}>
        <AuthChallengeContext.Provider
          value={{ loginOpen: false, requestLogin, closeLogin: vi.fn() }}
        >
          <Suspense fallback={null}>
            <RouterProvider router={app} />
          </Suspense>
        </AuthChallengeContext.Provider>
      </AuthContext.Provider>
    );
    const login = await screen.findByRole('button', { name: '登录 KeeCo' });
    expect(requestLogin).not.toHaveBeenCalled();
    fireEvent.click(login);
    expect(requestLogin).toHaveBeenCalledExactlyOnceWith('manual');
    expect(app.state.location.pathname + app.state.location.search).toBe(entry);
  });

  it('keeps the legacy source-import link inside the agent route in the management console', () => {
    const routes = [createTenantConsoleRoutes(), createPlatformConsoleRoutes()].flatMap(
      ({ paths, element, pages }) => paths.map((path) => ({ path, element, children: pages }))
    );
    const legacy = matchRoutes(routes, '/tenant/agent/sorcestudio')?.at(-1)?.route.element as {
      props?: { to?: string };
    };
    const destination = legacy.props?.to;
    expect(destination).toBe('/tenant/agent/source-studio');
    expect(matchRoutes(routes, destination!)?.at(-1)?.route.element).toBeTruthy();
  });
  it.each(['/profile/memory', '/profile/experiences', '/profile/materials'])(
    'redirects retired memory page %s to the single memory application',
    (path) => {
      const routes = router.routes;
      const element = matchRoutes(routes, path)?.at(-1)?.route.element as {
        props?: { to?: string; replace?: boolean };
      };
      expect(element.props).toMatchObject({ to: '/memory/personal', replace: true });
      expect(resolveManagementRoute(path)?.pageId).toBe('overview');
    }
  );
  it('opens the unified store directly without redirecting to legacy plugins', () => {
    const root = matchRoutes(router.routes, '/market?view=explore')?.at(-1)?.route.element as {
      type?: unknown;
      props?: { to?: string; replace?: boolean };
    };
    expect(root).toBeTruthy();
    expect(root.props?.to).toBeUndefined();
  });
  it('redirects the retired GenUI catalog to settings', () => {
    const element = matchRoutes(router.routes, '/market/genui')?.at(-1)?.route.element as {
      props: { to: string; replace: boolean };
    };
    expect(element.props).toMatchObject({ to: '/settings', replace: true });
  });
  it('mounts the model service catalog in the capability workspace', () => {
    const page = (path: string) =>
      matchRoutes(router.routes, path)?.at(-1)?.route.element as
        | {
            type?: unknown;
          }
        | undefined;
    expect(page('/market/models')?.type).toBe(page('/market/plugins')?.type);
    expect(page('/market/models')).toBeTruthy();
  });
  function matchedSurfaces(path: string) {
    return (
      matchRoutes(router.routes, path)
        ?.map((match) => (match.route.handle as { surface?: string } | undefined)?.surface)
        .filter(Boolean) ?? []
    );
  }

  it('registers the workflow marketplace route', () => {
    const matches = matchRoutes(router.routes, marketWorkflowsPath);

    expect(matches?.some((match) => match.route.path === marketWorkflowsPath)).toBe(true);
  });

  it.each([marketAgentEditorPath, marketWorkflowEditorPath])(
    'keeps the shared authoring route %s in the user surface',
    (path) => {
      const matches = matchRoutes(router.routes, path);

      expect(matches?.some((match) => match.route.path === path)).toBe(true);
      expect(matchedSurfaces(path)).toContain('app');
      expect(matchedSurfaces(path)).not.toContain('management');
    }
  );

  it('registers the knowledge hub route', () => {
    const matches = matchRoutes(router.routes, '/knowledge');

    expect(matches?.some((match) => match.route.path === '/knowledge')).toBe(true);
  });

  it('mounts plugin pages under their requested session, workspace or standalone layout', () => {
    expect(matchRoutes(router.routes, '/session/123')?.at(-1)?.route.path).toBe(':sessionId');
    expect(matchedSurfaces('/files/meetings')).toContain('app');
    for (const path of ['/device/authorize', '/connections/result', '/agent-cards/example']) {
      expect(matchRoutes(router.routes, path)?.at(-1)?.route.element).toBeTruthy();
      expect(matchedSurfaces(path)).toEqual([]);
    }
  });

  it('preserves the conversation and template when opening legacy automation links', async () => {
    const app = createMemoryRouter(
      [
        ...applicationRoutes.filter((route) => route.path === '/automations/create/*'),
        { path: '/', element: <span /> }
      ],
      { initialEntries: ['/automations/create/template/daily-brief?cid=first%20run'] }
    );
    render(
      <Suspense fallback={null}>
        <RouterProvider router={app} />
      </Suspense>
    );
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(app.state.location.pathname).toBe('/'));
    expect(app.state.location.search).toBe('?purpose=automation&cid=first+run');
    expect(app.state.location.state).toMatchObject({ initialPrompt: expect.any(String) });
  });

  it('registers the global settings page route', () => {
    const matches = matchRoutes(router.routes, '/settings');

    expect(matches?.some((match) => match.route.path === '/settings')).toBe(true);
  });

  it('does not expose a standalone Office workspace', () => {
    expect(matchRoutes(router.routes, '/office')).toBeNull();
  });

  it.each([
    '/automations/create',
    '/automations/create/template/daily-brief',
    '/automations/create/session/collaboration-1'
  ])('keeps the legacy automation conversation route %s as a redirect', (path) => {
    const matches = matchRoutes(router.routes, path);

    expect(matches?.some((match) => match.route.path === '/automations/create/*')).toBe(true);
  });

  it('registers the automation task detail route while keeping static segments first', () => {
    const taskId = '01923f7e-8b1c-7a2d-9e3f-4a5b6c7d8e9f';
    const detail = matchRoutes(router.routes, `/automations/${taskId}`);
    expect(detail?.some((match) => match.route.path === '/automations/:taskId')).toBe(true);
    expect(matchedSurfaces(`/automations/${taskId}`)).toContain('app');

    // Static authoring paths still win over the detail parameter.
    expect(
      matchRoutes(router.routes, '/automations/new')?.some(
        (match) => match.route.path === '/automations/new'
      )
    ).toBe(true);
    expect(
      matchRoutes(router.routes, '/automations/edit')?.some(
        (match) => match.route.path === '/automations/edit'
      )
    ).toBe(true);
  });

  it.each(['/?purpose=conversion', '/?purpose=automation', '/?purpose=conversion&cid=collab-1'])(
    'uses the root collaboration route for %s',
    (path) => {
      const matches = matchRoutes(router.routes, path);

      expect(matches?.some((match) => match.route.path === '/')).toBe(true);
    }
  );

  // 2026-10-01 freeze review: the /assistant route itself is deleted with the
  // assistant module (only /agent keeps a redirect); old deep links must not
  // match any app route.

  it.each(['/assistant', '/assistant/session-1'])(
    'leaves the retired assistant entry %s unrouted',
    (path) => {
      expect(matchRoutes(router.routes, path)).toBeNull();
    }
  );

  it('keeps /desktop as a direct alias of the desktop home', () => {
    const matches = matchRoutes(router.routes, '/desktop');

    expect(matches?.some((match) => match.route.path === '/desktop')).toBe(true);
    expect(matchedSurfaces('/desktop')).toContain('app');
  });

  it('keeps bare / in the desktop app surface', () => {
    const matches = matchRoutes(router.routes, '/');

    expect(matches?.some((match) => match.route.path === '/')).toBe(true);
    expect(matchedSurfaces('/')).toContain('app');
  });

  it('keeps the collaboration entry at /agent untouched', () => {
    const matches = matchRoutes(router.routes, '/agent');

    expect(matches?.some((match) => match.route.path === '/agent')).toBe(true);
    expect(matchedSurfaces('/agent')).toContain('app');
  });

  it.each([
    ['/admin', 'management'],
    ['/tenant', 'management'],
    ['/center', 'management']
  ])('renders %s outside the user-home layout', (path, expectedSurface) => {
    const routes = router.routes;
    const surfaces =
      matchRoutes(routes, path)
        ?.map((match) => (match.route.handle as { surface?: string } | undefined)?.surface)
        .filter(Boolean) ?? [];

    expect(surfaces).toContain(expectedSurface);
    expect(surfaces).not.toContain('app');
  });

  it('keeps account settings in the app navigation', () => {
    for (const path of [
      '/profile',
      '/profile/model-access',
      '/profile/api-keys',
      '/profile/connections'
    ]) {
      const matches = matchRoutes(router.routes, path);
      expect(matches?.some((match) => match.route.handle?.surface === 'app')).toBe(true);
    }
  });

  it('shares one settings layout across every category', () => {
    const host = findSurfaceRoute(router.routes, 'app');
    const routes = (host?.element as { props: { routes: RouteObject[] } }).props.routes;
    const layoutFor = (path: string) =>
      matchRoutes(routes, path)?.find(
        ({ route }) => (route.element as { type?: unknown })?.type === SettingsPanelGate
      )?.route.element as { props: { children: { type?: unknown } } } | undefined;
    const layout = layoutFor('/settings');
    expect(layout?.props.children.type).toBe(SettingsCenter);
    for (const path of [
      '/notifications',
      '/profile',
      '/profile/connections',
      '/profile/devices',
      '/profile/model-access'
    ]) {
      expect(layoutFor(path), path).toBe(layout);
    }
    for (const path of ['/memory/personal', '/knowledge'])
      expect(layoutFor(path), path).toBeUndefined();
  });

  it('leaves /docs to the independently served documentation site', () => {
    expect(matchRoutes(router.routes, '/docs')).toBeNull();
    expect(matchRoutes(router.routes, '/docs/app/models')).toBeNull();
  });

  it('keeps global settings in the user-home layout', () => {
    expect(matchedSurfaces('/settings')).toContain('app');
  });

  it('keeps the notification center in the user-home layout', () => {
    expect(matchedSurfaces('/notifications')).toContain('app');
  });

  it.each([
    ['/profile/models', '/profile'],
    ['/profile/channels', '/settings'],
    ['/profile/security', '/settings?section=account'],
    ['/profile/notifications', '/notifications']
  ])('keeps a compatible redirect for retired personal-center route %s', (path, target) => {
    const matches = matchRoutes(router.routes, path);
    const element = matches?.at(-1)?.route.element as {
      props?: { to?: string; replace?: boolean };
    };

    expect(element.props?.to).toBe(target);
    expect(element.props?.replace).toBe(true);
  });
});

it.each(['agents', 'plugins', 'skills', 'mcp', 'applications'])(
  'registers capability settings %s inside SettingsCenter',
  (category) => {
    const host = findSurfaceRoute(router.routes, 'app');
    const routes = (host?.element as { props: { routes: RouteObject[] } }).props.routes;
    const matches = matchRoutes(routes, `/settings/capabilities/${category}`);
    expect(matches?.at(-1)?.route.path).toBe('/settings/capabilities/:category');
    const gate = matches?.find(
      ({ route }) => (route.element as { type?: unknown })?.type === SettingsPanelGate
    )?.route.element as { props: { children: { type?: unknown } } } | undefined;
    expect(gate?.props.children.type).toBe(SettingsCenter);
  }
);
