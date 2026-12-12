import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, List, MousePointer2, Network } from 'lucide-react';
import { useHref, useLinkClickHandler, useLocation, useNavigate } from 'react-router-dom';
import type {
  PeerConnectionsStatus,
  StarmapAgentDirectory,
  StarmapAgentGroup
} from '@keeco/contracts';
import { ContentState, IconButton, StatusNotice } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { isResourceConnectionAvailable } from '@keeco/shared/api/accountResourceCatalog';
import { apiRequest } from '@keeco/shared/api/client';
import { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useHostStatus } from '@keeco/shared/host/useHostStatus';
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
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { StarmapDirectory } from './StarmapDirectory';
import { StarmapSearch, StarmapTrail, topologyTrail } from './StarmapNavigation';
import { StarmapGroupEditor } from './StarmapGroupEditor';
import { useStarmapAgentGroups } from './useStarmapAgentGroups';
import { starmapMarketHref } from './index';
import './ConnectionTopology.css';

function StarmapHeader({
  embedded,
  summary,
  ...props
}: Parameters<typeof StarmapConnectionActions>[0] & {
  embedded: boolean;
  summary: string | undefined;
}) {
  const { state } = useLocation();
  const back = state?.fromDevices ? '/profile/devices?view=topology' : starmapMarketHref;
  const href = useHref(back);
  const goBack = useLinkClickHandler(back);
  const navigate = useNavigate();
  const host = useHostStatus();
  return (
    <PageHeader
      title={embedded ? null : copy('KeeCo 织星')}
      back={embedded ? undefined : { onBack: () => navigate(back), label: copy('返回') }}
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
          {host && (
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
          <StarmapConnectionActions {...props} />
        </>
      }
    />
  );
}

export default function ConnectionTopologyPage({
  local,
  workspace
}: {
  local: boolean;
  workspace?: 'page' | 'embedded';
}) {
  const language = useInterfaceLanguage();
  const viewId = useId();
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [selection, select] = useState<TopologySelection | null>(null);
  const [inspectNode, setInspectNode] = useState(false);
  const edgeOrigin = useRef<string | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [navigationRevision, revisit] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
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
  const base = connectionTopology({
    local,
    account: account.isError ? undefined : account.data,
    peer: !local || peer.isError ? undefined : peer.data,
    ...(workspace && protocolAgents.supported && protocolAgents.query.isSuccess
      ? { registrations: protocolAgents.query.data }
      : {})
  });
  const supplySources = useEnterpriseSupplySources(
    local && account.isSuccess
      ? account.data.connections.filter((connection) => connection.state !== 'revoked')
      : []
  );
  const groups = useStarmapAgentGroups(base, supplySources, expanded, searchOpen);
  const { current, neighbors } = addTopologyAgentGroups(base, groups.directories);
  const allNodes = [current, ...neighbors.map(({ node }) => node)];
  const allById = new Map(allNodes.map((node) => [node.id, node]));
  const visible = neighbors.filter(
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
      setExpanded((previous) => {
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
  const ownDirectory = groups.own?.isSuccess ? groups.own.data : undefined;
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
  const detailsOpen = Boolean(edge || detailsNode);
  useEffect(() => {
    if (detailsOpen)
      surfaceRef.current?.parentElement
        ?.querySelector<HTMLElement>('.connection-topology-details')
        ?.focus();
  }, [detailsOpen]);
  const nodeConnections = detailsNode
    ? visible
        .flatMap(({ edges }) => edges)
        .flatMap((link) => {
          if (link.kind === 'group' || link.kind === 'member') return [];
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
        className="connection-topology-workspace"
        data-view={view}
        data-has-details={detailsOpen || undefined}
      >
        <div
          ref={surfaceRef}
          tabIndex={-1}
          className="connection-topology-surface"
          data-view={view}
        >
          <div className="starmap-canvas-toolbar">
            <StarmapTrail
              path={path}
              canReset={Boolean(path.length || expanded.size || edge)}
              visit={(node) => activate({ kind: 'node', id: node.id }, 'ancestor')}
              reset={resetNetwork}
            />
            <div className="starmap-view-actions">
              <StarmapSearch
                byId={allById}
                language={language}
                open={searchOpen}
                loading={[...groups.states.values()].includes('pending')}
                incomplete={[...groups.states.values()].some(
                  (state) => state === 'error' || state === 'partial'
                )}
                onOpenChange={setSearchOpen}
                choose={(node) => activate({ kind: 'node', id: node.id }, 'locate')}
              />
              {workspace && (
                <ViewTabs
                  id={viewId}
                  panelId={viewId + '-panel'}
                  appearance="segmented"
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
            {...(workspace
              ? {
                  id: `${viewId}-panel`,
                  role: 'tabpanel',
                  'aria-labelledby': `${viewId}-${view}-tab`
                }
              : {})}
          >
            {pending && !neighbors.length ? (
              <ContentState
                className="connection-topology-canvas"
                busy
                title={copy('正在读取连接…')}
              />
            ) : view === 'graph' ? (
              <ConnectionTopologyGraph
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
            {view === 'graph' && !pending && !expanded.size && !selection && (
              <p className="starmap-canvas-guide">
                <MousePointer2 size={14} aria-hidden />
                {copy('点开实体，查看其中的智能体群')}
              </p>
            )}
          </div>
        </div>
        {selected && edge ? (
          <ConnectionTopologyDetails
            edge={edge}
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
            onClose={closeDetails}
          />
        ) : detailsNode ? (
          <ConnectionTopologyNodeDetails
            node={detailsNode}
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
            onClose={closeDetails}
          />
        ) : null}
      </div>
      {editor?.scope === editorScope && ownDirectory?.canManage && (
        <StarmapGroupEditor
          {...(editor.group && { group: editor.group })}
          candidates={ownDirectory.candidates}
          onClose={() => setEditor(null)}
          refresh={async () => (await groups.own?.refetch({ throwOnError: true }))?.data}
          onRemoved={(id) => {
            queryClient.setQueryData<StarmapAgentDirectory>(
              groups.queryKey,
              (old) =>
                old && {
                  ...old,
                  groups: old.groups.filter((item) => item.id !== id)
                }
            );
            setEditor(null);
            select({ kind: 'node', id: current.id });
            void groups.own?.refetch();
          }}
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
            setExpanded((previous) => new Set(previous).add(current.id).add(id));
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
  return (
    <div className="starmap-workspace" data-embedded={workspace === 'embedded' || undefined}>
      <StarmapHeader
        embedded={workspace === 'embedded'}
        summary={summary}
        local={local}
        peer={peer.isError ? undefined : peer.data}
        peerUnavailable={unavailable}
        enterpriseUnavailable={account.isError}
        webAvailable={!account.isError && account.data?.mode === 'cloud'}
      />
      {content}
    </div>
  );
}
