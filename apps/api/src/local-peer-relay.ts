import type { Duplex } from 'node:stream';
import {
  PeerRelayClient,
  resolvePeerStun,
  type PeerConnectionsService,
  type PeerAlternateTransport
} from '@keeco/connections';
import {
  PeerTrustError,
  type AccountConnection,
  type OutboundCredentialPort,
  type PeerPair,
  type SqliteAccountConnections
} from '@keeco/identity';
import { verifyConnectionInstance } from '@keeco/execution-plane/portable';
import {
  peerConnectionReference,
  type PeerConnectionReference,
  PeerRemoteInviteSchema,
  PeerRemoteJoinSchema,
  PeerRemoteInvitationSchema,
  type PeerNetworkService
} from '@keeco/contracts';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { readPeerCertificate, peerTlsRequest } from '@keeco/connections';
import { z } from 'zod';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';

type ConnectivityDependencies = {
  peer: PeerConnectionsService;
  links: SqliteAccountConnections;
  credentials: OutboundCredentialPort;
  database?: Pick<SqliteDatabase, 'writeRevision'>;
};
const networkOfferSchema = z.strictObject({
  instanceId: z.uuidv7(),
  deviceId: z.uuidv7(),
  baseUrl: z.string().url().max(300),
  expiresAt: z.iso.datetime()
});
const REVOCATION_WINDOW_MS = 600_000;

