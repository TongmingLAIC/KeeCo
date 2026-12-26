import { useId, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { localizedAssetTags, storedBuiltinPackageName } from '@keeco/contracts';
import { AtSign } from 'lucide-react';
import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type { HomeShortcut } from '@keeco/shared/pluginUI/homeShortcut';
import { Button, Dropdown, GlobalTagList } from '@keeco/components/basic';
import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import {
  CapabilityListSkeleton,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import {
  keeBotSparklesLogoUrl,
  meetingRecordsDarkLogoUrl,
  meetingRecordsLogoUrl
} from '@keeco/shared/assets/logos';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import type { AgentInputComposerPluginOption } from '@keeco/shared/pluginUI/composer';
import type { ExecutionPluginCatalogItemView } from '@keeco/shared/api/types';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '../../shared/pluginUI/catalogLinks';
import { useHomeDisplayMode } from '../../shared/systemAppearance/homeDisplayMode';
import { useHomeFavorites } from '../../shared/systemAppearance/homeFavorites';
import {
  homeRecentKey,
  homeRecentScope,
  useHomeRecentUsage,
  type HomeRecentEntry
} from '../../shared/systemAppearance/homeRecentUsage';
import {
  localText,
  packageKeywords,
  pluginCatalog,
  pluginName,
  type PluginPackage
} from '../pages/pluginLibraryPresentation';
import { loadStandardPluginPackages } from '../pages/standardPluginPackages';
import { isCommandSelection } from '../plugins/catalog/catalogCommands';
import {
  agentMentionNavigationState,
  type AgentMentionNavigationState
} from '../../shared/pluginUI/agentLaunchNavigation';
import { useSessionPluginCatalog } from '../plugins/catalog/useSessionPlugins';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { useOptionalAgentCatalog } from '../plugins/agentCatalog';
import { optionalWorkspaceService } from '../../shared/pluginUI/workspaceServices';
import type { AgentDirectory } from '../../shared/pluginUI/workspaceDirectory';
import { HomePanels } from './HomePanels';
import './HomeWelcome.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

/** Home cards surface the composer's @-mention options when a single installation matches. */
interface HomePluginMention extends AgentInputComposerPluginOption {
  packageKey?: string | undefined;
  installationId?: string | undefined;
  source?: string | undefined;
  icon?: string | undefined;
}

function sessionPluginIdentity(item: ExecutionPluginCatalogItemView) {
  const selection = item.selection;
  if (!selection) return;
  const packageKey =
    item.packageKey ?? ('cordis' in selection ? selection.cordis.packageKey : undefined);
  if (!packageKey) return;
  return {
    packageKey: storedBuiltinPackageName(packageKey),
    installationId:
      'installationId' in selection ? selection.installationId : item.installationHandle
  };
}

const meetingMarkStyle = {
  '--meeting-mark': `url("${meetingRecordsLogoUrl}")`,
  '--meeting-mark-dark': `url("${meetingRecordsDarkLogoUrl}")`
} as CSSProperties;

const shortcutEntries = contributionEntries<HomeShortcut>(
  'home.shortcut',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/home.shortcut.ts',
    { eager: true, import: 'default' }
  )
);
const recommendedPlugins = shortcutEntries
  .filter(({ value }) => value.recommended)
  .map(({ value }) => value);
const workspaceShortcut = shortcutEntries.find(({ value }) => value.workspace)?.value;
const useWorkspaceShortcutStatus =
  workspaceShortcut?.workspace?.useStatus ?? (() => 'unavailable' as const);
const installedAgentsHook =
  optionalWorkspaceService<AgentDirectory>('agent.catalog')?.useInstalledSessionAgents;
const useInstalledSessionAgents = installedAgentsHook ?? (() => undefined);

function isSessionAgent(entry: HomeRecentEntry) {
  return entry.kind === 'agent' && !entry.entry && !entry.id.startsWith('external:');
}

function isMemoryWorkspace(entry: HomeRecentEntry) {
  const workspace = workspaceShortcut?.workspace;
  return (
    entry.kind === 'plugin' &&
    !!workspace &&
    !!workspaceShortcut &&
    entry.packageKey === workspaceShortcut.packageKey &&
    entry.entry === workspace.entry
  );
}

export function HomeWelcome({
  active = true,
  composer,
  pluginMentions
}: {
  active?: boolean;
  composer?: ReactNode;
  pluginMentions?: { options: HomePluginMention[]; loading: boolean };
}) {
  const language = useInterfaceLanguage();
  const display = useAssetDisplay();
  const { user, status } = useAuth();
  const subjectId = authSubjectId(user);
  const recent = useHomeRecentUsage(status === 'authenticated' ? homeRecentScope(user) : undefined);
  const [favorites] = useHomeFavorites(subjectId);
  const [mode] = useHomeDisplayMode(subjectId);
  const historyPending = useSharedSessionLayout()?.historyPending;
  const heading = useId();
  const hasRecentPlugins = recent.some((item) => item.kind === 'plugin');
  // Mobile recents already resolve through the live session plugin catalog.
  const usePluginDirectory = hostCapability('managedPlugins');
  const hasRecentSessionPlugins = recent.some(
    (item) => item.kind === 'plugin' && !isMemoryWorkspace(item)
  );
  const hasRecentMemory = recent.some(isMemoryWorkspace);
  const memoryWorkspaceStatus = useWorkspaceShortcutStatus();
  const executionCatalog = useSessionPluginCatalog(active && hasRecentSessionPlugins);
  const hasRecentSessionAgents = recent.some(isSessionAgent);
  const agentCatalog = useOptionalAgentCatalog(undefined, {
    enabled: active && hasRecentSessionAgents
  });
  const installedAgents = useInstalledSessionAgents(
    active && hasRecentSessionAgents && hostCapability('hostProcesses')
  );
  const directory = useQuery({
    queryKey: ['plugin-installations', subjectId, user?.tenantId, 'home-packages'],
    queryFn: ({ signal }) => loadStandardPluginPackages(false, signal),
    enabled:
      active &&
      usePluginDirectory &&
      status === 'authenticated' &&
      !!subjectId &&
      (recent.length === 0 || hasRecentPlugins),
    retry: false,
    staleTime: 60_000
  });
  const packages = indexCatalogPackages(
    pluginCatalog(directory.data?.packages ?? [], directory.data?.offers ?? [])
  );
  const availablePlugins = executionCatalog.isSuccess
    ? executionCatalog.data.items.flatMap((item) => {
        const identity = item.selectable && sessionPluginIdentity(item);
        return identity ? [{ identity, item }] : [];
      })
    : [];
  const loadingRecent =
    active &&
    (status === 'loading' ||
      (hasRecentPlugins && directory.isLoading) ||
      (hasRecentSessionPlugins && executionCatalog.isLoading) ||
      (hasRecentSessionAgents &&
        ((agentCatalog?.isLoading ?? false) || (installedAgents?.isLoading ?? false))) ||
      (hasRecentMemory && memoryWorkspaceStatus === 'loading'));
  function mentionsFor(packageKey: string, installationId?: string) {
    const options = pluginMentions?.options ?? [];
    const matches = options.filter(
      (option) =>
        option.packageKey === storedBuiltinPackageName(packageKey) &&
        (!installationId || option.installationId === installationId)
    );
    return [...new Map(matches.map((option) => [option.id, option])).values()];
  }
  // The stored name is a snapshot from the last use; the live catalog owns the display.
  function liveAgent(entry: Extract<HomeRecentEntry, { kind: 'agent' }>) {
    if (!isSessionAgent(entry)) return undefined;
    if (entry.installationId) {
      if (!installedAgents?.isSuccess) return undefined;
      const agent = installedAgents.data?.find(
        (item) => item.id === entry.id && item.installationId === entry.installationId
      );
      return agent ? { name: agent.name, description: agent.description, tags: [] } : null;
    }
    if (!agentCatalog?.isSuccess) return undefined;
    const agent = agentCatalog.data.find((item) => item.id === entry.id);
    return agent
      ? {
          name: agent.name,
          description: agent.description,
          tags: localizedAssetTags(agent, language).map((tag) => tag.label)
        }
      : null;
  }
  function recentShortcut(entry: HomeRecentEntry) {
    const key = homeRecentKey(entry);
    switch (entry.kind) {
      case 'workspace': {
        if (entry.id === 'kee') {
          if (!hostCapability('keeApplication')) return null;
          return (
            <HomeCapabilityCard
              key={key}
              name={applicationCatalog.kee.name}
              href={applicationCatalog.kee.href}
              icon={
                <span
                  className="home-keebot-mark"
                  aria-hidden
                  style={{ maskImage: `url("${keeBotSparklesLogoUrl}")` }}
                />
              }
              description={interfaceCopy(
                '记住你确认过的偏好和常做的事，跟进你交代的事项、许下的承诺和等待的回复。'
              )}
              meta={
                <GlobalTagList
                  labels={[
                    interfaceCopy('个人助理'),
                    interfaceCopy('事项跟进'),
                    interfaceCopy('每日简报'),
                    interfaceCopy('个人记忆')
                  ]}
                  max={3}
                  size="small"
                />
              }
            />
          );
        }
        if (hostCapability('mobileRuntime')) return null;
        return (
          <HomeCapabilityCard
            key={key}
            name={interfaceCopy('会议记录')}
            href="/files/meetings"
            icon={<span className="home-meeting-mark" style={meetingMarkStyle} />}
            description={interfaceCopy('记录会议内容，查看原始转写和整理后的纪要。')}
            meta={
              <GlobalTagList labels={[interfaceCopy('转写'), interfaceCopy('纪要')]} size="small" />
            }
          />
        );
      }
      case 'agent': {
        const live = liveAgent(entry);
        if (live === null) return null;
        const name = live?.name || entry.name;
        const href =
          entry.entry === 'workspace'
            ? '/workspace?' + new URLSearchParams({ installation: entry.id })
            : entry.entry === 'card'
              ? '/agent-cards/' + encodeURIComponent(entry.id)
              : '/session';
        const state = entry.entry
          ? undefined
          : agentMentionNavigationState({
              id: entry.id,
              name,
              ...(entry.installationId ? { installationId: entry.installationId } : {}),
              ...(entry.installationRevisionId
                ? { installationRevisionId: entry.installationRevisionId }
                : {})
            });
        return (
          <HomeCapabilityCard
            key={key}
            name={name}
            href={href}
            state={state}
            icon={<ApplicationGlyph icon={spectrumIcons.agent} size={32} />}
            description={live?.description || undefined}
            meta={
              live?.tags.length ? (
                <GlobalTagList labels={live.tags} max={3} size="small" />
              ) : undefined
            }
          />
        );
      }
      case 'plugin': {
        const pkg = packages.get(entry.packageKey);
        if (isMemoryWorkspace(entry)) {
          if (memoryWorkspaceStatus !== 'ready' || !workspaceShortcut?.workspace) return null;
          return (
            <HomeCapabilityCard
              key={key}
              href={workspaceShortcut.workspace.scopeHref()}
              name={pkg ? pluginName(pkg, language) : interfaceCopy('灵玑众忆')}
              icon={pkg?.icon ?? workspaceShortcut.icon}
              {...pluginCardCopy(pkg, language)}
            />
          );
        }
        const packageKey = storedBuiltinPackageName(entry.packageKey);
        const current = availablePlugins.find(
          ({ identity }) =>
            (identity.packageKey === packageKey ||
              (pkg && packages.get(identity.packageKey) === pkg)) &&
            (!entry.installationId || identity.installationId === entry.installationId)
        );
        if (!current || isCommandSelection(current.item.selection)) return null;
        const item = display(current.item);
        const mentions = mentionsFor(current.identity.packageKey, entry.installationId);
        const copy = pluginCardCopy(pkg, language);
        return (
          <HomeCapabilityCard
            key={key}
            href={capabilityHref(
              new URLSearchParams(),
              { plugin: pkg?.packageKey ?? current.identity.packageKey },
              '/market/plugins'
            )}
            name={pkg ? pluginName(pkg, language) : item.name}
            icon={item.cordisDocument?.product.icon ?? pkg?.icon ?? item.icon}
            description={copy.description ?? item.summary}
            meta={copy.meta}
            mentions={mentions}
            loading={pluginMentions?.loading}
          />
        );
      }
    }
  }
  const shortcuts = loadingRecent ? [] : recent.map(recentShortcut).filter((card) => card !== null);
  const recommended = usePluginDirectory && !loadingRecent && shortcuts.length === 0;
  const cards = recommended
    ? recommendedPlugins.flatMap((shortcut) => {
        const pkg = packages.get(shortcut.packageKey);
        if (!pkg) return [];
        return [
          <HomeCapabilityCard
            key={shortcut.packageKey}
            name={pluginName(pkg, language)}
            href={capabilityHref(
              new URLSearchParams(),
              { plugin: pkg.packageKey },
              '/market/plugins'
            )}
            icon={pkg.icon ?? shortcut.icon}
            {...pluginCardCopy(pkg, language)}
            mentions={shortcut.acceptsMentions === false ? [] : mentionsFor(shortcut.packageKey)}
            loading={pluginMentions?.loading}
          />
        ];
      })
    : shortcuts;
  const loadingCards = loadingRecent || (active && recommended && directory.isLoading);
  // While the catalog queries settle the card region still occupies its slot,
  // so the home page renders its structure before any record is available.
  const sectionLabel =
    recommended || (loadingRecent && recent.length === 0)
      ? interfaceCopy('推荐应用')
      : interfaceCopy('最近常用');
  return (
    <div className="home-welcome" data-inline-composer={composer ? true : undefined}>
      <div className="home-welcome-content">
        <div className="home-welcome-compose">
          <div className="home-welcome-title">
            <h1>{interfaceCopy('一念起尘埃，众念筑经纬')}</h1>
            {loadingCards && (
              <span
                className="home-welcome-loading"
                role="status"
                aria-label={interfaceCopy('加载中')}
              >
                <LoadingLogo size={20} />
              </span>
            )}
          </div>
          {composer}
        </div>
        {active && recommended && directory.isError && (
          <LoadFailure title={interfaceCopy('插件目录加载失败')} onRetry={directory.refetch} />
        )}
        {active && !loadingRecent && hasRecentSessionPlugins && executionCatalog.isError && (
          <LoadFailure
            title={interfaceCopy('插件状态读取失败')}
            onRetry={executionCatalog.refetch}
          />
        )}
        {loadingCards && active ? (
          <section className="home-apps" aria-labelledby={heading}>
            <h2 id={heading}>{sectionLabel}</h2>
            <nav aria-label={interfaceCopy('首页快捷入口')}>
              <CapabilityListSkeleton
                label={interfaceCopy('正在读取应用卡')}
                layout={mode === 'list' ? 'list' : 'grid'}
                count={4}
                decorative
              />
            </nav>
          </section>
        ) : (
          cards.length > 0 && (
            <section className="home-apps" aria-labelledby={heading}>
              <h2 id={heading}>{interfaceCopy(recommended ? '推荐应用' : '最近常用')}</h2>
              <nav aria-label={interfaceCopy('首页快捷入口')}>
                <div className="capability-list-section">
                  <ul className="capability-list" data-layout={mode === 'list' ? 'list' : 'grid'}>
                    {cards}
                  </ul>
                </div>
              </nav>
            </section>
          )
        )}
        {favorites.length > 0 && (
          <ContentLoadingIsolation quiet={!active || !!historyPending}>
            <HomePanels favorites={favorites} subjectId={subjectId} active={active} />
          </ContentLoadingIsolation>
        )}
      </div>
    </div>
  );
}

function indexCatalogPackages(packages: readonly PluginPackage[]) {
  const map = new Map<string, PluginPackage>();
  for (const pkg of packages) {
    for (const key of [
      pkg.packageKey,
      storedBuiltinPackageName(pkg.packageKey),
      pkg.hostKey,
      pkg.builtin,
      pkg.packageKey.replace(/^@keeco\/plugins\//, '')
    ]) {
      if (key && !map.has(key)) map.set(key, pkg);
    }
  }
  return map;
}

function pluginCardCopy(pkg: PluginPackage | undefined, language: string) {
  if (!pkg) return {};
  const description = localText(pkg.summary, language);
  const keywords = packageKeywords(pkg, 'plugins', language);
  return {
    ...(description ? { description } : {}),
    ...(keywords.length ? { meta: <GlobalTagList labels={keywords} max={3} size="small" /> } : {})
  };
}

function HomeCapabilityCard({
  href,
  state,
  name,
  icon,
  description,
  meta,
  mentions = [],
  loading
}: {
  href: string;
  state?: AgentMentionNavigationState | undefined;
  name: string;
  icon?: string | ReactElement | undefined;
  description?: string | undefined;
  meta?: ReactNode;
  mentions?: readonly HomePluginMention[];
  loading?: boolean | undefined;
}) {
  const mark =
    typeof icon === 'object' ? (
      icon
    ) : (
      <CapabilityCatalogMark category="plugins" src={icon} size={32} />
    );
  const single = mentions.length === 1 ? mentions[0] : undefined;
  const mention = single && !single.disabled && !loading ? single : undefined;
  const menu = mentions.length > 1 && !loading;
  return (
    <CapabilityListItem
      name={name}
      icon={mark}
      description={description}
      meta={meta}
      link={!mention ? { to: href, ...(state ? { state } : {}) } : undefined}
      onOpen={mention?.onSelect}
      actions={
        mention ? (
          <AtSign className="home-capability-mention-mark" size={18} aria-hidden />
        ) : menu ? (
          <Dropdown
            trigger={['click']}
            menu={{
              items: mentions.map((option) => ({
                key: option.id,
                label: option.source ? `${option.name} · ${option.source}` : option.name,
                disabled: option.disabled,
                onClick: option.onSelect
              }))
            }}
          >
            <Button
              className="home-capability-mention"
              aria-label={interfaceCopy('在会话中使用：{{v0}}', { v0: name })}
            >
              <AtSign size={18} aria-hidden />
            </Button>
          </Dropdown>
        ) : undefined
      }
    />
  );
}
