import { localSessionHash } from './local-session-token.js';
import {
  StorageEngineError,
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type StorageEngine
} from '@keeco/storage/driver';
import {
  requireDefaultIdentityCrypto,
  assertIdentityCryptoShape,
  type IdentityCryptoPort
} from './platform-crypto.js';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import type { OutboundCredentialSealer } from './device-trust.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';
import {
  checkpointObservedExpiries,
  effectiveTrustNow,
  hasPendingFloorCheckpoint,
  observedFloorMs,
  sampleTrustNowMs,
  trustFloorBump,
  type EffectiveTrustTime
} from './trust-clock.js';
import {
  PeerTrustError,
  canRequestPeerRenewal,
  type LocalPeerDevice,
  type PeerCertificate,
  type PeerInvitation,
  type PeerAnyInvitation,
  type PeerRemoteInvitation,
  type PeerRemoteRoute,
  type PeerRemoteWindow,
  type PeerNetworkOffer,
  type PeerListenerSettings,
  type PeerPair,
  type PeerPairReceipt,
  type PeerRelayRoute,
  type PeerPairRequest
} from './peer-trust.js';

const aad = (id: string) => new TextEncoder().encode(`identity-peer:${id}`);
const schema = `
CREATE TABLE identity_peer_devices (
 id TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE REFERENCES identity_accounts(id),
 label TEXT NOT NULL, certificate TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
 private_key_sealed TEXT NOT NULL, settings TEXT, created_at TEXT NOT NULL);
CREATE TABLE identity_peer_invitations (
 id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES identity_peer_devices(id),
 secret_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, consumed_pair_id TEXT,
 revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE identity_peer_pairings (
 id TEXT PRIMARY KEY, local_device_id TEXT NOT NULL REFERENCES identity_peer_devices(id),
 invitation_id TEXT NOT NULL, peer_device_id TEXT NOT NULL, peer_certificate TEXT NOT NULL,
 peer_fingerprint TEXT NOT NULL, label TEXT NOT NULL, endpoint TEXT,
 direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),
 state TEXT NOT NULL CHECK(state IN ('pending','paired','rejected','revoked')),
 expires_at TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
 revocation_pending INTEGER NOT NULL DEFAULT 0, invitation_sealed TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(local_device_id,invitation_id));
CREATE UNIQUE INDEX identity_peer_active ON identity_peer_pairings(local_device_id,peer_device_id)
 WHERE state='paired';
CREATE TABLE identity_peer_grants (
 id TEXT PRIMARY KEY, pairing_id TEXT NOT NULL REFERENCES identity_peer_pairings(id),
 resource_id TEXT NOT NULL REFERENCES identity_peer_devices(id), action TEXT NOT NULL,
 purpose TEXT NOT NULL, expires_at TEXT NOT NULL, revision INTEGER NOT NULL,
 revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE identity_peer_use_credentials (
 id TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES identity_peer_grants(id),
 token_hash TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, grant_revision INTEGER NOT NULL,
 expires_at TEXT NOT NULL);
`;

export const peerGrantsTable = defineTable({
  name: 'identity_peer_grants',
  columns: {
    id: { type: 'text', primaryKey: true },
    pairing_id: { type: 'text' },
    resource_id: { type: 'text' },
    action: { type: 'text' },
    purpose: { type: 'text' },
    expires_at: { type: 'timestamp' },
    revision: { type: 'integer' },
    revoked_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    scope_json: { type: 'json' }
  }
});

type Row = Record<string, string | number | null | Uint8Array>;
const localOf = (r: Row): LocalPeerDevice => ({
  deviceId: String(r.id),
  ownerId: String(r.owner_id),
  label: String(r.label),
  certificate: String(r.certificate),
  fingerprint: String(r.fingerprint)
});
const pairOf = (r: Row): PeerPair => ({
  id: String(r.id),
  localDeviceId: String(r.local_device_id),
  invitationId: String(r.invitation_id),
  peerDeviceId: String(r.peer_device_id),
  peerCertificate: String(r.peer_certificate),
  peerFingerprint: String(r.peer_fingerprint),
  label: String(r.label),
  endpoint: r.endpoint === null ? null : String(r.endpoint),
  direction: r.direction as PeerPair['direction'],
  state: r.state as PeerPair['state'],
  expiresAt: String(r.expires_at),
  acknowledged: r.acknowledged === 1,
  ...(r.use_owner_sessions === 1 ? { useOwnerSessions: true as const } : {}),
  revocationPending: r.revocation_pending === 1,
  updatedAt: String(r.updated_at),
  webRtcExpiresAt: r.webrtc_expires_at == null ? null : String(r.webrtc_expires_at),
  relayRoutes: JSON.parse(String(r.relay_routes ?? '[]')) as PeerRelayRoute[],
  remoteRoute:
    r.remote_route == null ? null : (JSON.parse(String(r.remote_route)) as PeerRemoteRoute),
  connectionPolicy:
    r.connection_policy == null
      ? null
      : (JSON.parse(String(r.connection_policy)) as NonNullable<PeerPair['connectionPolicy']>),
  networkOffer:
    r.network_offer == null ? null : (JSON.parse(String(r.network_offer)) as PeerNetworkOffer)
});

const activeLocalSession = `FROM host_access_sessions s
  JOIN host_owners h ON h.owner_id=s.owner_id
  JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
  JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
  WHERE s.token_hash=? AND s.revoked_at IS NULL`;

const networkLeaseMs = 60 * 60_000;

function sameNetworkService(previous: PeerNetworkOffer, current: PeerNetworkOffer): boolean {
  return (
    previous.connectionId === current.connectionId &&
    previous.instanceId === current.instanceId &&
    previous.deviceId === current.deviceId &&
    previous.baseUrl === current.baseUrl
  );
}

function networkServiceGuard(pair: PeerPair, offer: PeerNetworkOffer): EngineStatement {
  return {
    sql: `SELECT c.id FROM identity_account_connections c
      JOIN identity_peer_devices d ON d.owner_id=c.owner_id
      JOIN identity_peer_pairings p ON p.local_device_id=d.id
      JOIN host_owners h ON h.owner_id=d.owner_id
      JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE p.id=? AND p.state='paired' AND p.revocation_pending=0
        AND COALESCE(p.network_offer,'')=? AND p.relay_routes=?
        AND c.id=? AND c.instance_id=? AND c.device_id=? AND c.base_url=? AND c.state='connected'`,
    params: [
      pair.id,
      pair.networkOffer ? JSON.stringify(pair.networkOffer) : '',
      JSON.stringify(pair.relayRoutes ?? []),
      offer.connectionId,
      offer.instanceId,
      offer.deviceId,
      offer.baseUrl
    ],
    expectRows: 1
  };
}

export function isCompareAndSwapFailed(error: unknown): boolean {
  return error instanceof StorageEngineError && error.code === 'engine_expectation_failed';
}

/** The local host owner's peer device, pairings and grants; the host-key sealer holds their keys. */
export class PeerTrustStore {
  constructor(
    readonly engine: StorageEngine,
    private readonly sealer: OutboundCredentialSealer,
    private readonly now: () => Date,
    readonly crypto: IdentityCryptoPort
  ) {}

  wallNowMs(): number {
    return this.now().getTime();
  }

  sampleNowMs(): number {
    return sampleTrustNowMs(this.engine, this.wallNowMs());
  }

  observedFloorMs(): number {
    return observedFloorMs(this.engine);
  }

  hasPendingFloorCheckpoint(): boolean {
    return hasPendingFloorCheckpoint(this.engine);
  }

  trustTime(): Promise<EffectiveTrustTime> {
    return effectiveTrustNow(this.engine, this.now);
  }

  /** Read-only monotonic sample. Only trust writes and expiry checkpoints advance the SQL floor. */
  async time(): Promise<string> {
    return (await this.trustTime()).effective;
  }

  async checkpointExpiries(
    deadlines: readonly (string | null | undefined)[],
    sampled?: EffectiveTrustTime | string
  ): Promise<number> {
    if (typeof sampled === 'string') {
      // A caller using time() already classified its deadlines at this instant.
      const trustTime = await this.trustTime();
      return checkpointObservedExpiries(
        this.engine,
        { ...trustTime, effective: sampled },
        deadlines
      );
    }
    return checkpointObservedExpiries(this.engine, sampled ?? (await this.trustTime()), deadlines);
  }

