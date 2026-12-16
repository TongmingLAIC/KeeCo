import type {
  StarmapAgentDirectory,
  PeerConnectionsStatus,
  PeerConnectionView,
  ProtocolAgentSummary
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';
import type { ResourceConnection } from '@keeco/shared/api/accountResourceCatalog';

export interface TopologyNode {
  id: string;
  name: string;
  role: keyof typeof topologyRoles;
  kind: keyof typeof topologyNodeKinds;
  host?: string;
  parentId?: string;
  groupId?: string;
  expandable?: boolean;
  childCount?: number;
}

export interface TopologyAgentMember {
  id: string;
  name: string;
}

export interface TopologyAgentGroup {
  id: string;
  name: string;
  members: readonly TopologyAgentMember[];
}

const linkStates = {
  pending: { status: '等待本机确认', tone: 'warning' },
  waiting: { status: '等待对方确认', tone: 'neutral' },
  receipt: { status: '等待配对结果', tone: 'progress' },
  revoking: { status: '撤销待确认', tone: 'warning' },
  negotiating: { status: '等待对端', tone: 'warning' },
  stopped: { status: '跨网已停止', tone: 'neutral' },
  expired: { status: '跨网许可已过期', tone: 'warning' },
  connecting: { status: '连接中', tone: 'progress' },
  probing: { status: '检测中', tone: 'progress' },
  retrying: { status: '正在重连', tone: 'progress' },
  connected: { status: '最近可达', tone: 'success' },
  unprobed: { status: '未探测', tone: 'neutral' },
  blocked: { status: '连接受阻', tone: 'danger' },
  unavailable: { status: '连接失败', tone: 'danger' },
  authorizing: { status: '连接未完成', tone: 'neutral' },
  authorized: { status: '已授权', tone: 'neutral' },
  service: { status: '已连接', tone: 'success' },
  paused: { status: '已停止', tone: 'neutral' },
  offline: { status: '暂不可用', tone: 'warning' }
} as const;

export type TopologyPhase = keyof typeof linkStates;
export type TopologyTone = (typeof linkStates)[TopologyPhase]['tone'];

function linkState(phase: TopologyPhase) {
  return { phase, ...linkStates[phase] };
}

interface TopologyLink {
  id: string;
  source: string;
  target: string;
  status: string;
  tone: TopologyTone;
  phase?: TopologyPhase;
  medium: string;
  protocol: string;
  observedAt?: string;
}

export type TopologyEdge = TopologyLink &
  (
    | { kind: 'enterprise'; connection: ResourceConnection; fromLocal: boolean }
    | { kind: 'peer'; pair: PeerConnectionView }
    | { kind: 'agent-client' }
    | { kind: 'agent'; registration: ProtocolAgentSummary }
    | { kind: 'group' | 'member' | 'candidate' }
  );

export type TopologySelection = { kind: 'node' | 'edge'; id: string };

export interface ConnectionTopology {
  current: TopologyNode;
  neighbors: { node: TopologyNode; edges: TopologyEdge[] }[];
}

export const topologyRoles = {
  current: '当前节点',
  upstream: '上游服务',
  peer: '对等设备',
  downstream: '下游设备',
  hosted: '本机组件',
  registered: '接入智能体',
  group: '实体所属群',
  member: '群成员',
  candidate: '未分组智能体'
};

export const topologyNodeKinds = {
  service: '服务节点',
  device: '设备节点',
  agent: 'Agent',
  'agent-client': 'Agent Client',
  'agent-group': '智能体群',
  'agent-member': '智能体'
};

export function topologyRelationship(edge: TopologyEdge) {
  switch (edge.kind) {
    case 'enterprise':
      return edge.fromLocal ? '企业授权' : '设备授权';
    case 'peer':
      return '设备配对';
    case 'agent-client':
      return '本机承载';
    case 'agent':
      return edge.registration.protocol === 'ACP' ? 'ACP 接入' : 'A2A 接入';
    case 'candidate':
      return '企业智能体';
    case 'group':
      return '包含智能体群';
    case 'member':
      return '包含成员';
  }
}

const peerPath = {
  lan: { medium: '局域网', protocol: 'HTTPS · mTLS 1.3 · JSON' },
  'webrtc-direct': { medium: '跨网直连', protocol: 'WebRTC DataChannel · mTLS 1.3 · JSON' },
  'wss-relay': { medium: '云中继', protocol: 'WSS · mTLS 1.3 · JSON' }
};

export function activePeerPair(pair: PeerConnectionView) {
  return pair.state === 'paired' && pair.acknowledged && !pair.revocationPending;
}

export function peerNetworkPhase(pair: PeerConnectionView, now: number) {
  if (pair.networkStopped) return 'stopped';
  if (
    !pair.networkMutualAutoRenew &&
    pair.networkExpiresAt &&
    Date.parse(pair.networkExpiresAt) <= now
  )
    return 'expired';
  if (pair.networkNegotiating) return 'negotiating';
}

function peerStatus(pair: PeerConnectionView, now: number, checking: boolean) {
  if (pair.revocationPending) return linkState('revoking');
  if (pair.awaitingReceipt) return linkState('receipt');
  if (!activePeerPair(pair))
    return linkState(
      pair.direction === 'incoming' && pair.state === 'pending' ? 'pending' : 'waiting'
    );
  const observation = pair.connection;
  if (checking) return linkState(observation?.state === 'unavailable' ? 'retrying' : 'probing');
  const network = peerNetworkPhase(pair, now);
  if (network && observation?.path !== 'lan') return linkState(network);
  return linkState(observation?.state ?? 'unprobed');
}

function serviceAddress(baseUrl: string) {
  try {
    const url = new URL(baseUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return {
        host: url.host,
        medium:
          url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
            ? '本机回环'
            : '服务网络',
        protocol: url.protocol === 'https:' ? 'HTTPS · JSON' : 'HTTP · JSON'
      };
    }
  } catch {
    // Older imported rows may lack a valid address.
  }
  return { host: '', medium: '未知', protocol: copy('未知') };
}

function accountStatus(connection: ResourceConnection, local: boolean) {
  if (connection.state === 'revocation_pending') return linkState('revoking');
  if (connection.state !== 'connected') return linkState('authorizing');
  if (connection.availability === 'stopped') return linkState('paused');
  if (connection.availability !== 'available') return linkState('offline');
  return linkState(local ? 'service' : 'authorized');
}

export function connectionTopology({
  local,
  account,
  peer,
  checking,
  registrations = [],
  groupDirectories
}: {
  local: boolean;
  account: AccountConnectionView | undefined;
  peer: PeerConnectionsStatus | undefined;
  checking?: string | undefined;
  registrations?: readonly ProtocolAgentSummary[];
  groupDirectories?: ReadonlyMap<string, readonly TopologyAgentGroup[] | undefined>;
}): ConnectionTopology {
  const current: TopologyNode = local
    ? {
        id: peer?.device ? `device:${peer.device.deviceId}` : 'current-device',
        name:
          peer?.device?.label ??
          (peer?.defaultDeviceLabel ? copy(peer.defaultDeviceLabel) : copy('当前设备')),
        role: 'current',
        kind: 'device'
      }
    : {
        id: account?.instanceId ? `service:${account.instanceId}` : 'current-service',
        name: copy('当前 KeeCo 服务'),
        role: 'current',
        kind: 'service'
      };
  const neighbors = new Map<string, ConnectionTopology['neighbors'][number]>();
  const add = (node: TopologyNode, edge: TopologyEdge) => {
    const neighbor = neighbors.get(node.id);
    if (neighbor) neighbor.edges.push(edge);
    else neighbors.set(node.id, { node, edges: [edge] });
  };

  for (const connection of account?.connections ?? []) {
    if (connection.state === 'revoked') continue;
    const { host, medium, protocol } = serviceAddress(connection.baseUrl);
    const node: TopologyNode = local
      ? {
          id: connection.instanceId
            ? `service:${connection.instanceId}`
            : `service-link:${connection.id}`,
          name:
            connection.enterprises?.map(({ name }) => name).join(' · ') ||
            host ||
            copy('KeeCo 服务'),
          role: 'upstream',
          kind: 'service',
          ...(host ? { host } : {})
        }
      : {
          id: `authorized-device:${connection.deviceId ?? connection.id}`,
          name: connection.name || copy('KeeCo 本地设备'),
          role: 'downstream',
          kind: 'device'
        };
    add(node, {
      id: `enterprise:${connection.id}`,
      source: local ? node.id : current.id,
      target: local ? current.id : node.id,
      kind: 'enterprise',
      connection,
      fromLocal: local,
      ...accountStatus(connection, local),
      medium,
      protocol
    });
  }

  if (local && peer?.available) {
    const now = Date.parse(peer.observedAt ?? '') || Date.now();
    for (const pair of peer.pairs) {
      if (!pair.revocationPending && pair.state !== 'paired' && pair.state !== 'pending') continue;
      const node: TopologyNode = {
        id: `device:${pair.peerDeviceId}`,
        name: pair.label,
        role: 'peer',
        kind: 'device'
      };
      const state = peerStatus(pair, now, checking === pair.id);
      const observation = state.phase === pair.connection?.state ? pair.connection : undefined;
      const path = observation?.path ? peerPath[observation.path] : undefined;
      add(node, {
        id: `peer:${pair.id}`,
        source: current.id,
        target: node.id,
        kind: 'peer',
        pair,
        ...state,
        medium: path?.medium ?? '路径待探测',
        protocol: path?.protocol ?? 'mTLS 1.3 · JSON',
        ...(observation ? { observedAt: observation.observedAt } : {})
      });
    }
  }
  if (local && registrations.length) {
    const clientId = `agent-client:${current.id}`;
    add(
      {
        id: clientId,
        name: copy('本机协议客户端'),
        kind: 'agent-client',
        role: 'hosted'
      },
      {
        id: `hosted:${clientId}`,
        source: current.id,
        target: clientId,
        kind: 'agent-client',
        status: '已配置',
        tone: 'neutral',
        medium: '本机',
        protocol: ''
      }
    );
    for (const registration of registrations) {
      const id = `agent:${registration.id}`;
      const acp = registration.protocol === 'ACP';
      add(
        {
          id,
          name: registration.name,
          kind: 'agent',
          role: 'registered',
          parentId: clientId
        },
        {
          id: `registered:${registration.id}`,
          source: clientId,
          target: id,
          kind: 'agent',
          registration,
          status: '已登记',
          tone: 'neutral',
          medium: acp ? '本地进程' : '服务网络',
          protocol: acp ? 'ACP · stdio' : 'A2A · JSON-RPC'
        }
      );
    }
  }
  const topology = { current, neighbors: [...neighbors.values()] };
  return groupDirectories ? addTopologyAgentGroups(topology, groupDirectories) : topology;
}

export function topologyGroupNodeId(entityId: string, groupId: string) {
  return `agent-group:${encodeURIComponent(JSON.stringify([entityId, groupId]))}`;
}

export function addTopologyAgentGroups(
  topology: ConnectionTopology,
  groupDirectories: ReadonlyMap<string, readonly TopologyAgentGroup[] | undefined>
): ConnectionTopology {
  const contained: ConnectionTopology['neighbors'] = [];
  function addContained(node: TopologyNode & { parentId: string }, kind: 'group' | 'member') {
    contained.push({
      node,
      edges: [
        {
          id: `contains:${node.id}`,
          source: node.parentId,
          target: node.id,
          kind,
          status: '已登记',
          tone: 'neutral',
          medium: '',
          protocol: ''
        }
      ]
    });
  }
  function includeDirectory(entity: TopologyNode): TopologyNode {
    const entityId = entity.id;
    if (
      (entity.kind !== 'device' && entity.kind !== 'service') ||
      !groupDirectories.has(entityId)
    ) {
      return entity;
    }
    const groups = groupDirectories.get(entityId);
    for (const group of groups ?? []) {
      const groupNodeId = topologyGroupNodeId(entityId, group.id);
      addContained(
        {
          id: groupNodeId,
          parentId: entityId,
          groupId: group.id,
          name: group.name,
          kind: 'agent-group',
          role: 'group',
          expandable: true,
          childCount: group.members.length
        },
        'group'
      );
      for (const member of group.members) {
        addContained(
          {
            id: `agent-member:${encodeURIComponent(JSON.stringify([entityId, group.id, member.id]))}`,
            parentId: groupNodeId,
            groupId: group.id,
            name: member.name,
            kind: 'agent-member',
            role: 'member'
          },
          'member'
        );
      }
    }
    return { ...entity, expandable: true, ...(groups ? { childCount: groups.length } : {}) };
  }
  const current = includeDirectory(topology.current);
  const neighbors = topology.neighbors.map(({ node, edges }) => ({
    node: includeDirectory(node),
    edges
  }));
  return { current, neighbors: [...neighbors, ...contained] };
}

export function ungroupedAgents(
  entityId: string,
  directory: StarmapAgentDirectory
): ConnectionTopology['neighbors'] {
  const grouped = new Set(
    directory.groups.flatMap((group) => group.members.map((member) => member.id))
  );
  return directory.candidates
    .filter((member) => !grouped.has(member.id))
    .map((member) => {
      const id = 'enterprise-agent:' + encodeURIComponent(member.id);
      return {
        node: { id, name: member.name, kind: 'agent-member', role: 'candidate' },
        edges: [
          {
            id: 'candidate:' + id,
            source: entityId,
            target: id,
            kind: 'candidate',
            status: '未分组',
            tone: 'neutral',
            medium: '',
            protocol: ''
          }
        ]
      };
    });
}
