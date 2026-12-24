import { type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, List, MousePointer2, Network, RefreshCw } from 'lucide-react';
import { useHref, useLinkClickHandler, useLocation, useSearchParams } from 'react-router-dom';
import type {
  PeerConnectionsStatus,
  StarmapAgentDirectory,
  StarmapAgentGroup
} from '@keeco/contracts';
import {
  Button,
  ContentState,
  Drawer,
  ListItemButton,
  IconButton,
  StatusNotice
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import {
  ManagementScopeContext,
  ManagementToolbarContext
} from '@keeco/shared/auth/ManagementScopeContext';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ConnectionActionPlacement } from '@keeco/components/advanced/market/PluginAccountRow';
import { isResourceConnectionAvailable } from '@keeco/shared/api/accountResourceCatalog';
import { apiRequest } from '@keeco/shared/api/client';
import { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useHostStatus } from '@keeco/shared/host/useHostStatus';
import {
  peerCommand as contributedCommand,
  usePeerRecovery,
  ConnectionManagement,
  useConnectionManagement
} from '@keeco/shared/pluginUI/workspaceConnections';
import { ConnectionTopologyGraph } from './ConnectionTopologyGraph';
import {
  ConnectionTopologyDetails,
  ConnectionTopologyNodeDetails
} from './ConnectionTopologyDetails';
import { EnterpriseSupply, useEnterpriseSupplySources } from './EnterpriseSupply';
import { StarmapConnectionActions } from './StarmapConnectionActions';
import {
  addTopologyAgentGroups,
  connectionTopology,
  topologyGroupNodeId,
  topologyNodeKinds,
  ungroupedAgents,
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { StarmapDirectory } from './StarmapDirectory';
import { StarmapSearch, StarmapTrail, topologyTrail } from './StarmapNavigation';
import { RemoveStarmapGroup, StarmapGroupEditor } from './StarmapGroupEditor';
import { useStarmapAgentGroups } from './useStarmapAgentGroups';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { useStarmapBack } from './marketRoute';
import './ConnectionTopology.css';
import { StarmapNetwork, networkViews, observationTime, type NetworkView } from './StarmapNetwork';
import './StarmapNetwork.css';
import { DeviceTopology } from './DeviceTopology';
import { groupDirectoryMessage } from './starmapGroupDirectoryMessage';

export function MobileConnectionManagement({ local }: { local: boolean }) {
  const management = useConnectionManagement();
  return (
    <ConnectionActionPlacement.Provider value="standalone">
      {management && <ConnectionManagement local={local} {...management} />}
    </ConnectionActionPlacement.Provider>
  );
}

function StarmapHeader({
  embedded,
  summary,
  navigation,
  ...props
}: Parameters<typeof StarmapConnectionActions>[0] & {
  embedded: boolean;
  summary: string | undefined;
  navigation?: ReactNode;
}) {
  const { path, replace, onBack } = useStarmapBack();
  const href = useHref(path);
  const goBack = useLinkClickHandler(path, { replace });
  const host = useHostStatus();
  const compact = useMobileForm();
  return (
    <PageHeader
      title={
        embedded ? null : compact ? (
          <span className="starmap-mobile-title" data-android={androidPresentation() || undefined}>
            {copy('KeeCo 织星')}
          </span>
        ) : (
          <span className="starmap-brand">
            <img src={new URL('../icon.svg', import.meta.url).href} width="36" height="36" alt="" />
            {copy('KeeCo 织星')}
          </span>
        )
      }
      back={embedded ? undefined : { onBack, label: copy('返回') }}
      leading={
        !embedded && (
          <IconButton
            href={href}
            onClick={goBack}
            icon={<ArrowLeft size={18} />}
            label={copy('返回')}
          />
        )
      }
      description={embedded ? undefined : summary}
      actions={
        <>
          {navigation}
          {host && !navigation && (
            <span
              className="starmap-host-status"
              data-host-tone={host.tone}
              title={host.title}
              role="status"
            >
              <span aria-hidden />
              {host.label}
            </span>
          )}
          <ConnectionActionPlacement.Provider value={compact && !embedded ? 'toolbar' : undefined}>
            <StarmapConnectionActions {...props} />
          </ConnectionActionPlacement.Provider>
        </>
      }
    />
  );
}

export default function ConnectionTopologyPage({
  local,
  launch,
  workspace
}: {
  local: boolean;
  launch?: ReactNode;
  workspace?: 'page' | 'embedded';
}) {
  const language = useInterfaceLanguage();
  const viewId = useId();
  const compact = useMobileForm();
  const standalone = workspace === 'page' && !compact;
  const [params, setParams] = useSearchParams();
  const route = useLocation();
  const management = useConnectionManagement();
  const requested = standalone ? params.get('network') : null;
  const network = requested === 'manage' || requested === 'diagnostics' ? requested : 'overview';
  function navigateNetwork(next: NetworkView) {
    const search = new URLSearchParams(params);
    if (next === 'overview') search.delete('network');
    else search.set('network', next);
    setParams(search, { state: route.state });
  }
  const scope = useContext(ManagementScopeContext);
  const toolbar = useContext(ManagementToolbarContext);
  const enterprise = !local && workspace === 'embedded' && Boolean(scope?.tenantId);
  const [view, setView] = useState<'graph' | 'list'>(enterprise ? 'list' : 'graph');
  const [selection, select] = useState<TopologySelection | null>(null);
  const [inspectNode, setInspectNode] = useState(false);
  const edgeOrigin = useRef<string | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [navigationRevision, revisit] = useState(0);
  const [opened, setExpanded] = useState<ReadonlySet<string>>();
  const [editor, setEditor] = useState<{ scope: string; group?: StarmapAgentGroup } | null>(null);
  const queryClient = useQueryClient();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const inspectorTrigger = useRef<HTMLElement | null>(null);
  const account = useAccountConnection();
  const protocolAgents = useProtocolAgents(local && Boolean(workspace), 15000);
  const peer = useQuery({
    queryKey: ['local-peer-connections'],
    queryFn: ({ signal }) =>
      apiRequest<PeerConnectionsStatus>('/api/v1/connectors/devices/lan/status', {
        method: 'POST',
        body: {},
        signal
      }),
    enabled: local,
    retry: false,
    refetchInterval: (query) =>
      query.state.status === 'error' || query.state.data?.available === false ? 15000 : 5000
  });
  const peerCommand = contributedCommand;
  usePeerRecovery(queryClient, local && !peer.isError ? peer.data : undefined, peer.refetch);
  const check = useMutation({
    mutationFn: peerCommand
      ? (pairingId: string) => peerCommand('check-connection', { pairingId })
      : undefined,
    networkMode: 'always',
    onSettled: async () => {
      await peer.refetch();
    }
  });
  const refresh = useMutation({
    networkMode: 'always',
    mutationFn: () =>
      Promise.all([
        account.refetch(),
        local && peer.refetch(),
        workspace && local && protocolAgents.supported && protocolAgents.query.refetch()
      ])
  });
  const base = connectionTopology({
    local,
    account: account.isError ? undefined : account.data,
    peer: !local || peer.isError ? undefined : peer.data,
    checking: check.isPending ? check.variables : undefined,
    ...(workspace && protocolAgents.supported && protocolAgents.query.isSuccess
      ? { registrations: protocolAgents.query.data }
      : {})
  });
  const supplySources = useEnterpriseSupplySources(
    local && account.isSuccess
      ? account.data.connections.filter((connection) => connection.state !== 'revoked')
      : []
  );
  const expanded = opened ?? new Set(enterprise ? [base.current.id] : []);
  const groups = useStarmapAgentGroups(
    base,
    supplySources,
    expanded,
    searchOpen,
    !workspace || enterprise
  );
  const ownDirectory = groups.own?.isSuccess ? groups.own.data : undefined;
  const { current, neighbors } = addTopologyAgentGroups(base, groups.directories);
  if (enterprise && ownDirectory) neighbors.push(...ungroupedAgents(current.id, ownDirectory));
  const allNodes = [current, ...neighbors.map(({ node }) => node)];
  const allById = new Map(allNodes.map((node) => [node.id, node]));
  const visible = !workspace
    ? neighbors
    : neighbors.filter(
        ({ node }) =>
          (node.kind !== 'agent-group' && node.kind !== 'agent-member') ||
          topologyTrail(node, allById)
            .slice(0, -1)
            .every((parent) => expanded.has(parent.id))
      );
  const nodes = new Map(
    [current, ...visible.map(({ node }) => node)].map((node) => [node.id, node])
  );
  function activate(value: TopologySelection, mode: 'toggle' | 'locate' | 'ancestor' = 'toggle') {
    if (value.kind === 'edge' && selection?.kind !== 'edge') edgeOrigin.current = selection?.id;
    const node = value.kind === 'node' ? allById.get(value.id) : undefined;
    const technical = node?.kind === 'agent' || node?.kind === 'agent-client';
    setInspectNode(technical);
    if (value.kind === 'edge' || technical)
      inspectorTrigger.current = document.activeElement as HTMLElement | null;
    if (mode !== 'toggle') revisit((revision) => revision + 1);
    if (node) {
      setExpanded((previous = expanded) => {
        const next = new Set(previous);
        if (mode !== 'toggle')
          for (const parent of topologyTrail(node, allById).slice(0, -1)) next.add(parent.id);
        if (node.expandable) {
          const collapse = mode === 'toggle' && previous.has(node.id);
          if (collapse || mode === 'ancestor')
            for (const id of previous) {
              const child = allById.get(id);
              if (child && topologyTrail(child, allById).some((parent) => parent.id === node.id))
                next.delete(id);
            }
          if (!collapse) next.add(node.id);
        }
        return next;
      });
    }
    select(value);
  }
  function resetNetwork() {
    select(null);
    setInspectNode(false);
    setExpanded(new Set());
    revisit((revision) => revision + 1);
  }
  function inspect(node: TopologyNode) {
    if (!workspace) setExpanded(new Set(topologyTrail(node, allById).map((parent) => parent.id)));
    inspectorTrigger.current = document.activeElement as HTMLElement | null;
    select({ kind: 'node', id: node.id });
    setInspectNode(true);
  }
  const selectedNode = selection?.kind === 'node' ? nodes.get(selection.id) : undefined;
  const selected =
    selection?.kind === 'edge'
      ? visible.find(({ edges }) => edges.some((edge) => edge.id === selection.id))
      : undefined;
  const edge = selected?.edges.find((link) => link.id === selection?.id);
  const listSelection = view === 'list' ? selectedNode?.id : undefined;
  const listExpanded = Boolean(listSelection && expanded.has(listSelection));
  const listDirectoryState =
    listExpanded && listSelection ? groups.states.get(listSelection) : undefined;
  useEffect(() => {
    if (!listSelection) return;
    const selectedButton = surfaceRef.current?.querySelector<HTMLElement>(
      '.starmap-directory [aria-pressed="true"]'
    );
    const branch = listExpanded
      ? selectedButton
          ?.closest('li')
          ?.querySelector<HTMLElement>(
            ':scope > .starmap-dir-branch, :scope > .starmap-dir-members, :scope > [role="status"]'
          )
      : undefined;
    const target =
      branch?.querySelector<HTMLElement>('[role="status"], li button') ?? branch ?? selectedButton;
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [listSelection, listExpanded, listDirectoryState, navigationRevision]);
  const pending = account.isPending || (local && peer.isPending);
  const unavailable = local && (peer.isError || peer.data?.available === false);
  const retrying =
    account.isError ||
    (local && peer.isError) ||
    (workspace && local && protocolAgents.supported && protocolAgents.query.isError);
  const editableGroups = new Map(ownDirectory?.groups.map((group) => [group.id, group]));
  const editorScope = JSON.stringify(groups.queryKey);
  const currentSupply =
    local && account.isSuccess && (workspace || supplySources.length) ? (
      <EnterpriseSupply sources={supplySources} recipient={current.name} language={language} />
    ) : !local && base.neighbors.length ? (
      <section
        className="connection-topology-card connection-topology-supply-section"
        aria-label={copy('资源供给')}
      >
        <h3>{copy('资源供给')}</h3>
        <dl className="connection-topology-resource-counts">
          <div>
            <dt>{copy('会话共享设备')}</dt>
            <dd>
              {
                neighbors.filter(({ edges }) =>
                  edges.some(
                    (link) =>
                      link.kind === 'enterprise' && isResourceConnectionAvailable(link.connection)
                  )
                ).length
              }
            </dd>
          </div>
        </dl>
      </section>
    ) : undefined;
  const detailsNode = inspectNode ? selectedNode : undefined;
  const detailChildren =
    !workspace && detailsNode
      ? neighbors.filter(({ node }) => node.parentId === detailsNode.id)
      : [];
  const detailMessage =
    !workspace && detailsNode
      ? groupDirectoryMessage(detailsNode, groups.states.get(detailsNode.id))
      : undefined;
  const detailsOpen = Boolean(edge || detailsNode);
  useEffect(() => {
    if (detailsOpen)
      surfaceRef.current?.parentElement
        ?.querySelector<HTMLElement>('.connection-topology-details')
        ?.focus();
  }, [detailsOpen, detailsNode?.id]);
  const nodeConnections = detailsNode
    ? visible
        .flatMap(({ edges }) => edges)
        .flatMap((link) => {
          if (!enterprise && (link.kind === 'group' || link.kind === 'member')) return [];
          if (link.source !== detailsNode.id && link.target !== detailsNode.id) return [];
          const other = nodes.get(link.source === detailsNode.id ? link.target : link.source)!;
          return [{ edge: link, other }];
        })
    : [];
  const nodeSources =
    detailsNode?.role === 'upstream'
      ? supplySources.filter(({ connection }) =>
          nodeConnections.some(
            ({ edge: link }) => link.kind === 'enterprise' && link.connection.id === connection.id
          )
        )
      : [];
  const edgeSource =
    edge?.kind === 'enterprise' && edge.fromLocal
      ? supplySources.find(({ connection }) => connection.id === edge.connection.id)
      : undefined;

  function editGroupAction(node: TopologyNode) {
    if (!ownDirectory?.canManage) return;
    if (node.id === current.id) return () => setEditor({ scope: editorScope });
    if (node.kind !== 'agent-group' || node.parentId !== current.id || !node.groupId) return;
    const group = editableGroups.get(node.groupId);
    if (group) return () => setEditor({ scope: editorScope, group });
  }

  function removeGroup(id: string) {
    queryClient.setQueryData<StarmapAgentDirectory>(
      groups.queryKey,
      (old) =>
        old && {
          ...old,
          groups: old.groups.filter((item) => item.id !== id)
        }
    );
    setEditor(null);
    setInspectNode(false);
    select({ kind: 'node', id: current.id });
    void groups.own?.refetch();
  }

  const groupToEdit =
    detailsNode?.kind === 'agent-group' &&
    detailsNode.parentId === current.id &&
    detailsNode.groupId &&
    ownDirectory?.canManage
      ? editableGroups.get(detailsNode.groupId)
      : undefined;

  function closeDetails() {
    if (selection?.kind === 'edge') {
      const origin = edgeOrigin.current;
      select(origin && nodes.has(origin) ? { kind: 'node', id: origin } : null);
    }
    setInspectNode(false);
    requestAnimationFrame(() => {
      const trigger = inspectorTrigger.current;
      (trigger?.isConnected ? trigger : surfaceRef.current)?.focus();
    });
  }

  const location =
    selectedNode ?? (edge && edgeOrigin.current ? nodes.get(edgeOrigin.current) : undefined);
  const path = location ? topologyTrail(location, allById) : [];
  const entities = [base.current, ...base.neighbors.map(({ node }) => node)].filter(
    (node) => node.kind === 'device' || node.kind === 'service'
  );
  const summary =
    pending || retrying || unavailable
      ? undefined
      : copy('{{v0}} 个实体 · {{v1}} 条连接', {
          v0: entities.length,
          v1: base.neighbors.reduce(
            (total, { edges }) =>
              total +
              edges.filter((link) => link.kind === 'enterprise' || link.kind === 'peer').length,
            0
          )
        });
  const scopeName = (
    <div className="connection-topology-fact-wide">
      <dt>{copy('连接范围')}</dt>
      <dd>{toolbar?.name || current.name}</dd>
    </div>
  );
  const directoryCounts = (
    <>
      <div>
        <dt>{copy('智能体群')}</dt>
        <dd>{ownDirectory?.groups.length ?? '—'}</dd>
      </div>
      <div>
        <dt>{copy('智能体')}</dt>
        <dd>{ownDirectory?.candidates.length ?? '—'}</dd>
      </div>
    </>
  );
  const details =
    selected && edge ? (
      <ConnectionTopologyDetails
        edge={edge}
        onManage={standalone ? () => management?.manage('devices') : undefined}
        check={check.mutate}
        checking={check.isPending}
        checkFailed={
          check.isError &&
          edge.kind === 'peer' &&
          check.variables === edge.pair.id &&
          (edge.phase !== 'connected' || Date.parse(edge.observedAt ?? '') < check.submittedAt)
        }
        links={selected.edges}
        source={nodes.get(edge.source)!.name}
        target={nodes.get(edge.target)!.name}
        now={Math.max(Date.now(), Date.parse(peer.data?.observedAt ?? '') || 0)}
        resources={
          edgeSource && (
            <EnterpriseSupply
              key={edge.id}
              sources={[edgeSource]}
              recipient={current.name}
              language={language}
            />
          )
        }
        select={(id) => select({ kind: 'edge', id })}
        onClose={enterprise ? undefined : closeDetails}
      />
    ) : detailsNode ? (
      <ConnectionTopologyNodeDetails
        node={detailsNode}
        related={
          enterprise && detailsNode.id === current.id ? (
            <dl className="connection-topology-card connection-topology-facts">
              {scopeName}
              {directoryCounts}
            </dl>
          ) : (
            !workspace && (
              <>
                {detailMessage && <p role="status">{detailMessage}</p>}
                {detailChildren.length > 0 && (
                  <dl className="connection-topology-facts">
                    <div>
                      <dt>{copy(detailsNode.kind === 'agent-group' ? '成员' : '智能体群')}</dt>
                      <dd>
                        {detailChildren.map(({ node }) => (
                          <ListItemButton
                            className="device-topology-child"
                            key={node.id}
                            variant="cell"
                            onClick={() => inspect(node)}
                          >
                            {node.name}
                          </ListItemButton>
                        ))}
                      </dd>
                    </div>
                  </dl>
                )}
                {groupToEdit && (
                  <dl className="connection-topology-facts">
                    <div>
                      <dt>{copy('群成员')}</dt>
                      <dd>
                        <Button inline onClick={editGroupAction(detailsNode)}>
                          {copy('编辑智能体群')}
                        </Button>
                      </dd>
                    </div>
                    <div>
                      <dt>{copy('管理')}</dt>
                      <dd>
                        <RemoveStarmapGroup
                          key={editorScope + groupToEdit.id + groupToEdit.version}
                          original={groupToEdit}
                          onRemoved={removeGroup}
                        />
                      </dd>
                    </div>
                  </dl>
                )}
              </>
            )
          )
        }
        parent={detailsNode.parentId ? nodes.get(detailsNode.parentId) : undefined}
        connections={nodeConnections}
        resources={
          detailsNode.id === current.id
            ? currentSupply
            : nodeSources.length > 0 && (
                <EnterpriseSupply
                  key={detailsNode.id}
                  sources={nodeSources}
                  recipient={current.name}
                  language={language}
                />
              )
        }
        onSelect={(id) => {
          edgeOrigin.current = detailsNode.id;
          select({ kind: 'edge', id });
        }}
        onClose={enterprise ? undefined : closeDetails}
      />
    ) : null;
  const content = (
    <section
      className="connection-topology"
      data-workspace={workspace}
      aria-label={copy('KeeCo 链图')}
    >
      {retrying && (
        <StatusNotice tone="warning">{copy('连接状态暂未更新，正在自动重试。')}</StatusNotice>
      )}
      {local && !peer.isError && peer.data?.available === false && (
        <StatusNotice tone="warning">{copy('设备连接暂不可用，请在设备管理中查看。')}</StatusNotice>
      )}
      <div
        className={
          enterprise
            ? 'connection-topology-workspace enterprise-detail-grid'
            : 'connection-topology-workspace'
        }
        data-view={view}
        data-has-details={(!enterprise && detailsOpen) || undefined}
      >
        <div
          ref={surfaceRef}
          tabIndex={-1}
          className="connection-topology-surface"
          data-view={view}
        >
          <div className="starmap-canvas-toolbar">
            {standalone && path.length === 0 && !expanded.size && !edge ? (
              <div className="starmap-section-name">
                <h2>{copy(view === 'graph' ? '连接拓扑' : '连接列表')}</h2>
                <span>{summary}</span>
              </div>
            ) : workspace && !enterprise ? (
              <StarmapTrail
                path={path}
                canReset={Boolean(path.length || expanded.size || edge)}
                visit={(node) => activate({ kind: 'node', id: node.id }, 'ancestor')}
                reset={resetNetwork}
              />
            ) : (
              <ViewTabs
                id={viewId}
                panelId={viewId + '-panel'}
                appearance="segmented"
                value={view}
                onChange={setView}
                label={copy('连接视图')}
                items={[
                  { key: 'list', label: copy('列表') },
                  { key: 'graph', label: copy(enterprise ? '链图' : '拓扑图') }
                ]}
              />
            )}
            <div className="starmap-view-actions">
              <IconButton
                className="starmap-refresh"
                icon={<RefreshCw size={16} aria-hidden />}
                label={copy(refresh.isPending ? '正在刷新连接状态' : '刷新连接状态')}
                aria-busy={refresh.isPending}
                disabled={pending || refresh.isPending}
                onClick={() => refresh.mutate()}
              />
              <StarmapSearch
                standalone={standalone}
                enterprise={enterprise}
                byId={allById}
                language={language}
                open={searchOpen}
                loading={[...groups.states.values()].includes('pending')}
                incomplete={[...groups.states.values()].some(
                  (state) => state === 'error' || state === 'partial'
                )}
                onOpenChange={setSearchOpen}
                choose={(node) =>
                  workspace ? activate({ kind: 'node', id: node.id }, 'locate') : inspect(node)
                }
              />
              {launch}
              {workspace && !enterprise && (
                <ViewTabs
                  id={viewId}
                  panelId={viewId + '-panel'}
                  appearance="segmented"
                  layout={workspace === 'page' ? 'toolbar' : 'default'}
                  value={view}
                  onChange={setView}
                  label={copy('连接视图')}
                  items={[
                    {
                      key: 'graph',
                      label: (
                        <>
                          <Network size={15} aria-hidden />
                          {copy('拓扑图')}
                        </>
                      )
                    },
                    {
                      key: 'list',
                      label: (
                        <>
                          <List size={15} aria-hidden />
                          {copy('列表')}
                        </>
                      )
                    }
                  ]}
                />
              )}
            </div>
          </div>
          <div
            className="starmap-panel"
            aria-busy={pending || refresh.isPending}
            id={viewId + '-panel'}
            role="tabpanel"
            aria-labelledby={viewId + '-' + view + '-tab'}
          >
            {pending && !neighbors.length ? (
              <ContentState
                className="connection-topology-canvas"
                busy
                title={copy('正在读取连接…')}
              />
            ) : !workspace ? (
              <DeviceTopology
                current={current}
                neighbors={neighbors}
                view={view}
                local={local}
                inspect={inspect}
                create={editGroupAction(current)}
              />
            ) : view === 'graph' ? (
              <ConnectionTopologyGraph
                standalone={standalone}
                fitOverview={enterprise}
                current={current}
                neighbors={visible}
                selection={selection}
                expanded={expanded}
                navigationRevision={navigationRevision}
                directoryStates={groups.states}
                editGroupAction={editGroupAction}
                onInspect={inspect}
                onSelect={activate}
              />
            ) : (
              <StarmapDirectory
                standalone={standalone}
                observedAt={peer.data?.observedAt}
                current={current}
                neighbors={visible}
                directoryStates={groups.states}
                selection={selection}
                expanded={expanded}
                editGroupAction={editGroupAction}
                onInspect={inspect}
                onSelect={activate}
              />
            )}
            {standalone && view === 'graph' && !pending && (
              <>
                {peer.data?.observedAt && (
                  <time className="starmap-observation" dateTime={peer.data.observedAt}>
                    {copy('最近检测')} {observationTime(peer.data.observedAt, language)}
                  </time>
                )}
                <div className="starmap-legend">
                  <span>{copy('已连接')}</span>
                  <span>{copy('企业授权')}</span>
                  <span>{copy('最近不可达')}</span>
                </div>
              </>
            )}
            {workspace && view === 'graph' && !pending && !expanded.size && !selection && (
              <p className="starmap-canvas-guide">
                <MousePointer2 size={14} aria-hidden />
                {copy('点开实体，查看其中的智能体群')}
              </p>
            )}
          </div>
        </div>
        {enterprise ? (
          <>
            <PagePanel title={location?.name ?? copy('连接信息')}>
              <dl className="connection-topology-facts">
                {scopeName}
                {!location || location.id === current.id ? (
                  directoryCounts
                ) : (
                  <>
                    <div>
                      <dt>{copy('节点类型')}</dt>
                      <dd>{copy(topologyNodeKinds[location.kind])}</dd>
                    </div>
                    {location.kind === 'agent-group' && (
                      <div>
                        <dt>{copy('群成员')}</dt>
                        <dd>{location.childCount}</dd>
                      </div>
                    )}
                    {location.kind === 'agent-member' && (
                      <div>
                        <dt>{copy('所属群')}</dt>
                        <dd>
                          {location.parentId ? nodes.get(location.parentId)?.name : copy('未分组')}
                        </dd>
                      </div>
                    )}
                  </>
                )}
              </dl>
              <div className="starmap-enterprise-actions">
                <Button onClick={() => inspect(location ?? current)}>{copy('节点详情')}</Button>
                {location?.kind === 'agent-group' && editGroupAction(location) && (
                  <Button onClick={editGroupAction(location)}>{copy('编辑智能体群')}</Button>
                )}
                {location &&
                  (location.kind === 'agent-member' || location.kind === 'agent-group') && (
                    <Button
                      type="link"
                      onClick={() => {
                        const edge = visible.find(({ node }) => node.id === location.id)?.edges[0];
                        if (edge) activate({ kind: 'edge', id: edge.id });
                      }}
                    >
                      {copy('关系详情')}
                    </Button>
                  )}
              </div>
            </PagePanel>
            <Drawer
              title={copy(edge ? '关系详情' : '节点详情')}
              rootClassName="starmap-enterprise-details"
              footer={
                <div className="starmap-enterprise-actions">
                  <Button type="primary" onClick={closeDetails}>
                    {copy(edge ? '完成' : '返回织星')}
                  </Button>
                </div>
              }
              overlaySize="standard"
              open={detailsOpen}
              onClose={closeDetails}
              destroyOnHidden
            >
              {edge && (
                <dl className="connection-topology-facts">
                  {scopeName}
                  <div>
                    <dt>{copy('来源节点')}</dt>
                    <dd>{nodes.get(edge.source)?.name}</dd>
                  </div>
                  <div>
                    <dt>{copy('目标节点')}</dt>
                    <dd>{nodes.get(edge.target)?.name}</dd>
                  </div>
                </dl>
              )}
              {details}
            </Drawer>
          </>
        ) : (
          details
        )}
        {!workspace && detailsOpen && (
          <Button type="primary" className="device-topology-action" onClick={closeDetails}>
            {copy('返回链图')}
          </Button>
        )}
      </div>
      {editor?.scope === editorScope && ownDirectory?.canManage && (
        <StarmapGroupEditor
          {...(editor.group && { group: editor.group })}
          candidates={ownDirectory.candidates}
          onClose={() => setEditor(null)}
          refresh={async () => (await groups.own?.refetch({ throwOnError: true }))?.data}
          onRemoved={removeGroup}
          onSaved={(group) => {
            queryClient.setQueryData<StarmapAgentDirectory>(
              groups.queryKey,
              (old) =>
                old && {
                  ...old,
                  groups: old.groups.some((item) => item.id === group.id)
                    ? old.groups.map((item) => (item.id === group.id ? group : item))
                    : [...old.groups, group]
                }
            );
            const id = topologyGroupNodeId(current.id, group.id);
            setExpanded((previous = expanded) => new Set(previous).add(current.id).add(id));
            select({ kind: 'node', id });
            setInspectNode(false);
            revisit((revision) => revision + 1);
            void queryClient.invalidateQueries({ queryKey: groups.queryKey, exact: true });
            setEditor(null);
          }}
        />
      )}
    </section>
  );
  if (!workspace) return content;
  if (workspace === 'embedded' && !enterprise && !compact) {
    return (
      <section className="starmap-workspace starmap-authorization" data-embedded>
        <h2>{copy('连接与授权')}</h2>
        <div className="starmap-authorization-card">
          <Network aria-hidden size={21} />
          <div>
            <strong>{current.name}</strong>
            <p>
              {pending
                ? copy('正在读取连接…')
                : (summary ?? copy('连接状态暂未更新，正在自动重试。'))}
            </p>
          </div>
          {management && <ConnectionManagement local={local} {...management} />}
        </div>
        {supplySources.length > 0 && (
          <EnterpriseSupply sources={supplySources} recipient={current.name} language={language} />
        )}
      </section>
    );
  }
  return (
    <div
      className="starmap-workspace"
      data-standalone={standalone || undefined}
      data-embedded={workspace === 'embedded' || undefined}
    >
      <StarmapHeader
        embedded={workspace === 'embedded'}
        summary={standalone ? undefined : summary}
        standalone={standalone}
        navigation={
          standalone && (
            <nav className="starmap-navigation" aria-label={copy('KeeCo 织星')}>
              {(Object.keys(networkViews) as NetworkView[]).map((key) => (
                <Button
                  key={key}
                  type="text"
                  presentation="navigation-tab"
                  aria-current={key === network ? 'page' : undefined}
                  onClick={() => navigateNetwork(key)}
                >
                  {copy(networkViews[key])}
                </Button>
              ))}
            </nav>
          )
        }
        local={local}
        peer={peer.isError ? undefined : peer.data}
        peerUnavailable={unavailable}
        enterpriseUnavailable={account.isError}
        webAvailable={!account.isError && account.data?.mode === 'cloud'}
      />
      {network === 'overview' ? (
        content
      ) : (
        <StarmapNetwork
          {...base}
          view={network}
          local={local}
          peer={peer.data}
          checking={check.isPending}
          failed={Boolean(retrying || unavailable)}
          checkError={check.error?.message}
          check={(id) => check.mutate(id)}
          reset={() => navigateNetwork('overview')}
          inspect={(edge) => {
            navigateNetwork('overview');
            if (edge) activate({ kind: 'edge', id: edge.id });
            else inspect(current);
          }}
        />
      )}
    </div>
  );
}
