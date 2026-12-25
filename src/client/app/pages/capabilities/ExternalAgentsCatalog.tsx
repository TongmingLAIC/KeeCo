import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { MarketDetailLoading } from '@keeco/components/advanced/market/MarketDetailBack';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { externalAgentProviderSchema, type ExternalAgentAvailability } from '@keeco/contracts';
import { Button, ContentState, Dropdown, IconButton } from '@keeco/components/basic';
import { BookOpen, ExternalLink, MessageCircle, MoreHorizontal, Settings } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
import { externalAgentIcon } from '@keeco/shared/assets/logos/coding-agents';
import { PluginCatalogStatus } from '../PluginCatalogStatus';
import { ExternalAgentDetail, ExternalAgentListSwitch } from './ExternalAgentDetail';
import { capabilityDetailHref, capabilitySettingsHref } from './capabilityNavigation';
import { externalAgentProvider } from './externalAgentProvider';
import { agentMentionNavigationState } from '@keeco/shared/pluginUI/agentLaunchNavigation';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';

const useExternalAgents = externalAgentProvider?.useExternalAgents ?? (() => undefined);
export function useExternalAgentDirectory(enabled: boolean, selected: boolean) {
  const inventory = useExternalAgents(enabled, 'installation');
  const [checkingEnabled, setCheckingEnabled] = useState(false);
  const live = enabled && (checkingEnabled || selected);
  const execution = useExternalAgents(live);
  if (!inventory || !execution) return;
  const catalog = live ? execution : inventory;
  const records = execution.data?.agents ?? inventory.data?.agents;
  function checkConnections() {
    if (live) void execution?.refresh();
    else setCheckingEnabled(true);
  }
  function statusOf(agent: ExternalAgentAvailability) {
    if (!execution?.data && agent.installed && !['unsupported', 'disabled'].includes(agent.state))
      return 'local:unchecked';
    if (agent.state === 'disabled' || agent.state === 'not-installed') return agent.state;
    return 'local:' + agent.state;
  }
  return { catalog, records, checked: !!execution.data, checkConnections, statusOf };
}

export function localAgentStatusLabel(status: string) {
  const state = status.slice('local:'.length);
  return copy(
    state === 'unchecked'
      ? '已安装 · 未检查连接'
      : (externalAgentProvider?.agentStateLabels[state as ExternalAgentAvailability['state']] ??
          '待确认')
  );
}

export function matchesExternalAgent(agent: ExternalAgentAvailability, search: string) {
  if (!externalAgentProvider) return false;
  const { externalAgentDisplay } = externalAgentProvider;
  return [
    agent.name,
    externalAgentDisplay(agent).name,
    ...agent.aliases,
    agent.connectionProtocol ?? '',
    externalAgentDisplay(agent).description
  ]
    .join(' ')
    .toLocaleLowerCase()
    .includes(search.trim().toLocaleLowerCase());
}

