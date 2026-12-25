import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Navigate, useLocation } from 'react-router-dom';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import { linkeeMemConnection, linkeeMemWorkspaceSurface } from '../public';

const noSubscribe = () => () => {};
const unavailable = () => false;

/**
 * The materials tab's one persistent row: section chips plus, for the section
 * that owns them, a slot its secondary tabs portal into (market's anchor-bar
 * hierarchy — chips stay, the page heading scrolls away). Null everywhere
 * except inside the session window's materials main tab.
 */
export const MaterialsSubtabSlot = createContext<HTMLDivElement | null>(null);

/** Renders chrome into the materials persistent row when that row hosts it. */
export function MaterialsSubtabs({ children }: { children: ReactNode }) {
  const slot = useContext(MaterialsSubtabSlot);
  // No slot (market route, or the slot's first paint): render in place, so the
  // tabs never disappear between the section row's ref and the portal mount.
  return slot ? createPortal(children, slot) : children;
}

export function useLinkeeMemWorkspaceStatus() {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  const available = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    () =>
      registry
        ?.snapshot()
        .some(
          ({ slot, id }) =>
            slot === linkeeMemWorkspaceSurface.slot && id === linkeeMemWorkspaceSurface.id
        ) ?? false,
    unavailable
  );
  if (availability && !availability.ready) return availability.error ? 'unavailable' : 'loading';
  return available ? 'ready' : 'unavailable';
}

export function MemoryWorkspaceSurface() {
  const location = useLocation();
  const { user, status } = useAuth();
  const params = new URLSearchParams(location.search);
  const materials = location.pathname === '/memory/personal';
  if (
    params.get('section') === (materials ? 'libraries' : linkeeMemConnection.serverName) &&
    !params.has('scope')
  ) {
    params.delete('section');
    if (!materials) {
      params.set('plugin', linkeeMemConnection.serverName);
      params.set('panel', 'memory');
    }
    if (!params.has('library')) params.set('view', 'libraries');
    return (
      <Navigate
        replace
        to={{ pathname: location.pathname, search: params.toString(), hash: location.hash }}
        state={location.state}
      />
    );
  }
  if (status === 'unauthenticated')
    return <GuestAccessEmpty description={copy('登录后查看记忆')} />;
  return (
    <ContentLoadingIsolation>
      <PluginSurface
        key={JSON.stringify([authSubjectId(user), user?.tenantId])}
        {...linkeeMemWorkspaceSurface}
        unavailableTitle={copy('记忆库')}
        loadingScope="module"
      />
    </ContentLoadingIsolation>
  );
}

export function memoryMarketRoute(location: { pathname: string }, params: URLSearchParams) {
  if (
    location.pathname === '/market/plugins' &&
    ((params.get('plugin') === linkeeMemConnection.serverName &&
      params.get('panel') === 'memory') ||
      params.get('section') === linkeeMemConnection.serverName)
  )
    return <MemoryWorkspaceSurface />;
  return null;
}
