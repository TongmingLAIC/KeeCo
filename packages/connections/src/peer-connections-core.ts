import { agentGroupPage, groupPageRequest, readPeerAgentGroups } from './peer-agent-groups.js';
import { selectPeerNetwork } from './peer-network-selection.js';
import type { DeviceDiscoveryPort, HostNetworkPort } from './network-facilities.js';
import type { PeerIcePolicy } from './peer-ice-policy.js';
import type { PeerWebRtc } from './peer-webrtc.js';
import { encodeBase64Text, decodeBase64Text } from '@keeco/contracts/base64';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import type { Duplex } from 'node:stream';
import { isEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  readPeerConnectionReference,
  peerConnectionReference,
  type PeerConnectionReference,
  PEER_SESSION_DIRECTORY_MAX_BYTES,
  PeerHelloSchema,
  PeerGrantQuerySchema,
  PeerHelloRequestSchema,
  PeerInvitationSchema,
  PeerAnyInvitationSchema,
  PeerPairRequestSchema,
  PeerPairRefSchema,
  PeerPairReceiptSchema,
  PeerCredentialRequestSchema,
  PeerResourceRequestSchema,
  PeerConfigureSchema,
  PeerCertificateRenewSchema,
  PeerPrepareSchema,
  PeerJoinSchema,
  PeerNearbyVerifySchema,
  PeerLocalRefSchema,
  PeerDecisionSchema,
  PeerGrantSchema,
  PeerGrantRevokeSchema,
  PeerGrantViewSchema,
  PeerCredentialSchema,
  PeerStatusResourceSchema,
  type HostNetworkAddress,
  type PeerConnectionsStatus,
  type PeerResourceGrantsView,
  type StarmapAgentGroup,
  type PeerNearbyIdentification
} from '@keeco/contracts';
import {
  PeerTrustError,
  PeerAuthorizationStore,
  type PeerTrustStore,
  type LocalPeerDevice,
  type PeerListenerSettings,
  type PeerCertificate,
  type PeerPair,
  type PeerGrant,
  type PeerRemoteWindow,
  type PeerRemoteRoute
} from '@keeco/identity/portable';
import type { PeerTlsListener } from './peer-tls.js';

/** Native hosts implement transport/OS facilities. Trust and authorization remain in this owner. */
export interface PeerPlatform {
  defaultDeviceLabel?: string;
  sessionResponseBytes?: number;
  resolveIceServer?: typeof import('./peer-ice-policy.js').resolvePeerIceServer;
  generateCertificate: typeof import('./peer-tls.js').generatePeerCertificate;
  readCertificate: typeof import('./peer-tls.js').readPeerCertificate;
  certificateLifecycle?: typeof import('./peer-tls.js').peerCertificateLifecycle;
  endpoint: typeof import('./peer-tls.js').peerEndpoint;
  request: typeof import('./peer-tls.js').peerTlsRequest;
  listen: typeof import('./peer-tls.js').openPeerTlsListener;
  containsAddress(cidr: string, address: string): boolean;
  webRtc?(address: () => string | null): Pick<PeerWebRtc, 'connect' | 'answer' | 'close'>;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new PeerTrustError('peer_request_invalid', 400);
  return result.data;
}

export interface PeerAdvertisementPort {
  start(
    address: string,
    port: number,
    unavailable?: () => void
  ): Promise<{ close(): Promise<void> }>;
}

export interface PeerFilePort {
  validateScope(token: string, scope: { projectId: string; pathPrefix: string }): Promise<void>;
  local(token: string, action: string, input: unknown): Promise<unknown>;
  remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface PeerSyncPort {
  resources(token: string, resourceKind: string, cursor?: string | null): Promise<unknown>;
  validateScope(token: string, scope: NonNullable<PeerGrant['sync']>): Promise<void>;
  remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown>;
}

export interface PeerSessionPort extends PeerTaskPort {
  readonly attachmentsAvailable?: boolean;
  readonly ownerAccessAvailable?: boolean;
  readOwnerAccess?(pair: PeerPair, signal: AbortSignal): Promise<boolean>;
  validateScope(token: string, scope: NonNullable<PeerGrant['session']>): Promise<void>;
  local(token: string, action: string, input: unknown): Promise<unknown>;
}

export interface PeerHandoffPort extends PeerTaskPort {
  validateScope(token: string, scope: NonNullable<PeerGrant['handoff']>): Promise<void>;
}

export interface PeerTaskPort {
  readonly continuationAvailable?: boolean;
  remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown>;
}

export interface PeerAlternateTransport {
  resolveInvitation?(
    token: string,
    reference: PeerConnectionReference,
    connectionId?: string
  ): Promise<unknown>;
  connect(pair: PeerPair, controlOnly?: boolean): Promise<Duplex>;
  connectPending?(pair: PeerPair, receiptOnly?: boolean): Promise<Duplex>;
  restoreRoute?(
    pair: PeerPair,
    window: PeerRemoteWindow,
    source: string,
    secret: string,
    offer: unknown
  ): Promise<unknown>;
  command?(token: string, action: string, input: unknown): Promise<unknown>;
  exchange?(pair: PeerPair, input: unknown): Promise<unknown>;
  negotiate?(pair: PeerPair): Promise<unknown>;
  renew?(pair: PeerPair, input: unknown): Promise<unknown>;
  renewIfNeeded?(pair: PeerPair): Promise<PeerPair>;
  /** TURN entries advertised live by an enabled relay client (v4 protocol).
   * Credentials are never persisted; consumers resolve them per policy. */
  iceServers?(): import('./peer-relay.js').PeerRelayIceServer[];
  refresh(): Promise<void>;
  close(): Promise<void>;
}
function networkStatus(pair: PeerPair, nowMs: number) {
  const offer = pair.networkOffer;
  const route = pair.relayRoutes?.find(
    (item) => item.instanceId === offer?.instanceId && item.connectionId === offer.connectionId
  );
  const networkAutoRenew = pair.state === 'paired' && offer?.autoRenew === true;
  return {
    networkExpiresAt:
      offer && route && Date.parse(route.expiresAt) < Date.parse(offer.expiresAt)
        ? route.expiresAt
        : (offer?.expiresAt ?? null),
    networkServiceId: offer?.connectionId ?? null,
    networkStopped: pair.state === 'paired' && !offer && pair.connectionPolicy?.mode === 'lan-only',
    networkNegotiating:
      pair.state === 'paired' &&
      Boolean(
        offer &&
        Date.parse(offer.expiresAt) > nowMs &&
        (pair.connectionPolicy?.negotiating || !route)
      ),
    networkAutoRenew,
    networkMutualAutoRenew: networkAutoRenew && route?.mutualAutoRenew === true
  };
}
function isControlExchange(path: string) {
  return (
    path === '/v1/pair/receipt' || path === '/v1/pair/revoke' || path === '/v1/transports/network'
  );
}
function awaitingReceipt(pair: PeerPair, nowMs: number) {
  return (
    pair.state === 'pending' &&
    pair.direction === 'outgoing' &&
    !!pair.remoteRoute &&
    Date.parse(pair.expiresAt) <= nowMs &&
    Date.parse(pair.remoteRoute.expiresAt) > nowMs
  );
}

export class PeerConnectionsCore {
  private readonly webRtc: Pick<PeerWebRtc, 'connect' | 'answer' | 'close'> | undefined;

