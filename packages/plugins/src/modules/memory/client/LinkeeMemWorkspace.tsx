import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { useEffect, useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { scopedMemoryApi } from './api/scopedMemory';
import { ChevronRight } from 'lucide-react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { Button, ContentState } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { useMemoryLibraries } from '@keeco/plugins/memory/client';
import {
  librarySections,
  pluginMemoryLibraryHref,
  scopedMemorySections
} from '@keeco/plugins/memory/client/sections';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { homeRecentScope, recordHomeUsage } from '@keeco/shared/systemAppearance/homeRecentUsage';
import { linkeeMemConnection } from '../public';
import { MaterialsSubtabs } from './marketRoute';
import MemoryPage from './MemoryPage';
import { MemoryLibraryBrowser } from './MemoryLibraryBrowser';
import { MemoryLibraries } from './MemoryLibraries';
import { MemoryManagementDialog } from './MemoryManagementDialog';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { HostCapabilityUnavailable } from '@keeco/components/advanced/HostCapabilityUnavailable';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';

export default function LinkeeMemWorkspace({ librariesOnly }: { librariesOnly: boolean }) {
  const { user, status } = useAuth();
  const recentScope = status === 'authenticated' ? homeRecentScope(user) : undefined;
  const [params, setParams] = useSearchParams();
  const requestsLibraries =
    params.has('library') ||
    librarySections.some(({ value }) => value !== 'memories' && value === params.get('view'));
  const openLibraries =
    hostCapability('memoryLibraries') &&
    (params.has('library') || params.get('view') === 'libraries');
  const unsupportedScope =
    !openLibraries && librariesOnly && (params.has('scope') || params.has('section'));
  useEffect(() => {
    if (!unsupportedScope)
      recordHomeUsage(recentScope, [
        { kind: 'plugin', packageKey: linkeeMemConnection.serverName, entry: 'workspace' }
      ]);
  }, [recentScope, unsupportedScope]);
  if (openLibraries) return <MemoryLibraries />;
  if (requestsLibraries && !hostCapability('memoryLibraries'))
    return (
      <HostCapabilityUnavailable
        capability="memoryLibraries"
        actions={
          <Button
            onClick={() => {
              const next = new URLSearchParams(params);
              next.delete('library');
              next.delete('view');
              setParams(next, { replace: true });
            }}
          >
            {copy('查看记忆')}
          </Button>
        }
      />
    );
  if (unsupportedScope)
    return (
      <ContentState
        title={copy('记忆服务尚未启动')}
        actions={<Link to="/market/plugins?plugin=linkeemem">{copy('管理 LinkeeMem')}</Link>}
      />
    );
  return (
    <MemoryWorkspaceHome
      key={JSON.stringify([user?.tenantId, authSubjectId(user)])}
      librariesOnly={librariesOnly}
    />
  );
}

function MemoryWorkspaceHome({ librariesOnly }: { librariesOnly: boolean }) {
  const [params, setParams] = useSearchParams();
  const [connectionDialog, setConnectionDialog] = useState<'unopened' | 'open' | 'closed'>(
    'unopened'
  );
  const supportsLibraries = hostCapability('memoryLibraries');
  const { libraries } = useMemoryLibraries(supportsLibraries);
  const { user } = useAuth();
  const location = useLocation();
  const materials = location.pathname === '/memory/personal';
  const mobile = useMobileForm();
  const owner = authSubjectId(user);
  const scopes = useQuery({
    queryKey: ['memory-scopes', user?.tenantId, owner],
    queryFn: ({ signal }) => scopedMemoryApi.scopes({ signal }),
    enabled: !librariesOnly && !!owner
  });
  const tabs = useId();
  const requested = supportsLibraries
    ? librarySections.find((section) => section.value === params.get('view'))
    : undefined;
  const selected = requested?.value ?? 'memories';
  const connections = libraries.data?.connections ?? [];
  const hosted = connections.find((row) => row.hostedMemory);
  const current = connections.find((row) => row.coreMemoryClient);
  if (
    supportsLibraries &&
    !libraries.isError &&
    librariesOnly &&
    connectionDialog === 'unopened' &&
    current &&
    !params.has('section') &&
    !params.has('scope')
  ) {
    return (
      <Navigate
        replace
        state={location.state}
        to={pluginMemoryLibraryHref(current.installationId, requested?.value, materials)}
      />
    );
  }
  const available = connections.filter(
    (row) => row.canBrowse && row.access.sections.includes(selected)
  );
  const openLibrary = (id: string) => pluginMemoryLibraryHref(id, selected, materials);
  const scopeKind = scopedMemorySections.find(({ value }) => value === params.get('section'));
  // The tablist carries content types only (记忆 / 关系图谱 / 文档 / 经验);
  // scopes (全部/个人/项目…) stay a selector inside the memory list state —
  // MemoryPage's scope picker — instead of sitting beside them as sibling tabs.
  const items = [
    { key: 'memories', label: copy('记忆') },
    ...(supportsLibraries
      ? librarySections
          .filter(({ value }) => value !== 'memories')
          .map(({ value, label }) => ({ key: value, label: copy(label) }))
      : [])
  ];
  const chooseView = (value: string) => {
    const next = new URLSearchParams(params);
    next.delete('scope');
    next.delete('section');
    next.delete('view');
    if (value !== 'memories') next.set('view', value);
    setParams(next, { state: location.state });
  };
  return (
    <section
      className={`memory-catalog memory-catalog-section${materials ? ' keeco-toolbar-options' : ''}`}
      data-materials={materials || undefined}
    >
      <header className="memory-heading">
        {materials ? (
          !mobile && <h1>{copy('记忆')}</h1>
        ) : (
          <nav className="memory-library-path" aria-label={copy('记忆库路径')}>
            <ol>
              <li>
                <Link
                  to={{ pathname: '/market/plugins', search: location.state?.pluginCatalogSearch }}
                >
                  {copy('插件')}
                </Link>
              </li>
              <li>
                <Link
                  to={
                    materials
                      ? '/files'
                      : { pathname: '/market/plugins', search: location.state?.pluginCatalogSearch }
                  }
                >
                  {copy(materials ? '资料' : '插件')}
                </Link>
              </li>
              <li>
                <ChevronRight size={14} aria-hidden />
                <h1 aria-current="page">{copy('记忆库')}</h1>
              </li>
            </ol>
          </nav>
        )}
        {selected === 'memories' &&
          supportsLibraries &&
          (materials || connections.some((row) => !row.hostedMemory)) && (
            <Link
              to={pluginMemoryLibraryHref(undefined, undefined, materials)}
              state={location.state}
            >
              {copy('全部记忆库')}
            </Link>
          )}
      </header>
      {/* In the materials tab these content tabs live in the persistent row
          above the scroller (MaterialsSubtabSlot); the heading below scrolls.
          A single content type renders no tablist at all. */}
      {items.length > 1 && (
        <MaterialsSubtabs>
          <ViewTabs
            appearance="pills"
            id={tabs}
            panelId={tabs + '-panel'}
            label={copy('记忆库内容')}
            value={selected}
            onChange={chooseView}
            items={items}
          />
        </MaterialsSubtabs>
      )}
      <div
        id={tabs + '-panel'}
        role="tabpanel"
        aria-labelledby={items.length > 1 ? tabs + '-' + selected + '-tab' : undefined}
      >
        {hosted?.canBrowse &&
          hosted.access.sections.includes(selected) &&
          (selected !== 'memories' || !scopeKind) && (
            <MemoryLibraryBrowser
              key={hosted.installationId}
              installationId={hosted.installationId}
              identity={JSON.stringify([user?.tenantId, owner])}
              access={hosted.access}
              requestedView={selected}
              onViewChange={chooseView}
              inWorkspace
            />
          )}
        {selected === 'memories' && !librariesOnly ? (
          <MemoryPage inPlugin={!materials} scopes={scopes} />
        ) : hosted?.canBrowse &&
          hosted.access.sections.includes(selected) ? null : libraries.isError ? (
          <LoadFailure title={copy('无法读取独立记忆库')} onRetry={libraries.refetch} />
        ) : libraries.isPending ? (
          <ContentState busy title={copy('正在读取连接配置…')} />
        ) : libraries.data?.hostedStarting ? (
          <ContentState busy title={copy('正在启动记忆服务…')} />
        ) : available.length === 1 && connectionDialog === 'unopened' ? (
          <Navigate replace state={location.state} to={openLibrary(available[0]!.installationId)} />
        ) : available.length ? (
          <ul className="memory-catalog-grid memory-library-list">
            {available.map((row) => (
              <li key={row.installationId}>
                <Link
                  className="memory-catalog-card"
                  state={location.state}
                  to={openLibrary(row.installationId)}
                >
                  {row.name}
                </Link>
              </li>
            ))}
          </ul>
        ) : !librariesOnly ? (
          <ContentState
            title={copy('本机 LinkeeMem 引擎尚未就绪')}
            actions={
              <>
                <Button type="primary" onClick={() => void libraries.refetch()}>
                  {copy('重试')}
                </Button>
                <Link to="/market/plugins?plugin=linkeemem" state={location.state}>
                  {copy('管理本机服务')}
                </Link>
              </>
            }
          />
        ) : (
          <ContentState
            title={copy(connections.length ? '此内容当前不可访问' : '尚未连接独立记忆库')}
            description={copy(
              connections.length
                ? '请在记忆库的连接设置中核对读取权限。'
                : '连接提供此内容的 LinkeeMem 服务，即可在这里查看。'
            )}
            actions={
              <Button onClick={() => setConnectionDialog('open')}>
                {copy(connections.length ? '管理连接' : '连接其他服务端')}
              </Button>
            }
          />
        )}
      </div>
      {connectionDialog === 'open' && (
        <MemoryManagementDialog
          target={{ kind: 'connections' }}
          onClose={() => setConnectionDialog('closed')}
        />
      )}
    </section>
  );
}