export function ExternalAgentsCatalog({
  directory,
  agents,
  context,
  hostControl,
  management = false
}: {
  directory: NonNullable<ReturnType<typeof useExternalAgentDirectory>>;
  agents: ExternalAgentAvailability[] | undefined;
  context: (key: string) => { pluginFocus: string; pluginScroll: number };
  hostControl?: ReactNode;
  management?: boolean;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { previous, back: returnToParent } = useRouteReturn();
  const [params, setParams] = useSearchParams();
  if (!externalAgentProvider) return null;
  const { NativeAgentLibrary, externalAgentDisplay, externalAgentStatusLabel } =
    externalAgentProvider;
  const parsed = externalAgentProviderSchema.safeParse(params.get('external'));
  const selected = parsed.success ? parsed.data : undefined;
  const { catalog, records, checked, checkConnections, statusOf } = directory;
  const selectedAgent = records?.find((agent) => agent.provider === selected);
  function switchPage(destination: string) {
    if (previous && previous.pathname === destination.split('?')[0]) {
      const query = new URLSearchParams(previous.search);
      if (query.get('external') === selected && !query.has('tab') && returnToParent()) return;
    }
    navigate(destination, { state: location.state });
  }
  function manageHref(agent: ExternalAgentAvailability) {
    const next = new URLSearchParams(params);
    next.set('external', agent.provider);
    next.delete('directoryProject');
    next.delete('directorySession');
    return `${location.pathname}?${next}`;
  }
  function start(agent: ExternalAgentAvailability) {
    if (!checked || !agent.available || catalog.loading || !catalog.settled) return;
    const state = agentMentionNavigationState({
      id: `external:${agent.provider}`,
      name: agent.name,
      avatarUrl: externalAgentIcon(agent)
    });
    // Inside the market main tab the private router owns no /session route.
    if (!hostNavigate('/session', state))
      navigate('/session', { state });
  }
  function history(agent: ExternalAgentAvailability) {
    const next = new URLSearchParams(params);
    next.set('external', agent.provider);
    next.set('tab', 'history');
    navigate(`${location.pathname}?${next}`, {
      state: {
        ...(selected ? location.state : context('external:' + agent.provider)),
        agentLibraryFromList: !selected
      }
    });
  }
  function backFromHistory() {
    if (returnToParent()) return;
    const next = new URLSearchParams(params);
    const { agentLibraryFromList, ...state } = location.state ?? {};
    next.delete('tab');
    if (agentLibraryFromList === true) next.delete('external');
    setParams(next, { replace: true, state });
  }
  function back() {
    if (returnToParent()) return;
    const next = new URLSearchParams(params);
    next.delete('external');
    next.delete('tab');
    next.delete('directoryProject');
    next.delete('directorySession');
    setParams(next, { replace: true, state: location.state });
  }
  if (
    params.get('tab') === 'history' &&
    selectedAgent?.installed &&
    selectedAgent.state !== 'disabled'
  )
    return (
      <NativeAgentLibrary
        key={selectedAgent.provider}
        provider={selectedAgent.provider}
        name={externalAgentDisplay(selectedAgent).name}
        onBack={backFromHistory}
      />
    );
  if (selected)
    return (
      <>
        {selectedAgent ? (
          <ExternalAgentDetail
            key={selected}
            agent={selectedAgent}
            onBack={back}
            management={management}
            hostControl={hostControl}
            checking={catalog.loading || !catalog.settled}
            error={catalog.error}
            onManage={() =>
              switchPage(
                capabilitySettingsHref(
                  'agents',
                  { external: selected },
                  location.pathname + location.search + location.hash
                )
              )
            }
            onDetails={() =>
              switchPage(
                capabilityDetailHref('agents', { external: selected }, params.get('returnTo'))
              )
            }
            onStart={() => start(selectedAgent)}
            onHistory={() => history(selectedAgent)}
            onRefresh={checkConnections}
            directoryProject={entityIdSchema.safeParse(params.get('directoryProject')).data}
            directorySession={entityIdSchema.safeParse(params.get('directorySession')).data}
          />
        ) : (catalog.loading || !catalog.settled) && !catalog.error ? (
          <MarketDetailLoading
            onBack={back}
            label={copy('返回列表')}
            title={copy('正在检查本机智能体…')}
          />
        ) : (
          <>
            <Button onClick={back}>{copy('返回列表')}</Button>
            <ContentState
              title={copy(catalog.error ?? '当前服务未提供桌面外部智能体运行能力。')}
              actions={
                <Button variant="outlined" onClick={checkConnections}>
                  {copy('重新扫描')}
                </Button>
              }
            />
          </>
        )}
      </>
    );
  if (!records && catalog.loading && !catalog.error) return null;
  if (agents?.length === 0 && !management && !catalog.loading && !catalog.error) return null;
  return (
    <CapabilityList
      title={copy('本机外部智能体')}
      controls={
        management && (
          <Button variant="outlined" loading={catalog.loading} onClick={checkConnections}>
            {copy('检查连接')}
          </Button>
        )
      }
      notice={
        <>
          {catalog.error && <LoadFailure title={copy(catalog.error)} onRetry={catalog.refresh} />}
          {catalog.settled && !records && !catalog.error && (
            <ContentState title={copy('当前服务未提供桌面外部智能体运行能力。')} />
          )}
        </>
      }
    >
      {agents?.map((agent) => {
        const ready = checked && agent.available && catalog.settled && !catalog.loading;
        const status = statusOf(agent);
        const guide = /^https:\/\//i.test(agent.installationUrl)
          ? agent.installationUrl
          : undefined;
        return (
          <CapabilityListItem
            key={agent.provider}
            name={externalAgentDisplay(agent).name}
            icon={<img src={externalAgentIcon(agent)} alt="" />}
            focusKey={'external:' + agent.provider}
            link={{
              to: manageHref(agent),
              title: agent.message,
              onClick: (event) => {
                if (
                  event.button ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                navigate(manageHref(agent), { state: context('external:' + agent.provider) });
              }
            }}
            status={
              <PluginCatalogStatus
                state={status}
                label={
                  status === 'local:unchecked'
                    ? localAgentStatusLabel(status)
                    : externalAgentStatusLabel(agent)
                }
              />
            }
            description={externalAgentDisplay(agent).description}
            meta={[copy('本机'), agent.connectionProtocol].filter(Boolean).join(' · ')}
            actions={
              <>
                <Dropdown
                  trigger={['click']}
                  placement="bottomRight"
                  menu={{
                    items: [
                      {
                        key: 'start',
                        label: copy('开始会话'),
                        icon: <MessageCircle size={16} />,
                        disabled: !ready
                      },
                      { key: 'manage', label: copy('管理'), icon: <Settings size={16} /> },
                      {
                        key: 'history',
                        label: copy('查看项目与会话'),
                        icon: <BookOpen size={16} />,
                        disabled: !agent.installed || agent.state === 'disabled' || catalog.loading
                      },
                      ...(!agent.installed && guide
                        ? [
                            {
                              key: 'guide',
                              label: (
                                <a href={guide} target="_blank" rel="noopener noreferrer">
                                  {copy('安装指南')}
                                </a>
                              ),
                              icon: <ExternalLink size={16} />
                            }
                          ]
                        : [])
                    ],
                    onClick: ({ key }) => {
                      if (key === 'start') start(agent);
                      if (key === 'manage') {
                        checkConnections();
                        navigate(
                          capabilitySettingsHref(
                            'agents',
                            { external: agent.provider },
                            management ? (params.get('returnTo') ?? undefined) : manageHref(agent)
                          ),
                          { state: context('external:' + agent.provider) }
                        );
                      }
                      if (key === 'history') history(agent);
                    }
                  }}
                >
                  <IconButton
                    label={copy('{{v0}}的更多操作', { v0: agent.name })}
                    icon={<MoreHorizontal size={16} />}
                    aria-haspopup="menu"
                  />
                </Dropdown>
                {agent.installed &&
                  !['unsupported', 'disabled', 'not-installed'].includes(agent.state) && (
                    <ExternalAgentListSwitch agent={agent} onChanged={checkConnections} />
                  )}
              </>
            }
          />
        );
      })}
    </CapabilityList>
  );
}
