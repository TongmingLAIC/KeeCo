import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { MemoryManagementDialog, type MemoryManagementTarget } from './MemoryManagementDialog';
import './MemoryPage.css';
import { useRef, useState } from 'react';
import { ChevronRight, Settings2 } from 'lucide-react';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { MemoryLibraryBrowser } from '@keeco/plugins/memory/client/MemoryLibraryBrowser';
import { Button, ContentState } from '@keeco/components/basic';
import { useMemoryLibraries } from '@keeco/plugins/memory/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  linkeeMemWorkspaceHref,
  type LibrarySection,
  type MemoryLibraryRegistration
} from '@keeco/plugins/memory/public';
import { pluginStatusLabels } from '@keeco/shared/pluginUI/pluginStatusLabels';

export function MemoryLibraries() {
  const { user } = useAuth();
  // Drop registration drafts and credential fields on an identity change.
  return (
    <Libraries
      key={JSON.stringify([user?.tenantId, authSubjectId(user)])}
      owner={authSubjectId(user)}
      tenant={user?.tenantId}
    />
  );
}

function Libraries({
  owner,
  tenant
}: {
  owner: string | undefined;
  tenant: string | null | undefined;
}) {
  const { libraries } = useMemoryLibraries();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<MemoryManagementTarget | null>(null);
  const view = params.get('view');
  const { state, pathname } = useLocation();
  const materials = pathname === '/memory/personal';
  const catalogSearch =
    typeof state?.pluginCatalogSearch === 'string' ? state.pluginCatalogSearch : '';
  const registryReturn =
    typeof state?.mcpRegistryReturn === 'string' &&
    /^\/market\/mcp(?:\?|$)/.test(state.mcpRegistryReturn)
      ? state.mcpRegistryReturn
      : undefined;
  const navigationState = { pluginCatalogSearch: catalogSearch, mcpRegistryReturn: registryReturn };
  const libraryHref = (id?: string | null, view?: LibrarySection) =>
    linkeeMemWorkspaceHref(id, view, materials);
  const lastLibrary = useRef('');
  const id = params.get('library');
  const current = libraries.data?.connections.find((row) => row.installationId === id);
  const settings = (row: MemoryLibraryRegistration) =>
    setDialog({ kind: 'connection', connection: row });
  const identity = JSON.stringify([tenant, owner]);
  return (
    <section className="memory-catalog memory-catalog-section">
      <header className="memory-heading">
        <nav className="memory-library-path" aria-label={copy('记忆库路径')}>
          <ol>
            <li>
              <Link
                to={
                  registryReturn ??
                  (materials ? '/files' : { pathname: '/market/plugins', search: catalogSearch })
                }
              >
                {copy(registryReturn ? 'MCP 注册中心' : materials ? '资料' : '插件')}
              </Link>
            </li>
            <li>
              <ChevronRight size={14} aria-hidden />
              {id ? (
                <Link
                  to={!materials ? '/market/plugins?plugin=linkeemem' : libraryHref()}
                  state={navigationState}
                  onClick={() => {
                    lastLibrary.current = id;
                  }}
                >
                  {materials ? copy('记忆库') : 'LinkeeMem'}
                </Link>
              ) : (
                <h1 aria-current="page">{copy('全部记忆库')}</h1>
              )}
            </li>
            {id && (
              <li>
                <ChevronRight size={14} aria-hidden />
                <h1 aria-current="page">
                  {current?.coreMemoryClient ? copy('记忆库') : (current?.name ?? copy('记忆库'))}
                </h1>
              </li>
            )}
          </ol>
        </nav>
        {current?.hostedMemory ? null : current ? (
          <Button icon={<Settings2 size={16} aria-hidden />} onClick={() => settings(current)}>
            {copy('连接设置')}
          </Button>
        ) : (
          !id && (
            <Button onClick={() => setDialog({ kind: 'connections' })}>{copy('管理连接')}</Button>
          )
        )}
      </header>
      {libraries.isError ? (
        <LoadFailure title={copy('无法读取独立记忆库')} onRetry={libraries.refetch} />
      ) : libraries.isPending ? (
        <ContentState busy title={copy('正在读取连接配置…')} />
      ) : current ? (
        view && !current.access.sections.some((section) => section === view) ? (
          <ContentState
            title={copy('此内容当前不可访问')}
            actions={
              <Link to={libraryHref(id)} state={navigationState}>
                {copy('返回记忆库')}
              </Link>
            }
          />
        ) : current.canBrowse ? (
          <MemoryLibraryBrowser
            key={current.installationId}
            installationId={current.installationId}
            access={current.access}
            requestedView={view}
            onViewChange={(next) => {
              const updated = new URLSearchParams(params);
              updated.set('view', next);
              setParams(updated, { state: navigationState });
            }}
            identity={identity}
            onSettings={current.hostedMemory ? undefined : () => settings(current)}
          />
        ) : (
          <ContentState title={copy('当前连接无法读取此内容')} />
        )
      ) : id ? (
        <ContentState title={copy('找不到这个记忆库')} />
      ) : libraries.data.connections.length ? (
        <ul className="memory-catalog-grid memory-library-list">
          {libraries.data.connections.map((row) => (
            <li key={row.installationId}>
              <Link
                className="memory-catalog-card"
                to={libraryHref(row.installationId)}
                state={navigationState}
                onClick={() => {
                  lastLibrary.current = row.installationId;
                }}
                ref={(node) => {
                  if (node && lastLibrary.current === row.installationId) {
                    node.focus();
                    lastLibrary.current = '';
                  }
                }}
                aria-label={row.name}
              >
                <spectrumIcons.memory size={48} aria-hidden />
                <span className="memory-card-copy">
                  <strong>{row.name}</strong>
                  <StatusNotice
                    as="span"
                    tone={
                      !row.canBrowse && ['active', 'partially_active'].includes(row.status)
                        ? 'warning'
                        : 'info'
                    }
                  >
                    {!row.canBrowse && ['active', 'partially_active'].includes(row.status)
                      ? copy('暂不可用')
                      : (pluginStatusLabels[row.status] ?? copy('状态待确认'))}
                  </StatusNotice>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <StatusNotice as="p" tone="warning" className="memory-muted">
          {copy('尚未连接独立记忆库')}
        </StatusNotice>
      )}
      {dialog && <MemoryManagementDialog target={dialog} onClose={() => setDialog(null)} />}
    </section>
  );
}
