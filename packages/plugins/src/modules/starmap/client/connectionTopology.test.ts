import { describe, expect, it } from 'vitest';
import type { PeerConnectionsStatus, PeerConnectionView, PeerGrantView } from '@keeco/contracts';
import type { AccountConnectionView } from '@keeco/shared/hooks/useAccountConnection';
import { connectionTopology } from './connectionTopology';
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