  /** Rechecked inside every local mutation transaction; UI never supplies ownerId. */
  async session(token: string): Promise<{ ownerId: string; guard: EngineStatement }> {
    const trustTime = await this.trustTime();
    const tokenHash = localSessionHash(this.crypto, token);
    const guard: EngineStatement = {
      sql: `SELECT h.owner_id AS id ${activeLocalSession} AND s.expires_at>?`,
      params: [tokenHash, trustTime.effective],
      expectRows: 1
    };
    const rows = (await this.engine.query(guard.sql, guard.params)).rows;
    if (rows.length === 1) return { ownerId: String(rows[0]!.id), guard };
    const expired = (
      await this.engine.query(`SELECT s.expires_at ${activeLocalSession} AND s.expires_at<=?`, [
        tokenHash,
        trustTime.effective
      ])
    ).rows[0];
    if (expired)
      await checkpointObservedExpiries(this.engine, trustTime, [String(expired.expires_at)]);
    throw new PeerTrustError('peer_local_auth_required', 401);
  }

  async local(token: string): Promise<LocalPeerDevice | null> {
    const { ownerId } = await this.session(token);
    const row = (
      await this.engine.query('SELECT * FROM identity_peer_devices WHERE owner_id=?', [ownerId])
    ).rows[0];
    return row ? localOf(row) : null;
  }

  async ensureLocal(
    token: string,
    label: string,
    generate: (
      deviceId: string
    ) => Promise<{ certificate: string; fingerprint: string; privateKey: string }>
  ): Promise<LocalPeerDevice> {
    return this.engine.coordinate('identity-peer-local', async () => {
      const existing = await this.local(token);
      if (!label.trim() || label.length > 64) throw new PeerTrustError('peer_invalid_label', 400);
      const proof = await this.session(token);
      if (existing) {
        await this.key(existing.deviceId);
        const now = await this.time();
        await this.engine.transaction([
          proof.guard,
          trustFloorBump(now),
          {
            sql: 'UPDATE identity_peer_devices SET label=? WHERE id=? AND owner_id=?',
            params: [label.trim(), existing.deviceId, proof.ownerId]
          }
        ]);
        return { ...existing, label: label.trim() };
      }
      const owner = (
        await this.engine.query('SELECT device_id FROM host_owners WHERE owner_id=?', [
          proof.ownerId
        ])
      ).rows[0];
      if (!owner) throw new PeerTrustError('peer_local_auth_required', 401);
      const deviceId = String(owner.device_id);
      const keys = await generate(deviceId);
      const sealed = await this.sealer.seal(keys.privateKey, aad(deviceId));
      const now = await this.time();
      await this.engine.transaction([
        proof.guard,
        trustFloorBump(now),
        {
          sql: 'INSERT INTO identity_peer_devices(id,owner_id,label,certificate,fingerprint,private_key_sealed,created_at) VALUES(?,?,?,?,?,?,?)',
          params: [
            deviceId,
            proof.ownerId,
            label.trim(),
            keys.certificate,
            keys.fingerprint,
            sealed,
            now
          ]
        }
      ]);
      return {
        deviceId,
        ownerId: proof.ownerId,
        label: label.trim(),
        certificate: keys.certificate,
        fingerprint: keys.fingerprint
      };
    });
  }

  async key(deviceId: string): Promise<{ device: LocalPeerDevice; privateKey: string }> {
    const row = (
      await this.engine.query(
        `SELECT d.* FROM identity_peer_devices d
      JOIN host_owners h ON h.owner_id=d.owner_id
      JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active' WHERE d.id=?`,
        [deviceId]
      )
    ).rows[0];
    if (!row) throw new PeerTrustError('peer_local_unavailable', 503);
    const privateKey = await this.sealer.unseal(String(row.private_key_sealed), aad(deviceId));
    return { device: localOf(row), privateKey };
  }

  /** Explicit local-owner recovery. The device identity stays stable; old pins and
   * grants are revoked atomically and must be paired again with human verification. */
  async renewCertificate(
    token: string,
    fingerprint: string,
    generate: (
      id: string
    ) => Promise<{ certificate: string; fingerprint: string; privateKey: string }>
  ) {
    return this.engine.coordinate('identity-peer-local', async () => {
      const proof = await this.session(token);
      const device = await this.local(token);
      if (!device || device.fingerprint !== fingerprint)
        throw new PeerTrustError('peer_certificate_changed', 409);
      const keys = await generate(device.deviceId);
      const sealed = await this.sealer.seal(keys.privateKey, aad(device.deviceId));
      const now = await this.time();
      await this.engine.transaction([
        proof.guard,
        trustFloorBump(now),
        {
          sql: 'UPDATE identity_peer_devices SET certificate=?,fingerprint=?,private_key_sealed=? WHERE id=? AND owner_id=? AND fingerprint=? RETURNING id',
          params: [
            keys.certificate,
            keys.fingerprint,
            sealed,
            device.deviceId,
            proof.ownerId,
            fingerprint
          ],
          expectRows: 1
        },
        {
          sql: 'UPDATE identity_peer_invitations SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL',
          params: [now, device.deviceId]
        },
        {
          sql: "UPDATE identity_peer_pairings SET state='revoked',revocation_pending=1,invitation_sealed=NULL,updated_at=? WHERE local_device_id=? AND state IN ('paired','pending')",
          params: [now, device.deviceId]
        },
        {
          sql: 'UPDATE identity_peer_grants SET revoked_at=?,revision=revision+1 WHERE pairing_id IN (SELECT id FROM identity_peer_pairings WHERE local_device_id=?) AND revoked_at IS NULL',
          params: [now, device.deviceId]
        },
        {
          sql: 'DELETE FROM identity_peer_use_credentials WHERE grant_id IN (SELECT g.id FROM identity_peer_grants g JOIN identity_peer_pairings p ON p.id=g.pairing_id WHERE p.local_device_id=?)',
          params: [device.deviceId]
        },
        {
          sql: "INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('local-owner',?,'peer.certificate.renew','peer_device',?,?,?)",
          params: [
            proof.ownerId,
            device.deviceId,
            JSON.stringify({
              previousFingerprint: fingerprint,
              fingerprint: keys.fingerprint,
              repair: 're-pair-required'
            }),
            now
          ]
        }
      ]);
      return { ...device, certificate: keys.certificate, fingerprint: keys.fingerprint };
    });
  }

  async configured(): Promise<{ device: LocalPeerDevice; settings: PeerListenerSettings } | null> {
    const row = (
      await this.engine.query(`SELECT d.* FROM identity_peer_devices d
      JOIN host_owners h ON h.owner_id=d.owner_id WHERE d.settings IS NOT NULL`)
    ).rows[0];
    return row
      ? { device: localOf(row), settings: JSON.parse(String(row.settings)) as PeerListenerSettings }
      : null;
  }

  /** Host-only lookup; remote connectivity does not require a LAN listener. */
  async hostDevice(): Promise<LocalPeerDevice | null> {
    const row = (
      await this.engine.query(`SELECT d.* FROM identity_peer_devices d
      JOIN host_owners h ON h.owner_id=d.owner_id
      JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'`)
    ).rows[0];
    return row ? localOf(row) : null;
  }

