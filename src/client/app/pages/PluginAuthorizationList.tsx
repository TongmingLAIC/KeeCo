import { useDirectoryReturn } from './capabilities/useDirectoryReturn';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { MobileFilterGroup } from '@keeco/components/mobile/MobileFilterGroup';
import filter from '@keeco/shared/assets/mobile/search/actions.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, ContentState, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { CapabilityListSkeleton } from '@keeco/components/advanced/market/CapabilityList';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useRouteReturn, useRouteScroll } from '@keeco/shared/hooks/useRouteReturn';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { safeCapabilityReturn } from './capabilities/capabilityNavigation';
import { MobilePluginControl } from './capabilities/MobilePluginControl';
import { usePluginCatalog } from './usePluginCatalog';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { PluginMark } from './PluginLibraryMark';
import {
  localText,
  catalogRowMatches,
  pluginName,
  type BuiltinOffer,
  type PluginPackage
} from './pluginLibraryPresentation';
import { pluginInstallActive, setPluginEnabled } from './pluginEnablement';
import { pluginAuthorizationRows } from './pluginAuthorizationRows';
import type { CatalogInstall } from './capabilityInventory';
import './PluginAuthorizationList.css';

type CatalogReturn = { catalog?: string; pluginFocus?: string; pluginScroll?: number };

function detailHref(row: CatalogInstall, catalog?: string, mobile = false) {
  const saved = safeCapabilityReturn(catalog);
  const url = new URL(
    mobile ? '/market/plugins' : (saved ?? '/market/plugins'),
    'http://keeco.local'
  );
  url.searchParams.set('plugin', row.revision.packageKey);
  for (const key of ['tab', 'installation', 'member', 'service', 'external'])
    url.searchParams.delete(key);
  if (mobile) {
    url.searchParams.set('installation', row.installation.id);
    url.searchParams.set('packageId', row.revision.packageId);
    url.searchParams.set('digest', row.revision.digest);
    url.searchParams.set('panel', 'settings');
  }
  return url.pathname + url.search;
}

