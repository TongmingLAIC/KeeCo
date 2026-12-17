/** Independent device relationships. No method binds or merges human accounts. */
export class PeerTrustError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode = 403
  ) {
    super(code);
  }
}

export interface PeerCertificate {
  deviceId: string;
  certificate: string;
  fingerprint: string;
}
export interface LocalPeerDevice extends PeerCertificate {
  ownerId: string;
  label: string;
}
export interface PeerListenerSettings {
  interfaceName: string;
  address: string;
  port: number;
  enabled: boolean;
}
export type PeerPairState = 'pending' | 'paired' | 'rejected' | 'revoked';
export interface PeerRelayRoute {
  connectionId: string;
  instanceId: string;
  remoteDeviceId: string;
  expiresAt: string;
  mutualAutoRenew?: true;
}
export interface PeerConnectionPolicy {
  mode: 'lan-only' | 'direct-preferred' | 'relay-only';
  generation: number;
  negotiating?: true;
  keepLan?: true;
  interfaceName?: string;
  stun?: [string, number];
}
export interface PeerPair {
  id: string;
  localDeviceId: string;
  invitationId: string;
  peerDeviceId: string;
  peerCertificate: string;
  peerFingerprint: string;
  label: string;
  endpoint: string | null;
  direction: 'incoming' | 'outgoing';
  state: PeerPairState;
  expiresAt: string;
  acknowledged: boolean;
  useOwnerSessions?: true;
  revocationPending: boolean;
  updatedAt?: string;
  relayRoutes?: PeerRelayRoute[];
  webRtcExpiresAt?: string | null;
  remoteRoute?: PeerRemoteRoute | null;
  networkOffer?: PeerNetworkOffer | null;
  connectionPolicy?: PeerConnectionPolicy | null;
}
export interface PeerNetworkOffer {
  connectionId: string;
  instanceId: string;
  deviceId: string;
  baseUrl: string;
  expiresAt: string;
  autoRenew?: true;
}
export interface PeerRemoteRoute extends Omit<PeerRelayRoute, 'mutualAutoRenew'> {
  baseUrl: string;
  autoRenew?: true;
}
/** Only the control handshake may retry an interrupted exchange. Business traffic needs a live lease. */
export function canRequestPeerRenewal(pair: PeerPair, route: PeerRelayRoute): boolean {
  const local = pair.networkOffer;
  return (
    local?.autoRenew === true &&
    local.connectionId === route.connectionId &&
    local.instanceId === route.instanceId &&
    (route.mutualAutoRenew === true ||
      (pair.state === 'paired' &&
        pair.connectionPolicy?.negotiating === true &&
        pair.remoteRoute?.remoteDeviceId === route.remoteDeviceId &&
        pair.remoteRoute.instanceId === route.instanceId &&
        pair.remoteRoute.connectionId === route.connectionId &&
        pair.remoteRoute.baseUrl === local.baseUrl))
  );
}
export interface PeerRemoteInvitation extends Omit<PeerInvitation, 'version' | 'endpoint'> {
  version: 2;
  endpoint: null;
  relay: { baseUrl: string; instanceId: string; deviceId: string; ticket: string };
}
export type PeerAnyInvitation = PeerInvitation | PeerRemoteInvitation;
export interface PeerRemoteWindow {
  invitationId: string;
  localDeviceId: string;
  connectionId: string;
  instanceId: string;
  deviceId: string;
  baseUrl: string;
  ticketHash: string;
  expiresAt: string;
  routeExpiresAt: string;
  autoRenew?: true;
  consumedPairId: string | null;
}
export interface PeerInvitation {
  version: 1;
  invitationId: string;
  secret: string;
  deviceId: string;
  certificate: string;
  endpoint: string;
  expiresAt: string;
  label: string;
}
export interface PeerPairRequest {
  version: 1;
  pairingId: string;
  invitationId: string;
  secret: string;
  label: string;
  replyPort: number | null;
  purpose: 'device-connect';
}
export interface PeerPairReceipt {
  version: 1;
  pairingId: string;
  deviceId: string;
  peerDeviceId: string;
  state: PeerPairState | 'expired';
  acknowledged: boolean;
}
export interface PeerGrant {
  id: string;
  pairingId: string;
  resourceId: string;
  action:
    | 'device.status.read'
    | 'agent-groups.read'
    | 'project.files.read'
    | 'task.execute'
    | 'resource.sync'
    | 'resource.handoff'
    | 'session.access';
  session?: {
    sessionIds: string[];
    actions: (
      'read' | 'input.submit' | 'control.stop' | 'approval.respond' | 'attachment.submit'
    )[];
  };
  handoff?: { resourceKind: 'document' | 'artifact' | 'memory' | 'session'; resourceIds: string[] };
  sync?: {
    resourceKind: 'session' | 'artifact' | 'document' | 'model-config' | 'memory';
    resourceIds: string[];
    includeContent?: boolean | undefined;
    allowImport: boolean;
    retentionSeconds: number;
  };
  execution?: {
    maxCalls: number;
    runDeadlineMs: number;
    budgetCents: number;
    capabilities?: string[] | undefined;
    respond?: boolean | undefined;
    approvalMode?: 'on_demand' | 'always_ask' | undefined;
  };
  scope?: { projectId: string; pathPrefix: string };
  purpose: string;
  expiresAt: string;
  revision: number;
  revoked: boolean;
}
