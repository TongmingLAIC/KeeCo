import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, ContentState } from '@keeco/components/basic';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import { safeCapabilityReturn } from './capabilities/capabilityNavigation';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginMark } from './PluginLibraryMark';
import {
  localText,
  pluginCatalog,
  pluginName,
  type BuiltinOffer,
  type PluginPackage
} from './pluginLibraryPresentation';
import {
  describeInstall,
  preferredInstall,
  setPluginEnabled,
  type PluginInstallControl
} from './pluginEnablement';
import './PluginAuthorizationList.css';

type Install = PluginInstallControl & { revision: PluginPackage };
type CatalogReturn = { catalog?: string; pluginFocus?: string; pluginScroll?: number };

function detailHref(packageKey: string, catalog?: string) {
  const saved = safeCapabilityReturn(catalog);
  const url = new URL(saved ?? '/market/plugins', 'http://keeco.local');
  url.searchParams.set('plugin', packageKey);
  for (const key of ['tab', 'installation', 'member', 'service', 'external'])
    url.searchParams.delete(key);
  return url.pathname + url.search;
}

/** Settings lists installed plugins and only changes whether each one is enabled. */
export function PluginAuthorizationList() {
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const location = useLocation();
  const go = useNavigate();
  const client = useQueryClient();
  const returned = (location.state ?? null) as CatalogReturn | null;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const query = useQuery({
    queryKey: ['plugin-installations', authSubjectId(user), user?.tenantId, 'authorization'],
    retry: false,
    queryFn: async ({ signal }) => {
      const [packages, installations] = await Promise.all([
        apiGet<{ packages: PluginPackage[]; builtins?: BuiltinOffer[] }>(
          '/api/v1/standard-plugins/packages',
          { signal }
        ),
        apiGet<Install[]>('/api/v1/standard-plugins/installations', { signal })
      ]);
      return {
        packages: packages.packages,
        offers: packages.builtins ?? [],
        installations: installations.filter(
          (row) => row.installation.observedState !== 'tombstoned'
        )
      };
    }
  });
  const catalog = pluginCatalog(query.data?.packages ?? [], query.data?.offers ?? []);
  const grouped = new Map<string, Install[]>();
  for (const row of query.data?.installations ?? []) {
    const key = row.revision.packageKey;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  const rows = [...grouped.entries()]
    .map(([packageKey, installations]) => {
      const selected = preferredInstall(installations);
      if (!selected) return null;
      const pkg =
        catalog.find(
          (item) => item.packageKey === packageKey && item.digest === selected.revision.digest
        ) ??
        catalog.find((item) => item.packageKey === packageKey) ??
        selected.revision;
      if (pkg.externalAgentProvider) return null;
      return {
        packageKey,
        pkg,
        installation: describeInstall(selected, pkg.hostRequirement)
      };
    })
    .filter((row) => row !== null)
    .sort((a, b) =>
      pluginName(a.pkg, language).localeCompare(pluginName(b.pkg, language), language)
    );
  const toggle = async (row: (typeof rows)[number], enabled: boolean) => {
    if (busyKey) return;
    setBusyKey(row.packageKey);
    setError('');
    try {
      await setPluginEnabled(row.installation, enabled);
      await client.invalidateQueries({ queryKey: ['plugin-installations'] });
      await refreshUIPlugins(client);
    } catch (cause) {
      setError(standardPluginActionFailure(cause));
    } finally {
      setBusyKey(null);
    }
  };
  return (
    <ProPageContainer
      className="application-store plugin-library-page plugin-catalog-surface capability-settings plugin-authorization"
      title={false}
      breadcrumbRender={false}
    >
      <PageHeader title={copy('插件')} />
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {query.isPending && <ContentState busy title={copy('正在读取目录')} />}
      {query.isError && (
        <LoadFailure title={copy('无法读取目录')} onRetry={query.refetch} />
      )}
      {query.isSuccess && !rows.length && (
        <ContentState
          title={copy('尚未安装插件')}
          actions={<Button onClick={() => go('/market/plugins')}>{copy('浏览目录')}</Button>}
        />
      )}
      {rows.length > 0 && (
        <ul className="plugin-authorization-list" aria-label={copy('插件')}>
          {rows.map((row) => {
            const name = pluginName(row.pkg, language);
            const summary = localText(row.pkg.summary, language);
            return (
              <li key={row.packageKey}>
                <span className="plugin-authorization-identity">
                  <PluginMark pkg={row.pkg} />
                  <span className="plugin-authorization-copy">
                    <strong>{name}</strong>
                    {summary && summary !== name && <span>{summary}</span>}
                  </span>
                </span>
                <span className="plugin-authorization-controls">
                  <PluginEnableSwitch
                    row={row.installation}
                    name={name}
                    busy={busyKey === row.packageKey}
                    onChange={(enabled) => void toggle(row, enabled)}
                  />
                  <Link
                    className="plugin-authorization-open"
                    to={detailHref(row.packageKey, returned?.catalog)}
                    state={returned}
                    aria-label={copy('查看{{v0}}详情', { v0: name })}
                  >
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </ProPageContainer>
  );
}
