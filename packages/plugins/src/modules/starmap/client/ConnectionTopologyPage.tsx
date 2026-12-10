import { useId, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Search, X } from 'lucide-react';
import { useHref, useLinkClickHandler, useLocation, useNavigate } from 'react-router-dom';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import {
  ContentState,
  IconButton,
  ListItemButton,
  Modal,
  StatusNotice,
  UnifiedSearchInput
} from '@keeco/components/basic';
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
  connectionTopology,
  topologyNodeKinds,
  topologyRoles,
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { starmapMarketHref } from './index';
import './ConnectionTopology.css';

function StarmapHeader({
  embedded,
  navigation,
  ...props
}: Parameters<typeof StarmapConnectionActions>[0] & {
  embedded: boolean;
  navigation: ReactNode;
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
      navigation={navigation}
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

function ConnectionTopologyList({
  nodes,
  selection,
  onSelect
}: {
  nodes: readonly TopologyNode[];
  selection: TopologySelection | null;
  onSelect(selection: TopologySelection): void;
}) {
  return (
    <ul className="connection-topology-list" aria-label={copy('节点列表')}>
      {nodes.map((node) => (
        <li key={node.id}>
          <ListItemButton
            variant="row"
            aria-pressed={selection?.kind === 'node' && selection.id === node.id}
            onClick={() => onSelect({ kind: 'node', id: node.id })}
          >
            <TopologyNodeIcon kind={node.kind} />
            <span className="connection-topology-list-name">
              <strong>{node.name}</strong>
              <small>{copy(topologyNodeKinds[node.kind])}</small>
            </span>
            <span>{copy(topologyRoles[node.role])}</span>
            <ChevronRight size={16} aria-hidden />
          </ListItemButton>
        </li>
      ))}
    </ul>
  );
}

function TopologySearch({
  nodes,
  focused,
  language,
  onChoose,
  onReset
}: {
  nodes: readonly TopologyNode[];
  focused: TopologyNode | undefined;
  language: string;
  onChoose(selection: TopologySelection): void;
  onReset(): void;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const term = value.trim().toLocaleLowerCase(language);
  const matches = nodes.filter((node) =>
    `${node.name} ${node.host ?? ''} ${copy(topologyNodeKinds[node.kind])}`
      .toLocaleLowerCase(language)
      .includes(term)
  );
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const choose = (result: TopologySelection) => {
    onChoose(result);
    close();
  };
  return (
    <>
      <div className="connection-topology-search-actions">
        {focused && (
          <IconButton
            variant="outlined"
            label={copy('显示全部节点')}
            icon={<X size={18} />}
            onClick={onReset}
          />
        )}
        <IconButton
          ref={trigger}
          variant="outlined"
          label={copy('查找节点')}
          icon={<Search size={18} />}
          aria-haspopup="dialog"
          onClick={() => {
            setValue('');
            setOpen(true);
          }}
        />
      </div>
      {open && (
        <Modal open title={copy('查找节点')} overlaySize="compact" footer={null} onCancel={close}>
          <div className="connection-topology-search-dialog">
            <UnifiedSearchInput
              autoFocus
              placeholder={copy('查找节点')}
              value={value}
              onChange={setValue}
              onPressEnter={() => {
                if (matches.length === 1) choose({ kind: 'node', id: matches[0]!.id });
              }}
            />
            <p role="status">
              {matches.length
                ? copy('{{v0}} 个节点', { v0: matches.length })
                : copy('没有匹配的节点。')}
            </p>
            {matches.length > 0 && (
              <ConnectionTopologyList nodes={matches} selection={null} onSelect={choose} />
            )}
          </div>
        </Modal>
      )}
    </>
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
  const [focusedId, focusNode] = useState<string>();
  const overviewRef = useRef<HTMLElement>(null);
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
  const { current, neighbors } = connectionTopology({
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
  const allNodes = [current, ...neighbors.map(({ node }) => node)];
  const focused = neighbors.find(({ node }) => node.id === focusedId)?.node;
  const visible = focused
    ? neighbors.filter(
        ({ node }) =>
          node.id === focused.id || node.id === focused.parentId || node.parentId === focused.id
      )
    : neighbors;
  const nodes = new Map(
    [current, ...visible.map(({ node }) => node)].map((node) => [node.id, node])
  );
  const selectedNode = selection?.kind === 'node' ? nodes.get(selection.id) : undefined;
  const selected =
    selection?.kind === 'edge'
      ? visible.find(({ edges }) => edges.some((edge) => edge.id === selection.id))
      : undefined;
  const edge = selected?.edges.find((link) => link.id === selection?.id);
  const pending = account.isPending || (local && peer.isPending);
  const unavailable = local && (peer.isError || peer.data?.available === false);
  const retrying =
    account.isError ||
    (local && peer.isError) ||
    (workspace && local && protocolAgents.supported && protocolAgents.query.isError);
  const currentSupply =
    local && account.isSuccess && (workspace || supplySources.length) ? (
      <EnterpriseSupply sources={supplySources} recipient={current.name} language={language} />
    ) : !local && neighbors.length ? (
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
  const showOverview = Boolean(currentSupply && !edge && !selectedNode);
  const nodeConnections = selectedNode
    ? visible
        .flatMap(({ edges }) => edges)
        .flatMap((link) => {
          if (link.source !== selectedNode.id && link.target !== selectedNode.id) return [];
          const other = nodes.get(link.source === selectedNode.id ? link.target : link.source)!;
          return [{ edge: link, other }];
        })
    : [];
  const nodeSources =
    selectedNode?.role === 'upstream'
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

  function closeDetails() {
    select(null);
    focusNode(undefined);
    requestAnimationFrame(() => overviewRef.current?.focus());
  }

  const overview = showOverview && (
    <aside
      ref={overviewRef}
      tabIndex={-1}
      className="connection-topology-details connection-topology-overview"
      aria-label={copy('当前节点')}
    >
      {currentSupply}
    </aside>
  );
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
        data-resource-overview={showOverview || undefined}
        {...(workspace
          ? {
              id: `${viewId}-panel`,
              role: 'tabpanel',
              'aria-labelledby': `${viewId}-${view}-tab`
            }
          : {})}
      >
        {workspace !== 'embedded' && overview}
        <div className="connection-topology-surface" data-view={view}>
          <TopologySearch
            nodes={allNodes}
            focused={focused}
            language={language}
            onChoose={(result) => {
              focusNode(result.id);
              select(result);
            }}
            onReset={() => focusNode(undefined)}
          />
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
              onSelect={select}
            />
          ) : (
            <ConnectionTopologyList
              nodes={[...nodes.values()]}
              selection={selection}
              onSelect={select}
            />
          )}
        </div>
        {workspace === 'embedded' && overview}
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
        ) : selectedNode ? (
          <ConnectionTopologyNodeDetails
            node={selectedNode}
            connections={nodeConnections}
            resources={
              selectedNode.id === current.id
                ? currentSupply
                : nodeSources.length > 0 && (
                    <EnterpriseSupply
                      key={selectedNode.id}
                      sources={nodeSources}
                      recipient={current.name}
                      language={language}
                    />
                  )
            }
            onSelect={(id) => select({ kind: 'edge', id })}
            onClose={closeDetails}
          />
        ) : (
          !showOverview &&
          !pending &&
          (visible.length > 0 || (!account.isError && !unavailable)) && (
            <p className="connection-topology-hint" role="status">
              {copy(
                visible.length
                  ? '选择节点或连线，查看协议和两端的资源授权。'
                  : '连接企业服务或其他设备后，可在这里查看相邻节点。'
              )}
            </p>
          )
        )}
      </div>
    </section>
  );
  if (!workspace) return content;
  return (
    <div className="starmap-workspace" data-embedded={workspace === 'embedded' || undefined}>
      <StarmapHeader
        embedded={workspace === 'embedded'}
        navigation={
          <ViewTabs
            id={viewId}
            panelId={`${viewId}-panel`}
            appearance="pills"
            value={view}
            onChange={setView}
            label={copy('连接视图')}
            items={[
              { key: 'graph', label: copy('链图') },
              { key: 'list', label: copy('列表') }
            ]}
          />
        }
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
