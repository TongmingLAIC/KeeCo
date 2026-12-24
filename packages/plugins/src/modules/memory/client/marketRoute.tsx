import { Navigate, useLocation } from 'react-router-dom';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { linkeeMemConnection, linkeeMemWorkspaceSurface } from '../public';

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