/** Settings lists installed plugins and only changes whether each one is enabled. */
export function PluginAuthorizationList() {
  const returnToDirectory = useDirectoryReturn();
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const location = useLocation();
  const go = useNavigate();
  const client = useQueryClient();
  const native = hostCapability('mobileRuntime');
  const mobile = useMobileForm() || native;
  const shell = useSharedSessionLayout();
  const [params, setParams] = useSearchParams();
  const returned = (location.state ?? null) as CatalogReturn | null;
  const { back, previous, returnedFrom } = useRouteReturn();
  const focus = returnedFrom?.state?.marketReturnTo?.state ?? location.state;
  const settingsReturnTo = location.state?.settingsReturnTo;
  const market = mobile
    ? previous
      ? safeCapabilityReturn(previous.pathname + previous.search + previous.hash)
      : (safeCapabilityReturn(
          typeof settingsReturnTo === 'string' ? settingsReturnTo : undefined
        ) ??
        safeCapabilityReturn(
          typeof returned?.catalog === 'string' ? returned.catalog : undefined
        ) ??
        safeCapabilityReturn(params.get('returnTo')))
    : undefined;
  const search = mobile ? (params.get('q') ?? '') : '';
  const term = search.trim().toLocaleLowerCase();
  const status = mobile ? params.get('status') : null;
  const stateFilter = status === 'active' || status === 'inactive' ? status : null;
  const [expanded, setExpanded] = useState(!!stateFilter || !!focus?.pluginFilters);
  const update = (values: { q?: string | null; status?: string | null }) => {
    const nextParams = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values))
      if (value) nextParams.set(key, value);
      else nextParams.delete(key);
    setParams(nextParams, {
      replace: true,
      state: { ...location.state, focusInstallation: undefined }
    });
  };
  const focused = useRef<HTMLAnchorElement>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const nativeQuery = usePluginCatalog(null, false, native);
  const authorization = useQuery({
    enabled: !native,
    queryKey: ['plugin-installations', authSubjectId(user), user?.tenantId, 'authorization'],
    retry: false,
    queryFn: async ({ signal }) => {
      const [packages, installations] = await Promise.all([
        apiGet<{ packages: PluginPackage[]; builtins?: BuiltinOffer[] }>(
          '/api/v1/standard-plugins/packages',
          { signal }
        ),
        apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', { signal })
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
  const query = native ? nativeQuery : authorization;
  const rows = query.isSuccess
    ? pluginAuthorizationRows(query.data, { native, mobile })
        .map((row) => ({
          ...row,
          name: pluginName(row.pkg, language),
          active: pluginInstallActive(row.installation.installation.observedState)
        }))
        .sort((a, b) => a.name.localeCompare(b.name, language))
    : [];
  const results = rows.filter(
    (row) =>
      (!stateFilter || (stateFilter === 'active') === row.active) &&
      (!term ||
        catalogRowMatches(row, 'plugins', language, term) ||
        row.pkg.originalVersion?.toLocaleLowerCase().includes(term))
  );
  useLayoutEffect(() => {
    if (!query.isSuccess || !focused.current) return;
    focused.current.focus({ preventScroll: true });
    focused.current.scrollIntoView?.({ block: 'nearest' });
  }, [focus?.focusInstallation, location.key, query.isSuccess]);
  const list = useRouteScroll<HTMLUListElement>('.settings-layout-panel', results.length > 0);
  const toggle = async (row: (typeof rows)[number], enabled: boolean) => {
    if (busyKey) return;
    setBusyKey(row.packageKey);
    setError('');
    try {
      await setPluginEnabled(row.installation, enabled);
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
      extra={
        market ? (
          <IconButton
            label={copy('刷新')}
            icon={<RefreshCw size={19} aria-hidden />}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          />
        ) : undefined
      }
      breadcrumbRender={false}
    >
      <PageHeader
        title={
          mobile ? (
            <span
              className="mobile-capabilities-title"
              data-android={androidPresentation() || undefined}
            >
              {copy('管理插件')}
            </span>
          ) : (
            copy('插件')
          )
        }
        back={
          market
            ? {
                label: copy('返回能力入口'),
                onBack: () => {
                  if ((shell?.beforeNavigate?.() ?? true) && !back())
                    go(market, {
                      replace: true,
                      state: returned?.catalog === market ? returned : undefined
                    });
                }
              }
            : undefined
        }
      />
      {mobile && query.isSuccess && rows.length > 0 && (
        <>
          <div className="plugin-authorization-search">
            <UnifiedSearchInput
              presentation="mobile"
              type="search"
              enterKeyHint="search"
              placeholder={copy('搜索插件')}
              aria-label={copy('搜索插件')}
              value={search}
              onChange={(q) => update({ q })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                  event.currentTarget.blur();
              }}
            />
            <IconButton
              htmlType="button"
              surface="paper"
              label={copy('筛选')}
              aria-expanded={expanded}
              icon={<img alt="" src={filter} />}
              onClick={() => setExpanded(!expanded)}
            />
          </div>
          {expanded && (
            <MobileFilterGroup
              className="plugin-authorization-filter"
              label={copy('筛选')}
              value={stateFilter}
              options={[
                { value: null, label: copy('全部') },
                { value: 'active', label: copy('已启用') },
                { value: 'inactive', label: copy('未启用') }
              ]}
              onChange={(status) => update({ status })}
            />
          )}
          <div className="plugin-authorization-results">
            <strong aria-live="polite">
              {term || stateFilter
                ? copy('找到 {{count}} 项', { count: results.length })
                : copy('{{total}} 个已安装，{{count}} 个已启用', {
                    total: rows.length,
                    count: rows.filter((row) => row.active).length
                  })}
            </strong>
            <Link
              to="/market/plugins"
              state={marketDetailOrigin(location)}
              onClick={(event) => returnToDirectory('/market/plugins', event)}
            >
              {copy('浏览目录')}
              <img src={next} alt="" />
            </Link>
          </div>
        </>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {query.isPending && <CapabilityListSkeleton layout="list" label={copy('正在读取目录')} />}
      <LoadFailureScope>
        {query.isError && <LoadFailure title={copy('无法读取目录')} onRetry={query.refetch} />}
      </LoadFailureScope>
      {query.isSuccess && !rows.length && (
        <ContentState
          title={copy('尚未安装插件')}
          actions={
            <Button
              onClick={() => {
                if (!returnToDirectory('/market/plugins'))
                  go('/market/plugins', { state: marketDetailOrigin(location) });
              }}
            >
              {copy('浏览目录')}
            </Button>
          }
        />
      )}
      {query.isSuccess && rows.length > 0 && !results.length && (
        <ContentState
          title={copy('没有匹配的结果')}
          actions={
            <Button type="link" onClick={() => update({ q: null, status: null })}>
              {copy('清除筛选')}
            </Button>
          }
        />
      )}
      {results.length > 0 && (
        <ul
          ref={list}
          className="plugin-authorization-list"
          data-mobile={mobile || undefined}
          aria-label={copy('插件')}
        >
          {results.map((row) => {
            const { name } = row;
            const summary = localText(row.pkg.summary, language);
            const info = mobile
              ? [row.pkg.originalVersion, summary !== name && summary].filter(Boolean).join(' · ')
              : summary;
            const target = detailHref(row.installation, returned?.catalog, mobile);
            const id = row.installation.installation.id;
            const origin = marketDetailOrigin({
              ...location,
              state: {
                ...location.state,
                focusInstallation: id,
                pluginFilters: expanded
              }
            });
            const focusRef = focus?.focusInstallation === id ? focused : undefined;
            const identity = (
              <>
                <PluginMark pkg={row.pkg} />
                <span className="plugin-authorization-copy">
                  <strong>{name}</strong>
                  {info && info !== name && <span>{info}</span>}
                </span>
              </>
            );
            return (
              <li
                key={
                  mobile
                    ? JSON.stringify([authSubjectId(user), user?.tenantId, id, row.pkg.digest])
                    : row.packageKey
                }
              >
                {mobile ? (
                  <Link
                    className="plugin-authorization-identity"
                    ref={focusRef}
                    to={target}
                    state={origin}
                    aria-label={copy('查看{{v0}}详情', { v0: name })}
                  >
                    {identity}
                    <img src={next} alt="" />
                  </Link>
                ) : (
                  <span className="plugin-authorization-identity">{identity}</span>
                )}
                <span className="plugin-authorization-controls">
                  {native ? (
                    <MobilePluginControl
                      row={row.installation}
                      pkg={row.pkg}
                      name={name}
                      busy={query.isFetching}
                    />
                  ) : (
                    <PluginEnableSwitch
                      row={row.installation}
                      name={name}
                      busy={busyKey === row.packageKey}
                      onChange={(enabled) => void toggle(row, enabled)}
                    />
                  )}
                  {!mobile && (
                    <Link
                      className="plugin-authorization-open"
                      ref={focusRef}
                      to={target}
                      state={origin}
                      aria-label={copy('查看{{v0}}详情', { v0: name })}
                    >
                      <ChevronRight size={16} aria-hidden />
                    </Link>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </ProPageContainer>
  );
}