  authorityNodeId(): string | null {
    return this.configured?.device.deviceId ?? this.remoteDeviceId;
  }
  private remoteDeviceId: string | null = null;
  async ensureIdentity(token: string, label?: string) {
    const existing = await this.trust.local(token);
    const device = await this.trust.ensureLocal(
      token,
      label ?? existing?.label ?? this.platform.defaultDeviceLabel ?? '我的电脑',
      this.platform.generateCertificate
    );
    this.remoteDeviceId = device.deviceId;
    return device;
  }
  private alternate: PeerAlternateTransport | undefined;
  private readonly relayListeners = new Map<string, PeerTlsListener>();
  private readonly relayOpening = new Map<string, Promise<PeerTlsListener>>();
  resetConnectionObservation(pairingId: string) {
    this.connectionFacts.delete(pairingId);
  }
  attachTransport(transport: PeerAlternateTransport) {
    if (this.alternate) throw new Error('peer_transport_already_attached');
    this.alternate = transport;
    return () => {
      if (this.alternate === transport) this.alternate = undefined;
    };
  }
  private readonly rtcStreams = new Set<Duplex>();
  private readonly bootstrapStreams = new Set<Duplex>();
  async resolveInvitationCode(token: string, code: string, connectionId?: string) {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    await this.trust.session(token);
    let reference: PeerConnectionReference | null;
    try {
      reference = readPeerConnectionReference(code);
    } catch {
      throw new PeerTrustError('peer_invitation_invalid', 400);
    }
    let value: unknown;
    if (reference?.relay) {
      if (!this.alternate?.resolveInvitation)
        throw new PeerTrustError('peer_remote_service_required', 409);
      value = await this.alternate.resolveInvitation(token, reference, connectionId);
    } else if (reference) {
      const address = this.outboundNetwork(this.platform.endpoint(reference.endpoint).hostname);
      if (!address) throw new PeerTrustError('peer_same_network_required', 503);
      const local = await this.ensureIdentity(token);
      const keys = await this.trust.key(local.deviceId);
      value = await this.platform.request({
        endpoint: reference.endpoint,
        localAddress: address.address,
        certificate: local.certificate,
        privateKey: keys.privateKey,
        peerFingerprint: reference.fingerprint,
        path: '/v1/pair/invitation',
        body: { secret: reference.secret }
      });
    } else {
      try {
        value = JSON.parse(decodeUtf8Bytes(decodeBase64Text(code)));
      } catch {
        throw new PeerTrustError('peer_invitation_invalid', 400);
      }
    }
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    await this.trust.session(token);
    const invitation = parse(PeerAnyInvitationSchema, value);
    const peer = this.platform.readCertificate(invitation.certificate);
    if (
      peer.deviceId !== invitation.deviceId ||
      (reference &&
        (peer.fingerprint !== reference.fingerprint ||
          invitation.secret !== reference.secret ||
          (reference.relay
            ? invitation.version !== 2 ||
              invitation.invitationId !== reference.relay.invitationId ||
              invitation.relay.deviceId !== reference.relay.deviceId ||
              invitation.relay.ticket !== reference.relay.ticket ||
              invitation.relay.baseUrl !== reference.endpoint
            : invitation.version !== 1 || invitation.endpoint !== reference.endpoint)))
    )
      throw new PeerTrustError('peer_certificate_mismatch');
    if (!(await this.deadlineIsLive(invitation.expiresAt)))
      throw new PeerTrustError('peer_invitation_expired', 410);
    return invitation;
  }
  async acceptBootstrap(
    socket: Duplex,
    window: PeerRemoteWindow,
    remoteDeviceId: string,
    valid: () => Promise<boolean>
  ): Promise<void> {
    if (
      this.options.clientOnly ||
      this.closed ||
      !(await valid()) ||
      this.bootstrapStreams.size >= 8
    ) {
      socket.destroy();
      return;
    }
    this.bootstrapStreams.add(socket);
    const route: PeerRemoteRoute = {
      connectionId: window.connectionId,
      instanceId: window.instanceId,
      baseUrl: window.baseUrl,
      remoteDeviceId,
      ...(window.autoRenew ? { autoRenew: true } : {}),
      expiresAt: window.routeExpiresAt
    };
    let listener: PeerTlsListener | undefined;
    const timer = setInterval(() => {
      void valid()
        .then((ok) => {
          if (!ok) socket.destroy();
        })
        .catch(() => socket.destroy());
    }, 1000);
    timer.unref?.();
    const cleanup = () => {
      clearInterval(timer);
      this.bootstrapStreams.delete(socket);
      void listener?.close();
    };
    socket.once('close', cleanup);
    socket.on('error', () => socket.destroy());
    try {
      const keys = await this.trust.key(window.localDeviceId);
      listener = await this.platform.listen({
        device: keys.device,
        privateKey: keys.privateKey,
        address: '127.0.0.1',
        port: 0,
        isPaired: (peer) => this.trust.hasPairedCertificate(window.localDeviceId, peer),
        handle: async (path, body, peer) => {
          if (!(await valid())) throw new PeerTrustError('peer_invitation_expired', 410);
          if (path === '/v1/hello')
            return this.handle(window.localDeviceId, path, body, peer, '', null);
          if (path === '/v1/pair/invitation') {
            const request = parse(
              z.strictObject({
                secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
                ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
              }),
              body
            );
            const invitation = await this.trust.resolveInvitation(
              window.localDeviceId,
              peer,
              request.secret,
              null,
              request.ticket
            );
            if (invitation.invitationId !== window.invitationId)
              throw new PeerTrustError('peer_invitation_unavailable', 410);
            return invitation;
          }
          if (path === '/v1/transports/restore') {
            const request = parse(
              PeerPairRefSchema.extend({
                secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
                offer: z.unknown()
              }),
              body
            );
            if (window.consumedPairId || !this.alternate?.restoreRoute)
              throw new PeerTrustError('peer_invitation_unavailable', 410);
            const pair = await this.trust.proof(window.localDeviceId, peer, request.pairingId);
            return this.alternate.restoreRoute(
              pair,
              window,
              remoteDeviceId,
              request.secret,
              request.offer
            );
          }
          if (path === '/v1/pair/request') {
            const request = parse(PeerPairRequestSchema, body);
            if (request.invitationId !== window.invitationId || request.replyPort !== null)
              throw new PeerTrustError('peer_not_authorized');
            return this.trust.receive(window.localDeviceId, peer, request, null, route);
          }
          if (!['/v1/pair/receipt', '/v1/pair/ack', '/v1/pair/revoke'].includes(path))
            throw new PeerTrustError('peer_resource_denied');
          const request = parse(PeerPairRefSchema, body);
          const pair = await this.trust.proof(window.localDeviceId, peer, request.pairingId, false);
          if (
            pair.invitationId !== window.invitationId ||
            pair.remoteRoute?.remoteDeviceId !== remoteDeviceId
          )
            throw new PeerTrustError('peer_not_authorized');
          return this.handle(window.localDeviceId, path, body, peer, '', null);
        }
      });
      if (socket.destroyed || this.closed) {
        await listener.close();
        cleanup();
        return;
      }
      listener.accept(socket);
    } catch (error) {
      socket.destroy();
      cleanup();
      throw error;
    }
  }
  private async deadlineIsLive(deadline: string | null | undefined): Promise<boolean> {
    if (!deadline) return false;
    const now = await this.trust.time();
    const nowMs = Date.parse(now);
    const at = Date.parse(deadline);
    if (at <= nowMs) await this.trust.checkpointExpiries?.([deadline], now);
    return at > nowMs;
  }

  async acceptTransport(
    pair: PeerPair,
    socket: Duplex,
    route: 'relay' | 'webrtc' | 'control' = 'relay'
  ): Promise<void> {
    if (this.options.clientOnly) {
      socket.destroy();
      return;
    }
    const current = await this.trust.pair(pair.id);
    if (
      (current.state !== 'paired' && !(route === 'control' && current.state === 'revoked')) ||
      (route === 'webrtc' &&
        !(await this.deadlineIsLive(current.webRtcExpiresAt).catch((error: unknown) => {
          socket.destroy();
          throw error;
        })))
    ) {
      socket.destroy();
      return;
    }
    if (route === 'webrtc') {
      this.rtcStreams.add(socket);
      const timer = setInterval(() => {
        void this.trust
          .pair(pair.id)
          .then(async (live) => {
            if (live.state !== 'paired' || !(await this.deadlineIsLive(live.webRtcExpiresAt)))
              socket.destroy();
          })
          .catch(() => socket.destroy());
      }, 1000);
      timer.unref?.();
      socket.once('close', () => {
        clearInterval(timer);
        this.rtcStreams.delete(socket);
      });
    }
    const keys = await this.trust.key(current.localDeviceId);
    const listenerKey = `${route}:${current.id}`;
    let opening = this.relayOpening.get(listenerKey);
    if (!opening) {
      opening = this.platform.listen({
        device: keys.device,
        privateKey: keys.privateKey,
        address: '127.0.0.1',
        port: 0,
        isPaired: (peer) => this.trust.hasPairedCertificate(current.localDeviceId, peer),
        handle: async (path, body, peer, remote, token) => {
          // Relay cannot establish trust or change a discovered endpoint.
          if (path === '/v1/pair/request') throw new PeerTrustError('peer_relay_pairing_forbidden');
          if (route === 'control' && path === '/v1/transports/renew') {
            const live = await this.trust.proof(current.localDeviceId, peer, current.id);
            const request = parse(PeerPairRefSchema.extend({ offer: z.unknown() }), body);
            if (request.pairingId !== live.id || !this.alternate?.renew)
              throw new PeerTrustError('peer_renewal_unavailable', 409);
            return this.alternate.renew(live, request.offer);
          }
          if (route === 'control') {
            if (!isControlExchange(path)) throw new PeerTrustError('peer_resource_denied');
            if (parse(PeerPairRefSchema.passthrough(), body).pairingId !== current.id)
              throw new PeerTrustError('peer_not_authorized');
          }
          await this.trust.proof(current.localDeviceId, peer, current.id, route !== 'control');
          if (route === 'webrtc') {
            const live = await this.trust.pair(current.id);
            if (!(await this.deadlineIsLive(live.webRtcExpiresAt)))
              throw new PeerTrustError('peer_webrtc_not_approved');
          }
          return this.handle(current.localDeviceId, path, body, peer, remote, token);
        }
      });
      this.relayOpening.set(listenerKey, opening);
    }
    try {
      const listener = await opening;
      if (this.closed) {
        await listener.close();
        socket.destroy();
        return;
      }
      this.relayListeners.set(listenerKey, listener);
      listener.accept(socket);
    } catch (error) {
      this.relayOpening.delete(listenerKey);
      socket.destroy();
      throw error;
    }
  }

  private agentGroups: ((deviceOwnerId: string) => Promise<StarmapAgentGroup[]>) | undefined;
  attachAgentGroups(read: (deviceOwnerId: string) => Promise<StarmapAgentGroup[]>) {
    if (this.agentGroups) throw new Error('peer_agent_groups_already_attached');
    this.agentGroups = read;
    return () => {
      if (this.agentGroups === read) this.agentGroups = undefined;
    };
  }
  private sessionAccess: PeerSessionPort | undefined;
  attachSessions(port: PeerSessionPort) {
    if (this.sessionAccess) throw new Error('peer_sessions_already_attached');
    this.sessionAccess = port;
    return () => {
      if (this.sessionAccess === port) this.sessionAccess = undefined;
    };
  }
  private handoffResources: PeerHandoffPort | undefined;
  attachHandoff(port: PeerHandoffPort) {
    if (this.handoffResources) throw new Error('peer_handoff_already_attached');
    this.handoffResources = port;
    return () => {
      if (this.handoffResources === port) this.handoffResources = undefined;
    };
  }
  private syncResources: PeerSyncPort | undefined;
  attachSync(port: PeerSyncPort) {
    this.syncResources = port;
    return () => {
      if (this.syncResources === port) this.syncResources = undefined;
    };
  }
  private tasks: PeerTaskPort | undefined;
  attachTasks(tasks: PeerTaskPort) {
    if (this.tasks) throw new Error('peer_tasks_already_attached');
    this.tasks = tasks;
    return () => {
      if (this.tasks === tasks) this.tasks = undefined;
    };
  }
  private files: PeerFilePort | undefined;
  attachFiles(files: PeerFilePort) {
    this.files = files;
    return () => {
      if (this.files === files) this.files = undefined;
    };
  }
  readonly authorization: PeerAuthorizationStore;
  private listener: PeerTlsListener | undefined;
  private advertisement: { close(): Promise<void> } | undefined;
  private configured: { device: LocalPeerDevice; settings: PeerListenerSettings } | null = null;
  private error: string | null = null;
  private monitor: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private renewingCertificate = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly commands = new Set<Promise<unknown>>();
  private readonly sessionHello = new Map<string, Promise<void>>();
  private readonly peerLimits = new Map<
    string,
    {
      requestBytes: number;
      responseBytes: number;
      sessionResponseBytes?: number | undefined;
      attachmentRequestBytes?: number | undefined;
    }
  >();

  constructor(
    readonly platform: PeerPlatform,
    readonly trust: PeerTrustStore,
    private readonly network: HostNetworkPort,
    private readonly publisher?: PeerAdvertisementPort,
    private readonly discovery?: DeviceDiscoveryPort,
    private readonly options: { clientOnly?: boolean } = {}
  ) {
    this.authorization = new PeerAuthorizationStore(trust);
    this.webRtc = platform.webRtc?.(() => {
      const settings = this.configured?.settings;
      if (!settings?.enabled) return null;
      return this.network
        .addresses()
        .some(
          (a) =>
            a.interfaceName === settings.interfaceName &&
            a.address === settings.address &&
            a.family === 'IPv4'
        )
        ? settings.address
        : null;
    });
  }

