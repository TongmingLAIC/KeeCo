import { use, type ComponentType } from 'react';
import type { SessionPageProps } from './SessionPage';

export function routeModule<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>
) {
  let loaded: ComponentType<Props> | undefined;
  let loading: Promise<ComponentType<Props>> | undefined;
  function loadPage() {
    return (loading ??= load().then((module) => (loaded = module.default)));
  }
  return {
    Component(props: Props) {
      const Page = loaded ?? use(loadPage());
      return <Page {...props} />;
    },
    warm() {
      // Rendering the matched page owns the error and its retry UI.
      void loadPage().catch(() => {});
    },
    async preload() {
      try {
        await loadPage();
        return null;
      } catch (error) {
        loading = undefined;
        throw error;
      }
    }
  };
}

export const desktopHomeRoute = routeModule(() => import('../desktop/DesktopHome'));
export const desktopWorkspaceRoute = routeModule(() => import('../workspace/DesktopWorkspace'));
export const appLayoutRoute = routeModule(() => import('../shells/AppLayout'));
export const sessionLayoutRoute = routeModule(() => import('./SessionLayout'));
export const sessionPageRoute = routeModule<SessionPageProps>(() => import('./SessionPage'));

export function workspacePage<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>
) {
  const page = routeModule(load);
  return {
    Component: page.Component,
    warm: page.warm,
    loader() {
      appLayoutRoute.warm();
      page.warm();
      return null;
    }
  };
}

export const capabilitiesRoute = workspacePage(() => import('../pages/CapabilitiesPage'));

// The route loader keeps the current page visible until the destination can
// render synchronously, including the nested layouts of the workspace surface.
export async function preloadSessionRoute(): Promise<null> {
  await Promise.all([
    appLayoutRoute.preload(),
    sessionLayoutRoute.preload(),
    sessionPageRoute.preload()
  ]);
  return null;
}
