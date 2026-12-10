import type {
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
}

interface TopologyLink {
  id: string;
  source: string;
  target: string;
  status: string;
  tone: 'success' | 'warning' | 'neutral';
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
  registered: '接入智能体'
};

export const topologyNodeKinds = {
  service: '服务节点',
  device: '设备节点',
  agent: 'Agent',
  'agent-client': 'Agent Client'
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

function peerStatus(pair: PeerConnectionView): Pick<TopologyLink, 'status' | 'tone'> {
  if (pair.revocationPending) return { status: '撤销待确认', tone: 'warning' };
  if (!activePeerPair(pair)) return { status: '等待确认', tone: 'neutral' };
  switch (pair.connection?.state) {
    case 'connected':
      return { status: '最近可达', tone: 'success' };
    case 'blocked':
      return { status: '连接受阻', tone: 'warning' };
    case 'unavailable':
      return { status: '暂不可用', tone: 'warning' };
    case 'connecting':
      return { status: '连接中', tone: 'neutral' };
    default:
      return { status: '未探测', tone: 'neutral' };
  }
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

function accountStatus(
  connection: ResourceConnection,
  local: boolean
): Pick<TopologyLink, 'status' | 'tone'> {
  if (connection.state === 'revocation_pending') return { status: '撤销待确认', tone: 'warning' };
  if (connection.state !== 'connected') return { status: '连接未完成', tone: 'neutral' };
  if (connection.availability !== 'available') return { status: '暂不可用', tone: 'warning' };
  return local ? { status: '已连接', tone: 'success' } : { status: '已授权', tone: 'neutral' };
}

export function connectionTopology({
  local,
  account,
  peer,
  registrations = []
}: {
  local: boolean;
  account: AccountConnectionView | undefined;
  peer: PeerConnectionsStatus | undefined;
  registrations?: readonly ProtocolAgentSummary[];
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
    for (const pair of peer.pairs) {
      if (!pair.revocationPending && pair.state !== 'paired' && pair.state !== 'pending') continue;
      const node: TopologyNode = {
        id: `device:${pair.peerDeviceId}`,
        name: pair.label,
        role: 'peer',
        kind: 'device'
      };
      const observation = activePeerPair(pair) ? pair.connection : undefined;
      const path = observation?.path ? peerPath[observation.path] : undefined;
      add(node, {
        id: `peer:${pair.id}`,
        source: current.id,
        target: node.id,
        kind: 'peer',
        pair,
        ...peerStatus(pair),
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
  return { current, neighbors: [...neighbors.values()] };
}
