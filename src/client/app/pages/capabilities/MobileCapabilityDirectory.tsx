import { settingsEntryState } from '../../settings/settingsNavigation';
import { useDirectoryReturn } from './useDirectoryReturn';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  marketDetailOrigin,
  useMarketDetailBack
} from '@keeco/components/advanced/market/MarketDetailBack';
import { Button, ContentState, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { useRouteReturn, useRouteScroll } from '@keeco/shared/hooks/useRouteReturn';
import { MobileFilterGroup } from '@keeco/components/mobile/MobileFilterGroup';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import settings from '@keeco/shared/assets/mobile/sidebar/settings.svg';
import filter from '@keeco/shared/assets/mobile/search/actions.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import more from '@keeco/shared/assets/mobile/search/more.svg';
import open from '@keeco/shared/assets/mobile/capabilities/open.svg';
import { catalogCopy, type CatalogCategory } from '../../workspace/capabilitySections';
import { useMobileCapabilitySections } from '../../workspace/useMobileCapabilitySections';
import { capabilityHref } from './capabilityNavigation';
import { MobileCapabilityBanner } from './MobileCapabilityBanner';
import './MobileCapabilityDirectory.css';

export function CapabilityScreen({
  title,
  fallback,
  settingsHref,
  footer,
  children
}: {
  title: string;
  fallback: string;
  settingsHref?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const returnToDirectory = useDirectoryReturn();
  const back = useMarketDetailBack(
    () =>
      navigate(fallback, {
        replace: true,
        state: fallback === '/settings' ? location.state : undefined
      }),
    copy('返回')
  );
  const parts = {
    title: (
      <span className="mobile-capabilities-title" data-android={androidPresentation() || undefined}>
        {title}
      </span>
    ),
    back,
    actions: settingsHref ? (
      <IconButton
        htmlType="button"
        label={copy('设置')}
        icon={<img alt="" src={settings} />}
        onClick={() => {
          if (!returnToDirectory(settingsHref))
            navigate(settingsHref, {
              state: settingsEntryState(location)
            });
        }}
      />
    ) : (
      <></>
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  return (
    <div className="mobile-directory" data-android={androidPresentation() || undefined}>
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      <div className="mobile-directory-content">{children}</div>
      {footer && <footer>{footer}</footer>}
    </div>
  );
}

export function CapabilitySummary({
  icon,
  name,
  source,
  status,
  active,
  description
}: {
  icon: ReactNode;
  name: string;
  source: string;
  status: string;
  active: boolean;
  description: string;
}) {
  return (
    <section className="mobile-directory-summary">
      {icon}
      <h2>{name}</h2>
      <small>{source}</small>
      <span className="mobile-directory-state" data-active={active}>
        {status}
      </span>
      {description && <p>{description}</p>}
    </section>
  );
}

export type CapabilityEntry = {
  id: string;
  name: string;
  description: string;
  icon: ReactNode;
  href: string;
  active: boolean;
  status: string;
  warning?: string;
  subtitle?: string;
  source?: { key: string; name: string };
  matches: (term: string) => boolean;
};

const directoryNames = {
  agents: ['内置智能体', '我的智能体', '搜索智能体', '管理助手', '暂无智能体'],
  plugins: ['插件目录', '已安装插件', '搜索插件', '已安装', '暂无插件'],
  skills: ['插件提供的技能', '我的技能', '搜索技能', '已安装', '暂无技能'],
  mcp: ['MCP 服务', '已连接的服务', '搜索 MCP 服务', '已连接', '尚未登记 MCP 服务']
} as const;

function DirectoryLink({
  item,
  grid,
  showStatus
}: {
  item: CapabilityEntry;
  grid: boolean;
  showStatus: boolean;
}) {
  const location = useLocation();
  const ref = useRef<HTMLAnchorElement>(null);
  const { returnedFrom } = useRouteReturn();
  const focus = returnedFrom?.state?.marketReturnTo?.state ?? location.state;
  useLayoutEffect(() => {
    if (focus?.focusCapability === item.id) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [item.id, location.key, focus]);
  const origin = marketDetailOrigin({
    ...location,
    state: { ...location.state, focusCapability: item.id }
  });
  return (
    <Link ref={ref} className="mobile-directory-item" to={item.href} state={origin}>
      <span className="mobile-directory-mark">{item.icon}</span>
      <span className="mobile-directory-info">
        <strong>{item.name}</strong>
        {item.description && <small>{item.description}</small>}
      </span>
      {(showStatus || item.warning) && (
        <span className="mobile-directory-state" data-active={item.active && !item.warning}>
          {item.warning ?? item.status}
        </span>
      )}
      <img src={grid ? open : next} alt="" />
    </Link>
  );
}

export function MobileCapabilityDirectory({
  category,
  entries,
  action,
  notice
}: {
  category: CatalogCategory;
  entries: CapabilityEntry[];
  action: ReactNode;
  notice?: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const sections = useMobileCapabilitySections();
  const returnToDirectory = useDirectoryReturn();
  const management = location.pathname.startsWith('/settings/');
  const installed = management || params.get('view') === 'installed';
  const connected = category === 'mcp';
  const scope = installed && connected ? entries.filter((e) => e.active) : entries;
  const sources = new Map(
    scope.flatMap((item) => (item.source ? [[item.source.key, item.source.name] as const] : []))
  );
  const source = params.get('source');
  const term = params.get('q') ?? '';
  const [expanded, setExpanded] = useState(params.has('status') || !!source);
  const state = params.get('status');
  const active = scope.filter((e) => e.active).length;
  const query = term.trim().toLocaleLowerCase();
  const results = scope.filter(
    (item) =>
      (!source || item.source?.key === source) &&
      (!query || item.matches(query)) &&
      (state === 'active' ? item.active : state === 'inactive' ? !item.active : true)
  );
  const list = useRouteScroll<HTMLElement>('.mobile-directory-content', results.length > 0);
  const [name, owned, placeholder, view, empty] = directoryNames[category];
  const grid = category === 'agents' && !installed;
  const path = '/market/' + category;
  const settingsHref =
    category === 'agents' ? '/settings/models' : '/settings/capabilities/plugins';
  const browse = (
    <Link
      to={path}
      replace={!management}
      state={management ? marketDetailOrigin(location) : location.state}
      onClick={(event) => returnToDirectory(path, event)}
    >
      {copy(category === 'agents' ? '浏览智能体目录' : '浏览目录')}
    </Link>
  );
  const update = (value: Record<string, string | null>) => {
    const nextParams = new URLSearchParams(params);
    for (const [key, v] of Object.entries(value))
      if (v) nextParams.set(key, v);
      else nextParams.delete(key);
    setParams(nextParams, {
      replace: true,
      state: { ...location.state, focusCapability: undefined }
    });
  };
  const filterable =
    category === 'plugins' ||
    !!state ||
    !!source ||
    sources.size > 1 ||
    (active > 0 && active < scope.length);
  const agentList = category === 'agents' && installed;
  const showStatus = !!state || (installed && !agentList);
  const filtering = !!(query || state || source);
  const featured =
    !installed && !notice && !filtering && scope.find((item) => item.active && !item.warning);
  return (
    <CapabilityScreen
      title={copy(catalogCopy[category].title)}
      fallback={management ? '/settings' : installed ? path : marketRootPath}
      {...(!management && { settingsHref })}
      footer={!installed && action}
    >
      <section
        ref={list}
        className="mobile-directory-list"
        data-category={category}
        data-installed={installed || undefined}
        aria-label={copy(name)}
      >
        {featured && (
          <MobileCapabilityBanner
            to={featured.href}
            state={marketDetailOrigin(location)}
            icon={featured.icon}
            title={featured.subtitle || featured.name}
            meta={featured.subtitle ? featured.name : featured.status}
            description={featured.description}
          />
        )}
        <div className="mobile-directory-search">
          <UnifiedSearchInput
            presentation="mobile"
            type="search"
            enterKeyHint="search"
            value={term}
            placeholder={copy(placeholder)}
            aria-label={copy(placeholder)}
            onChange={(q) => update({ q })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
            }}
          />
          {filterable && (
            <IconButton
              htmlType="button"
              surface="paper"
              label={copy('筛选')}
              aria-expanded={expanded}
              icon={<img alt="" src={filter} />}
              onClick={() => setExpanded(!expanded)}
            />
          )}
        </div>
        {filterable && expanded && (
          <MobileFilterGroup
            className="mobile-directory-filter"
            label={copy('筛选')}
            value={state}
            options={[
              { value: null, label: copy('全部') },
              { value: 'active', label: copy(connected ? '已连接' : '已启用') },
              { value: 'inactive', label: copy(connected ? '未连接' : '未启用') }
            ]}
            onChange={(status) => update({ status })}
          />
        )}
        {expanded && sources.size > 1 && (
          <MobileFilterGroup
            className="mobile-directory-filter"
            label={copy('来源插件')}
            value={source}
            options={[
              { value: null, label: copy('全部来源') },
              ...Array.from(sources, ([value, label]) => ({ value, label }))
            ]}
            onChange={(source) => update({ source })}
          />
        )}
        <header>
          <h2 aria-live="polite">
            {filtering
              ? copy('找到 {{count}} 项', { count: results.length })
              : copy(
                  installed
                    ? owned
                    : category === 'agents'
                      ? '我的助手'
                      : category === 'skills'
                        ? '技能列表'
                        : connected
                          ? '服务列表'
                          : '全部插件'
                )}
          </h2>
          {installed ? (
            !notice && (
              <span>
                {agentList
                  ? copy('{{count}} 个可用', { count: active })
                  : connected
                    ? copy('{{count}} 个已连接', { count: active })
                    : copy('{{total}} 个已安装，{{count}} 个已启用', {
                        total: scope.length,
                        count: active
                      })}
              </span>
            )
          ) : (
            <Link
              to={capabilityHref(params, { view: 'installed', status: null }, path)}
              state={marketDetailOrigin(location)}
            >
              {copy(view)}
              <img src={more} alt="" />
            </Link>
          )}
        </header>
        {notice ??
          (results.length ? (
            <div className="mobile-directory-rows" data-grid={grid || undefined}>
              {results.map((item) => (
                <DirectoryLink
                  key={item.id}
                  item={item}
                  grid={grid}
                  showStatus={showStatus || !item.active}
                />
              ))}
            </div>
          ) : connected && !filtering ? (
            <section className="mobile-directory-note">
              <h3>{copy(installed ? '暂无已连接的服务' : empty)}</h3>
              <p>
                {copy(
                  installed
                    ? '连接服务后，可在这里查看连接状态和来源插件。'
                    : '提供 MCP 服务的插件会在这里列出服务。你可以在已安装插件中查看各插件提供的能力。'
                )}
              </p>
            </section>
          ) : (
            <ContentState
              title={copy(filtering ? '没有匹配的结果' : empty)}
              actions={
                filtering ? (
                  <Button
                    type="link"
                    onClick={() => update({ q: null, status: null, source: null })}
                  >
                    {copy('清除筛选')}
                  </Button>
                ) : null
              }
            />
          ))}
        {installed ? (
          <div className="mobile-directory-browse">{browse}</div>
        ) : (
          <nav aria-label={copy('能力分类')}>
            {sections
              .filter(({ key }) => ['agents', 'plugins', 'skills', 'mcp', 'models'].includes(key))
              .map(({ key, label }) => (
                <Link
                  key={key}
                  to={key === category ? location : '/market/' + key}
                  aria-current={category === key ? 'page' : undefined}
                  replace
                >
                  {copy(key === 'models' ? '模型' : label)}
                </Link>
              ))}
          </nav>
        )}
      </section>
    </CapabilityScreen>
  );
}