  get clientOnly() {
    return this.options.clientOnly === true;
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private selected(settings: PeerListenerSettings): HostNetworkAddress {
    const address = this.network
      .addresses()
      .find(
        (a) =>
          a.interfaceName === settings.interfaceName &&
          a.address === settings.address &&
          a.family === 'IPv4' &&
          !a.internal &&
          a.cidr
      );
    if (!address) throw new PeerTrustError('peer_interface_unavailable', 503);
    return address;
  }

  private outboundNetwork(target?: string, addresses = this.network.addresses()) {
    return selectPeerNetwork(addresses, {
      saved: this.configured?.settings,
      target,
      contains: this.platform.containsAddress,
      isPersonalHotspot: this.clientOnly ? this.network.isPersonalHotspot : undefined
    });
  }

  private destination(endpoint: string) {
    if (!this.configured?.settings.enabled || (!this.listener && !this.options.clientOnly))
      throw new PeerTrustError('peer_listener_required', 409);
    const target = this.platform.endpoint(endpoint);
    const selected = this.options.clientOnly
      ? this.outboundNetwork(target.hostname)
      : this.selected(this.configured.settings);
    if (!selected) throw new PeerTrustError('peer_same_network_required', 503);
    if (!this.platform.containsAddress(selected.cidr!, target.hostname))
      throw new PeerTrustError('peer_endpoint_outside_interface');
    return selected.address;
  }

  async restore() {
    await this.serialized(async () => {
      if (this.closed) return;
      this.configured = await this.trust.configured();
      this.remoteDeviceId = (await this.trust.hostDevice())?.deviceId ?? null;
      if (!this.options.clientOnly && this.configured?.settings.enabled) {
        try {
          await this.listen();
        } catch (error) {
          this.error = error instanceof PeerTrustError ? error.code : 'peer_listener_unavailable';
        }
        this.watchInterface();
      }
    });
  }

  private async stop(keepMonitor = false) {
    if (!keepMonitor && this.monitor) clearInterval(this.monitor);
    if (!keepMonitor) this.monitor = undefined;
    const ad = this.advertisement;
    this.advertisement = undefined;
    const listener = this.listener;
    this.listener = undefined;
    this.peerLimits.clear();
    await ad?.close();
    await listener?.close();
  }

  private async listen() {
    if (this.options.clientOnly) return;
    const configured = this.configured;
    if (!configured) throw new PeerTrustError('peer_listener_required', 409);
    this.selected(configured.settings);
    const keys = await this.trust.key(configured.device.deviceId);
    this.platform.readCertificate(keys.device.certificate);
    this.listener = await this.platform.listen({
      device: keys.device,
      privateKey: keys.privateKey,
      address: configured.settings.address,
      port: configured.settings.port,
      isPaired: (peer) => this.trust.hasPairedCertificate(keys.device.deviceId, peer),
      handle: (path, body, peer, remote, token) =>
        this.handle(keys.device.deviceId, path, body, peer, remote, token)
    });
    this.configured = {
      ...configured,
      settings: { ...configured.settings, port: this.listener.port }
    };
    this.error = null;
    if (this.publisher) {
      try {
        this.advertisement = await this.publisher.start(
          configured.settings.address,
          this.listener.port,
          () => {
            this.error = 'peer_discovery_unavailable';
          }
        );
      } catch {
        this.error = 'peer_discovery_unavailable';
      }
    }
    this.watchInterface();
  }

  private watchInterface() {
    if (
      this.options.clientOnly ||
      this.monitor ||
      this.closed ||
      !this.configured?.settings.enabled
    )
      return;
    let checking = false;
    this.monitor = setInterval(() => {
      if (checking) return;
      checking = true;
      void this.serialized(async () => {
        if (this.closed || !this.configured?.settings.enabled) return;
        const settings = this.configured.settings;
        const addresses = this.network
          .addresses()
          .filter(
            (a) =>
              a.interfaceName === settings.interfaceName &&
              a.family === 'IPv4' &&
              !a.internal &&
              a.cidr
          );
        const address =
          addresses.find((a) => a.address === settings.address) ??
          (addresses.length === 1 ? addresses[0] : undefined);
        if (!address) {
          this.error = 'peer_interface_unavailable';
          await this.stop(true);
          return;
        }
        if (address.address !== settings.address) {
          await this.stop(true);
          const updated = await this.trust.refreshInterfaceAddress(
            this.configured.device.deviceId,
            settings,
            address.address
          );
          if (!updated) {
            this.configured = await this.trust.configured();
            return;
          }
          this.configured = {
            ...this.configured,
            settings: { ...settings, address: address.address }
          };
        }
        if (!this.listener) {
          try {
            await this.listen();
          } catch {
            this.error = 'peer_listener_unavailable';
          }
        }
      })
        .catch(() => {
          this.error = 'peer_interface_unavailable';
        })
        .finally(() => {
          checking = false;
        });
    }, 1000);
    this.monitor.unref?.();
  }

  async command(token: string, action: string, input: unknown = {}): Promise<unknown> {
    if (action === 'renew-certificate') await this.trust.session(token);
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    if (this.renewingCertificate) throw new PeerTrustError('peer_certificate_busy', 409);
    if (action === 'renew-certificate') this.renewingCertificate = true;
    const active = [...this.commands];
    const work = (async () => {
      if (action === 'renew-certificate' && active.length) {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(active),
            new Promise<never>((_, reject) => {
              deadline = setTimeout(
                () => reject(new PeerTrustError('peer_certificate_busy', 409)),
                10_000
              );
            })
          ]);
        } finally {
          clearTimeout(deadline);
        }
      }
      if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
      return this.dispatch(token, action, input);
    })();
    this.commands.add(work);
    try {
      return await work;
    } finally {
      this.commands.delete(work);
      if (action === 'renew-certificate') this.renewingCertificate = false;
    }
  }

  private async configure(token: string, config: z.infer<typeof PeerConfigureSchema>) {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    if (config.enabled) this.selected(config);
    const device = await this.trust.ensureLocal(
      token,
      config.label,
      this.platform.generateCertificate
    );
    await this.stop();
    const { label: _label, ...settings } = config;
    await this.trust.configure(token, settings);
    this.configured = { device, settings };
    this.error = null;
    if (settings.enabled && !this.options.clientOnly) {
      try {
        await this.listen();
        await this.trust.configure(token, this.configured!.settings);
      } catch (error) {
        await this.stop();
        this.error = error instanceof PeerTrustError ? error.code : 'peer_listener_unavailable';
        throw new PeerTrustError(this.error, 503);
      }
    }
    return this.status(token);
  }

  private async dispatch(token: string, action: string, input: unknown): Promise<unknown> {
    await this.trust.session(token);
    if (['status', 'invite', 'cancel-invite'].includes(action)) parse(z.strictObject({}), input);
    switch (action) {
      case 'renew-certificate': {
        const request = parse(PeerCertificateRenewSchema, input);
        return this.serialized(async () => {
          const current = await this.trust.local(token);
          if (!current || current.fingerprint !== request.fingerprint)
            throw new PeerTrustError('peer_certificate_changed', 409);
          await this.stop();
          for (const stream of this.bootstrapStreams) stream.destroy();
          for (const stream of this.rtcStreams) stream.destroy();
          await Promise.allSettled(
            [...this.relayOpening.values()].map(async (opening) => (await opening).close())
          );
          this.relayListeners.clear();
          this.relayOpening.clear();
          let device: LocalPeerDevice;
          try {
            device = await this.trust.renewCertificate(
              token,
              request.fingerprint,
              this.platform.generateCertificate
            );
          } catch (error) {
            if (this.configured?.settings.enabled) {
              try {
                await this.listen();
                this.watchInterface();
              } catch {
                this.error = 'peer_listener_unavailable';
              }
            }
            throw error;
          }
          if (this.configured) this.configured = { ...this.configured, device };
          this.remoteDeviceId = device.deviceId;
          if (this.configured?.settings.enabled) {
            try {
              await this.listen();
              this.watchInterface();
            } catch {
              this.error = 'peer_listener_unavailable';
            }
          }
          try {
            await this.alternate?.refresh();
          } catch {
            this.error = 'peer_relay_unavailable';
          }
          return this.status(token);
        });
      }
      case 'sync-resources': {
        const request = parse(
          z
            .object({
              resourceKind: z.enum(['session', 'artifact', 'model-config', 'document', 'memory']),
              cursor: z.string().min(1).max(16000).nullable().optional()
            })
            .strict(),
          input
        );
        if (!this.syncResources) throw new PeerTrustError('peer_sync_unavailable', 503);
        return this.syncResources.resources(token, request.resourceKind, request.cursor);
      }
      case 'webrtc': {
        if (!this.webRtc) throw new PeerTrustError('peer_webrtc_unavailable', 503);
        const request = parse(
          z
            .object({
              pairingId: z.string().refine(isEntityId),
              expiresAt: z.string().datetime().nullable()
            })
            .strict(),
          input
        );
        await this.trust.configureWebRtc(token, request.pairingId, request.expiresAt);
        if (!request.expiresAt) for (const stream of this.rtcStreams) stream.destroy();
        return { saved: true };
      }
      case 'relay': {
        const id = z.string().refine(isEntityId);
        const request = parse(
          z
            .object({
              pairingId: id,
              routes: z
                .array(
                  z
                    .object({
                      connectionId: id,
                      instanceId: id,
                      remoteDeviceId: id,
                      expiresAt: z.string().datetime()
                    })
                    .strict()
                )
                .max(4)
            })
            .strict(),
          input
        );
        await this.trust.configureRelay(token, request.pairingId, request.routes);
        await this.alternate?.refresh();
        return { saved: true };
      }
      case 'status':
        return this.status(token);
      case 'prepare': {
        const request = parse(PeerPrepareSchema, input);
        let target: string | undefined;
        if (request.code) {
          const invitation = parse(
            PeerInvitationSchema,
            await this.resolveInvitationCode(token, request.code)
          );
          const peer = this.platform.readCertificate(invitation.certificate);
          if (peer.deviceId !== invitation.deviceId)
            throw new PeerTrustError('peer_certificate_mismatch');
          if (!(await this.deadlineIsLive(invitation.expiresAt)))
            throw new PeerTrustError('peer_invitation_expired', 410);
          target = this.platform.endpoint(invitation.endpoint).hostname;
        }
        return this.serialized(async () => {
          if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
          const address = this.outboundNetwork(target);
          if (!address)
            throw new PeerTrustError(
              target ? 'peer_same_network_required' : 'peer_network_unavailable',
              503
            );
          const current = this.configured;
          if (
            (this.listener || this.options.clientOnly) &&
            current?.settings.enabled &&
            current.settings.address === address.address &&
            current.settings.interfaceName === address.interfaceName
          ) {
            // A display-name edit must not move the TLS endpoint or invalidate
            // existing peers. Persist it with the same device and certificate.
            if (request.label && request.label !== current.device.label) {
              const device = await this.trust.ensureLocal(
                token,
                request.label,
                this.platform.generateCertificate
              );
              this.configured = { ...current, device };
            }
            return this.status(token);
          }
          return this.configure(token, {
            label:
              request.label ?? current?.device.label ?? (await this.ensureIdentity(token)).label,
            interfaceName: address.interfaceName,
            address: address.address,
            port: 0,
            enabled: true
          });
        });
      }
      case 'configure': {
        const config = parse(PeerConfigureSchema, input);
        return this.serialized(() => this.configure(token, config));
      }
      case 'invite': {
        if (!this.listener || !this.configured)
          throw new PeerTrustError('peer_listener_required', 409);
        const invitation = await this.trust.invite(token, this.endpoint()!);
        return {
          invitationId: invitation.invitationId,
          qrCode: peerConnectionReference({
            endpoint: invitation.endpoint,
            fingerprint: this.configured.device.fingerprint,
            secret: invitation.secret
          }),
          code: encodeBase64Text(new TextEncoder().encode(JSON.stringify(invitation)))
            .replaceAll('+', '-')
            .replaceAll('/', '_')
            .replace(/=+$/, ''),
          expiresAt: invitation.expiresAt
        };
      }
      case 'cancel-invite':
        await this.trust.cancelInvites(token);
        await this.alternate?.refresh();
        return { ok: true };
      case 'preview':
      case 'join': {
        const { code, connectionId } =
          action === 'preview'
            ? parse(PeerJoinSchema.extend({ connectionId: z.uuidv7().optional() }), input)
            : { ...parse(PeerJoinSchema, input), connectionId: undefined };
        const invitation = await this.resolveInvitationCode(token, code, connectionId);
        const peer = this.platform.readCertificate(invitation.certificate);
        if (peer.deviceId !== invitation.deviceId)
          throw new PeerTrustError('peer_certificate_mismatch');
        if (action === 'preview') {
          if (!(await this.deadlineIsLive(invitation.expiresAt)))
            throw new PeerTrustError('peer_invitation_expired', 410);
          return {
            deviceId: invitation.deviceId,
            label: invitation.label,
            endpoint: invitation.endpoint,
            fingerprint: peer.fingerprint,
            expiresAt: invitation.expiresAt,
            remote: invitation.version === 2,
            ...(invitation.version === 2
              ? {
                  service: {
                    baseUrl: invitation.relay.baseUrl,
                    instanceId: invitation.relay.instanceId
                  }
                }
              : {})
          };
        }
        if (invitation.version === 2) throw new PeerTrustError('peer_remote_service_required', 409);
        const localAddress = this.destination(invitation.endpoint);
        const existing = await this.trust.pairedDevice(token, invitation.deviceId);
        if (existing) {
          if (existing.peerFingerprint !== peer.fingerprint)
            throw new PeerTrustError('peer_certificate_mismatch');
          if (existing.connectionPolicy?.mode === 'relay-only' || existing.remoteRoute)
            throw new PeerTrustError('peer_pair_conflict', 409);
          const keys = await this.trust.key(existing.localDeviceId);
          const receipt = parse(
            PeerPairReceiptSchema,
            await this.platform.request({
              endpoint: invitation.endpoint,
              localAddress,
              certificate: keys.device.certificate,
              privateKey: keys.privateKey,
              peerCertificate: existing.peerCertificate,
              path: '/v1/pair/receipt',
              body: { version: 1, pairingId: existing.id }
            })
          );
          if (
            receipt.pairingId !== existing.id ||
            receipt.deviceId !== existing.peerDeviceId ||
            receipt.peerDeviceId !== existing.localDeviceId ||
            receipt.state !== 'paired'
          )
            throw new PeerTrustError('peer_receipt_mismatch');
          const live = await this.trust.owned(token, existing.id);
          if (live.state !== 'paired' || live.connectionPolicy?.mode === 'relay-only')
            throw new PeerTrustError('peer_not_authorized');
          if (existing.endpoint !== invitation.endpoint)
            await this.trust.refreshVerifiedEndpoint(
              existing.id,
              existing.peerFingerprint,
              invitation.endpoint
            );
          await this.observed(existing, 'connected', 'lan');
          return { pairingId: existing.id };
        }
        const pair = await this.trust.begin(token, invitation, peer, this.listener?.port ?? null);
        await this.sync(token, pair.id);
        return { pairingId: pair.id };
      }
      case 'sync': {
        const { pairingId } = parse(PeerLocalRefSchema, input);
        return this.sync(token, pairingId);
      }
      case 'decide': {
        const { pairingId, approve, useOwnerSessions } = parse(PeerDecisionSchema, input);
        if (
          this.options.clientOnly ||
          (useOwnerSessions && !this.sessionAccess?.ownerAccessAvailable)
        )
          throw new PeerTrustError('peer_operation_unavailable', 409);
        const wasPending = (await this.trust.owned(token, pairingId)).state === 'pending';
        await this.trust.decide(token, pairingId, approve, useOwnerSessions);
        if (approve && wasPending) await this.trust.approveRemoteRoute(token, pairingId);
        await this.alternate?.refresh();
        return { ok: true };
      }
      case 'revoke': {
        const { pairingId } = parse(PeerLocalRefSchema, input);
        await this.trust.revoke(token, pairingId);
        try {
          await this.sync(token, pairingId);
        } catch {
          /* durable pending receipt is visible */
        }
        return { ok: true };
      }
      case 'sessions-list':
      case 'sessions-create':
      case 'sessions-request':
        if (!this.sessionAccess) throw new PeerTrustError('peer_sessions_unavailable', 503);
        return this.sessionAccess.local(token, action, input);
      case 'grant': {
        if (this.options.clientOnly) throw new PeerTrustError('peer_operation_unavailable', 409);
        const grant = parse(PeerGrantSchema, input);
        if (grant.action === 'agent-groups.read' && !this.agentGroups)
          throw new PeerTrustError('peer_operation_unavailable', 409);
        return this.authorization.approve(
          token,
          grant,
          grant.session && this.sessionAccess
            ? () => this.sessionAccess!.validateScope(token, grant.session!)
            : grant.handoff && this.handoffResources
              ? () => this.handoffResources!.validateScope(token, grant.handoff!)
              : grant.sync && this.syncResources
                ? () => this.syncResources!.validateScope(token, grant.sync!)
                : grant.scope && this.files
                  ? () => this.files!.validateScope(token, grant.scope!)
                  : undefined
        );
      }
      case 'revoke-grant': {
        const { pairingId, grantId } = parse(PeerGrantRevokeSchema, input);
        await this.authorization.revoke(token, pairingId, grantId);
        return { ok: true };
      }
      case 'check-connection': {
        const { pairingId } = parse(PeerLocalRefSchema, input);
        const pair = await this.trust.owned(token, pairingId);
        if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
        try {
          await this.hello(pair);
        } catch (error) {
          if (
            this.clientOnly &&
            pair.direction === 'outgoing' &&
            pair.relayRoutes?.length &&
            error instanceof PeerTrustError &&
            error.code === 'peer_relay_unavailable'
          ) {
            const result = await this.sync(token, pairingId).catch(() => null);
            if (result?.state === 'revoked') throw new PeerTrustError('peer_not_authorized');
          }
          throw error;
        }
        if ((await this.trust.owned(token, pairingId)).state !== 'paired')
          throw new PeerTrustError('peer_not_authorized');
        return { label: pair.label };
      }
      case 'agent-groups': {
        const { pairingId } = parse(PeerLocalRefSchema, input);
        const pair = await this.trust.owned(token, pairingId);
        if (pair.state !== 'paired' || !pair.acknowledged || pair.revocationPending)
          throw new PeerTrustError('peer_not_authorized');
        const view = await readPeerAgentGroups(this, pair, AbortSignal.timeout(12000));
        const live = await this.trust.owned(token, pairingId);
        if (
          live.state !== 'paired' ||
          !live.acknowledged ||
          live.revocationPending ||
          live.peerFingerprint !== pair.peerFingerprint
        )
          throw new PeerTrustError('peer_not_authorized');
        return view;
      }
      case 'resource-grants':
        return this.readResourceGrants(token, parse(PeerLocalRefSchema, input).pairingId);
      case 'inspect': {
        const { pairingId } = parse(PeerLocalRefSchema, input);
        const pair = await this.trust.owned(token, pairingId);
        if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
        await this.hello(pair);
        const grants = parse(
          z.array(PeerGrantViewSchema).max(100),
          await this.call(pair, '/v1/grants', { version: 1, pairingId })
        );
        const grant = grants.find(
          (g) =>
            g.pairingId === pairingId &&
            g.resourceId === pair.peerDeviceId &&
            g.action === 'device.status.read' &&
            !g.revoked
        );
        if (!grant) throw new PeerTrustError('peer_grant_unavailable');
        const credential = parse(
          PeerCredentialSchema,
          await this.call(pair, '/v1/credentials', { version: 1, pairingId, grantId: grant.id })
        );
        if (credential.grantId !== grant.id || credential.resourceId !== pair.peerDeviceId)
          throw new PeerTrustError('peer_response_invalid', 502);
        const result = parse(
          PeerStatusResourceSchema,
          await this.call(
            pair,
            '/v1/resources/status',
            { version: 1, resourceId: pair.peerDeviceId, action: 'device.status.read' },
            credential.token
          )
        );
        if (result.deviceId !== pair.peerDeviceId)
          throw new PeerTrustError('peer_response_invalid', 502);
        // Revocation during the remote read does not reopen local access.
        if ((await this.trust.owned(token, pairingId)).state !== 'paired')
          throw new PeerTrustError('peer_not_authorized');
        return result;
      }
      case 'nearby-verify':
        return this.nearbyVerify(token, parse(PeerNearbyVerifySchema, input));
      default:
        if (action.startsWith('remote-') && this.alternate?.command)
          return this.alternate.command(token, action, input);
        if (this.files && (action.startsWith('files-') || action.startsWith('transfer-')))
          return this.files.local(token, action, input);
        throw new PeerTrustError('peer_operation_unavailable', 404);
    }
  }

  private endpoint(): string | null {
    return this.listener && this.configured
      ? `https://${this.configured.settings.address}:${this.listener.port}`
      : null;
  }

  async grantCapabilities(
    pair: PeerPair,
    actions: readonly PeerGrant['action'][],
    signal: AbortSignal
  ) {
    const negotiate = (capabilities: PeerGrant['action'][]) =>
      this.call(pair, '/v1/hello', { version: 1, capabilities }, undefined, false, signal);
    const requested = actions.filter((action) => action !== 'device.status.read');
    let response;
    try {
      response = await negotiate(requested);
    } catch (error) {
      // Older peers validate the capability list strictly.
      if (!(
        error instanceof PeerTrustError &&
        error.code === 'peer_request_invalid' &&
        requested.includes('agent-groups.read')
      ))
        throw error;
      response = await negotiate(requested.filter((action) => action !== 'agent-groups.read'));
    }
    const hello = parse(PeerHelloSchema, response);
    if (hello.deviceId !== pair.peerDeviceId)
      throw new PeerTrustError('peer_response_invalid', 502);
    return hello;
  }

  private async readResourceGrants(
    token: string,
    pairingId: string
  ): Promise<PeerResourceGrantsView> {
    const live = (pair: PeerPair) =>
      pair.state === 'paired' && pair.acknowledged && !pair.revocationPending;
    const pair = await this.trust.owned(token, pairingId);
    if (!live(pair)) throw new PeerTrustError('peer_not_authorized');

    const signal = AbortSignal.timeout(12000);
    const actions = PeerGrantSchema.shape.action.options;
    const hello = await this.grantCapabilities(pair, actions, signal);

    const ownerSessions =
      hello.capabilities.includes('session.access') &&
      (await this.sessionAccess?.readOwnerAccess?.(pair, signal));
    const grants: PeerResourceGrantsView['grants'] = [];
    for (const action of actions) {
      if (!hello.capabilities.includes(action)) continue;
      const result = parse(
        z.array(PeerGrantViewSchema).max(100),
        await this.call(
          pair,
          '/v1/grants',
          { version: 1, pairingId, action },
          undefined,
          false,
          signal
        )
      );
      if (result.some((grant) => grant.pairingId !== pairingId || grant.action !== action))
        throw new PeerTrustError('peer_response_invalid', 502);
      grants.push(...result);
    }

    const current = await this.trust.owned(token, pairingId);
    if (!live(current) || current.peerFingerprint !== pair.peerFingerprint)
      throw new PeerTrustError('peer_not_authorized');
    return {
      grants: grants.filter((grant) => !grant.revoked),
      ...(ownerSessions ? { ownerSessions: true } : {})
    };
  }

  private async status(token: string): Promise<PeerConnectionsStatus> {
    const device = await this.trust.local(token);
    const now = await this.trust.time();
    const nowMs = Date.parse(now);
    const pairs = await this.trust.pairs(token);
    const expired = pairs.filter(
      (pair) => pair.state === 'pending' && Date.parse(pair.expiresAt) <= nowMs
    );
    if (expired.length)
      await this.trust.checkpointExpiries?.(
        expired.map((pair) => pair.expiresAt),
        now
      );
    return {
      available: true,
      ...(this.agentGroups && !this.options.clientOnly
        ? { agentGroupDirectoryAvailable: true as const }
        : {}),
      defaultDeviceLabel: this.platform.defaultDeviceLabel ?? '我的电脑',
      remoteAvailable: Boolean(this.alternate?.command),
      directAvailable: Boolean(this.webRtc),
      ...(this.options.clientOnly ? { clientOnly: true as const } : {}),
      ...(this.sessionAccess?.ownerAccessAvailable
        ? { ownerSessionAccessAvailable: true as const }
        : {}),
      listener: this.listener
        ? 'listening'
        : !this.options.clientOnly && this.configured?.settings.enabled
          ? 'unavailable'
          : 'off',
      error: this.error,
      observedAt: now,
      endpoint: this.endpoint(),
      settings: this.configured?.settings ?? null,
      device: device
        ? {
            deviceId: device.deviceId,
            label: device.label,
            fingerprint: device.fingerprint,
            ...(this.platform.certificateLifecycle
              ? {
                  certificate: this.platform.certificateLifecycle(device.certificate, nowMs)
                }
              : {})
          }
        : null,
      pairs: await Promise.all(
        pairs.map(async (pair) => ({
          id: pair.id,
          peerDeviceId: pair.peerDeviceId,
          invitationId: pair.invitationId,
          label: pair.label,
          fingerprint: pair.peerFingerprint,
          verificationCode: this.trust.crypto
            .sha256Hex(
              JSON.stringify([
                pair.invitationId,
                ...[device!.fingerprint, pair.peerFingerprint].sort()
              ])
            )
            .slice(0, 20)
            .match(/.{4}/g)!
            .map((part) => String(parseInt(part, 16)).padStart(5, '0'))
            .join(' '),
          remote: Boolean(pair.remoteRoute),
          ...networkStatus(pair, nowMs),
          ...(awaitingReceipt(pair, nowMs) ? { awaitingReceipt: true } : {}),
          connectionMode:
            pair.connectionPolicy?.mode ?? (pair.relayRoutes?.length ? 'relay-only' : 'lan-only'),
          ...(pair.state === 'paired' && this.connectionFacts.get(pair.id)
            ? { connection: this.connectionFacts.get(pair.id)! }
            : {}),
          endpoint: pair.endpoint,
          direction: pair.direction,
          state:
            pair.state === 'pending' &&
            Date.parse(pair.expiresAt) <= nowMs &&
            !awaitingReceipt(pair, nowMs)
              ? 'expired'
              : pair.state,
          acknowledged: pair.acknowledged,
          ...(pair.useOwnerSessions ? { useOwnerSessions: true as const } : {}),
          revocationPending: pair.revocationPending,
          relayRoutes: pair.relayRoutes ?? [],
          webRtcExpiresAt: pair.webRtcExpiresAt ?? null,
          grants: await this.authorization.grants(pair.id)
        }))
      )
    };
  }

  private async hello(pair: PeerPair) {
    const hello = parse(PeerHelloSchema, await this.call(pair, '/v1/hello', { version: 1 }));
    if (hello.deviceId !== pair.peerDeviceId || !hello.capabilities.includes('device.status.read'))
      throw new PeerTrustError('peer_capability_unavailable', 409);
    if (this.peerLimits.size >= 200) this.peerLimits.clear();
    this.peerLimits.set(pair.id, { ...this.peerLimits.get(pair.id), ...hello.limits });
    return hello;
  }

  private readonly directRetry = new Map<string, { signature: string; after: number }>();
  private readonly auditedConnections = new Map<string, string>();
  private readonly connectionFacts = new Map<
    string,
    NonNullable<import('@keeco/contracts').PeerConnectionView['connection']>
  >();
  private readonly negotiations = new Map<string, number>();
  /** Resolved TURN servers keyed by advertised signature; memory only. */
  private readonly turnResolutions = new Map<string, PeerIcePolicy['turn']>();
  /** Pick the current address on the explicitly approved interface, without opening a LAN listener. */
  directInterface(): string {
    if (!this.webRtc) throw new PeerTrustError('peer_webrtc_unavailable', 503);
    const selected = selectPeerNetwork(this.network.addresses(), {
      contains: this.platform.containsAddress
    });
    if (!selected) throw new PeerTrustError('peer_webrtc_interface_unavailable', 503);
    return selected.interfaceName;
  }
  private async icePolicy(pair: PeerPair, signal?: AbortSignal): Promise<PeerIcePolicy> {
    const policy = pair.connectionPolicy;
    if (!(await this.deadlineIsLive(pair.webRtcExpiresAt)))
      throw new PeerTrustError('peer_webrtc_not_approved', 409);
    if (policy?.mode === 'direct-preferred' && !(await this.trust.networkOfferIsLive(pair)))
      throw new PeerTrustError('peer_webrtc_not_approved', 409);
    const settings = this.configured?.settings;
    const address = this.network
      .addresses()
      .find(
        (a) =>
          a.family === 'IPv4' &&
          a.interfaceName ===
            (policy?.mode === 'direct-preferred' ? policy.interfaceName : settings?.interfaceName)
      );
    if (!address) throw new PeerTrustError('peer_webrtc_interface_unavailable', 503);
    const valid = async () => {
      const live = await this.trust.pair(pair.id);
      return (
        !this.closed &&
        live.state === 'paired' &&
        !!live.webRtcExpiresAt &&
        live.webRtcExpiresAt === pair.webRtcExpiresAt &&
        (await this.deadlineIsLive(live.webRtcExpiresAt)) &&
        live.connectionPolicy?.generation === policy?.generation &&
        (policy?.mode !== 'direct-preferred' || (await this.trust.networkOfferIsLive(live))) &&
        this.network
          .addresses()
          .some((a) => a.interfaceName === address.interfaceName && a.address === address.address)
      );
    };
    // Live TURN from the relay control channel (v4). Resolved once per server
    // signature and never persisted; the persisted policy keeps only STUN.
    let turn: PeerIcePolicy['turn'];
    if (policy?.mode === 'direct-preferred' && this.alternate?.iceServers) {
      const advertised = this.alternate
        .iceServers()
        .find((server) => server.urls.startsWith('turn:'));
      if (advertised) {
        if (!this.platform.resolveIceServer)
          throw new PeerTrustError('peer_ice_server_unavailable', 503);
        const signature = JSON.stringify(advertised);
        const cached = this.turnResolutions.get(signature);
        turn =
          cached ??
          (await this.platform.resolveIceServer({
            url: advertised.urls,
            ...(advertised.username !== undefined ? { username: advertised.username } : {}),
            ...(advertised.credential !== undefined ? { credential: advertised.credential } : {})
          }));
        if (cached) this.turnResolutions.delete(signature);
        this.turnResolutions.set(signature, turn);
      }
    }
    return {
      address: address.address,
      publicOnly: policy?.mode === 'direct-preferred',
      ...(address.cidr ? { subnet: address.cidr } : {}),
      ...(policy?.stun ? { stun: policy.stun } : {}),
      ...(turn ? { turn } : {}),
      ...(signal ? { signal } : {}),
      valid
    };
  }
  private async observed(
    pair: PeerPair,
    state: NonNullable<import('@keeco/contracts').PeerConnectionView['connection']>['state'],
    path: NonNullable<import('@keeco/contracts').PeerConnectionView['connection']>['path'],
    error: string | null = null
  ) {
    if (this.connectionFacts.size >= 200 && !this.connectionFacts.has(pair.id))
      this.connectionFacts.delete(this.connectionFacts.keys().next().value!);
    this.connectionFacts.set(pair.id, { state, path, error, observedAt: new Date().toISOString() });
    if (state !== 'connecting') {
      const signature = JSON.stringify({ state, path, error });
      if (this.auditedConnections.get(pair.id) !== signature) {
        try {
          await this.trust.recordConnectionObservation(pair.id, { state, path, error });
          if (this.auditedConnections.size >= 200)
            this.auditedConnections.delete(this.auditedConnections.keys().next().value!);
          this.auditedConnections.set(pair.id, signature);
          if (this.error === 'peer_audit_unavailable') this.error = null;
        } catch {
          this.error = 'peer_audit_unavailable';
        }
      }
    }
  }
  async call(
    pair: PeerPair,
    path: string,
    body: unknown,
    token?: string,
    binaryResponse = false,
    signal?: AbortSignal
  ): Promise<unknown> {
    signal?.throwIfAborted();
    if (isControlExchange(path))
      return this.callAttempt(pair, path, body, token, binaryResponse, signal);
    if (this.connectionFacts.get(pair.id)?.state !== 'connected')
      await this.observed(pair, 'connecting', null);
    try {
      return await this.callAttempt(pair, path, body, token, binaryResponse, signal);
    } catch (error) {
      await this.observed(
        pair,
        error instanceof PeerTrustError && [400, 401, 403].includes(error.statusCode)
          ? 'blocked'
          : 'unavailable',
        null,
        error instanceof PeerTrustError ? error.code : 'peer_transport_unavailable'
      );
      throw error;
    }
  }
  private async negotiateSessionLimits(pair: PeerPair) {
    const hello = parse(
      PeerHelloSchema,
      await this.call(pair, '/v1/hello', { version: 1, capabilities: ['session.access'] })
    );
    if (hello.deviceId !== pair.peerDeviceId || !hello.capabilities.includes('session.access'))
      throw new PeerTrustError('peer_capability_unavailable', 409);
    if (this.peerLimits.size >= 200) this.peerLimits.clear();
    this.peerLimits.set(pair.id, {
      ...this.peerLimits.get(pair.id),
      ...hello.limits,
      sessionResponseBytes: hello.limits.sessionResponseBytes ?? hello.limits.responseBytes
    });
  }
  private async callAttempt(
    pair: PeerPair,
    path: string,
    body: unknown,
    token?: string,
    binaryResponse = false,
    signal?: AbortSignal
  ) {
    const record = async (pathUsed: 'lan' | 'webrtc-direct' | 'wss-relay') => {
      if (!isControlExchange(path)) await this.observed(pair, 'connected', pathUsed);
    };
    if (pair.state === 'paired') {
      const fresh = await this.trust.pair(pair.id);
      if (fresh.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
      pair = fresh;
      if (
        pair.acknowledged &&
        pair.networkOffer &&
        this.alternate?.negotiate &&
        (pair.connectionPolicy?.negotiating || !pair.relayRoutes?.length) &&
        !path.startsWith('/v1/pair/') &&
        path !== '/v1/transports/network' &&
        (await this.deadlineIsLive(pair.networkOffer.expiresAt))
      ) {
        await this.alternate.negotiate(pair);
        pair = await this.trust.pair(pair.id);
        if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
        signal?.throwIfAborted();
      }
    }
    const keys = await this.trust.key(pair.localDeviceId);
    if (path === '/v1/sessions/request' && !this.peerLimits.get(pair.id)?.sessionResponseBytes) {
      const key = pair.id + ':' + pair.peerFingerprint;
      let negotiation = this.sessionHello.get(key);
      if (!negotiation) {
        negotiation = this.negotiateSessionLimits(pair).finally(() =>
          this.sessionHello.delete(key)
        );
        this.sessionHello.set(key, negotiation);
      }
      await negotiation;
    }
    if (
      path === '/v1/sessions/attachments' &&
      !this.peerLimits.get(pair.id)?.attachmentRequestBytes
    ) {
      const hello = parse(
        PeerHelloSchema,
        await this.call(pair, '/v1/hello', { version: 1, capabilities: ['session.attachments'] })
      );
      if (
        hello.deviceId !== pair.peerDeviceId ||
        !hello.capabilities.includes('session.attachments') ||
        !hello.limits.attachmentRequestBytes
      )
        throw new PeerTrustError('peer_capability_unavailable', 409);
      if (this.peerLimits.size >= 200) this.peerLimits.clear();
      this.peerLimits.set(pair.id, { ...this.peerLimits.get(pair.id), ...hello.limits });
    }
    const limits = path === '/v1/hello' ? undefined : this.peerLimits.get(pair.id);
    if (
      limits &&
      new TextEncoder().encode(JSON.stringify(body)).byteLength >
        (path === '/v1/sessions/attachments'
          ? (limits.attachmentRequestBytes ?? limits.requestBytes)
          : limits.requestBytes)
    )
      throw new PeerTrustError('peer_request_too_large', 413);
    const input = {
      ...(limits && !binaryResponse
        ? {
            responseLimit: path.startsWith('/v1/sessions/')
              ? (limits.sessionResponseBytes ?? 196608)
              : limits.responseBytes
          }
        : !binaryResponse && path === '/v1/sessions/owner/overview'
          ? { responseLimit: PEER_SESSION_DIRECTORY_MAX_BYTES }
          : {}),
      binaryResponse,
      ...(signal ? { signal } : {}),
      endpoint: pair.endpoint ?? 'https://127.0.0.1:1',
      certificate: keys.device.certificate,
      privateKey: keys.privateKey,
      peerCertificate: pair.peerCertificate,
      path,
      body,
      ...(token ? { token } : {})
    };
    if (pair.remoteRoute && pair.state === 'pending') {
      if (
        !['/v1/hello', '/v1/pair/request', '/v1/pair/receipt', '/v1/pair/ack'].includes(path) ||
        !this.alternate?.connectPending
      )
        throw new PeerTrustError('peer_not_authorized');
      const socket = await this.alternate.connectPending(pair, path === '/v1/pair/receipt');
      try {
        const result = await this.platform.request({ ...input, socket });
        await record('wss-relay');
        return result;
      } finally {
        socket.destroy();
      }
    }
    // Peers paired locally need their pinned LAN channel once to exchange the first relay route.
    const bootstrapRelay =
      path === '/v1/transports/network' && !pair.remoteRoute && !pair.relayRoutes?.length;
    try {
      if (
        (!bootstrapRelay &&
          pair.connectionPolicy?.mode === 'relay-only' &&
          !pair.connectionPolicy.keepLan) ||
        !pair.endpoint
      )
        throw new PeerTrustError('peer_endpoint_unavailable', 503);
      const result = await this.platform.request({
        ...input,
        localAddress: this.destination(pair.endpoint)
      });
      await record('lan');
      return result;
    } catch (error) {
      // A reused address may belong to a different TLS host. Discovery still
      // requires the original pinned certificate; application denials never reroute.
      if (
        !(error instanceof PeerTrustError) ||
        ![
          'peer_endpoint_unavailable',
          'peer_listener_required',
          'peer_interface_unavailable',
          'peer_same_network_required',
          'peer_endpoint_outside_interface',
          'peer_tls_connection_failed',
          'peer_tls_identity_failed',
          'peer_transport_unavailable'
        ].includes(error.code)
      )
        throw error;
      let current = await this.trust.pair(pair.id);
      const controlOnly = path === '/v1/pair/revoke' || path === '/v1/pair/receipt';
      if (current.state !== 'paired' && !(controlOnly && current.state === 'revoked')) throw error;
      const recovered =
        !bootstrapRelay &&
        current.connectionPolicy?.mode === 'relay-only' &&
        !current.connectionPolicy.keepLan
          ? null
          : current.endpoint && current.endpoint !== pair.endpoint
            ? current
            : await this.recoverEndpoint(current, signal);
      signal?.throwIfAborted();
      if (recovered?.endpoint) {
        const result = await this.platform.request({
          ...input,
          endpoint: recovered.endpoint,
          localAddress: this.destination(recovered.endpoint)
        });
        await record('lan');
        return result;
      }
      if (!this.alternate) throw error;
      if (!controlOnly && current.networkOffer?.autoRenew && this.alternate.renewIfNeeded) {
        current = await this.alternate.renewIfNeeded(current);
        signal?.throwIfAborted();
      }
      if (
        !current.relayRoutes?.length &&
        (!current.connectionPolicy || current.connectionPolicy.mode === 'lan-only')
      )
        throw error;
      let socket: Duplex | undefined;
      let route: 'webrtc-direct' | 'wss-relay' = 'wss-relay';
      const signature =
        this.webRtc && current.connectionPolicy?.mode !== 'relay-only'
          ? JSON.stringify([
              current.connectionPolicy,
              current.webRtcExpiresAt,
              this.network.addresses().map((a) => [a.interfaceName, a.address])
            ])
          : undefined;
      const retry = this.directRetry.get(pair.id);
      if (
        signature !== undefined &&
        (!retry || retry.signature !== signature || retry.after <= Date.now()) &&
        this.webRtc &&
        current.state === 'paired' &&
        (await this.deadlineIsLive(current.webRtcExpiresAt)) &&
        path !== '/v1/transports/webrtc'
      ) {
        try {
          const policy = await this.icePolicy(current, signal);
          const sendSignal = async (body: unknown) => {
            const signalSocket = await this.alternate!.connect(current);
            try {
              const { token: _token, ...signalInput } = input;
              return await this.platform.request({
                ...signalInput,
                socket: signalSocket,
                path: '/v1/transports/webrtc',
                body,
                binaryResponse: false
              });
            } finally {
              signalSocket.destroy();
            }
          };
          let preparation: { version: 2; generation: number } | null = null;
          if (policy.publicOnly) {
            try {
              preparation = parse(
                z.strictObject({ version: z.literal(2), generation: z.number().int().positive() }),
                await sendSignal({ version: 2, phase: 'prepare', pairingId: current.id })
              );
            } catch (error) {
              // This version probe sends no SDP or business request. An older peer
              // may reject its shape; that is an unavailable capability, not a failed identity.
              if (
                error instanceof PeerTrustError &&
                [
                  'peer_request_invalid',
                  'peer_version_unsupported',
                  'peer_operation_unavailable'
                ].includes(error.code)
              )
                throw new PeerTrustError('peer_capability_unavailable', 409);
              throw error;
            }
          }
          socket = await this.webRtc.connect(async (sdp) => {
            const nonce = this.trust.crypto.randomUrlSafeToken();
            const body = preparation
              ? {
                  version: 2,
                  phase: 'offer',
                  pairingId: current.id,
                  sdp,
                  generation: preparation.generation,
                  nonce,
                  expiresAt: new Date(Date.parse(await this.trust.time()) + 30000).toISOString()
                }
              : { version: 1, pairingId: current.id, sdp };
            const answer = await sendSignal(body);
            if (preparation) {
              const result = parse(
                z.strictObject({
                  version: z.literal(2),
                  sdp: z.string().max(24000),
                  nonce: z.literal(nonce),
                  generation: z.literal(preparation.generation)
                }),
                answer
              );
              return result.sdp;
            }
            return parse(
              z.strictObject({ version: z.literal(1), sdp: z.string().max(24000) }),
              answer
            ).sdp;
          }, policy);
          this.directRetry.delete(pair.id);
          route = 'webrtc-direct';
        } catch (error) {
          signal?.throwIfAborted();
          // Only transport negotiation has happened here. A rate limit or
          // transient signaling outage may use relay; identity/auth refusals
          // cannot. The business request is sent once, after this block.
          if (
            error instanceof PeerTrustError &&
            (/(?:identity|certificate|not_authorized|resource_denied|use_credential)/.test(
              error.code
            ) ||
              ([401, 403].includes(error.statusCode) && error.code !== 'peer_webrtc_not_approved'))
          )
            throw error;
          if (this.directRetry.size >= 200)
            this.directRetry.delete(this.directRetry.keys().next().value!);
          this.directRetry.set(pair.id, { signature, after: Date.now() + 30000 });
        }
      }
      signal?.throwIfAborted();
      socket ??= await this.alternate.connect(current, controlOnly);
      try {
        const result = await this.platform.request({ ...input, socket });
        await record(route);
        return result;
      } finally {
        socket.destroy();
      }
    }
  }

  private readonly discoveryAttempts = new Map<string, number>();
  private readonly endpointRecoveries = new Map<string, Promise<PeerPair | null>>();
  private readonly discoveryLifetime = new AbortController();
  private nearbyVerifyWork: Promise<unknown> | undefined;
  private nearbyVerifyAt: number | null = null;
  private readonly nearbyHints = new Map<string, { endpoint: string; expires: number }>();
  /** Read-only identification of discovery candidates. A candidate is only
   * reported when the already-paired pinned certificate answers /v1/hello with
   * the paired deviceId — discovery itself never establishes identity. */
  private async nearbyVerify(
    token: string,
    request: z.infer<typeof PeerNearbyVerifySchema>
  ): Promise<{ identified: PeerNearbyIdentification[] }> {
    if (this.nearbyVerifyWork) throw new PeerTrustError('peer_transfer_busy', 409);
    const work = this.serialized(async () => {
      if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
      // The trust clock keeps the probe budget honest under a moved clock.
      const now = Date.parse(await this.trust.time());
      if (this.nearbyVerifyAt !== null && now < this.nearbyVerifyAt + 5000)
        throw new PeerTrustError('peer_rate_limited', 429);
      this.nearbyVerifyAt = now;
      const local = await this.trust.local(token);
      if (!local) throw new PeerTrustError('peer_local_auth_required', 401);
      const keys = await this.trust.key(local.deviceId);
      const pairs = (await this.trust.pairs(token)).filter(
        (pair) =>
          pair.state === 'paired' &&
          (pair.connectionPolicy?.mode !== 'relay-only' || pair.connectionPolicy.keepLan)
      );
      const identified: PeerNearbyIdentification[] = [];
      this.nearbyHints.clear();
      for (const candidate of request.candidates) {
        const endpoint = `https://${candidate.address}:${candidate.port}`;
        let localAddress: string;
        try {
          localAddress = this.destination(endpoint);
        } catch {
          continue;
        }
        for (const pair of pairs) {
          try {
            const hello = parse(
              PeerHelloSchema,
              await this.platform.request({
                endpoint,
                localAddress,
                certificate: keys.device.certificate,
                privateKey: keys.privateKey,
                peerCertificate: pair.peerCertificate,
                path: '/v1/hello',
                body: { version: 1, capabilities: [] }
              })
            );
            if (hello.deviceId !== pair.peerDeviceId) continue;
            if (pair.endpoint !== endpoint)
              this.nearbyHints.set(pair.id, { endpoint, expires: Date.now() + 75000 });
            identified.push({
              pairingId: pair.id,
              deviceId: pair.peerDeviceId,
              label: pair.label,
              endpoint,
              candidate
            });
            break;
          } catch {
            /* An unreachable or non-matching candidate stays unidentified. */
          }
        }
      }
      return { identified };
    });
    this.nearbyVerifyWork = work;
    try {
      return (await work) as { identified: PeerNearbyIdentification[] };
    } finally {
      this.nearbyVerifyWork = undefined;
    }
  }
  private recoverEndpoint(pair: PeerPair, signal?: AbortSignal): Promise<PeerPair | null> {
    signal?.throwIfAborted();
    const pending = this.endpointRecoveries.get(pair.id);
    if (pending) return pending;
    // Simultaneous directory, history and event reads wait for the same pinned identity check.
    const work = this.rediscover(pair, this.discoveryLifetime.signal).finally(() =>
      this.endpointRecoveries.delete(pair.id)
    );
    this.endpointRecoveries.set(pair.id, work);
    return work;
  }
  private async rediscover(pair: PeerPair, signal: AbortSignal): Promise<PeerPair | null> {
    if (
      !this.discovery ||
      pair.state !== 'paired' ||
      !this.configured?.settings.enabled ||
      (!this.listener && !this.options.clientOnly)
    )
      return null;
    // A mobile reader has no listener and its Wi-Fi address can change between foreground visits.
    const binding = this.options.clientOnly
      ? this.outboundNetwork(
          undefined,
          this.network.addresses().filter((address) => address.discoveryAvailable)
        )
      : this.configured.settings;
    if (!binding) return null;
    const now = Date.now();
    for (const [id, time] of this.discoveryAttempts)
      if (time + 30000 <= now) this.discoveryAttempts.delete(id);
    const hint = this.nearbyHints.get(pair.id);
    this.nearbyHints.delete(pair.id);
    const endpoints: string[] = [];
    // Recheck a recent selection with pinned TLS even during the automatic scan cooldown.
    if (hint && hint.expires > now) endpoints.push(hint.endpoint);
    else {
      if (this.discoveryAttempts.has(pair.id) || this.discoveryAttempts.size >= 200) return null;
      this.discoveryAttempts.set(pair.id, now);
      const result = await this.discovery.scan(
        { interfaceName: binding.interfaceName, address: binding.address },
        signal
      );
      for (const candidate of result.candidates
        .filter((c) => c.supportedDiscoveryVersion && c.expiresAt > new Date().toISOString())
        .slice(0, 8))
        endpoints.push(`https://${candidate.address}:${candidate.port}`);
    }
    const keys = await this.trust.key(pair.localDeviceId);
    for (const endpoint of endpoints) {
      signal?.throwIfAborted();
      if (endpoint === pair.endpoint) continue;
      try {
        const hello = parse(
          PeerHelloSchema,
          await this.platform.request({
            endpoint,
            localAddress: this.destination(endpoint),
            certificate: keys.device.certificate,
            privateKey: keys.privateKey,
            peerCertificate: pair.peerCertificate,
            path: '/v1/hello',
            body: { version: 1, capabilities: [] },
            ...(signal ? { signal } : {})
          })
        );
        if (hello.deviceId !== pair.peerDeviceId) continue;
        // Discovery only proposes an address. Pinned TLS proves the already trusted identity.
        return await this.trust.refreshVerifiedEndpoint(pair.id, pair.peerFingerprint, endpoint);
      } catch {
        signal?.throwIfAborted();
      }
    }
    return null;
  }

  async sync(token: string, pairingId: string) {
    let pair = await this.trust.owned(token, pairingId);
    if (pair.state === 'revoked') {
      if (pair.revocationPending) {
        const receipt = parse(
          PeerPairReceiptSchema,
          await this.call(pair, '/v1/pair/revoke', { version: 1, pairingId })
        );
        if (
          receipt.state !== 'revoked' ||
          receipt.pairingId !== pair.id ||
          receipt.deviceId !== pair.peerDeviceId ||
          receipt.peerDeviceId !== pair.localDeviceId
        )
          throw new PeerTrustError('peer_receipt_mismatch');
        await this.trust.revocationDelivered(token, pairingId);
      }
      return { state: 'revoked' };
    }
    // Only the requester may apply the issuer's receipt. A remote report must
    // never approve an incoming request on behalf of this device's owner.
    if (pair.direction !== 'outgoing') return { state: pair.state };
    if (
      pair.state === 'pending' &&
      !this.peerLimits.has(pair.id) &&
      !awaitingReceipt(pair, Date.parse(await this.trust.time()))
    )
      await this.hello(pair);
    if (
      pair.state === 'paired' &&
      pair.acknowledged &&
      pair.connectionPolicy?.negotiating &&
      pair.networkOffer &&
      this.alternate?.negotiate &&
      (await this.deadlineIsLive(pair.networkOffer.expiresAt))
    ) {
      await this.alternate.negotiate(pair);
      pair = await this.trust.owned(token, pair.id);
    }
    let receipt: z.infer<typeof PeerPairReceiptSchema>;
    try {
      receipt = parse(
        PeerPairReceiptSchema,
        await this.call(pair, '/v1/pair/receipt', { version: 1, pairingId })
      );
    } catch (error) {
      if (
        !(error instanceof PeerTrustError) ||
        error.code !== 'peer_pair_not_found' ||
        pair.direction !== 'outgoing' ||
        pair.state !== 'pending'
      )
        throw error;
      const retry = await this.trust.invitationForRetry(pair);
      if (
        !retry?.invitation ||
        !retry.request ||
        !(await this.deadlineIsLive(retry.invitation.expiresAt))
      )
        throw new PeerTrustError('peer_invitation_expired', 410);
      receipt = parse(
        PeerPairReceiptSchema,
        await this.call(pair, '/v1/pair/request', parse(PeerPairRequestSchema, retry.request))
      );
    }
    const wasPending = pair.state === 'pending';
    if (
      receipt.state === 'paired' &&
      pair.state === 'paired' &&
      pair.acknowledged &&
      receipt.acknowledged
    ) {
      if (
        receipt.pairingId !== pair.id ||
        receipt.deviceId !== pair.peerDeviceId ||
        receipt.peerDeviceId !== pair.localDeviceId
      )
        throw new PeerTrustError('peer_receipt_mismatch');
      return { state: pair.state };
    }
    pair = await this.trust.applyReceipt(token, pairingId, receipt);
    if (pair.state === 'revoked' && receipt.state === 'revoked') {
      // Echo only the authenticated revocation. Failure never reopens access.
      await this.call(pair, '/v1/pair/revoke', { version: 1, pairingId }).catch(() => undefined);
      await this.alternate?.refresh();
    }
    if (pair.state === 'paired') {
      if (wasPending) await this.trust.approveRemoteRoute(token, pairingId);
      await this.alternate?.refresh();
      const ack = parse(
        PeerPairReceiptSchema,
        await this.call(pair, '/v1/pair/ack', { version: 1, pairingId })
      );
      if (
        ack.pairingId !== pair.id ||
        ack.deviceId !== pair.peerDeviceId ||
        ack.peerDeviceId !== pair.localDeviceId ||
        !ack.acknowledged
      )
        throw new PeerTrustError('peer_receipt_mismatch');
      await this.trust.markAcknowledged(token, pairingId);
      if (pair.remoteRoute && this.alternate?.negotiate) {
        const live = await this.trust.owned(token, pairingId);
        if (
          live.networkOffer &&
          (wasPending ||
            (live.networkOffer.autoRenew && !live.relayRoutes?.some((r) => r.mutualAutoRenew)))
        )
          await this.alternate.negotiate(live);
      }
    }
    return { state: pair.state };
  }

  private async handle(
    deviceId: string,
    path: string,
    body: unknown,
    peer: PeerCertificate,
    remote: string,
    token: string | null
  ): Promise<unknown> {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    if (this.renewingCertificate) throw new PeerTrustError('peer_certificate_busy', 503);
    await this.trust.key(deviceId);
    switch (path) {
      case '/v1/pair/invitation': {
        const request = parse(
          z.strictObject({ secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
          body
        );
        return this.trust.resolveInvitation(deviceId, peer, request.secret, this.endpoint());
      }
      case '/v1/transports/network': {
        const request = parse(
          z.strictObject({
            version: z.literal(1),
            pairingId: z.string().refine(isEntityId),
            offer: z.unknown()
          }),
          body
        );
        const pair = await this.trust.proof(deviceId, peer, request.pairingId);
        if (!this.alternate?.exchange) throw new PeerTrustError('peer_capability_unavailable', 409);
        return this.alternate.exchange(pair, request.offer);
      }
      case '/v1/transports/webrtc': {
        if (!this.webRtc) throw new PeerTrustError('peer_webrtc_unavailable', 503);
        const ref = { pairingId: z.string().refine(isEntityId) };
        const request = parse(
          z.union([
            z.strictObject({ version: z.literal(1), ...ref, sdp: z.string().max(24000) }),
            z.strictObject({ version: z.literal(2), phase: z.literal('prepare'), ...ref }),
            z.strictObject({
              version: z.literal(2),
              phase: z.literal('offer'),
              ...ref,
              sdp: z.string().max(24000),
              generation: z.number().int().positive(),
              nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
              expiresAt: z.iso.datetime()
            })
          ]),
          body
        );
        const pair = await this.trust.proof(deviceId, peer, request.pairingId);
        const policy = await this.icePolicy(pair);
        if (policy.publicOnly !== (request.version === 2))
          throw new PeerTrustError('peer_webrtc_not_approved', 409);
        if (request.version === 2) {
          const generation = pair.connectionPolicy!.generation;
          if (request.phase === 'prepare') return { version: 2, generation };
          const sampled = await this.trust.time();
          const now = Date.parse(sampled);
          const deadline = Date.parse(request.expiresAt);
          const expired: string[] = [];
          for (const [nonce, expiry] of this.negotiations) {
            if (expiry <= now) {
              expired.push(new Date(expiry).toISOString());
              this.negotiations.delete(nonce);
            }
          }
          if (request.generation === generation && deadline <= now) expired.push(request.expiresAt);
          if (expired.length) await this.trust.checkpointExpiries?.(expired, sampled);
          const key = pair.id + ':' + request.nonce;
          if (
            request.generation !== generation ||
            deadline <= now ||
            deadline > now + 30000 ||
            this.negotiations.has(key)
          )
            throw new PeerTrustError('peer_ice_negotiation_expired', 403);
          if (this.negotiations.size >= 256) throw new PeerTrustError('peer_rate_limited', 429);
          this.negotiations.set(key, deadline);
          const sdp = await this.webRtc.answer(
            request.sdp,
            (stream) => this.acceptTransport(pair, stream, 'webrtc'),
            policy
          );
          if (!(await policy.valid!())) throw new PeerTrustError('peer_webrtc_not_approved', 409);
          return { version: 2, sdp, generation, nonce: request.nonce };
        }
        return {
          version: 1,
          sdp: await this.webRtc.answer(
            request.sdp,
            (stream) => this.acceptTransport(pair, stream, 'webrtc'),
            policy
          )
        };
      }
      case '/v1/hello': {
        if (typeof body === 'object' && body !== null && 'version' in body && body.version !== 1)
          throw new PeerTrustError('peer_version_unsupported', 409);
        const requested = parse(PeerHelloRequestSchema, body);
        return {
          version: 1,
          deviceId,
          transport: 'TLSv1.3',
          capabilities: [
            ...new Set([
              'device.status.read',
              ...(requested.capabilities ?? []).filter((capability) => {
                if (capability === 'session.attachments')
                  return this.sessionAccess?.attachmentsAvailable === true;
                if (capability === 'agent-groups.read') return Boolean(this.agentGroups);
                if (capability === 'session.access') return Boolean(this.sessionAccess);
                if (capability === 'resource.sync') return Boolean(this.syncResources);
                if (capability === 'resource.handoff') return Boolean(this.handoffResources);
                if (capability === 'task.continuation')
                  return this.tasks?.continuationAvailable === true;
                if (capability.startsWith('task.')) return Boolean(this.tasks);
                return Boolean(this.files);
              })
            ])
          ],
          limits: {
            ...(requested.capabilities?.includes('session.attachments') &&
            this.sessionAccess?.attachmentsAvailable
              ? { attachmentRequestBytes: 393216 }
              : {}),
            requestBytes: 32768,
            responseBytes: 65536,
            concurrency: 32,
            ...(requested.capabilities?.includes('session.access') && this.sessionAccess
              ? { sessionResponseBytes: this.platform.sessionResponseBytes ?? 1048576 }
              : {})
          }
        };
      }
      case '/v1/pair/request': {
        const input = parse(PeerPairRequestSchema, body);
        const endpoint = input.replyPort ? `https://${remote}:${input.replyPort}` : null;
        if (endpoint) this.destination(endpoint);
        return this.trust.receive(deviceId, peer, input, endpoint);
      }
      case '/v1/pair/receipt':
        return this.trust.receipt(deviceId, peer, parse(PeerPairRefSchema, body).pairingId);
      case '/v1/pair/ack':
        return this.trust.acknowledge(deviceId, peer, parse(PeerPairRefSchema, body).pairingId);
      case '/v1/pair/revoke':
        return this.trust.receiveRevocation(
          deviceId,
          peer,
          parse(PeerPairRefSchema, body).pairingId
        );
      case '/v1/grants': {
        const request = parse(PeerGrantQuerySchema, body);
        return (await this.authorization.visible(deviceId, peer, request.pairingId)).filter(
          (g) => g.action === (request.action ?? 'device.status.read')
        );
      }
      case '/v1/credentials': {
        const input = parse(PeerCredentialRequestSchema, body);
        return this.authorization.issue(deviceId, peer, input.pairingId, input.grantId);
      }
      case '/v1/resources/groups': {
        const input = parse(groupPageRequest, body);
        const read = this.agentGroups;
        if (!read) throw new PeerTrustError('peer_operation_unavailable', 404);
        if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
        const authorize = () =>
          this.authorization.authorize(
            deviceId,
            peer,
            token,
            input.resourceId,
            'agent-groups.read'
          );
        await authorize();
        const { device } = await this.trust.key(deviceId);
        const page = agentGroupPage(await read(device.ownerId), input.cursor);
        await authorize();
        if (this.agentGroups !== read) throw new PeerTrustError('peer_operation_unavailable', 404);
        return page;
      }
      case '/v1/resources/status': {
        const input = parse(PeerResourceRequestSchema, body);
        if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
        await this.authorization.authorize(deviceId, peer, token, input.resourceId, input.action);
        const local = (await this.trust.key(deviceId)).device;
        return { version: 1, deviceId: local.deviceId, label: local.label, transport: 'TLSv1.3' };
      }
      default:
        if (this.sessionAccess && path.startsWith('/v1/sessions/'))
          return this.sessionAccess.remote(deviceId, peer, path, body, token);
        if (this.handoffResources && path.startsWith('/v1/handoff/'))
          return this.handoffResources.remote(deviceId, peer, path, body, token);
        if (this.syncResources && path.startsWith('/v1/sync/'))
          return this.syncResources.remote(deviceId, peer, path, body, token);
        if (this.tasks && path.startsWith('/v1/tasks/'))
          return this.tasks.remote(deviceId, peer, path, body, token);
        if (this.files && path.startsWith('/v1/files/'))
          return this.files.remote(deviceId, peer, path, body, token);
        throw new PeerTrustError('peer_operation_unavailable', 404);
    }
  }

  async close() {
    for (const stream of this.bootstrapStreams) stream.destroy();
    this.closed = true;
    this.discoveryLifetime.abort();
    for (const stream of this.rtcStreams) stream.destroy();
    await this.webRtc?.close();
    await this.alternate?.close();
    await Promise.allSettled(
      [...this.relayOpening.values()].map(async (opening) => (await opening).close())
    );
    this.relayListeners.clear();
    this.relayOpening.clear();
    await this.files?.close();
    await this.tail;
    await this.stop();
    await Promise.allSettled(this.commands);
  }
}