  async inviteRemote(
    token: string,
    service: { connectionId: string; instanceId: string; deviceId: string; baseUrl: string },
    ttlSeconds: number,
    autoRenew = false
  ): Promise<PeerRemoteInvitation> {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400)
      throw new PeerTrustError('peer_relay_policy_invalid', 400);
    const proof = await this.session(token);
    const local = await this.local(token);
    if (!local) throw new PeerTrustError('peer_local_unavailable', 503);
    await this.key(local.deviceId);
    const now = await this.time();
    const expiresAt = new Date(Date.parse(now) + 600000).toISOString();
    const invitationId = newEntityId();
    const secret = this.crypto.randomUrlSafeToken();
    const ticket = this.crypto.randomUrlSafeToken();
    const window = {
      connectionId: service.connectionId,
      instanceId: service.instanceId,
      deviceId: service.deviceId,
      baseUrl: service.baseUrl,
      ticketHash: this.crypto.sha256Hex(ticket),
      routeExpiresAt: new Date(
        Date.parse(now) + (autoRenew ? networkLeaseMs : ttlSeconds * 1000)
      ).toISOString(),
      ...(autoRenew ? { autoRenew: true } : {})
    };
    await this.engine.transaction([
      proof.guard,
      {
        sql: "SELECT id FROM identity_account_connections WHERE id=? AND owner_id=? AND instance_id=? AND device_id=? AND base_url=? AND state='connected'",
        params: [
          service.connectionId,
          proof.ownerId,
          service.instanceId,
          service.deviceId,
          service.baseUrl
        ],
        expectRows: 1
      },
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_invitations SET revoked_at=? WHERE device_id=? AND consumed_pair_id IS NULL AND revoked_at IS NULL',
        params: [now, local.deviceId]
      },
      {
        sql: 'INSERT INTO identity_peer_invitations(id,device_id,secret_hash,expires_at,created_at,remote_window) VALUES(?,?,?,?,?,?)',
        params: [
          invitationId,
          local.deviceId,
          this.crypto.sha256Hex(secret),
          expiresAt,
          now,
          JSON.stringify(window)
        ]
      }
    ]);
    return {
      version: 2,
      invitationId,
      secret,
      deviceId: local.deviceId,
      certificate: local.certificate,
      endpoint: null,
      expiresAt,
      label: local.label,
      relay: {
        baseUrl: service.baseUrl,
        instanceId: service.instanceId,
        deviceId: service.deviceId,
        ticket
      }
    };
  }

  async remoteWindows(options?: {
    collectExpired?: string[];
    trustTime?: EffectiveTrustTime;
  }): Promise<PeerRemoteWindow[]> {
    const trustTime = options?.trustTime ?? (await this.trustTime());
    const rows = (
      await this.engine.query(
        `SELECT i.* FROM identity_peer_invitations i
      JOIN identity_peer_devices d ON d.id=i.device_id
      JOIN host_owners h ON h.owner_id=d.owner_id
      JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
      WHERE i.remote_window IS NOT NULL AND i.revoked_at IS NULL AND i.expires_at>?`,
        [trustTime.effective]
      )
    ).rows;
    const live: PeerRemoteWindow[] = [];
    const expiredDeadlines: string[] = [];
    for (const row of rows) {
      const window: PeerRemoteWindow = {
        ...(JSON.parse(String(row.remote_window)) as Omit<
          PeerRemoteWindow,
          'invitationId' | 'localDeviceId' | 'expiresAt' | 'consumedPairId'
        >),
        invitationId: String(row.id),
        localDeviceId: String(row.device_id),
        expiresAt: String(row.expires_at),
        consumedPairId: row.consumed_pair_id == null ? null : String(row.consumed_pair_id)
      };
      if (Date.parse(window.routeExpiresAt) > Date.parse(trustTime.effective)) live.push(window);
      else expiredDeadlines.push(window.routeExpiresAt);
    }
    const expiredRows = (
      await this.engine.query(
        `SELECT i.expires_at,i.remote_window FROM identity_peer_invitations i
        JOIN identity_peer_devices d ON d.id=i.device_id
        JOIN host_owners h ON h.owner_id=d.owner_id
        JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
        WHERE i.remote_window IS NOT NULL AND i.revoked_at IS NULL
          AND i.expires_at<=?`,
        [trustTime.effective]
      )
    ).rows;
    let maxExpired: string | null = null;
    for (const row of expiredRows) {
      let latest = String(row['expires_at']);
      try {
        const route = (JSON.parse(String(row['remote_window'])) as { routeExpiresAt?: unknown })
          .routeExpiresAt;
        if (typeof route === 'string' && route <= trustTime.effective && route > latest)
          latest = route;
      } catch {
        // An unreadable window contributes only the invitation's own deadline.
      }
      if (maxExpired === null || latest > maxExpired) maxExpired = latest;
    }
    if (maxExpired !== null) expiredDeadlines.push(maxExpired);
    if (options?.collectExpired) options.collectExpired.push(...expiredDeadlines);
    else await checkpointObservedExpiries(this.engine, trustTime, expiredDeadlines);
    return live;
  }

  async approveRemoteRoute(token: string, pairingId: string) {
    const pair = await this.owned(token, pairingId);
    if (pair.state !== 'paired' || !pair.remoteRoute) return;
    const trustTime = await this.trustTime();
    if (Date.parse(pair.remoteRoute.expiresAt) <= Date.parse(trustTime.effective)) {
      await checkpointObservedExpiries(this.engine, trustTime, [pair.remoteRoute.expiresAt]);
      return;
    }
    const { baseUrl, autoRenew, ...route } = pair.remoteRoute;
    const link = (
      await this.engine.query(
        "SELECT device_id FROM identity_account_connections WHERE id=? AND state='connected'",
        [route.connectionId]
      )
    ).rows[0];
    if (!link?.device_id) throw new PeerTrustError('peer_remote_service_required', 409);
    await this.configureNetworkOffer(token, pairingId, {
      connectionId: route.connectionId,
      instanceId: route.instanceId,
      deviceId: String(link.device_id),
      baseUrl,
      expiresAt: route.expiresAt,
      ...(autoRenew === true ? { autoRenew: true } : {})
    });
    await this.configureRelay(token, pairingId, [route]);
  }

  async recordConnectionObservation(
    pairingId: string,
    observation: {
      state: 'connected' | 'unavailable' | 'blocked';
      path: 'lan' | 'webrtc-direct' | 'wss-relay' | null;
      error: string | null;
    }
  ) {
    const now = await this.time();
    await this.engine.transaction([
      trustFloorBump(now),
      {
        sql: `INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
       SELECT 'local-owner',d.owner_id,'peer.connection.observe','peer_pairing',p.id,?,?
       FROM identity_peer_pairings p JOIN identity_peer_devices d ON d.id=p.local_device_id WHERE p.id=?`,
        params: [JSON.stringify(observation), now, pairingId]
      }
    ]);
  }

  async networkOfferIsLive(pair: PeerPair): Promise<boolean> {
    const offer = pair.networkOffer;
    if (!offer || pair.state !== 'paired') return false;
    const trustTime = await this.trustTime();
    if (!(Date.parse(offer.expiresAt) > Date.parse(trustTime.effective))) {
      await checkpointObservedExpiries(this.engine, trustTime, [offer.expiresAt]);
      return false;
    }
    const guard = networkServiceGuard(pair, offer);
    return (await this.engine.query(guard.sql, guard.params)).rows.length === 1;
  }

  async configureNetworkOffer(
    token: string,
    pairingId: string,
    offer: PeerNetworkOffer | null,
    policy?: Omit<NonNullable<PeerPair['connectionPolicy']>, 'generation'>
  ) {
    const proof = await this.session(token);
    const pair = await this.owned(token, pairingId);
    const now = await this.time();
    if (
      pair.state !== 'paired' ||
      (offer &&
        (!Number.isFinite(Date.parse(offer.expiresAt)) ||
          Date.parse(offer.expiresAt) <= Date.parse(now) ||
          Date.parse(offer.expiresAt) >
            Date.parse(now) + (offer.autoRenew ? networkLeaseMs : 86400000)))
    )
      throw new PeerTrustError('peer_relay_policy_invalid', 400);
    const connectionPolicy = {
      ...(policy ?? { mode: offer ? ('relay-only' as const) : ('lan-only' as const) }),
      ...(offer ? { negotiating: true } : {}),
      ...(offer &&
      pair.endpoint &&
      (!pair.connectionPolicy ||
        pair.connectionPolicy.mode === 'lan-only' ||
        pair.connectionPolicy.keepLan)
        ? { keepLan: true }
        : {}),
      generation: (pair.connectionPolicy?.generation ?? 0) + 1
    };
    if (connectionPolicy.mode === 'direct-preferred' && (!offer || !connectionPolicy.interfaceName))
      throw new PeerTrustError('peer_webrtc_policy_invalid', 400);
    const offerExpiryMs = offer ? Date.parse(offer.expiresAt) : NaN;
    const nowMs = Date.parse(now);
    const retained: PeerRelayRoute[] = [];
    if (offer && (!pair.networkOffer || sameNetworkService(pair.networkOffer, offer))) {
      for (const { mutualAutoRenew, ...route } of pair.relayRoutes ?? []) {
        if (route.connectionId !== offer.connectionId || route.instanceId !== offer.instanceId)
          continue;
        const renewable = mutualAutoRenew && pair.networkOffer?.autoRenew && offer.autoRenew;
        const expiry = Date.parse(route.expiresAt);
        if (!Number.isFinite(expiry) || (expiry <= nowMs && !renewable)) continue;
        retained.push({
          ...route,
          expiresAt: expiry < offerExpiryMs ? route.expiresAt : offer.expiresAt,
          ...(renewable ? { mutualAutoRenew: true } : {})
        });
      }
    }
    await this.engine.transaction([
      proof.guard,
      ...(offer
        ? [networkServiceGuard(pair, offer)]
        : [
            {
              // A prior invitation remains usable by other devices, never to undo this stop.
              sql: `UPDATE identity_peer_invitations SET remote_window=json_set(remote_window,?,1)
              WHERE device_id=? AND consumed_pair_id IS NULL AND revoked_at IS NULL
                AND remote_window IS NOT NULL AND expires_at>?`,
              params: [`$.stopped."${pair.id}"`, pair.localDeviceId, now]
            }
          ]),
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET network_offer=?,relay_routes=?,connection_policy=?,webrtc_expires_at=?,updated_at=? WHERE id=? AND state='paired' RETURNING id",
        params: [
          offer ? JSON.stringify(offer) : null,
          JSON.stringify(retained),
          JSON.stringify(connectionPolicy),
          connectionPolicy.mode === 'direct-preferred' ? (retained[0]?.expiresAt ?? null) : null,
          now,
          pair.id
        ],
        expectRows: 1
      },
      {
        sql: "INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('local-owner',?,'peer.network.configure','peer_pairing',?,?,?)",
        params: [proof.ownerId, pair.id, JSON.stringify({ offer, connectionPolicy }), now]
      }
    ]);
  }

  async restoreNetwork(
    pair: PeerPair,
    local: PeerNetworkOffer,
    remote: Omit<PeerNetworkOffer, 'connectionId' | 'autoRenew'> & { autoRenew?: true | undefined },
    consent: { token: string } | { window: PeerRemoteWindow; secret: string }
  ) {
    const now = await this.time();
    const expiry = Math.min(Date.parse(local.expiresAt), Date.parse(remote.expiresAt));
    if (
      !pair.acknowledged ||
      pair.state !== 'paired' ||
      pair.revocationPending ||
      local.instanceId !== remote.instanceId ||
      local.baseUrl !== remote.baseUrl ||
      !isEntityId(remote.deviceId) ||
      !(expiry > Date.parse(now)) ||
      Date.parse(local.expiresAt) > Date.parse(now) + (local.autoRenew ? networkLeaseMs : 86400000)
    )
      throw new PeerTrustError('peer_not_authorized');
    const guards: EngineStatement[] = [];
    if ('token' in consent) {
      const proof = await this.session(consent.token);
      await this.owned(consent.token, pair.id);
      guards.push(proof.guard);
    } else {
      const { window, secret } = consent;
      if (
        window.localDeviceId !== pair.localDeviceId ||
        window.consumedPairId ||
        window.connectionId !== local.connectionId ||
        window.deviceId !== local.deviceId ||
        window.instanceId !== local.instanceId ||
        window.baseUrl !== local.baseUrl ||
        window.routeExpiresAt !== local.expiresAt ||
        window.autoRenew !== local.autoRenew
      )
        throw new PeerTrustError('peer_invitation_unavailable', 410);
      // Consume the single-use invitation in the same transaction as replacing the route.
      guards.push({
        sql: `UPDATE identity_peer_invitations SET consumed_pair_id=?
          WHERE id=? AND device_id=? AND secret_hash=? AND revoked_at IS NULL
          AND expires_at>? AND consumed_pair_id IS NULL AND remote_window IS NOT NULL
          AND json_extract(remote_window,?) IS NULL RETURNING id`,
        params: [
          pair.id,
          window.invitationId,
          pair.localDeviceId,
          this.crypto.sha256Hex(secret),
          now,
          `$.stopped."${pair.id}"`
        ],
        expectRows: 1
      });
    }
    const route: PeerRelayRoute = {
      connectionId: local.connectionId,
      instanceId: local.instanceId,
      remoteDeviceId: remote.deviceId,
      expiresAt: new Date(expiry).toISOString(),
      ...(local.autoRenew && remote.autoRenew ? { mutualAutoRenew: true } : {})
    };
    const policy = { mode: 'relay-only', generation: (pair.connectionPolicy?.generation ?? 0) + 1 };
    const { mutualAutoRenew: _mutual, ...destination } = route;
    const remoteRoute = { ...destination, baseUrl: local.baseUrl, autoRenew: local.autoRenew };
    await this.engine
      .transaction([
        ...guards,
        networkServiceGuard(pair, local),
        trustFloorBump(now),
        {
          sql: `UPDATE identity_peer_pairings SET network_offer=?,relay_routes=?,remote_route=?,
          connection_policy=?,webrtc_expires_at=NULL,updated_at=?
          WHERE id=? AND state='paired' AND acknowledged=1 AND peer_fingerprint=?
          AND COALESCE(connection_policy,'')=? RETURNING id`,
          params: [
            JSON.stringify(local),
            JSON.stringify([route]),
            JSON.stringify(remoteRoute),
            JSON.stringify(policy),
            now,
            pair.id,
            pair.peerFingerprint,
            pair.connectionPolicy ? JSON.stringify(pair.connectionPolicy) : ''
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
          SELECT 'local-owner',owner_id,'peer.network.configure','peer_pairing',?,?,? FROM identity_peer_devices WHERE id=?`,
          params: [
            pair.id,
            JSON.stringify({ offer: local, connectionPolicy: policy }),
            now,
            pair.localDeviceId
          ]
        }
      ])
      .catch((error: unknown) => {
        if ('window' in consent && isCompareAndSwapFailed(error))
          throw new PeerTrustError('peer_invitation_unavailable', 410);
        throw error;
      });
  }

  /** An expired route can identify the renewal peer, but cannot carry business traffic. */
  async renewNetworkOffer(
    pairingId: string,
    remoteDeviceId: string
  ): Promise<PeerNetworkOffer | null> {
    const pair = await this.pair(pairingId);
    const local = pair.networkOffer;
    if (
      pair.state !== 'paired' ||
      pair.revocationPending ||
      local?.autoRenew !== true ||
      !isEntityId(remoteDeviceId) ||
      !pair.relayRoutes?.some(
        (route) => canRequestPeerRenewal(pair, route) && route.remoteDeviceId === remoteDeviceId
      )
    )
      return null;
    const now = await this.time();
    const nowMs = Date.parse(now);
    const guard = networkServiceGuard(pair, local);
    if (Date.parse(local.expiresAt) > nowMs + networkLeaseMs / 2)
      return (await this.engine.query(guard.sql, guard.params)).rows.length === 1 ? local : null;
    const renewed = { ...local, expiresAt: new Date(nowMs + networkLeaseMs).toISOString() };
    try {
      await this.engine.transaction([
        guard,
        trustFloorBump(now),
        {
          sql: `UPDATE identity_peer_pairings SET network_offer=?,updated_at=?
            WHERE id=? AND state='paired' AND revocation_pending=0 AND network_offer=? AND relay_routes=? RETURNING id`,
          params: [
            JSON.stringify(renewed),
            now,
            pair.id,
            JSON.stringify(local),
            JSON.stringify(pair.relayRoutes)
          ],
          expectRows: 1
        }
      ]);
      return renewed;
    } catch (error) {
      if (isCompareAndSwapFailed(error)) return null;
      throw error;
    }
  }

  /** Only a fresh, certificate-authenticated exchange can advance a route or direct access. */
  async acceptNetworkOffer(
    pairingId: string,
    remote: Omit<PeerNetworkOffer, 'connectionId' | 'autoRenew'> & { autoRenew?: true | undefined },
    expectedLocal?: PeerNetworkOffer
  ): Promise<boolean> {
    const pair = await this.pair(pairingId);
    const local = pair.networkOffer;
    if (
      pair.state !== 'paired' ||
      pair.revocationPending ||
      !local ||
      (expectedLocal &&
        (!sameNetworkService(local, expectedLocal) ||
          local.autoRenew !== expectedLocal.autoRenew ||
          local.expiresAt !== expectedLocal.expiresAt)) ||
      local.instanceId !== remote.instanceId ||
      local.baseUrl !== remote.baseUrl ||
      !isEntityId(remote.deviceId)
    )
      return false;
    const expiresAtMs = Math.min(Date.parse(local.expiresAt), Date.parse(remote.expiresAt));
    if (!Number.isFinite(expiresAtMs)) return false;
    const trustTime = await this.trustTime();
    const now = trustTime.effective;
    if (expiresAtMs <= Date.parse(now)) {
      await checkpointObservedExpiries(this.engine, trustTime, [local.expiresAt, remote.expiresAt]);
      return false;
    }
    const expiresAt = new Date(expiresAtMs).toISOString();
    const route: PeerRelayRoute = {
      connectionId: local.connectionId,
      instanceId: local.instanceId,
      remoteDeviceId: remote.deviceId,
      expiresAt,
      ...(local.autoRenew === true && remote.autoRenew === true ? { mutualAutoRenew: true } : {})
    };
    // A separately shortened or disabled WebRTC permission must survive relay renewal.
    const previous = pair.relayRoutes?.find((item) => item.connectionId === local.connectionId);
    const renewDirect =
      pair.connectionPolicy?.mode === 'direct-preferred' &&
      (!previous || pair.webRtcExpiresAt === previous.expiresAt);
    const policy = pair.connectionPolicy && { ...pair.connectionPolicy };
    if (policy) {
      delete policy.negotiating;
      delete policy.keepLan;
    }
    try {
      await this.engine.transaction([
        networkServiceGuard(pair, local),
        trustFloorBump(now),
        {
          sql: `UPDATE identity_peer_pairings SET relay_routes=?,connection_policy=?,webrtc_expires_at=?,updated_at=?
            WHERE id=? AND state='paired' AND revocation_pending=0 AND network_offer=? AND relay_routes=?
              AND COALESCE(connection_policy,'')=? AND COALESCE(webrtc_expires_at,'')=? RETURNING id`,
          params: [
            JSON.stringify([route]),
            policy ? JSON.stringify(policy) : null,
            renewDirect ? expiresAt : (pair.webRtcExpiresAt ?? null),
            now,
            pair.id,
            JSON.stringify(local),
            JSON.stringify(pair.relayRoutes ?? []),
            pair.connectionPolicy ? JSON.stringify(pair.connectionPolicy) : '',
            pair.webRtcExpiresAt ?? ''
          ],
          expectRows: 1
        }
      ]);
      return true;
    } catch (error) {
      if (isCompareAndSwapFailed(error)) return false;
      throw error;
    }
  }

  async configure(token: string, settings: PeerListenerSettings) {
    const proof = await this.session(token);
    const now = await this.time();
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_devices SET settings=? WHERE owner_id=? RETURNING id',
        params: [JSON.stringify(settings), proof.ownerId],
        expectRows: 1
      }
    ]);
  }

  /** Trusted host may follow DHCP on the already approved interface; never enables a listener. */
  async refreshInterfaceAddress(deviceId: string, expected: PeerListenerSettings, address: string) {
    if (!expected.enabled || !/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return false;
    const now = await this.time();
    try {
      await this.engine.transaction([
        {
          sql: 'UPDATE identity_peer_devices SET settings=? WHERE id=? AND settings=? RETURNING id',
          params: [JSON.stringify({ ...expected, address }), deviceId, JSON.stringify(expected)],
          expectRows: 1
        },
        trustFloorBump(now)
      ]);
      return true;
    } catch (error) {
      if (isCompareAndSwapFailed(error)) return false;
      throw error;
    }
  }

  async invite(token: string, endpoint: string): Promise<PeerInvitation> {
    const proof = await this.session(token);
    const local = await this.local(token);
    if (!local) throw new PeerTrustError('peer_local_unavailable', 503);
    await this.key(local.deviceId);
    const now = await this.time();
    const expiresAt = new Date(Date.parse(now) + 10 * 60_000).toISOString();
    const invitationId = newEntityId();
    const secret = this.crypto.randomUrlSafeToken();
    await this.engine.transaction([
      proof.guard,
      // One open window per device; a previously consumed transaction remains recoverable.
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_invitations SET revoked_at=? WHERE device_id=? AND consumed_pair_id IS NULL AND revoked_at IS NULL',
        params: [now, local.deviceId]
      },
      {
        sql: 'INSERT INTO identity_peer_invitations(id,device_id,secret_hash,expires_at,created_at) VALUES(?,?,?,?,?)',
        params: [invitationId, local.deviceId, this.crypto.sha256Hex(secret), expiresAt, now]
      }
    ]);
    return {
      version: 1,
      invitationId,
      secret,
      deviceId: local.deviceId,
      certificate: local.certificate,
      endpoint,
      expiresAt,
      label: local.label
    };
  }

  /** Reveal metadata only to a TLS-authenticated holder of the live invitation secret. */
  async resolveInvitation(
    deviceId: string,
    peer: PeerCertificate,
    secret: string,
    endpoint: string | null,
    ticket?: string
  ): Promise<PeerAnyInvitation> {
    const { device } = await this.key(deviceId);
    const trustTime = await this.trustTime();
    const now = trustTime.effective;
    const row = (
      await this.engine.query(
        'SELECT * FROM identity_peer_invitations WHERE device_id=? AND secret_hash=? AND revoked_at IS NULL',
        [deviceId, this.crypto.sha256Hex(secret)]
      )
    ).rows[0];
    if (!row) throw new PeerTrustError('peer_invitation_unavailable', 410);
    if (row.consumed_pair_id) {
      const pair = await this.pair(String(row.consumed_pair_id));
      if (
        !['pending', 'paired'].includes(pair.state) ||
        pair.invitationId !== row.id ||
        pair.peerDeviceId !== peer.deviceId ||
        pair.peerFingerprint !== peer.fingerprint
      )
        throw new PeerTrustError('peer_invitation_unavailable', 410);
    }
    const window = row.remote_window
      ? (JSON.parse(String(row.remote_window)) as PeerRemoteWindow)
      : null;
    if (window) {
      if (!ticket || window.ticketHash !== this.crypto.sha256Hex(ticket))
        throw new PeerTrustError('peer_invitation_unavailable', 410);
    } else if (!endpoint || ticket) {
      throw new PeerTrustError('peer_invitation_unavailable', 410);
    }
    const expired: string[] = [];
    if (String(row.expires_at) <= now) expired.push(String(row.expires_at));
    if (window && Date.parse(window.routeExpiresAt) <= Date.parse(now))
      expired.push(window.routeExpiresAt);
    if (expired.length) {
      await checkpointObservedExpiries(this.engine, trustTime, expired);
      throw new PeerTrustError('peer_invitation_unavailable', 410);
    }
    const common = {
      invitationId: String(row.id),
      secret,
      deviceId,
      certificate: device.certificate,
      label: device.label,
      expiresAt: String(row.expires_at)
    };
    if (window) {
      return {
        ...common,
        version: 2,
        endpoint: null,
        relay: {
          baseUrl: window.baseUrl,
          instanceId: window.instanceId,
          deviceId: window.deviceId,
          ticket: ticket!
        }
      };
    }
    return { ...common, version: 1, endpoint: endpoint! };
  }

  async cancelInvites(token: string) {
    const proof = await this.session(token);
    const local = await this.local(token);
    if (!local) return;
    const now = await this.time();
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_invitations SET revoked_at=? WHERE device_id=? AND consumed_pair_id IS NULL',
        params: [now, local.deviceId]
      }
    ]);
  }

  /** Explicit network-purpose consent, attached to the original independent peer relationship. */
  async configureWebRtc(token: string, pairingId: string, expiresAt: string | null) {
    const proof = await this.session(token);
    const pair = await this.owned(token, pairingId);
    const now = await this.time();
    if (
      pair.state !== 'paired' ||
      (expiresAt !== null &&
        (!Number.isFinite(Date.parse(expiresAt)) ||
          Date.parse(expiresAt) <= Date.parse(now) ||
          Date.parse(expiresAt) > Date.parse(now) + 86400000))
    )
      throw new PeerTrustError('peer_webrtc_policy_invalid', 400);
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET webrtc_expires_at=?,updated_at=? WHERE id=? AND state='paired'",
        params: [expiresAt, now, pair.id],
        expectRows: 1
      },
      {
        sql: "INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('local-owner',?,'peer.webrtc.configure','peer_pairing',?,?,?)",
        params: [proof.ownerId, pair.id, JSON.stringify({ expiresAt }), now]
      }
    ]);
  }

  async configureRelay(token: string, pairingId: string, routes: PeerRelayRoute[]): Promise<void> {
    const proof = await this.session(token);
    const pair = await this.owned(token, pairingId);
    const now = await this.time();
    if (
      pair.state !== 'paired' ||
      routes.length > 4 ||
      new Set(routes.map((r) => r.connectionId)).size !== routes.length
    )
      throw new PeerTrustError('peer_relay_policy_invalid', 400);
    for (const route of routes) {
      if (
        route.mutualAutoRenew !== undefined ||
        ![route.connectionId, route.instanceId, route.remoteDeviceId].every(isEntityId) ||
        !Number.isFinite(Date.parse(route.expiresAt)) ||
        Date.parse(route.expiresAt) <= Date.parse(now) ||
        Date.parse(route.expiresAt) > Date.parse(now) + 86400000
      )
        throw new PeerTrustError('peer_relay_policy_invalid', 400);
    }
    await this.engine.transaction([
      proof.guard,
      ...routes.map((route) => ({
        sql: "SELECT id FROM identity_account_connections WHERE id=? AND owner_id=? AND instance_id=? AND state='connected'",
        params: [route.connectionId, proof.ownerId, route.instanceId],
        expectRows: 1
      })),
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET relay_routes=?,updated_at=? WHERE id=? AND state='paired'",
        params: [JSON.stringify(routes), now, pair.id],
        expectRows: 1
      },
      {
        sql: "INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES('local-owner',?,'peer.relay.configure','peer_pairing',?,?,?)",
        params: [proof.ownerId, pair.id, JSON.stringify({ routes }), now]
      }
    ]);
  }

  async pairedDevice(token: string, peerDeviceId: string): Promise<PeerPair | null> {
    const local = await this.local(token);
    if (!local) return null;
    const row = (
      await this.engine.query(
        "SELECT * FROM identity_peer_pairings WHERE local_device_id=? AND peer_device_id=? AND state='paired'",
        [local.deviceId, peerDeviceId]
      )
    ).rows[0];
    return row ? pairOf(row) : null;
  }

  async pairs(token: string): Promise<PeerPair[]> {
    const local = await this.local(token);
    if (!local) return [];
    return (
      await this.engine.query(
        'SELECT * FROM identity_peer_pairings WHERE local_device_id=? ORDER BY created_at DESC LIMIT 200',
        [local.deviceId]
      )
    ).rows.map(pairOf);
  }

  /** Transport admission only; resource calls still require their live grant proof. */
  async hasPairedCertificate(localDeviceId: string, peer: PeerCertificate): Promise<boolean> {
    return !!(
      await this.engine.query(
        "SELECT 1 FROM identity_peer_pairings WHERE local_device_id=? AND peer_device_id=? AND peer_fingerprint=? AND state='paired' LIMIT 1",
        [localDeviceId, peer.deviceId, peer.fingerprint]
      )
    ).rows.length;
  }

  /** Called by trusted transport only after pinned-certificate verification at the candidate endpoint. */
  async refreshVerifiedEndpoint(
    id: string,
    fingerprint: string,
    endpoint: string
  ): Promise<PeerPair> {
    const now = await this.time();
    // The floor bump leads the transaction so an unauthorized mismatch still
    // records the sampled time, mirroring the original read-time floor bump.
    const [, updated] = await this.engine.transaction([
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET endpoint=?,updated_at=? WHERE id=? AND peer_fingerprint=? AND state='paired' RETURNING id",
        params: [endpoint, now, id, fingerprint]
      }
    ]);
    if (!updated || updated.rows.length !== 1) throw new PeerTrustError('peer_not_authorized');
    return this.pair(id);
  }

  async pair(id: string): Promise<PeerPair> {
    const row = (await this.engine.query('SELECT * FROM identity_peer_pairings WHERE id=?', [id]))
      .rows[0];
    if (!row) throw new PeerTrustError('peer_pair_not_found', 404);
    return pairOf(row);
  }

  /** Trusted runtime account, resolved by the existing execution authorization owner. */
  async pairsForOwner(ownerId: string): Promise<PeerPair[]> {
    return (
      await this.engine.query(
        `SELECT p.* FROM identity_peer_pairings p
       JOIN identity_peer_devices d ON d.id=p.local_device_id
       JOIN host_owners h ON h.owner_id=d.owner_id
       JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
       WHERE d.owner_id=? ORDER BY p.created_at DESC LIMIT 200`,
        [ownerId]
      )
    ).rows.map(pairOf);
  }

  async ownedByOwner(ownerId: string, id: string): Promise<PeerPair> {
    const row = (
      await this.engine.query(
        `SELECT p.* FROM identity_peer_pairings p
       JOIN identity_peer_devices d ON d.id=p.local_device_id
       JOIN host_owners h ON h.owner_id=d.owner_id
       JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
       WHERE d.owner_id=? AND p.id=?`,
        [ownerId, id]
      )
    ).rows[0];
    if (!row) throw new PeerTrustError('peer_pair_not_found', 404);
    return pairOf(row);
  }

  async owned(token: string, id: string): Promise<PeerPair> {
    const local = await this.local(token);
    const pair = await this.pair(id);
    if (!local || local.deviceId !== pair.localDeviceId)
      throw new PeerTrustError('peer_pair_not_found', 404);
    return pair;
  }

  async begin(
    token: string,
    invite: PeerAnyInvitation,
    peer: PeerCertificate,
    replyPort: number | null,
    remoteRoute?: PeerRemoteRoute
  ): Promise<PeerPair> {
    return this.engine.coordinate('identity-peer-pair', async () => {
      const proof = await this.session(token);
      const local = await this.local(token);
      if (!local || local.deviceId === peer.deviceId)
        throw new PeerTrustError('peer_invalid_target', 400);
      const prior = (
        await this.engine.query(
          'SELECT * FROM identity_peer_pairings WHERE local_device_id=? AND invitation_id=?',
          [local.deviceId, invite.invitationId]
        )
      ).rows[0];
      if (prior) {
        const savedRoute = pairOf(prior).remoteRoute;
        if (
          prior.peer_fingerprint !== peer.fingerprint ||
          prior.endpoint !== invite.endpoint ||
          Boolean(savedRoute) !== Boolean(remoteRoute) ||
          (savedRoute &&
            remoteRoute &&
            ['connectionId', 'instanceId', 'baseUrl', 'remoteDeviceId', 'autoRenew'].some(
              (key) =>
                savedRoute[key as keyof PeerRemoteRoute] !==
                remoteRoute[key as keyof PeerRemoteRoute]
            ))
        )
          throw new PeerTrustError('peer_pair_conflict', 409);
        return pairOf(prior);
      }
      const trustTime = await this.trustTime();
      const now = trustTime.effective;
      const inviteExpiry = Date.parse(invite.expiresAt);
      if (
        remoteRoute?.autoRenew &&
        !(Date.parse(remoteRoute.expiresAt) <= Date.parse(now) + networkLeaseMs)
      )
        throw new PeerTrustError('peer_relay_policy_invalid', 400);
      if (
        inviteExpiry <= Date.parse(now) ||
        (remoteRoute && Date.parse(remoteRoute.expiresAt) <= Date.parse(now))
      ) {
        await checkpointObservedExpiries(this.engine, trustTime, [
          invite.expiresAt,
          remoteRoute?.expiresAt
        ]);
        throw new PeerTrustError('peer_invitation_expired', 410);
      }
      const id = newEntityId();
      const request: PeerPairRequest = {
        version: 1,
        pairingId: id,
        invitationId: invite.invitationId,
        secret: invite.secret,
        label: local.label,
        replyPort,
        purpose: 'device-connect'
      };
      const sealed = await this.sealer.seal(
        JSON.stringify({ invitation: invite, request }),
        aad(id)
      );
      await this.engine.transaction([
        proof.guard,
        trustFloorBump(now),
        {
          sql: `INSERT INTO identity_peer_pairings
        (id,local_device_id,invitation_id,peer_device_id,peer_certificate,peer_fingerprint,label,endpoint,direction,state,expires_at,invitation_sealed,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'outgoing','pending',?,?,?,?)`,
          params: [
            id,
            local.deviceId,
            invite.invitationId,
            peer.deviceId,
            peer.certificate,
            peer.fingerprint,
            invite.label,
            invite.endpoint,
            new Date(inviteExpiry).toISOString(),
            sealed,
            now,
            now
          ]
        },
        ...(remoteRoute
          ? [
              {
                sql: 'UPDATE identity_peer_pairings SET remote_route=? WHERE id=?',
                params: [JSON.stringify(remoteRoute), id]
              }
            ]
          : [])
      ]);
      return this.pair(id);
    });
  }

  async invitationForRetry(
    pair: PeerPair
  ): Promise<{ invitation: PeerAnyInvitation; request: PeerPairRequest } | null> {
    const row = (
      await this.engine.query('SELECT invitation_sealed FROM identity_peer_pairings WHERE id=?', [
        pair.id
      ])
    ).rows[0];
    return row?.invitation_sealed
      ? (JSON.parse(await this.sealer.unseal(String(row.invitation_sealed), aad(pair.id))) as {
          invitation: PeerAnyInvitation;
          request: PeerPairRequest;
        })
      : null;
  }

  async receive(
    localDeviceId: string,
    peer: PeerCertificate,
    request: PeerPairRequest,
    endpoint: string | null,
    remoteRoute?: PeerRemoteRoute
  ): Promise<PeerPairReceipt> {
    return this.engine.coordinate('identity-peer-pair', async () => {
      await this.key(localDeviceId);
      if (!isEntityId(request.pairingId) || peer.deviceId === localDeviceId)
        throw new PeerTrustError('peer_invalid_request', 400);
      const existing = (
        await this.engine.query('SELECT * FROM identity_peer_pairings WHERE id=?', [
          request.pairingId
        ])
      ).rows[0];
      if (existing) {
        if (
          existing.local_device_id !== localDeviceId ||
          existing.peer_fingerprint !== peer.fingerprint ||
          existing.invitation_id !== request.invitationId ||
          existing.direction !== 'incoming' ||
          existing.label !== request.label ||
          existing.endpoint !== endpoint ||
          Boolean(existing.remote_route) !== Boolean(remoteRoute) ||
          (remoteRoute && existing.remote_route !== JSON.stringify(remoteRoute))
        )
          throw new PeerTrustError('peer_pair_conflict', 409);
        return this.receipt(localDeviceId, peer, request.pairingId);
      }
      const trustTime = await this.trustTime();
      const now = trustTime.effective;
      const invitation = (
        await this.engine.query(
          `SELECT * FROM identity_peer_invitations
        WHERE id=? AND device_id=? AND secret_hash=? AND revoked_at IS NULL AND consumed_pair_id IS NULL`,
          [request.invitationId, localDeviceId, this.crypto.sha256Hex(request.secret)]
        )
      ).rows[0];
      if (!invitation) throw new PeerTrustError('peer_invitation_unavailable');
      const window = invitation.remote_window
        ? (JSON.parse(String(invitation.remote_window)) as PeerRemoteWindow)
        : undefined;
      if (String(invitation.expires_at) <= now) {
        await checkpointObservedExpiries(this.engine, trustTime, [
          String(invitation.expires_at),
          window?.routeExpiresAt
        ]);
        throw new PeerTrustError('peer_invitation_unavailable');
      }
      if (Boolean(window) !== Boolean(remoteRoute))
        throw new PeerTrustError('peer_invitation_unavailable');
      if (window && remoteRoute) {
        if (
          window.connectionId !== remoteRoute.connectionId ||
          window.instanceId !== remoteRoute.instanceId ||
          window.baseUrl !== remoteRoute.baseUrl ||
          window.autoRenew !== remoteRoute.autoRenew ||
          window.routeExpiresAt !== remoteRoute.expiresAt
        )
          throw new PeerTrustError('peer_not_authorized');
        if (Date.parse(window.routeExpiresAt) <= Date.parse(now)) {
          await checkpointObservedExpiries(this.engine, trustTime, [window.routeExpiresAt]);
          throw new PeerTrustError('peer_invitation_unavailable');
        }
      }
      await this.engine.transaction([
        trustFloorBump(now),
        {
          sql: `UPDATE identity_peer_invitations SET consumed_pair_id=? WHERE id=? AND device_id=? AND secret_hash=?
          AND revoked_at IS NULL AND expires_at>? AND consumed_pair_id IS NULL RETURNING id`,
          params: [
            request.pairingId,
            request.invitationId,
            localDeviceId,
            this.crypto.sha256Hex(request.secret),
            now
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO identity_peer_pairings
          (id,local_device_id,invitation_id,peer_device_id,peer_certificate,peer_fingerprint,label,endpoint,direction,state,expires_at,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,'incoming','pending',?,?,?)`,
          params: [
            request.pairingId,
            localDeviceId,
            request.invitationId,
            peer.deviceId,
            peer.certificate,
            peer.fingerprint,
            request.label,
            endpoint,
            String(invitation.expires_at),
            now,
            now
          ]
        },
        ...(remoteRoute
          ? [
              {
                sql: 'UPDATE identity_peer_pairings SET remote_route=? WHERE id=?',
                params: [JSON.stringify(remoteRoute), request.pairingId]
              }
            ]
          : [])
      ]);
      return this.receipt(localDeviceId, peer, request.pairingId);
    });
  }

  async receipt(
    localDeviceId: string,
    peer: PeerCertificate,
    id: string
  ): Promise<PeerPairReceipt> {
    const pair = await this.proof(localDeviceId, peer, id, false);
    let expired = false;
    if (pair.state === 'pending') {
      const trustTime = await this.trustTime();
      if (Date.parse(pair.expiresAt) <= Date.parse(trustTime.effective)) {
        await checkpointObservedExpiries(this.engine, trustTime, [pair.expiresAt]);
        expired = true;
      }
    }
    return {
      version: 1,
      pairingId: pair.id,
      deviceId: localDeviceId,
      peerDeviceId: peer.deviceId,
      state: expired ? 'expired' : pair.state,
      acknowledged: pair.acknowledged
    };
  }

  async proof(
    localDeviceId: string,
    peer: PeerCertificate,
    id: string,
    paired = true
  ): Promise<PeerPair> {
    await this.key(localDeviceId);
    const pair = await this.pair(id);
    if (
      pair.localDeviceId !== localDeviceId ||
      pair.peerDeviceId !== peer.deviceId ||
      pair.peerFingerprint !== peer.fingerprint ||
      (paired && pair.state !== 'paired')
    )
      throw new PeerTrustError('peer_not_authorized');
    return pair;
  }

  async decide(
    token: string,
    id: string,
    approve: boolean,
    useOwnerSessions = false
  ): Promise<void> {
    await this.engine.coordinate('identity-peer-pair', async () => {
      const proof = await this.session(token);
      const pair = await this.owned(token, id);
      const trustTime = await this.trustTime();
      const now = trustTime.effective;
      const state = approve ? 'paired' : 'rejected';
      if (pair.direction !== 'incoming') throw new PeerTrustError('peer_invalid_decision', 400);
      if (pair.state === state) return;
      const expired =
        !Number.isFinite(Date.parse(pair.expiresAt)) ||
        Date.parse(pair.expiresAt) <= Date.parse(now);
      if (pair.state !== 'pending' || expired) {
        if (pair.state === 'pending' && expired)
          await checkpointObservedExpiries(this.engine, trustTime, [pair.expiresAt]);
        throw new PeerTrustError('peer_pair_not_pending', 409);
      }
      await this.engine.transaction([
        proof.guard,
        trustFloorBump(now),
        {
          sql: "UPDATE identity_peer_pairings SET state=?,use_owner_sessions=?,updated_at=? WHERE id=? AND state='pending' AND expires_at=? RETURNING id",
          params: [state, Number(approve && useOwnerSessions), now, id, pair.expiresAt],
          expectRows: 1
        }
      ]);
    });
  }

  async applyReceipt(token: string, id: string, receipt: PeerPairReceipt): Promise<PeerPair> {
    const proof = await this.session(token);
    const pair = await this.owned(token, id);
    if (pair.direction !== 'outgoing') throw new PeerTrustError('peer_local_confirmation_required');
    if (
      receipt.pairingId !== id ||
      receipt.deviceId !== pair.peerDeviceId ||
      receipt.peerDeviceId !== pair.localDeviceId
    )
      throw new PeerTrustError('peer_receipt_mismatch');
    if (receipt.state !== 'pending' && pair.state !== 'revoked') {
      const state = receipt.state === 'expired' ? 'rejected' : receipt.state;
      const now = await this.time();
      await this.engine.transaction([
        proof.guard,
        trustFloorBump(now),
        {
          sql: `UPDATE identity_peer_pairings SET state=?,invitation_sealed=NULL,updated_at=?
        WHERE id=? AND state IN ('pending','paired')`,
          params: [state, now, id]
        }
      ]);
    }
    return this.pair(id);
  }

  async acknowledge(localDeviceId: string, peer: PeerCertificate, id: string) {
    await this.proof(localDeviceId, peer, id);
    const now = await this.time();
    await this.engine.transaction([
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET acknowledged=1 WHERE id=? AND state='paired'",
        params: [id]
      }
    ]);
    return this.receipt(localDeviceId, peer, id);
  }

  async markAcknowledged(token: string, id: string) {
    const proof = await this.session(token);
    await this.owned(token, id);
    const now = await this.time();
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET acknowledged=1 WHERE id=? AND state='paired'",
        params: [id]
      }
    ]);
  }

  async revoke(token: string, id: string) {
    const proof = await this.session(token);
    await this.owned(token, id);
    const now = await this.time();
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: `UPDATE identity_peer_pairings SET state='revoked',
          revocation_pending=CASE
            WHEN endpoint IS NOT NULL OR remote_route IS NOT NULL OR relay_routes<>'[]'
            THEN 1 ELSE 0 END,
          invitation_sealed=NULL,updated_at=? WHERE id=?`,
        params: [now, id]
      }
    ]);
  }

  async receiveRevocation(localDeviceId: string, peer: PeerCertificate, id: string) {
    await this.proof(localDeviceId, peer, id, false);
    const now = await this.time();
    await this.engine.transaction([
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET state='revoked',revocation_pending=0,invitation_sealed=NULL,updated_at=? WHERE id=?",
        params: [now, id]
      }
    ]);
    return this.receipt(localDeviceId, peer, id);
  }

  async revocationDelivered(token: string, id: string) {
    const proof = await this.session(token);
    await this.owned(token, id);
    const now = await this.time();
    await this.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: "UPDATE identity_peer_pairings SET revocation_pending=0 WHERE id=? AND state='revoked'",
        params: [id]
      }
    ]);
  }
}

