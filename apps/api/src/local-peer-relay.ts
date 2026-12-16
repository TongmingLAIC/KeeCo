import {
  PeerRelayTransport,
  resolvePeerStun,
  type PeerRelayTransportDeps
} from '@keeco/connections';
import { verifyConnectionInstance } from '@keeco/execution-plane/portable';
import { Service, type Context, type Plugin } from '@keeco/cordis';

type ConnectivityDependencies = Pick<
  PeerRelayTransportDeps,
  'peer' | 'links' | 'credentials' | 'database'
>;

export class LocalPeerRelay extends PeerRelayTransport {
  constructor(deps: ConnectivityDependencies) {
    super({ ...deps, verifyInstance: verifyConnectionInstance, resolveStun: resolvePeerStun });
  }
}

declare module '@keeco/cordis' {
  interface Context {
    peerConnectivity: PeerConnectivityHost;
  }
}
class PeerConnectivityHost extends Service {
  readonly transport: LocalPeerRelay;
  constructor(ctx: Context, dependencies: Omit<ConnectivityDependencies, 'peer'>) {
    super(ctx, 'peerConnectivity');
    this.transport = new LocalPeerRelay({ ...dependencies, peer: ctx.peerConnections.service });
    const detach = ctx.peerConnections.service.attachTransport(this.transport);
    ctx.effect(() => () => {
      detach();
      return this.transport.close();
    });
  }
}
export function createPeerConnectivityPlugin(
  dependencies: Omit<ConnectivityDependencies, 'peer'>
): Plugin.Object {
  return {
    name: 'keeco-peer-connectivity',
    inject: ['peerConnections'],
    async apply(ctx) {
      await new PeerConnectivityHost(ctx, dependencies).transport.refresh();
    }
  };
}
