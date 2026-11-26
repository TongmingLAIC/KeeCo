import '@keeco/identity';
import { BlockList } from 'node:net';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { SqlitePeerTrustStore } from '@keeco/identity';
import type { DeviceDiscoveryPort, HostNetworkPort } from './network-facilities.js';
import { resolvePeerIceServer } from './peer-ice-policy.js';
import { PeerWebRtc } from './peer-webrtc.js';
import {
  generatePeerCertificate,
  readPeerCertificate,
  peerCertificateLifecycle,
  peerEndpoint,
  peerTlsRequest,
  openPeerTlsListener
} from './peer-tls.js';
import {
  PeerConnectionsCore,
  type PeerPlatform,
  type PeerAdvertisementPort
} from './peer-connections-core.js';
export * from './peer-connections-core.js';

export const nodePeerPlatform: PeerPlatform = {
  resolveIceServer: resolvePeerIceServer,
  generateCertificate: generatePeerCertificate,
  readCertificate: readPeerCertificate,
  certificateLifecycle: peerCertificateLifecycle,
  endpoint: peerEndpoint,
  request: peerTlsRequest,
  listen: openPeerTlsListener,
  containsAddress(cidr, address) {
    const [network, bits] = cidr.split('/');
    const subnet = new BlockList();
    subnet.addSubnet(network!, Number(bits), 'ipv4');
    return subnet.check(address, 'ipv4');
  },
  webRtc: (address) => new PeerWebRtc(address)
};
export class PeerConnectionsService extends PeerConnectionsCore {
  constructor(
    trust: SqlitePeerTrustStore,
    network: HostNetworkPort,
    publisher?: PeerAdvertisementPort,
    discovery?: DeviceDiscoveryPort
  ) {
    super(nodePeerPlatform, trust, network, publisher, discovery);
  }
}

declare module '@keeco/cordis' {
  interface Context {
    peerConnections: PeerConnectionsHost;
  }
}
export class PeerConnectionsHost extends Service {
  readonly service: PeerConnectionsService;
  constructor(ctx: Context, trust: SqlitePeerTrustStore, publisher?: PeerAdvertisementPort) {
    super(ctx, 'peerConnections');
    this.service = new PeerConnectionsService(
      trust,
      ctx.hostNetwork,
      publisher,
      ctx.deviceDiscovery?.service
    );
    ctx.effect(() => () => this.service.close());
  }
}
export function createPeerConnectionsPlugin(
  trust: SqlitePeerTrustStore,
  publisher?: PeerAdvertisementPort
): Plugin.Object {
  return {
    name: 'keeco-peer-connections',
    inject: ['hostNetwork', 'deviceDiscovery'],
    async apply(ctx) {
      const host = new PeerConnectionsHost(ctx, trust, publisher);
      await host.service.restore();
    }
  };
}