export async function openSqlitePeerTrustStore(
  db: SqliteOwnerDatabase,
  sealer: OutboundCredentialSealer,
  now = () => new Date(),
  crypto: IdentityCryptoPort = requireDefaultIdentityCrypto()
): Promise<PeerTrustStore> {
  assertIdentityCryptoShape(crypto);
  await applyIdentitySqliteMigrations(db);
  const current = Number(
    (
      await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
        'identity-peer-trust'
      ])
    ).rows[0]?.version ?? 0
  );
  if (current > 11) throw new PeerTrustError('peer_schema_newer_than_runtime', 503);
  await applyDomainMigrations(db, 'identity-peer-trust', [
    { version: 1, statements: [{ sql: schema, script: true }] },
    {
      version: 2,
      statements: [
        {
          script: true,
          sql: `
      CREATE TRIGGER identity_peer_device_created AFTER INSERT ON identity_peer_devices BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES('account',NEW.account_id,'peer.device.create','peer_device',NEW.id,'{}',NEW.created_at);
      END;
      CREATE TRIGGER identity_peer_invitation_created AFTER INSERT ON identity_peer_invitations BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES('host',NEW.device_id,'peer.invitation.create','peer_invitation',NEW.id,json_object('expiresAt',NEW.expires_at),NEW.created_at);
      END;
      CREATE TRIGGER identity_peer_pair_created AFTER INSERT ON identity_peer_pairings BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES('host',NEW.local_device_id,'peer.pair.request','peer_pairing',NEW.id,
          json_object('peerDeviceId',NEW.peer_device_id,'direction',NEW.direction),NEW.created_at);
      END;
      CREATE TRIGGER identity_peer_pair_changed AFTER UPDATE ON identity_peer_pairings
        WHEN OLD.state<>NEW.state OR OLD.acknowledged<>NEW.acknowledged OR OLD.revocation_pending<>NEW.revocation_pending BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES('host',NEW.local_device_id,'peer.pair.transition','peer_pairing',NEW.id,
          json_object('before',OLD.state,'after',NEW.state,'acknowledged',NEW.acknowledged,'revocationPending',NEW.revocation_pending),NEW.updated_at);
      END;
      CREATE TRIGGER identity_peer_grant_created AFTER INSERT ON identity_peer_grants BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        SELECT 'account',d.account_id,'peer.grant.approve','peer_grant',NEW.id,
          json_object('pairingId',NEW.pairing_id,'resourceId',NEW.resource_id,'action',NEW.action,'expiresAt',NEW.expires_at),NEW.created_at
        FROM identity_peer_devices d WHERE d.id=NEW.resource_id;
      END;
      CREATE TRIGGER identity_peer_grant_revoked AFTER UPDATE ON identity_peer_grants WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
        INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        SELECT 'account',d.account_id,'peer.grant.revoke','peer_grant',NEW.id,json_object('revision',NEW.revision),NEW.revoked_at
        FROM identity_peer_devices d WHERE d.id=NEW.resource_id;
      END;
      CREATE UNIQUE INDEX identity_peer_active_grant ON identity_peer_grants(pairing_id,resource_id,action) WHERE revoked_at IS NULL;
    `
        }
      ]
    },
    {
      version: 3,
      statements: [
        {
          script: true,
          sql: `
        ALTER TABLE identity_peer_grants ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{}';
        DROP INDEX identity_peer_active_grant;
        CREATE UNIQUE INDEX identity_peer_active_grant ON identity_peer_grants(pairing_id,resource_id,action,scope_json) WHERE revoked_at IS NULL;
      `
        }
      ]
    },
    {
      version: 4,
      statements: [
        {
          script: true,
          sql: `
        DROP TRIGGER identity_peer_grant_created;
        CREATE TRIGGER identity_peer_grant_created AFTER INSERT ON identity_peer_grants BEGIN
          INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
          SELECT 'account',d.account_id,'peer.grant.approve','peer_grant',NEW.id,
            json_object('pairingId',NEW.pairing_id,'resourceId',NEW.resource_id,'action',NEW.action,'scope',json(NEW.scope_json),'expiresAt',NEW.expires_at),NEW.created_at
          FROM identity_peer_devices d WHERE d.id=NEW.resource_id;
        END;
      `
        }
      ]
    },
    {
      version: 5,
      statements: [
        {
          sql: "ALTER TABLE identity_peer_pairings ADD COLUMN relay_routes TEXT NOT NULL DEFAULT '[]'"
        }
      ]
    },
    {
      version: 6,
      statements: [{ sql: 'ALTER TABLE identity_peer_pairings ADD COLUMN webrtc_expires_at TEXT' }]
    },
    {
      version: 7,
      statements: [
        { sql: 'ALTER TABLE identity_peer_invitations ADD COLUMN remote_window TEXT' },
        { sql: 'ALTER TABLE identity_peer_pairings ADD COLUMN remote_route TEXT' }
      ]
    },
    {
      version: 8,
      statements: [{ sql: 'ALTER TABLE identity_peer_pairings ADD COLUMN network_offer TEXT' }]
    },
    {
      version: 9,
      statements: [{ sql: 'ALTER TABLE identity_peer_pairings ADD COLUMN connection_policy TEXT' }]
    },
    {
      version: 10,
      statements: [
        {
          sql: 'SELECT 1 FROM identity_peer_devices d WHERE NOT EXISTS(SELECT 1 FROM host_owner_legacy_accounts m WHERE m.account_id=d.account_id) LIMIT 1',
          expectRows: 0
        },
        { sql: 'PRAGMA defer_foreign_keys=ON' },
        {
          script: true,
          sql: `
          DROP TRIGGER identity_peer_device_created;
          DROP TRIGGER identity_peer_grant_created;
          DROP TRIGGER identity_peer_grant_revoked;
          CREATE TABLE host_peer_devices_next (
            id TEXT PRIMARY KEY,owner_id TEXT NOT NULL UNIQUE REFERENCES host_owners(owner_id),
            label TEXT NOT NULL,certificate TEXT NOT NULL,fingerprint TEXT NOT NULL UNIQUE,
            private_key_sealed TEXT NOT NULL,settings TEXT,created_at TEXT NOT NULL);
          INSERT INTO host_peer_devices_next SELECT d.id,m.owner_id,d.label,d.certificate,d.fingerprint,
            d.private_key_sealed,d.settings,d.created_at FROM identity_peer_devices d
            JOIN host_owner_legacy_accounts m ON m.account_id=d.account_id;
          DROP TABLE identity_peer_devices;
          ALTER TABLE host_peer_devices_next RENAME TO identity_peer_devices;
          CREATE TRIGGER identity_peer_device_created AFTER INSERT ON identity_peer_devices BEGIN
            INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
            VALUES('local-owner',NEW.owner_id,'peer.device.create','peer_device',NEW.id,'{}',NEW.created_at);
          END;
          CREATE TRIGGER identity_peer_grant_created AFTER INSERT ON identity_peer_grants BEGIN
            INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
            SELECT 'local-owner',d.owner_id,'peer.grant.approve','peer_grant',NEW.id,
              json_object('pairingId',NEW.pairing_id,'resourceId',NEW.resource_id,'action',NEW.action,'scope',json(NEW.scope_json),'expiresAt',NEW.expires_at),NEW.created_at
            FROM identity_peer_devices d WHERE d.id=NEW.resource_id;
          END;
          CREATE TRIGGER identity_peer_grant_revoked AFTER UPDATE ON identity_peer_grants WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
            INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
            SELECT 'local-owner',d.owner_id,'peer.grant.revoke','peer_grant',NEW.id,json_object('revision',NEW.revision),NEW.revoked_at
            FROM identity_peer_devices d WHERE d.id=NEW.resource_id;
          END;
        `
        },
        { sql: 'SELECT * FROM pragma_foreign_key_check', expectRows: 0 },
        { sql: 'PRAGMA defer_foreign_keys=OFF' }
      ]
    },
    {
      version: 11,
      statements: [
        {
          sql: 'ALTER TABLE identity_peer_pairings ADD COLUMN use_owner_sessions INTEGER NOT NULL DEFAULT 0 CHECK(use_owner_sessions IN (0,1))'
        },
        {
          script: true,
          sql: `CREATE TRIGGER identity_peer_owner_sessions_approved
              AFTER UPDATE OF use_owner_sessions ON identity_peer_pairings
              WHEN OLD.use_owner_sessions=0 AND NEW.use_owner_sessions=1 BEGIN
                INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
                SELECT 'local-owner',d.owner_id,'peer.session.authorize_owner','peer_pairing',NEW.id,'{}',NEW.updated_at
                FROM identity_peer_devices d WHERE d.id=NEW.local_device_id;
              END;`
        }
      ]
    }
  ]);
  return new PeerTrustStore(sqliteEngine(db), sealer, now, crypto);
}
