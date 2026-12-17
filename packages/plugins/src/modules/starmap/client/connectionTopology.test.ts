import { describe, expect, it } from 'vitest';
import type { PeerConnectionsStatus, PeerConnectionView, PeerGrantView } from '@keeco/contracts';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';
import { addTopologyAgentGroups, connectionTopology, ungroupedAgents } from './connectionTopology';
import { peerGrantPresentation } from './PeerSharing';

const pair: PeerConnectionView = {
  id: 'pair',
  peerDeviceId: 'remote',
  label: 'Mobile KeeCo',
  fingerprint: 'pinned',
  endpoint: null,
  direction: 'incoming',
  state: 'paired',
  acknowledged: true,
  revocationPending: false,
  grants: []
};
const peer: PeerConnectionsStatus = {
  available: true,
  listener: 'off',
  error: null,
  endpoint: null,
  settings: null,
  device: { deviceId: 'local', label: 'Local KeeCo', fingerprint: 'local-pin' },
  pairs: [pair]
};
const link: AccountConnectionView['connections'][number] = {
  id: 'link',
  deviceId: 'authorization',
  instanceId: 'service',
  accountId: 'account',
  baseUrl: 'https://service.example',
  state: 'connected',
  availability: 'available'
};

describe('KeeCo connection topology', () => {
  it('only includes visible candidates outside the enterprise groups as standalone agents', () => {
    const first = { id: 'a', name: '助手' },
      second = { id: 'b', name: '助手' };
    const entries = ungroupedAgents('service', {
      groups: [{ id: 'g', name: '团队', version: 1, members: [first] }],
      candidates: [first, second],
      canManage: false
    });
    expect(entries).toMatchObject([
      {
        node: { id: 'enterprise-agent:b', role: 'candidate' },
        edges: [{ source: 'service', kind: 'candidate', status: '未分组' }]
      }
    ]);
  });
  it('keeps group membership scoped to each entity and group across shared agent IDs', () => {
    const base = connectionTopology({ local: true, account: undefined, peer });
    const group = { id: 'team', name: 'Research', members: [{ id: 'analyst', name: 'Analyst' }] };
    const review = { ...group, id: 'review', name: 'Review' };
    const view = addTopologyAgentGroups(
      base,
      new Map([
        [base.current.id, [group, review]],
        ['device:remote', [group]],
        ['device:absent', [group]]
      ])
    );
    expect(base.current.childCount).toBeUndefined();
    expect(view.current).toMatchObject({ expandable: true, childCount: 2 });
    expect(view.neighbors.find(({ node }) => node.id === 'device:remote')?.node).toMatchObject({
      expandable: true,
      childCount: 1
    });
    const groups = view.neighbors.filter(({ node }) => node.kind === 'agent-group');
    expect(groups.map(({ node }) => [node.parentId, node.groupId])).toEqual([
      [base.current.id, group.id],
      [base.current.id, review.id],
      ['device:remote', group.id]
    ]);
    const members = view.neighbors.filter(({ node }) => node.kind === 'agent-member');
    expect(members).toHaveLength(3);
    expect(new Set(members.map(({ node }) => node.id)).size).toBe(3);
    for (const { node, edges } of groups) {
      expect(node.childCount).toBe(1);
      expect(edges).toMatchObject([{ source: node.parentId, target: node.id, kind: 'group' }]);
      expect(members.find(({ node: member }) => member.parentId === node.id)).toMatchObject({
        node: { name: 'Analyst' },
        edges: [{ source: node.id, kind: 'member' }]
      });
    }
    expect(
      addTopologyAgentGroups(base, new Map([[base.current.id, undefined]])).current
    ).toMatchObject({ expandable: true });
    expect(addTopologyAgentGroups(base, new Map([[base.current.id, []]])).current.childCount).toBe(
      0
    );
  });

  it('keeps a known group with no visible members expandable on its entity', () => {
    const group = { id: 'empty', name: '空组', version: 1, members: [] };
    const { neighbors } = connectionTopology({
      local: true,
      account: undefined,
      peer,
      groupDirectories: new Map([['device:local', [group]]])
    });
    const empty = neighbors.find(({ node }) => node.kind === 'agent-group');
    expect(empty?.node).toMatchObject({
      parentId: 'device:local',
      groupId: group.id,
      expandable: true,
      childCount: 0
    });
    expect(empty?.edges).toMatchObject([{ kind: 'group', source: 'device:local' }]);
    expect(neighbors.some(({ node }) => node.kind === 'agent-member')).toBe(false);
  });

  it('projects registrations through the local Agent Client without treating registration as reachability', () => {
    const registrations = [{ id: 'acp', name: 'Local Agent', protocol: 'ACP' }] as const;
    const view = connectionTopology({ local: true, account: undefined, peer, registrations });
    expect(view.neighbors.slice(-2)).toMatchObject([
      {
        node: { kind: 'agent-client', id: 'agent-client:device:local' },
        edges: [{ kind: 'agent-client', source: 'device:local', tone: 'neutral' }]
      },
      {
        node: { kind: 'agent', parentId: 'agent-client:device:local' },
        edges: [
          {
            kind: 'agent',
            source: 'agent-client:device:local',
            tone: 'neutral',
            status: '已登记',
            protocol: 'ACP · stdio'
          }
        ]
      }
    ]);
    expect(
      connectionTopology({ local: false, account: undefined, peer, registrations }).neighbors
    ).toEqual([]);
  });

  it('uses the instance as upstream and treats an unprobed pairing as peer-to-peer', () => {
    const view = connectionTopology({
      local: true,
      account: { mode: 'local', connections: [link] },
      peer
    });
    expect(view.current.id).toBe('device:local');
    expect(view.neighbors).toMatchObject([
      {
        node: { id: 'service:service', role: 'upstream' },
        edges: [
          {
            id: 'enterprise:link',
            source: 'service:service',
            target: 'device:local',
            protocol: 'HTTPS · JSON'
          }
        ]
      },
      {
        node: { id: 'device:remote', role: 'peer' },
        edges: [
          {
            id: 'peer:pair',
            source: 'device:local',
            target: 'device:remote',
            status: '未探测',
            medium: '路径待探测'
          }
        ]
      }
    ]);
  });

  it('keeps parallel pair records separate and suppresses old transport after revocation', () => {
    const observation = {
      state: 'connected',
      path: 'webrtc-direct',
      error: null,
      observedAt: '2026-12-04T00:00:00Z'
    } as const;
    const view = connectionTopology({
      local: true,
      account: undefined,
      peer: {
        ...peer,
        pairs: [
          { ...pair, id: 'other', connection: observation },
          { ...pair, state: 'revoked', revocationPending: true, connection: observation },
          { ...pair, id: 'historical', state: 'revoked', connection: observation }
        ]
      }
    });
    expect(view.neighbors).toHaveLength(1);
    expect(view.neighbors[0]?.edges).toMatchObject([
      { id: 'peer:other', medium: '跨网直连', observedAt: observation.observedAt },
      { id: 'peer:pair', status: '撤销待确认', medium: '路径待探测' }
    ]);
    expect(view.neighbors[0]?.edges[1]).not.toHaveProperty('observedAt');
  });

  it('separates pairing, network permission and measured reachability', () => {
    const observedAt = '2026-12-04T00:00:00Z';
    const connection = { state: 'connected', path: 'wss-relay', observedAt, error: null } as const;
    function link(changes: Partial<PeerConnectionView>, checking = false) {
      return connectionTopology({
        local: true,
        account: undefined,
        checking: checking ? pair.id : undefined,
        peer: { ...peer, observedAt, pairs: [{ ...pair, connection, ...changes }] }
      }).neighbors[0]!.edges[0]!;
    }
    const pending = { state: 'pending', acknowledged: false } as const;
    expect(link(pending).phase).toBe('pending');
    expect(link({ ...pending, direction: 'outgoing' }).phase).toBe('waiting');
    expect(link({ ...pending, direction: 'outgoing', awaitingReceipt: true }).phase).toBe(
      'receipt'
    );
    expect(link({ networkNegotiating: true }).phase).toBe('negotiating');
    expect(link({ networkStopped: true })).toMatchObject({
      phase: 'stopped',
      medium: '路径待探测'
    });
    expect(link({ networkExpiresAt: observedAt }).phase).toBe('expired');
    expect(link({ networkMutualAutoRenew: true, networkExpiresAt: observedAt }).phase).toBe(
      'connected'
    );
    expect(
      link({ networkStopped: true, connection: { ...connection, path: 'lan' } })
    ).toMatchObject({
      phase: 'connected',
      medium: '局域网'
    });
    expect(link({ connection: { ...connection, state: 'unavailable' } }, true).phase).toBe(
      'retrying'
    );
    expect(link({ revocationPending: true }, true)).not.toHaveProperty('observedAt');
  });

  it('uses the same service identity from Web and keeps authorized devices in their own ID space', () => {
    const view = connectionTopology({
      local: false,
      account: {
        mode: 'cloud',
        instanceId: 'service',
        connections: [link, { ...link, id: 'revoked', state: 'revoked' }]
      },
      peer: undefined
    });
    expect(view.current.id).toBe('service:service');
    expect(view.neighbors).toMatchObject([
      {
        node: { id: 'authorized-device:authorization', role: 'downstream' },
        edges: [
          { source: 'service:service', target: 'authorized-device:authorization', status: '已授权' }
        ]
      }
    ]);
  });
});

it('projects the exact sharing scope and gives revocation priority over expiry', () => {
  const date = '2026-12-04T02:00:00Z';
  const grant: PeerGrantView = {
    id: 'grant',
    pairingId: 'pair',
    resourceId: 'resource',
    revision: 1,
    revoked: false,
    purpose: '分享给对等设备',
    expiresAt: date,
    action: 'resource.sync',
    sync: {
      resourceKind: 'memory',
      resourceIds: ['resource'],
      includeContent: true,
      allowImport: false,
      retentionSeconds: 60
    }
  };
  expect(peerGrantPresentation(grant, Date.parse(date) - 1)).toMatchObject({
    group: '记忆共享',
    state: '已授权'
  });
  expect(peerGrantPresentation(grant, Date.parse(date))).toMatchObject({
    group: '记忆共享',
    state: '已过期'
  });
  expect(peerGrantPresentation({ ...grant, revoked: true }, Date.parse(date))).toMatchObject({
    group: '记忆共享',
    state: '已撤销'
  });
});