function revocationDeadlineIso(pair: PeerPair): string | undefined {
  if (pair.state !== 'revoked' || !pair.updatedAt) return undefined;
  const at = Date.parse(pair.updatedAt) + REVOCATION_WINDOW_MS;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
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

/** Device connection plugin lifecycle; original identity stores own consent and credentials. */
export class LocalPeerRelay implements PeerAlternateTransport {
  private readonly invitationSockets = new Set<Duplex>();
  private readonly resolvingConnections = new Map<string, number>();
  private readonly clients = new Map<string, { client: PeerRelayClient; signature: string }>();
  private readonly streams = new Set<{
    socket: Duplex;
    pairId: string;
    connectionId: string;
    remoteDeviceId: string;
    pending?: boolean;
    controlOnly?: boolean;
  }>();
  private readonly timer: ReturnType<typeof setInterval>;
  private refreshWork: Promise<void> | undefined;
  private readonly reconnectWork = new Map<PeerRelayClient, Promise<void>>();
  private refreshQueued: Promise<void> | undefined;
  private localStateEpoch = 0;
  private idleSnapshot:
    | {
        writeRevision: number;
        localStateEpoch: number;
        trustNowMs: number;
        nextExpiryAtMs: number;
      }
    | undefined;
  private closed = false;
  constructor(private readonly deps: ConnectivityDependencies) {
    this.timer = setInterval(() => {
      void this.refreshOnInterval().catch(() => undefined);
    }, 1000);
    this.timer.unref();
  }
  private async facts() {
    const local = await this.deps.peer.trust.hostDevice();
    if (!local) {
      const trustTime = await this.deps.peer.trust.trustTime();
      return {
        pairs: [] as PeerPair[],
        links: [] as AccountConnection[],
        now: trustTime.effective,
        trustTime
      };
    }
    const [pairs, links, trustTime] = await Promise.all([
      this.deps.peer.trust.pairsForOwner(local.ownerId),
      this.deps.links.list(local.ownerId),
      this.deps.peer.trust.trustTime()
    ]);
    return { pairs, links, now: trustTime.effective, trustTime };
  }
  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.refreshQueued) return this.refreshQueued;
    if (this.refreshWork) {
      const runQueued = () => {
        this.refreshQueued = undefined;
        return this.refresh();
      };
      return (this.refreshQueued = this.refreshWork.then(runQueued, runQueued));
    }
    return (this.refreshWork = this.refreshOnce().finally(() => {
      this.refreshWork = undefined;
    }));
  }
  private refreshOnInterval(): Promise<void> {
    if (this.closed) return Promise.resolve();
    // Sample before dirty-tick or in-flight short-circuits so a clock rollback during facts() keeps the floor latched.
    const sampledNowMs = this.deps.peer.trust.sampleNowMs();
    if (this.refreshWork) return this.refreshWork;
    const snapshot = this.idleSnapshot;
    const database = this.deps.database;
    if (
      snapshot !== undefined &&
      database !== undefined &&
      database.writeRevision() === snapshot.writeRevision &&
      this.localStateEpoch === snapshot.localStateEpoch &&
      !this.deps.peer.trust.hasPendingFloorCheckpoint() &&
      Math.max(snapshot.trustNowMs, sampledNowMs) < snapshot.nextExpiryAtMs
    ) {
      for (const { client } of this.clients.values()) this.ensureStarted(client);
      return Promise.resolve();
    }
    return this.refresh();
  }
  private ensureStarted(client: PeerRelayClient): void {
    if (this.closed || this.reconnectWork.has(client)) return;
    const work = client
      .start()
      .catch(() => undefined)
      .finally(() => {
        this.reconnectWork.delete(client);
      });
    this.reconnectWork.set(client, work);
  }
  /** Live TURN entries from connected v4 relay clients; memory only. */
  iceServers(): import('@keeco/connections').PeerRelayIceServer[] {
    const servers: import('@keeco/connections').PeerRelayIceServer[] = [];
    for (const entry of this.clients.values())
      for (const ice of entry.client.iceServers) {
        if (servers.some((existing) => existing.urls === ice.urls)) continue;
        servers.push(ice);
      }
    return servers;
  }
  private async refreshOnce() {
    this.idleSnapshot = undefined;
    const localStateEpoch = this.localStateEpoch;
    const startedRevision = this.deps.database?.writeRevision();
    const facts = await this.facts();
    const expiredDeadlines: string[] = [];
    const windows = await this.deps.peer.trust.remoteWindows({
      collectExpired: expiredDeadlines,
      trustTime: facts.trustTime
    });
    const trustNowMs = Date.parse(facts.now);
    let nextExpiryAtMs = Infinity;
    const trackExpiry = (deadline: string | null | undefined): boolean => {
      if (!deadline) return false;
      const at = Date.parse(deadline);
      if (!Number.isFinite(at)) return false;
      if (at <= trustNowMs) {
        expiredDeadlines.push(new Date(at).toISOString());
        return false;
      }
      nextExpiryAtMs = Math.min(nextExpiryAtMs, at);
      return true;
    };
    const livePending = new Set<string>();
    const liveOffers = new Set<string>();
    for (const p of facts.pairs) {
      if (p.state === 'pending') {
        const invitationLive = trackExpiry(p.expiresAt);
        const routeLive = trackExpiry(p.remoteRoute?.expiresAt);
        if (invitationLive && routeLive) livePending.add(p.id);
      } else if (p.state === 'paired') {
        if (trackExpiry(p.networkOffer?.expiresAt)) liveOffers.add(p.id);
        trackExpiry(p.webRtcExpiresAt);
      } else if (p.state === 'revoked') {
        trackExpiry(revocationDeadlineIso(p));
      }
    }
    const liveWindows = windows.filter((w) => {
      const invitationLive = trackExpiry(w.expiresAt);
      const routeLive = trackExpiry(w.routeExpiresAt);
      return invitationLive && routeLive;
    });
    const routes = facts.pairs
      .filter((p) => p.state === 'paired' || this.revocationWindow(p, facts.now))
      .flatMap((pair) =>
        (pair.relayRoutes ?? [])
          .filter((r) => trackExpiry(r.expiresAt))
          .map((route) => ({ pair, route }))
      );
    for (const stream of this.streams) {
      if (
        !(stream.pending && livePending.has(stream.pairId)) &&
        !routes.some(
          (r) =>
            r.pair.id === stream.pairId &&
            (r.pair.state === 'paired' || stream.controlOnly) &&
            r.route.connectionId === stream.connectionId &&
            r.route.remoteDeviceId === stream.remoteDeviceId
        )
      )
        stream.socket.destroy();
    }
    const enabled = facts.links.filter(
      (c) =>
        c.state === 'connected' &&
        c.instanceId &&
        c.deviceId &&
        ((this.resolvingConnections.get(c.id) ?? 0) > 0 ||
          routes.some(
            (r) => r.route.connectionId === c.id && r.route.instanceId === c.instanceId
          ) ||
          liveWindows.some((w) => w.connectionId === c.id && w.instanceId === c.instanceId) ||
          facts.pairs.some(
            (p) =>
              livePending.has(p.id) &&
              p.remoteRoute?.connectionId === c.id &&
              p.remoteRoute.instanceId === c.instanceId
          ) ||
          facts.pairs.some(
            (p) =>
              liveOffers.has(p.id) &&
              p.networkOffer?.connectionId === c.id &&
              p.networkOffer.instanceId === c.instanceId
          ))
    );
    for (const [id, entry] of this.clients) {
      if (!enabled.some((c) => c.id === id && JSON.stringify(c) === entry.signature)) {
        entry.client.close();
        this.clients.delete(id);
      }
    }
    const preCheckpointRev = this.deps.database?.writeRevision();
    const checkpointChanges = await this.deps.peer.trust.checkpointExpiries(
      expiredDeadlines,
      facts.trustTime
    );
    const postCheckpointRev = this.deps.database?.writeRevision();
    if (this.closed) return;
    const reconciled = await Promise.allSettled(
      enabled.map(async (connection) => {
        let entry = this.clients.get(connection.id);
        if (!entry) {
          const client = new PeerRelayClient(
            {
              baseUrl: connection.baseUrl,
              instanceId: connection.instanceId!,
              deviceId: connection.deviceId!,
              credential: async () => {
                const live = (await this.deps.links.list(connection.ownerId)).find(
                  (c) => c.id === connection.id
                );
                if (
                  !live ||
                  live.state !== 'connected' ||
                  live.instanceId !== connection.instanceId ||
                  live.deviceId !== connection.deviceId
                )
                  throw new PeerTrustError('peer_relay_revoked');
                await verifyConnectionInstance(live);
                const proof = await this.deps.credentials.outboundCredentialOf(live.targetScope);
                if (proof?.kind !== 'ok')
                  throw new PeerTrustError('peer_relay_credential_unavailable');
                return proof.deviceKey;
              }
            },
            async (sourceDeviceId, open, bootstrap, controlOnly) => {
              if (bootstrap) {
                const validWindow = async () => {
                  if (this.closed) return undefined;
                  const live = (await this.deps.links.list(connection.ownerId)).find(
                    (c) => c.id === connection.id
                  );
                  if (
                    live?.state !== 'connected' ||
                    live.instanceId !== connection.instanceId ||
                    live.baseUrl !== connection.baseUrl
                  )
                    return undefined;
                  const window = (await this.deps.peer.trust.remoteWindows()).find(
                    (w) =>
                      w.invitationId === bootstrap.invitationId &&
                      w.connectionId === connection.id &&
                      w.instanceId === connection.instanceId &&
                      w.ticketHash === this.deps.peer.trust.crypto.sha256Hex(bootstrap.ticket)
                  );
                  if (!window) return undefined;
                  if (window.consumedPairId) {
                    const pair = await this.deps.peer.trust.pair(window.consumedPairId);
                    if (
                      pair.remoteRoute?.remoteDeviceId !== sourceDeviceId ||
                      ['revoked', 'rejected'].includes(pair.state)
                    )
                      return undefined;
                  }
                  return window;
                };
                const window = await validWindow();
                if (!window) return;
                const socket = await open();
                await this.deps.peer.acceptBootstrap(socket, window, sourceDeviceId, async () =>
                  Boolean(await validWindow())
                );
                return;
              }
              const current = await this.facts();
              const nowMs = Date.parse(current.now);
              const pair = current.pairs.find(
                (p) =>
                  (p.state === 'paired' ||
                    (controlOnly && this.revocationWindow(p, current.now))) &&
                  p.relayRoutes?.some(
                    (r) =>
                      r.connectionId === connection.id &&
                      r.instanceId === connection.instanceId &&
                      r.remoteDeviceId === sourceDeviceId &&
                      Date.parse(r.expiresAt) > nowMs
                  )
              );
              if (!pair) {
                const expired: string[] = [];
                for (const p of current.pairs) {
                  const matchingRoutes = (p.relayRoutes ?? []).filter(
                    (r) =>
                      r.connectionId === connection.id &&
                      r.instanceId === connection.instanceId &&
                      r.remoteDeviceId === sourceDeviceId
                  );
                  if (!matchingRoutes.length) continue;
                  if (p.state === 'paired') {
                    for (const r of matchingRoutes)
                      if (Date.parse(r.expiresAt) <= nowMs) expired.push(r.expiresAt);
                  } else if (p.state === 'revoked' && controlOnly) {
                    const revIso = revocationDeadlineIso(p);
                    if (revIso && revIso <= current.now) expired.push(revIso);
                    for (const r of matchingRoutes)
                      if (Date.parse(r.expiresAt) <= nowMs) expired.push(r.expiresAt);
                  }
                }
                await this.deps.peer.trust.checkpointExpiries(expired, current.trustTime);
                return;
              }
              const socket = await open();
              this.track(socket, pair.id, connection.id, sourceDeviceId, false, controlOnly);
              await this.deps.peer.acceptTransport(pair, socket, controlOnly ? 'control' : 'relay');
            }
          );
          entry = { client, signature: JSON.stringify(connection) };
          this.clients.set(connection.id, entry);
        }
        return entry.client;
      })
    );
    for (const result of reconciled)
      if (result.status === 'fulfilled') this.ensureStarted(result.value);
    const finalRevision = this.deps.database?.writeRevision();
    if (startedRevision !== undefined && Number.isFinite(trustNowMs)) {
      const stableRevision =
        preCheckpointRev === startedRevision &&
        postCheckpointRev === startedRevision + checkpointChanges &&
        finalRevision === postCheckpointRev
          ? postCheckpointRev
          : startedRevision;
      this.idleSnapshot = {
        writeRevision: stableRevision,
        localStateEpoch,
        trustNowMs,
        nextExpiryAtMs
      };
    }
  }
  private async service(token: string, connectionId: string) {
    const { ownerId } = await this.deps.peer.trust.session(token);
    const connection = (await this.deps.links.list(ownerId)).find((c) => c.id === connectionId);
    if (
      !connection ||
      connection.state !== 'connected' ||
      !connection.deviceId ||
      !connection.instanceId
    )
      throw new PeerTrustError('peer_remote_service_required', 409);
    await verifyConnectionInstance(connection);
    return { ...connection, deviceId: connection.deviceId, instanceId: connection.instanceId };
  }
  async resolveInvitation(
    token: string,
    reference: PeerConnectionReference,
    connectionId?: string
  ): Promise<unknown> {
    if (
      this.closed ||
      [...this.resolvingConnections.values()].reduce((sum, count) => sum + count, 0) >= 8
    )
      throw new PeerTrustError('peer_service_unavailable', 503);
    if (!reference.relay) throw new PeerTrustError('peer_invitation_invalid', 400);
    const { ownerId } = await this.deps.peer.trust.session(token);
    const candidate =
      connectionId ??
      (await this.deps.links.list(ownerId)).find(
        (c) => c.state === 'connected' && c.baseUrl === reference.endpoint
      )?.id;
    if (!candidate) throw new PeerTrustError('peer_remote_service_required', 409);
    const connection = await this.service(token, candidate);
    if (connection.baseUrl !== reference.endpoint)
      throw new PeerTrustError('peer_remote_service_mismatch', 409);
    const local = await this.deps.peer.ensureIdentity(token);
    const keys = await this.deps.peer.trust.key(local.deviceId);
    if (
      this.closed ||
      [...this.resolvingConnections.values()].reduce((sum, count) => sum + count, 0) >= 8
    )
      throw new PeerTrustError('peer_service_unavailable', 503);
    this.resolvingConnections.set(
      connection.id,
      (this.resolvingConnections.get(connection.id) ?? 0) + 1
    );
    this.localStateEpoch++;
    let socket: Duplex | undefined;
    try {
      await this.refresh();
      const client = this.clients.get(connection.id)?.client;
      if (!client) throw new PeerTrustError('peer_relay_unavailable', 503);
      await client.start();
      if (!client.bootstrapSupported) throw new PeerTrustError('peer_remote_upgrade_required', 409);
      socket = await client.connect(reference.relay.deviceId, {
        invitationId: reference.relay.invitationId,
        ticket: reference.relay.ticket
      });
      if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
      this.invitationSockets.add(socket);
      const value = PeerRemoteInvitationSchema.parse(
        await peerTlsRequest({
          endpoint: 'https://127.0.0.1:1',
          socket,
          certificate: local.certificate,
          privateKey: keys.privateKey,
          peerFingerprint: reference.fingerprint,
          path: '/v1/pair/invitation',
          body: { secret: reference.secret, ticket: reference.relay.ticket }
        })
      );
      const live = await this.service(token, candidate);
      if (
        live.instanceId !== connection.instanceId ||
        value.relay.instanceId !== live.instanceId ||
        value.relay.baseUrl !== live.baseUrl
      )
        throw new PeerTrustError('peer_remote_service_mismatch', 409);
      return value;
    } finally {
      if (socket) {
        this.invitationSockets.delete(socket);
        socket.destroy();
      }
      const count = (this.resolvingConnections.get(connection.id) ?? 1) - 1;
      if (count) this.resolvingConnections.set(connection.id, count);
      else this.resolvingConnections.delete(connection.id);
      this.localStateEpoch++;
      await this.refresh();
    }
  }

  async command(token: string, action: string, input: unknown): Promise<unknown> {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    const { ownerId } = await this.deps.peer.trust.session(token);
    if (action === 'remote-configure') {
      const parsed = z
        .strictObject({
          pairingId: z.uuidv7(),
          connectionId: z.uuidv7().nullable(),
          ttlSeconds: z.number().int().min(60).max(86400),
          mode: z.enum(['direct-preferred', 'relay-only']).default('relay-only')
        })
        .safeParse(input);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const request = parsed.data;
      if (!request.connectionId) {
        await this.deps.peer.trust.configureNetworkOffer(token, request.pairingId, null);
        await this.refresh();
        return { saved: true, ready: false };
      }
      const connection = await this.service(token, request.connectionId);
      const offer = {
        connectionId: connection.id,
        instanceId: connection.instanceId,
        deviceId: connection.deviceId,
        baseUrl: connection.baseUrl,
        expiresAt: new Date(
          Date.parse(await this.deps.peer.trust.time()) + request.ttlSeconds * 1000
        ).toISOString()
      };
      let policy: {
        mode: 'direct-preferred' | 'relay-only';
        interfaceName?: string;
        stun?: [string, number];
      } = { mode: request.mode };
      if (request.mode === 'direct-preferred') {
        const interfaceName = this.deps.peer.directInterface();
        // Learn the operator's service only over the original authenticated connection.
        // Starting a control socket is covered by the already approved connection service.
        const existing = this.clients.get(connection.id)?.client;
        const current =
          existing ??
          new PeerRelayClient(
            {
              baseUrl: connection.baseUrl,
              instanceId: connection.instanceId,
              deviceId: connection.deviceId,
              credential: async () => {
                const proof = await this.deps.credentials.outboundCredentialOf(
                  connection.targetScope
                );
                if (proof?.kind !== 'ok')
                  throw new PeerTrustError('peer_relay_credential_unavailable');
                return proof.deviceKey;
              }
            },
            async () => {}
          );
        let server: string | undefined;
        try {
          await current.start();
          if (!current.controlSupported)
            throw new PeerTrustError('peer_remote_upgrade_required', 409);
          server = current.stunServers[0];
        } finally {
          if (!existing) current.close();
        }
        const stun = server
          ? ([...(await resolvePeerStun(server))] as [string, number])
          : undefined;
        // TURN credentials are never persisted with the offer; the live policy
        // resolves them again from the relay control channel via iceServers().
        policy = { mode: request.mode, interfaceName, ...(stun ? { stun } : {}) };
      }
      await this.deps.peer.trust.configureNetworkOffer(token, request.pairingId, offer, policy);
      await this.refresh();
      const pair = await this.deps.peer.trust.owned(token, request.pairingId);
      const { connectionId: _connectionId, ...wire } = offer;
      let result: unknown;
      try {
        result = await this.deps.peer.call(pair, '/v1/transports/network', {
          version: 1,
          pairingId: pair.id,
          offer: wire
        });
      } catch (error) {
        if (
          error instanceof PeerTrustError &&
          [
            'peer_tls_connection_failed',
            'peer_transport_unavailable',
            'peer_relay_unavailable',
            'peer_endpoint_unavailable',
            'peer_endpoint_outside_interface'
          ].includes(error.code)
        )
          return { saved: true, ready: false };
        throw error;
      }
      const response = z.strictObject({ offer: networkOfferSchema.nullable() }).safeParse(result);
      if (!response.success) throw new PeerTrustError('peer_response_invalid', 502);
      if (response.data.offer)
        await this.deps.peer.trust.acceptNetworkOffer(pair.id, response.data.offer);
      await this.refresh();
      return {
        saved: true,
        ready: Boolean((await this.deps.peer.trust.pair(pair.id)).relayRoutes?.length)
      };
    }
    if (action === 'remote-services') {
      if (!z.strictObject({}).safeParse(input).success)
        throw new PeerTrustError('peer_request_invalid', 400);
      const services: PeerNetworkService[] = (await this.deps.links.list(ownerId))
        .filter((c) => c.state === 'connected' && c.instanceId && c.deviceId)
        .map((c) => ({
          id: c.id,
          name: new URL(c.baseUrl).host,
          baseUrl: c.baseUrl,
          instanceId: c.instanceId!
        }));
      return { services };
    }
    if (action === 'remote-invite') {
      const parsed = PeerRemoteInviteSchema.safeParse(input);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const connection = await this.service(token, parsed.data.connectionId);
      await this.deps.peer.ensureIdentity(token, parsed.data.label);
      const invitation = await this.deps.peer.trust.inviteRemote(
        token,
        {
          connectionId: connection.id,
          instanceId: connection.instanceId,
          deviceId: connection.deviceId,
          baseUrl: connection.baseUrl
        },
        parsed.data.ttlSeconds
      );
      await this.refresh();
      const client = this.clients.get(connection.id)?.client;
      if (!client) throw new PeerTrustError('peer_relay_unavailable', 503);
      try {
        await client.start();
        if (!client.bootstrapSupported)
          throw new PeerTrustError('peer_remote_upgrade_required', 409);
      } catch (error) {
        await this.deps.peer.trust.cancelInvites(token);
        if (error instanceof PeerTrustError) throw error;
        throw new PeerTrustError('peer_relay_unavailable', 503);
      }
      return {
        qrCode: peerConnectionReference({
          endpoint: invitation.relay.baseUrl,
          fingerprint: readPeerCertificate(invitation.certificate).fingerprint,
          secret: invitation.secret,
          relay: {
            invitationId: invitation.invitationId,
            deviceId: invitation.relay.deviceId,
            ticket: invitation.relay.ticket
          }
        }),
        code: encodeBase64Text(new TextEncoder().encode(JSON.stringify(invitation)))
          .replaceAll('+', '-')
          .replaceAll('/', '_')
          .replace(/=+$/, ''),
        expiresAt: invitation.expiresAt
      };
    }
    if (action === 'remote-join') {
      const parsed = PeerRemoteJoinSchema.safeParse(input);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const value = await this.deps.peer.resolveInvitationCode(
        token,
        parsed.data.code,
        parsed.data.connectionId
      );
      const decoded = PeerRemoteInvitationSchema.safeParse(value);
      if (!decoded.success) throw new PeerTrustError('peer_invitation_invalid', 400);
      const invitation = decoded.data;
      const peer = readPeerCertificate(invitation.certificate);
      if (peer.deviceId !== invitation.deviceId)
        throw new PeerTrustError('peer_certificate_mismatch');
      const connection = await this.service(token, parsed.data.connectionId);
      if (
        connection.instanceId !== invitation.relay.instanceId ||
        connection.baseUrl !== invitation.relay.baseUrl
      )
        throw new PeerTrustError('peer_remote_service_mismatch', 409);
      await this.deps.peer.ensureIdentity(token);
      const now = await this.deps.peer.trust.time();
      const pair = await this.deps.peer.trust.begin(token, invitation, peer, null, {
        connectionId: connection.id,
        instanceId: connection.instanceId,
        baseUrl: connection.baseUrl,
        remoteDeviceId: invitation.relay.deviceId,
        expiresAt: new Date(Date.parse(now) + parsed.data.ttlSeconds * 1000).toISOString()
      });
      await this.refresh();
      await this.deps.peer.sync(token, pair.id);
      return { pairingId: pair.id };
    }
    throw new PeerTrustError('peer_operation_unavailable', 404);
  }
  async exchange(pair: PeerPair, input: unknown) {
    const parsed = networkOfferSchema.safeParse(input);
    if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
    const local = (await this.deps.peer.trust.pair(pair.id)).networkOffer;
    if (!local) return { offer: null };
    const trustTime = await this.deps.peer.trust.trustTime();
    if (Date.parse(local.expiresAt) <= Date.parse(trustTime.effective)) {
      await this.deps.peer.trust.checkpointExpiries([local.expiresAt], trustTime);
      return { offer: null };
    }
    const device = await this.deps.peer.trust.hostDevice();
    if (!device) return { offer: null };
    const link = (await this.deps.links.list(device.ownerId)).find(
      (c) =>
        c.id === local.connectionId &&
        c.instanceId === local.instanceId &&
        c.deviceId === local.deviceId &&
        c.baseUrl === local.baseUrl &&
        c.state === 'connected'
    );
    if (
      !link ||
      local.instanceId !== parsed.data.instanceId ||
      local.baseUrl !== parsed.data.baseUrl
    )
      return { offer: null };
    await this.deps.peer.trust.acceptNetworkOffer(pair.id, parsed.data);
    await this.refresh();
    const { connectionId: _connectionId, ...wire } = local;
    return { offer: wire };
  }
  async connectPending(pair: PeerPair): Promise<Duplex> {
    await this.refresh();
    const current = await this.deps.peer.trust.pair(pair.id);
    const route = current.remoteRoute;
    const retry = await this.deps.peer.trust.invitationForRetry(current);
    const trustTime = await this.deps.peer.trust.trustTime();
    const nowMs = Date.parse(trustTime.effective);
    if (
      current.state !== 'pending' ||
      !route ||
      Date.parse(route.expiresAt) <= nowMs ||
      retry?.invitation.version !== 2 ||
      Date.parse(retry.invitation.expiresAt) <= nowMs
    ) {
      if (current.state === 'pending')
        await this.deps.peer.trust.checkpointExpiries(
          [route?.expiresAt, retry?.invitation.expiresAt],
          trustTime
        );
      throw new PeerTrustError('peer_invitation_expired', 410);
    }
    const entry = this.clients.get(route.connectionId);
    if (
      !entry ||
      entry.client.connection.instanceId !== route.instanceId ||
      entry.client.connection.baseUrl !== route.baseUrl
    )
      throw new PeerTrustError('peer_relay_unavailable', 503);
    const socket = await entry.client.connect(route.remoteDeviceId, {
      invitationId: retry.invitation.invitationId,
      ticket: retry.invitation.relay.ticket
    });
    this.track(socket, pair.id, route.connectionId, route.remoteDeviceId, true);
    return socket;
  }
  private track(
    socket: Duplex,
    pairId: string,
    connectionId: string,
    remoteDeviceId: string,
    pending = false,
    controlOnly = false
  ) {
    const tracked = { socket, pairId, connectionId, remoteDeviceId, pending, controlOnly };
    this.streams.add(tracked);
    this.localStateEpoch++;
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.streams.delete(tracked);
      this.localStateEpoch++;
    });
    if (this.closed) socket.destroy();
  }
  private revocationWindow(pair: PeerPair, now: string): boolean {
    const deadline = revocationDeadlineIso(pair);
    return deadline !== undefined && Date.parse(deadline) > Date.parse(now);
  }
  async connect(pair: PeerPair, controlOnly = false): Promise<Duplex> {
    await this.refresh();
    const facts = await this.facts();
    const current = facts.pairs.find((p) => p.id === pair.id);
    const live =
      current &&
      (current.state === 'paired' || (controlOnly && this.revocationWindow(current, facts.now)))
        ? current
        : undefined;
    const expired: string[] = [];
    if (!live && current?.state === 'revoked' && controlOnly) {
      const revIso = revocationDeadlineIso(current);
      if (revIso && revIso <= facts.now) expired.push(revIso);
    }
    const trustNowMs = Date.parse(facts.now);
    const routes = (live?.relayRoutes ?? []).filter((route) => {
      const at = Date.parse(route.expiresAt);
      if (at <= trustNowMs) expired.push(route.expiresAt);
      return at > trustNowMs;
    });
    await this.deps.peer.trust.checkpointExpiries(expired, facts.trustTime);
    for (const route of routes) {
      const entry = this.clients.get(route.connectionId);
      if (!entry || entry.client.connection.instanceId !== route.instanceId) continue;
      try {
        const socket = await entry.client.connect(route.remoteDeviceId, undefined, controlOnly);
        this.track(socket, pair.id, route.connectionId, route.remoteDeviceId, false, controlOnly);
        return socket;
      } catch (error) {
        if (error instanceof PeerTrustError && error.statusCode !== 503) throw error;
        /* Try only another explicitly approved relay to the same paired device. */
      }
    }
    throw new PeerTrustError('peer_relay_unavailable', 503);
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.invitationSockets) socket.destroy();
    clearInterval(this.timer);
    for (const entry of this.clients.values()) entry.client.close();
    await Promise.allSettled([
      this.refreshWork,
      this.refreshQueued,
      ...this.reconnectWork.values()
    ]);
    for (const entry of this.clients.values()) entry.client.close();
    for (const stream of this.streams) stream.socket.destroy();
    this.clients.clear();
  }
}
