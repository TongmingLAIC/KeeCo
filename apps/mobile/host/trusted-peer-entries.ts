import { mobilePeerCommandSchema } from '@keeco/contracts/mobile-peer';
import {
  peerErrorMessage,
  PeerSessionBindingSchema,
  PeerSessionResponseSchema
} from '@keeco/contracts';
import {
  ConnectedPeerSessions,
  PeerConnectionsCore,
  PeerSessions
} from '@keeco/connections/portable';
import { verifyConnectionInstance } from '@keeco/execution-plane/portable';
import { PeerTrustError, openSqlitePeerTrustStore } from '@keeco/identity/portable';
import {
  MobileSecretsOutboundSealer,
  type TrustedAadSecretsFacility
} from './trusted-account-connection-entries.js';
import type { TrustedChatServices } from './trusted-chat-entries.js';
import { mobilePeerPlatform } from './peer-platform.js';
import { mobileDiscovery } from './mobile-discovery.js';
import { MobileRelayTransport } from './mobile-relay.js';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedFacilities } from '../src/trusted-abi.js';
import { validateTrustedSettlement } from '../src/trusted-abi.js';

export function boundedPeerSessionResponse(method: 'GET' | 'POST', result: unknown): unknown {
  if (method !== 'GET') return result;
  const response = PeerSessionResponseSchema.safeParse(result);
  if (!response.success || response.data.status >= 300) return result;
  const settlement = validateTrustedSettlement({
    kind: 'completion',
    callId: 'x'.repeat(128),
    ok: true,
    result
  });
  return settlement.ok ? result : { status: 413, body: { code: 'peer_response_too_large' } };
}

/** Same plugin core and original session services, composed inside the native trusted realm. */
export async function openTrustedPeers(deps: {
  db: MobileSqliteDriver;
  facilities: TrustedFacilities & { peer: NonNullable<TrustedFacilities['peer']> };
  secrets: TrustedAadSecretsFacility;
  chat: TrustedChatServices;
  resolve(): Promise<TrustedLocalOwnerView | null>;
  token(): string | null;
  connections?: Pick<
    import('./trusted-account-connection-entries.js').TrustedAccountConnectionServices,
    'links' | 'credentials'
  >;
  /** WSS facility; without it no relay transport is attached (LAN + discovery only). */
  sockets?: import('../src/trusted-socket.js').TrustedSocketFacility;
}) {
  const trust = await openSqlitePeerTrustStore(
    deps.db,
    new MobileSecretsOutboundSealer(deps.secrets),
    () => new Date(deps.facilities.clock.now()),
    deps.facilities.crypto
  );
  const transport = mobilePeerPlatform(deps.facilities.peer);
  // Scan-only mDNS via the same trusted facility; enables both the
  // discovery-scan command and the core's automatic endpoint rediscovery.
  const discovery = mobileDiscovery(transport);
  const peer = new PeerConnectionsCore(
    transport.platform,
    trust,
    transport.network,
    undefined,
    discovery,
    { clientOnly: true }
  );
  // Maintain already configured outbound relay routes when native TLS can use them.
  let relay: MobileRelayTransport | undefined;
  if (deps.sockets && deps.connections && transport.relayAvailable()) {
    relay = new MobileRelayTransport({
      peer: {
        trust,
        resolveInvitationCode: (token, code, connectionId) =>
          peer.resolveInvitationCode(token, code, connectionId),
        sync: (token, pairingId) => peer.sync(token, pairingId)
      },
      sockets: deps.sockets,
      links: deps.connections.links,
      credentials: deps.connections.credentials,
      resolve: async () => {
        const account = await deps.resolve();
        return account ? { ownerId: account.ownerId, scope: account.scope } : null;
      }
    });
    peer.attachTransport(relay);
  }
  const sessions = new PeerSessions(
    peer,
    undefined,
    deps.connections
      ? new ConnectedPeerSessions({
          ...deps.connections,
          verifyInstance: (connection) => verifyConnectionInstance(connection)
        })
      : undefined
  );
  peer.attachSessions(sessions);
  const unbind = deps.chat.stores.runs.bindPeerSessionAuthorization(async (evidence) => {
    const parsed = PeerSessionBindingSchema.safeParse(evidence);
    return parsed.success && peer.authorization.permitsSession(parsed.data);
  });
  try {
    await peer.restore();
  } catch (error) {
    unbind();
    transport.close();
    throw error;
  }
  const command: TrustedEntryHandler = async (payload) => {
    const parsed = mobilePeerCommandSchema.safeParse(payload);
    if (!parsed.success)
      return { ok: false, status: 400, code: 'peer_request_invalid', message: '设备请求无效' };
    const token = deps.token();
    if (!token)
      return {
        ok: false,
        status: 401,
        code: 'peer_local_auth_required',
        message: '请重新打开本机应用'
      };
    try {
      await trust.session(token);
      if (parsed.data.action === 'interfaces') return { addresses: transport.network.addresses() };
      if (parsed.data.action === 'discovery-scan') {
        try {
          return await discovery.scan(parsed.data.input);
        } catch (error) {
          // Native discovery failures surface as typed refusals, never throws.
          const code =
            error instanceof PeerTrustError
              ? error.code
              : error instanceof Error && error.message.startsWith('discovery_')
                ? error.message
                : 'discovery_network_failed';
          return {
            ok: false,
            status: 503,
            code,
            message: '附近设备发现不可用'
          };
        }
      }
      if (parsed.data.action === 'sync-resources')
        throw new PeerTrustError('peer_operation_unavailable', 409);
      const result = await peer.command(token, parsed.data.action, parsed.data.input);
      return parsed.data.action === 'sessions-request'
        ? boundedPeerSessionResponse(parsed.data.input.method, result)
        : result;
    } catch (error) {
      return {
        ok: false,
        status: error instanceof PeerTrustError ? error.statusCode : 503,
        code: error instanceof PeerTrustError ? error.code : 'peer_service_unavailable',
        message: peerErrorMessage(
          error instanceof PeerTrustError ? error.code : 'peer_service_unavailable'
        )
      };
    }
  };
  return {
    command,
    releaseAuthorization: unbind,
    async close(options?: { preserveAuthorization?: boolean }) {
      try {
        await relay?.close();
        await peer.close();
      } finally {
        if (!options?.preserveAuthorization) unbind();
        transport.close();
      }
    }
  };
}
