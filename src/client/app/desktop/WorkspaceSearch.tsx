import { settingsEntryState } from '../settings/settingsNavigation';
import {
  WORKSPACE_SEARCH_PAGE_SIZE,
  type WorkspaceSearchCategory,
  type WorkspaceSearchResponse
} from '@keeco/contracts/workspace-search';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useTranslation } from 'react-i18next';
import { Button as ControlButton, CloseButton } from '@keeco/components/basic/Controls';
import { apiCommand } from '@keeco/shared/api';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useAuth } from '@keeco/shared/auth';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Dropdown, IconButton, ListItemButton, Modal } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import { MobileAgentMark } from '@keeco/shared/icons/MobileAgentMark';
import pluginIcon from '@keeco/shared/assets/mobile/capabilities/plugin.svg';
import modelIcon from '@keeco/shared/assets/mobile/capabilities/model.svg';
import skillIcon from '@keeco/shared/assets/mobile/search/skill.svg';
import mcpIcon from '@keeco/shared/assets/mobile/search/mcp.svg';
import actionIcon from '@keeco/shared/assets/mobile/search/actions.svg';
import chevronIcon from '@keeco/shared/assets/mobile/chevronRight.svg';
import closeIcon from '@keeco/shared/assets/mobile/search/close.svg';
import fileMenuIcon from '@keeco/shared/assets/mobile/search/ellipsis.svg';
import moreIcon from '@keeco/shared/assets/mobile/search/more.svg';
import projectIcon from '@keeco/shared/assets/mobile/search/project.svg';
import scopeIcon from '@keeco/shared/assets/mobile/search/scope.svg';
import {
  BookOpen,
  FileText,
  FolderOpen,
  LayoutGrid,
  MessageSquare,
  Search,
  Sparkles,
  SquarePen,
  Target
} from 'lucide-react';
import { isValidElement, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPath, parsePath, useLocation, useNavigate } from 'react-router-dom';
import { applicationCatalog } from '../../shared/applications/catalog';
import { marketRootPath, marketPluginsPath } from '../../shared/menu/marketRoutes';
import { useMobileCapabilitySections } from '../workspace/useMobileCapabilitySections';
import {
  mobileCapabilityHref,
  useNativeCapabilityResults,
  type CapabilityResult
} from './WorkspaceSearchCapabilities';
import { accessibleEntryLocation } from '../workspace/menu/preferences';
import { visibleManagementApplications } from '../workspace/menu/visibility';
import { hasManagementEntry } from '@keeco/shared/auth/managementSurface';
import { useManagementScopes } from '../../shared/auth/useManagementScopes';
import { desktopApplications } from '../workspace/applications';
import { mobileSessionTime } from './mobileSessionTime';
import { homeExcerpt } from './homeOverviewData';
import { MobileHistoryMore } from '../session/MobileHistoryMore';
import {
  MobileSessionListContext,
  MobileSessionRow,
  useMobileSessionList
} from '../session/MobileSessionList';
import './WorkspaceSearch.css';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';

type Category = WorkspaceSearchCategory | 'actions';
type Result = Omit<CapabilityResult, 'category'> & {
  category: Exclude<Category, 'all'>;
};
type Response = Omit<WorkspaceSearchResponse, 'items' | 'categories'> & {
  items: Result[];
  categories?: Category[] | undefined;
};
const categories: { id: Category; label: string }[] = [
  {
    id: 'all',
    get label() {
      return interfaceCopy('全部');
    }
  },
  {
    id: 'actions',
    get label() {
      return interfaceCopy('操作');
    }
  },
  {
    id: 'sessions',
    get label() {
      return interfaceCopy('会话');
    }
  },
  {
    id: 'projects',
    get label() {
      return interfaceCopy('项目');
    }
  },
  {
    id: 'files',
    get label() {
      return applicationCatalog.files.name;
    }
  },
  {
    id: 'knowledge',
    get label() {
      return interfaceCopy('知识库');
    }
  },
  {
    id: 'matters',
    get label() {
      return applicationCatalog.matters.name;
    }
  },
  {
    id: 'memory',
    get label() {
      return applicationCatalog.memory.name;
    }
  },
  {
    id: 'capabilities',
    get label() {
      return interfaceCopy('能力');
    }
  },
  {
    id: 'other',
    get label() {
      return interfaceCopy('其他');
    }
  }
];
const categoryName = (id: Category) => categories.find((category) => category.id === id)?.label;
const mobileTabs: readonly Category[] = ['all', 'sessions', 'projects', 'files', 'capabilities'];
const icons = {
  projects: FolderOpen,
  actions: SquarePen,
  sessions: MessageSquare,
  files: FileText,
  knowledge: BookOpen,
  matters: Target,
  memory: Sparkles,
  capabilities: Sparkles,
  other: LayoutGrid
};
interface SearchProps {
  open: boolean;
  signedIn: boolean;
  initialCategory?: 'all' | 'sessions' | 'capabilities' | undefined;
  onClose: () => void;
  onLogin: () => void;
  beforeNavigate?: () => boolean;
}

export function WorkspaceSearch(props: SearchProps) {
  useInterfaceLanguage();
  const { user } = useAuth();
  // Remount for each opening or identity so a previous account's results never flash.
  if (!props.open) return null;
  return (
    <WorkspaceSearchPanel
      key={`${user?.tenantId}:${authSubjectId(user) ?? user?.id}:${props.initialCategory ?? 'all'}`}
      {...props}
    />
  );
}

function WorkspaceSearchPanel({
  signedIn,
  onClose,
  onLogin,
  beforeNavigate,
  initialCategory
}: SearchProps) {
  const interfaceLanguage = useInterfaceLanguage();
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const management = useManagementScopes(user);
  const compact = useMobileForm();
  const native = hostCapability('mobileRuntime');
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  );
  const listId = useId();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category>(initialCategory ?? 'all');
  const [response, setResponse] = useState<Response>({
    items: [],
    unavailable: [],
    hasMore: false
  });
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(signedIn);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const recent = !query.trim() && category === 'all';
  const requestCategory = recent ? 'sessions' : category;
  const localCapabilities = native && signedIn && !response.categories?.includes('capabilities');
  const localOnly = category === 'actions' || (category === 'capabilities' && localCapabilities);
  const capabilityScope = compact && category === 'capabilities';
  const sections = useMobileCapabilitySections();
  const capabilityResults = useNativeCapabilityResults(
    localCapabilities && (category === 'capabilities' || (category === 'all' && !!query.trim())),
    query
  );
  const discoverScopes =
    initialCategory === 'capabilities' &&
    localCapabilities &&
    category === 'capabilities' &&
    !response.categories &&
    !!authSubjectId(user);
  useEffect(() => {
    if (!discoverScopes) return;
    // The host only returns supported scopes with search responses. Retain no session data.
    const controller = new AbortController();
    void apiCommand<Response>(
      '/api/v1/search/query',
      {
        query: '',
        category: 'sessions',
        limit: 1
      },
      { signal: controller.signal }
    )
      .then(({ categories }) => {
        if (!controller.signal.aborted && categories)
          setResponse((previous) => ({ ...previous, categories }));
      })
      .catch(() => {
        // Keep the local catalog and session tab usable on older or unavailable hosts.
      });
    return () => controller.abort();
  }, [discoverScopes]);
  useEffect(() => {
    input.current?.focus();
    const frame = window.requestAnimationFrame(() => input.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      const target = returnFocus.current;
      queueMicrotask(() => {
        if (target?.isConnected && document.activeElement === document.body) target.focus();
      });
    };
  }, []);
  useEffect(() => {
    if (!signedIn || localOnly) {
      setLoading(false);
      setError(false);
      setResponse((previous) => ({ ...previous, items: [], unavailable: [], hasMore: false }));
      return;
    }
    const controller = new AbortController();
    if (offset === 0)
      setResponse((previous) => ({ ...previous, items: [], unavailable: [], hasMore: false }));
    setLoading(true);
    setError(false);
    const timer = window.setTimeout(
      () => {
        void apiCommand<Response>(
          '/api/v1/search/query',
          {
            query,
            category: requestCategory === 'actions' ? 'all' : requestCategory,
            offset,
            language: i18n.language.startsWith('en') ? 'en' : 'zh'
          },
          { signal: controller.signal }
        )
          .then((result) => {
            if (!controller.signal.aborted)
              setResponse((previous) =>
                offset === 0
                  ? result
                  : {
                      ...result,
                      categories: result.categories ?? previous.categories,
                      items: [
                        ...previous.items,
                        ...result.items.filter(
                          (item) =>
                            !previous.items.some(
                              (old) => old.kind === item.kind && old.id === item.id
                            )
                        )
                      ],
                      unavailable: [...new Set([...previous.unavailable, ...result.unavailable])],
                      hasMore: result.hasMore
                    }
              );
          })
          .catch(() => {
            if (!controller.signal.aborted) setError(true);
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      query ? 220 : 0
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [requestCategory, offset, query, signedIn, retry, i18n.language, category, localOnly]);

  // 功能入口与该身份可见的管理菜单共用全局搜索。
  const apps = useMemo(() => {
    if (
      category !== 'all' &&
      category !== 'other' &&
      !(signedIn && (native || compact) && category === 'capabilities')
    )
      return [];
    const needle = query.trim().toLowerCase();
    const accessContext = {
      localOwner: isLocalOwner(user),
      managementScopes: management.scopes,
      managementEnabled: hasManagementEntry(user),
      signedIn,
      roles: user?.roles ?? [],
      tenantId: user?.tenantId
    };
    const matches = (text: string) => text.toLowerCase().includes(needle);
    const local = desktopApplications
      .filter(({ id }) => {
        if (!native) return true;
        if (id === 'kee') return hostCapability('keeApplication');
        if (id === 'whiteboard') return !user?.unavailableFeatures?.includes('whiteboards');
        if (id === 'knowledge') return !user?.unavailableFeatures?.includes('knowledge');
        if (id === 'matters') return !user?.unavailableFeatures?.includes('matterHistory');
        if (id === 'notifications') return !user?.unavailableFeatures?.includes('notifications');
        if (id === 'agents') return !user?.unavailableFeatures?.includes('agentCatalog');
        if (id === 'workflows') return !user?.unavailableFeatures?.includes('workflowCatalog');
        return true;
      })
      .filter((app) => matches(`${app.name} ${app.description}`))
      .map((app): Result => ({
        id: `app:${app.id}`,
        kind: 'app',
        category: 'other',
        title: app.name,
        excerpt: app.description,
        location: interfaceCopy('应用入口'),
        href: app.href,
        updatedAt: '',
        matchedField: 'title' as const
      }));
    if (category === 'capabilities') {
      if (!needle) return [];
      const entries = [
        ...sections.map(({ key, label }) => ({
          title: interfaceCopy(label),
          href: '/market/' + key
        })),
        { title: interfaceCopy('已安装'), href: marketPluginsPath + '?view=installed' },
        { title: interfaceCopy('会议记录'), href: '/files/meetings' },
        { title: interfaceCopy('我的待办'), href: applicationCatalog.todos.href },
        ...(!user?.unavailableFeatures?.includes('meetingAgenda')
          ? [{ title: interfaceCopy('我的日程'), href: applicationCatalog.agenda.href }]
          : []),
        { title: interfaceCopy('模型设置'), href: '/settings/models' },
        { title: interfaceCopy('我的联系人'), href: '/contacts' }
      ];
      return entries
        .filter(({ title }) => matches(title))
        .map(({ title, href }): Result => ({
          id: 'app:' + href,
          title,
          href,
          kind: 'app',
          category: 'capabilities',
          location: interfaceCopy('应用入口'),
          excerpt: '',
          updatedAt: '',
          matchedField: 'title'
        }));
    }
    const managed = visibleManagementApplications(accessContext)
      .filter((app) => matches(`${app.name} ${app.description} ${(app.aliases ?? []).join(' ')}`))
      .map((app) => ({
        id: `app:${app.id}`,
        kind: 'app',
        category: 'other' as const,
        title: app.name,
        excerpt: app.description,
        location: interfaceCopy('应用入口'),
        href: accessibleEntryLocation(app, accessContext) ?? '',
        updatedAt: '',
        matchedField: 'title' as const
      }));
    return [...local, ...managed];
  }, [
    category,
    query,
    signedIn,
    user,
    management.scopes,
    interfaceLanguage,
    native,
    compact,
    sections
  ]);

  const remoteItems = signedIn && !localOnly ? response.items : [];
  const pageEnd = offset + WORKSPACE_SEARCH_PAGE_SIZE;
  const capabilityPage = category === 'capabilities' && localCapabilities;
  const capabilityItems: Result[] = capabilityPage
    ? capabilityResults.items.slice(0, pageEnd)
    : capabilityResults.items;
  const searchLoading = loading || capabilityResults.loading;
  const hasMore = capabilityPage ? capabilityResults.items.length > pageEnd : response.hasMore;
  const available = response.categories ?? (native ? ['sessions'] : undefined);
  const visibleCategories = categories.filter(
    (item) =>
      !available ||
      ['all', 'actions'].includes(item.id) ||
      (item.id === 'capabilities' && localCapabilities) ||
      available.includes(item.id)
  );
  const groups = visibleCategories
    .filter((item) => item.id !== 'all')
    .map((item) => ({
      key: item.id,
      label:
        !query.trim() && item.id === 'sessions'
          ? interfaceCopy('最近会话')
          : capabilityScope && item.id === 'capabilities'
            ? interfaceCopy('能力结果')
            : item.label,
      items:
        item.id === 'capabilities' && localCapabilities
          ? capabilityItems
          : remoteItems.filter((result) => result.category === item.id)
    }))
    .filter((group) => group.items.length);
  if (category === 'capabilities' && apps.length)
    groups.push({ key: 'all', label: interfaceCopy('应用入口'), items: apps });
  else if (query.trim() && apps.length)
    groups.push({ key: 'all', label: interfaceCopy('应用'), items: apps });
  if (recent && !compact)
    groups.forEach((group) => {
      group.items = group.items.slice(0, 9);
    });
  if (category === 'all' || category === 'actions') {
    const actions: Result[] = [
      {
        id: 'new-session',
        kind: 'action',
        category: 'actions',
        title: interfaceCopy('新会话'),
        href: '/',
        location: '',
        excerpt: '',
        updatedAt: '',
        matchedField: 'title'
      },
      {
        id: 'open-projects',
        kind: 'action',
        category: 'actions',
        title: interfaceCopy('打开项目'),
        href: '/projects',
        location: '',
        excerpt: '',
        updatedAt: '',
        matchedField: 'title'
      }
    ];
    const matched = actions.filter((item) =>
      item.title.toLowerCase().includes(query.trim().toLowerCase())
    );
    if (matched.length)
      groups.unshift({ key: 'actions', label: interfaceCopy('快捷操作'), items: matched });
  }
  const mobileOverview = compact && category === 'all';
  const tabs =
    compact && !capabilityScope
      ? visibleCategories.filter((item) => mobileTabs.includes(item.id) || item.id === category)
      : visibleCategories;
  const secondary = mobileOverview
    ? visibleCategories.filter((item) => item.id !== 'actions' && !mobileTabs.includes(item.id))
    : [];
  if (mobileOverview && !recent) {
    for (const group of groups) {
      if (group.key !== 'all') group.items = group.items.slice(0, 2);
    }
  }
  const mobileSessions = signedIn && compact && requestCategory === 'sessions';
  const sessionGroup = mobileSessions
    ? groups.find((group) => group.key === 'sessions')
    : undefined;
  const failed = error || response.unavailable.includes('sessions');
  const loadMore = () => {
    if (searchLoading) return;
    setLoading(true);
    if (failed) {
      if (response.unavailable.includes('sessions')) setOffset(0);
      setRetry((value) => value + 1);
    } else setOffset(pageEnd);
  };
  const list = useMobileSessionList({
    sessions: sessionGroup?.items ?? [],
    active: mobileSessions,
    scope: JSON.stringify([category, query]),
    hasMore,
    loading: searchLoading,
    failed,
    loadMore,
    onChanged: () => {
      setActive(null);
      setOffset(0);
      setRetry((value) => value + 1);
    }
  });
  const closeSearch = () => {
    if (list.busy) return;
    if (list.selecting) list.cancel();
    else onClose();
  };
  const visibleGroups = groups
    .filter((group) => !list.selecting || group === sessionGroup)
    .map((group) => (group === sessionGroup ? { ...group, items: list.sessions } : group));
  const items = visibleGroups.flatMap((group) => group.items);
  const selectedIndex = Math.min(active ?? 0, items.length - 1);
  const selected = items[selectedIndex];
  useEffect(() => {
    document.getElementById(`${listId}-${selectedIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [listId, selectedIndex]);
  useEffect(() => {
    if (!compact) return;
    document
      .getElementById(`${listId}-${category}-tab`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [listId, category, compact]);
  function openItem(item: Result) {
    if (list.selecting || list.busy) return;
    if (beforeNavigate && !beforeNavigate()) return;
    onClose();
    if (item.category === 'capabilities' && (compact || native)) {
      const href = !native && item.kind !== 'app' ? mobileCapabilityHref(item) : item.href;
      const catalogTool =
        item.kind === 'app' &&
        location.pathname === marketRootPath &&
        (href === applicationCatalog.todos.href || href === '/contacts');
      const state = href.startsWith('/settings/')
        ? settingsEntryState(location)
        : href.startsWith('/market/') || catalogTool
          ? marketDetailOrigin(location)
          : undefined;
      navigate(href, { state });
      return;
    }
    navigate(
      item.href,
      item.id === 'new-session' ? { state: { newConversation: true } } : undefined
    );
  }
  function changeCategory(next: Category) {
    if (list.selecting || list.busy) return;
    setCategory(next);
    setOffset(0);
    setActive(null);
    input.current?.focus();
  }
  function changeQuery(value: string) {
    if (list.selecting || list.busy) return;
    setQuery(value);
    setOffset(0);
    setActive(null);
  }
  function clearSearch() {
    changeQuery('');
    input.current?.focus();
  }
  const title = interfaceCopy('搜索工作空间');
  const scopes = (
    <div className="os-search-scopes" data-capabilities={capabilityScope || undefined}>
      <ViewTabs
        id={listId}
        panelId={`${listId}-panel`}
        appearance="segmented"
        value={category}
        onChange={changeCategory}
        label={interfaceCopy('搜索范围')}
        items={tabs.map(({ id, label }) => ({ key: id, label }))}
      />
    </div>
  );
  const searchHeader = (
    <>
      {compact ? (
        <MobileTopBar
          className="os-search-top-bar"
          back={{ onBack: closeSearch }}
          title={interfaceCopy('搜索')}
          actions={
            <IconButton
              label={interfaceCopy('关闭搜索')}
              icon={<img className="os-search-symbol" src={closeIcon} alt="" />}
              onClick={closeSearch}
            />
          }
        />
      ) : (
        <header className="os-search-heading">
          <h2>
            {interfaceCopy('搜索')} · {categoryName(category)}
          </h2>
          <CloseButton quiet label={interfaceCopy('关闭搜索')} onClick={onClose} />
        </header>
      )}
      <div className="os-search-input-row">
        <div className="os-search-field">
          {!compact && <Search size={21} aria-hidden />}
          <UnifiedSearchInput
            presentation={compact ? 'mobile' : 'embedded'}
            showLeadingIcon={compact}
            allowClear={compact}
            inputRef={input}
            autoFocus={!mobileSessions}
            variant="borderless"
            size="large"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={selected ? `${listId}-${selectedIndex}` : undefined}
            aria-label={interfaceCopy('搜索工作空间内容')}
            placeholder={interfaceCopy(capabilityScope ? '搜索能力' : '搜索 KeeCo')}
            maxLength={120}
            value={query}
            onChange={changeQuery}
          />
        </div>
        {compact ? (
          <IconButton
            label={interfaceCopy(capabilityScope ? '全部' : '快捷操作')}
            surface="paper"
            aria-pressed={category === 'actions'}
            icon={<img className="os-search-symbol" src={actionIcon} alt="" />}
            onClick={() =>
              changeCategory(capabilityScope || category === 'actions' ? 'all' : 'actions')
            }
          />
        ) : (
          query && <CloseButton quiet label={interfaceCopy('清除搜索')} onClick={clearSearch} />
        )}
      </div>
      {compact && scopes}
    </>
  );
  const panel = (
    <section
      className="os-search-panel"
      data-selecting={active !== null || undefined}
      onKeyDown={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (
          event.key === 'Escape' ||
          ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')
        ) {
          event.preventDefault();
          event.stopPropagation();
          closeSearch();
          return;
        }
        if (list.selecting || list.busy) return;
        if (event.target === input.current && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
          event.preventDefault();
          setActive((value) =>
            Math.max(
              0,
              Math.min((value ?? 0) + (event.key === 'ArrowDown' ? 1 : -1), items.length - 1)
            )
          );
        } else if (event.target === input.current && event.key === 'Enter' && selected) {
          event.preventDefault();
          openItem(selected);
        } else if ((event.metaKey || event.ctrlKey) && /^[1-9]$/.test(event.key)) {
          const item = items[Number(event.key) - 1];
          if (item) {
            event.preventDefault();
            event.stopPropagation();
            openItem(item);
          }
        }
      }}
    >
      {list.selecting ? list.header : searchHeader}
      <div
        className="os-search-scroll"
        id={`${listId}-panel`}
        role={list.selecting ? undefined : 'tabpanel'}
        aria-labelledby={list.selecting ? undefined : `${listId}-${category}-tab`}
      >
        <div
          id={listId}
          role={list.selecting ? 'group' : 'listbox'}
          aria-label={interfaceCopy('搜索结果')}
          aria-busy={searchLoading}
        >
          {visibleGroups.map((group) => (
            <div
              role="group"
              aria-label={group.label}
              key={group.key}
              className="os-search-group"
              data-scope={group.key}
            >
              <h2 className={!compact && query.trim() ? 'keeco-visually-hidden' : undefined}>
                {group.label}
                {capabilityScope &&
                  group.key === 'capabilities' &&
                  !searchLoading &&
                  (localCapabilities || !hasMore) && (
                    <span className="os-search-count">
                      {interfaceCopy('{{count}} 条', {
                        count: localCapabilities
                          ? capabilityResults.items.length
                          : group.items.length
                      })}
                    </span>
                  )}
                {mobileOverview && !recent && group.key !== 'all' && group.key !== 'actions' && (
                  <ControlButton type="link" inline onClick={() => changeCategory(group.key)}>
                    {interfaceCopy('更多')}
                    <img className="os-search-symbol" src={moreIcon} alt="" />
                  </ControlButton>
                )}
              </h2>
              <div className="os-search-options">
                {group.items.map((result) => {
                  const index = items.indexOf(result);
                  const Icon = result.id === 'open-projects' ? FolderOpen : icons[result.category];
                  const option = (
                    <ListItemButton
                      variant="option"
                      role="option"
                      tabIndex={-1}
                      id={`${listId}-${index}`}
                      aria-selected={index === selectedIndex}
                      className={`os-search-result${index === selectedIndex ? ' is-active' : ''}`}
                      key={`${result.kind}:${result.id}`}
                      onMouseEnter={mobileSessions ? undefined : () => setActive(index)}
                      onClick={() => openItem(result)}
                    >
                      {compact ? (
                        <MobileSearchResult result={result} />
                      ) : (
                        <>
                          <Icon size={16} aria-hidden />
                          <span className="os-search-result-body">
                            <strong>{result.title || interfaceCopy('未命名会话')}</strong>
                            {query.trim() && result.matchedField === 'content' && result.excerpt ? (
                              <small>{result.excerpt}</small>
                            ) : null}
                          </span>
                          <span className="os-search-result-location" title={result.location}>
                            {result.location}
                          </span>
                          {query.trim() && index < 9 ? (
                            <kbd aria-hidden="true">⌃{index + 1}</kbd>
                          ) : null}
                        </>
                      )}
                    </ListItemButton>
                  );
                  if (compact && result.category === 'sessions')
                    return (
                      <MobileSessionRow key={result.id} id={result.id}>
                        {option}
                      </MobileSessionRow>
                    );
                  if (!compact || result.category !== 'files' || result.kind === 'folder')
                    return option;
                  return (
                    <div className="os-search-file" key={`${result.kind}:${result.id}`}>
                      {option}
                      <FileSearchMenu result={result} onOpen={openItem} />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {searchLoading ? (
          <ContentLoadingIsolation>
            <ContentState busy title={interfaceCopy('正在搜索…')} className="os-search-status" />
          </ContentLoadingIsolation>
        ) : null}
        {!signedIn ? (
          <p className="os-search-status">
            {interfaceCopy('登录后可搜索个人和团队工作内容。')}
            <ControlButton htmlType="button" onClick={onLogin}>
              {interfaceCopy('登录 KeeCo')}
            </ControlButton>
          </p>
        ) : null}
        {signedIn && error ? (
          <StatusNotice as="p" tone="warning" className="os-search-status" role="alert">
            {interfaceCopy('搜索暂时不可用。')}
            <ControlButton
              htmlType="button"
              onClick={() => {
                capabilityResults.retry();
                setRetry((value) => value + 1);
              }}
            >
              {interfaceCopy('重试')}
            </ControlButton>
          </StatusNotice>
        ) : null}
        {signedIn &&
        !searchLoading &&
        !error &&
        (response.unavailable.length || capabilityResults.error) ? (
          <StatusNotice as="p" tone="warning" className="os-search-status" role="status">
            {interfaceCopy('部分内容暂时无法搜索：')}
            {[
              ...response.unavailable,
              ...(capabilityResults.error ? ['capabilities' as const] : [])
            ]
              .map(categoryName)
              .join('、')}
            {(compact || capabilityResults.error) && (
              <ControlButton
                htmlType="button"
                onClick={() => {
                  capabilityResults.retry();
                  if (response.unavailable.length) {
                    setOffset(0);
                    setRetry((value) => value + 1);
                  }
                }}
              >
                {interfaceCopy('重试')}
              </ControlButton>
            )}
          </StatusNotice>
        ) : null}
        {signedIn &&
        !searchLoading &&
        !error &&
        !capabilityResults.error &&
        !groups.length &&
        !response.unavailable.length ? (
          query.trim() ? (
            <div className="os-search-empty" role="status">
              <strong>{interfaceCopy('没有匹配结果')}</strong>
              <p>{interfaceCopy('尝试更短的关键词，或切换到其他分类。')}</p>
              <ControlButton type="primary" htmlType="button" onClick={clearSearch}>
                {interfaceCopy('清除搜索')}
              </ControlButton>
            </div>
          ) : (
            <StatusNotice as="p" tone="neutral" className="os-search-status">
              {interfaceCopy(capabilityScope ? '没有匹配结果' : '暂无最近记录')}
            </StatusNotice>
          )
        ) : null}
        {signedIn && !list.selecting && secondary.length > 0 && (
          <section className="os-search-other">
            <h2>{interfaceCopy(recent || !groups.length ? '搜索范围' : '其他结果')}</h2>
            {secondary.map(({ id, label }) => (
              <ListItemButton key={id} onClick={() => changeCategory(id)}>
                <img src={scopeIcon} alt="" />
                <span>{label}</span>
                <img className="os-search-symbol" src={chevronIcon} alt="" />
              </ListItemButton>
            ))}
          </section>
        )}
        {mobileSessions ? (
          <MobileHistoryMore
            active={!failed && !list.busy}
            hasMore={hasMore}
            loading={searchLoading}
            onLoad={loadMore}
          />
        ) : signedIn &&
          !searchLoading &&
          !error &&
          category !== 'actions' &&
          (hasMore || (recent && remoteItems.length > 9)) ? (
          category === 'all' && !recent ? (
            <p className="os-search-status">{interfaceCopy('选择搜索范围可查看更多结果')}</p>
          ) : recent ? (
            <ControlButton
              htmlType="button"
              className="os-search-more"
              onClick={() => changeCategory('sessions')}
            >
              {interfaceCopy('显示更多会话')}
            </ControlButton>
          ) : (
            <ControlButton
              htmlType="button"
              className="os-search-more"
              onClick={() => setOffset((value) => value + WORKSPACE_SEARCH_PAGE_SIZE)}
            >
              {interfaceCopy('加载更多结果')}
            </ControlButton>
          )
        ) : null}
        {signedIn && capabilityScope && (
          <ControlButton
            htmlType="button"
            mobileAction="secondary"
            className="os-search-browse"
            onClick={() => {
              if (beforeNavigate && !beforeNavigate()) return;
              onClose();
              if (location.pathname !== marketRootPath || location.search) navigate(marketRootPath);
            }}
          >
            {interfaceCopy('浏览全部能力')}
          </ControlButton>
        )}
      </div>
      {!compact && scopes}
      {list.footer}
      {list.dialogs}
    </section>
  );
  return (
    <MobileSessionListContext value={list}>
      <Modal
        open
        centered
        overlaySize={compact ? 'screen' : 'reading'}
        footer={null}
        closable={false}
        onCancel={closeSearch}
        className="os-search-modal"
        classNames={{
          root: 'workspace-search-overlay',
          container: 'os-search-surface',
          mask: 'os-search-backdrop'
        }}
        title={title}
        headerHidden
        zIndex={1500}
        afterOpenChange={(visible) => {
          if (visible && !list.selecting) input.current?.focus();
        }}
      >
        {panel}
      </Modal>
    </MobileSessionListContext>
  );
}

const capabilityIcons: Record<string, string> = {
  'standard-plugin': pluginIcon,
  plugin: pluginIcon,
  skill: skillIcon,
  mcp: mcpIcon,
  model: modelIcon,
  provider: modelIcon
};

function MobileSearchResult({ result }: { result: Result }) {
  const Icon = result.id === 'open-projects' ? FolderOpen : icons[result.category];
  const time = result.category === 'sessions' && mobileSessionTime(result.updatedAt);
  const title = result.title;
  const excerpt = result.category === 'sessions' ? homeExcerpt(result.excerpt) : result.excerpt;
  const detail =
    result.category === 'capabilities'
      ? [result.location, result.excerpt].filter(Boolean).join(' · ')
      : (excerpt !== title && excerpt) ||
        result.location ||
        (!time && mobileSessionTime(result.updatedAt));
  const mark = result.category === 'capabilities' && capabilityIcons[result.kind];
  const icon = typeof result.icon === 'string' ? result.icon : undefined;
  const src = icon && /^(?:data:image\/|\/(?!\/))/i.test(icon) ? icon : undefined;
  return (
    <>
      {result.category === 'sessions' ? null : result.category === 'files' ? (
        <FileTypeIcon name={result.title} folder={result.kind === 'folder'} size={48} />
      ) : (
        <span className="os-search-art">
          {result.kind === 'agent' ? (
            <MobileAgentMark src={icon} size={46} />
          ) : mark ? (
            <ResourceIconImage src={src} size={36}>
              {isValidElement(result.icon) ? result.icon : <img src={mark} alt="" />}
            </ResourceIconImage>
          ) : result.category === 'projects' ? (
            <img src={projectIcon} alt="" />
          ) : (
            <Icon size={22} aria-hidden />
          )}
        </span>
      )}
      <span className="os-search-result-body">
        <span className="os-search-subject">
          <strong>{title || interfaceCopy('未命名会话')}</strong>
          {time && <time dateTime={result.updatedAt}>{time}</time>}
        </span>
        {detail && <small title={result.location}>{detail}</small>}
      </span>
      {result.category !== 'files' && result.category !== 'sessions' && (
        <img className="os-search-symbol" src={chevronIcon} alt="" />
      )}
    </>
  );
}

function FileSearchMenu({ result, onOpen }: { result: Result; onOpen: (item: Result) => void }) {
  const path = parsePath(result.href);
  const params = new URLSearchParams(path.search);
  if (!params.has('fileId')) return null;
  params.delete('fileId');
  params.delete('fileKind');
  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items: [
          { key: 'open', label: interfaceCopy('打开文件') },
          { key: 'folder', label: interfaceCopy('打开文件夹') }
        ],
        onClick: ({ key }) =>
          onOpen(
            key === 'folder'
              ? { ...result, href: createPath({ ...path, search: params.toString() }) }
              : result
          )
      }}
    >
      <IconButton
        icon={<img className="os-search-symbol" src={fileMenuIcon} alt="" />}
        label={interfaceCopy('{{v0}} 的更多操作', { v0: result.title })}
      />
    </Dropdown>
  );
}
