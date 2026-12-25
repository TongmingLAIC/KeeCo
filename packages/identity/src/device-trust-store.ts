import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { requireDefaultIdentityCrypto, type IdentityCryptoPort } from './platform-crypto.js';
import type { LoginDeviceMetadata } from './login-devices.js';
import type {
  AuthorizationCacheLookup,
  AuthorizationCacheSeed,
  CachedAuthorizationDecision,
  DeviceAuthorizationPort,
  DeviceAuthorizationPrincipal,
  DeviceCredentialDenial
} from './device-authorization.js';
import {
  DeviceTrustError,
  assertOutboundRotationSnapshot,
  PAIRING_PURPOSES,
  type DeviceConnectionView,
  type DeviceCredentialRotated,
  type DeviceCredentialStatus,
  type DeviceEndpoint,
  type DeviceEndpointPort,
  type DeviceTrustPort,
  type OutboundCredentialLookup,
  type OutboundCredentialPort,
  type OutboundCredentialRecordInput,
  type OutboundCredentialRotateInput,
  type OutboundCredentialSealer,
  type OutboundEnrollmentEndpoint,
  type OutboundResealResult,
  type OutboundSealMigrationResult,
  type OutboundTargetCredential,
  type PairingConsumed,
  type PairingInvitationIssued,
  type PairingPurpose
} from './device-trust.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import {
  advanceTrustFloor,
  checkpointObservedExpiries,
  effectiveTrustNow,
  isExpiredTimestamp
} from './trust-clock.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';

export const pairingInvitationsTable = defineTable({
  name: 'identity_pairing_invitations',
  columns: {
    id: { type: 'text', primaryKey: true },
    account_id: { type: 'text' },
    issuing_device_id: { type: 'text' },
    purpose: { type: 'text' },
    code_hash: { type: 'text' },
    max_attempts: { type: 'integer' },
    attempts: { type: 'integer' },
    created_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' },
    consumed_at: { type: 'timestamp', nullable: true },
    consumed_device_id: { type: 'text', nullable: true },
    revoked_at: { type: 'timestamp', nullable: true }
  },
  unique: [['code_hash']]
});

export const trustClockTable = defineTable({
  name: 'identity_trust_clock',
  columns: {
    singleton: { type: 'integer', primaryKey: true },
    floor: { type: 'timestamp' }
  }
});

export const deviceConnectionsTable = defineTable({
  name: 'identity_device_connections',
  columns: {
    id: { type: 'text', primaryKey: true },
    device_id: { type: 'text' },
    expires_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'identity_device_connections_live', columns: ['device_id', 'expires_at'] }]
});

export const deviceEndpointsTable = defineTable({
  name: 'identity_device_endpoints',
  columns: {
    device_id: { type: 'text', primaryKey: true },
    base_url: { type: 'text' },
    learned_at: { type: 'timestamp' },
    source: { type: 'text' }
  }
});

export const deviceAuthorizationCacheTable = defineTable({
  name: 'identity_device_authorization_cache',
  columns: {
    id: { type: 'text', primaryKey: true },
    device_id: { type: 'text' },
    scope_key: { type: 'text' },
    allowed: { type: 'boolean' },
    reason: { type: 'text' },
    issued_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' }
  },
  unique: [['device_id', 'scope_key']],
  indexes: [{ name: 'identity_device_authorization_cache_expiry', columns: ['expires_at'] }]
});

export const outboundTargetCredentialsTable = defineTable({
  name: 'identity_outbound_target_credentials',
  columns: {
    target_scope: { type: 'text', primaryKey: true },
    device_key: { type: 'text' },
    generation: { type: 'integer' },
    expires_at: { type: 'timestamp', nullable: true },
    base_url: { type: 'text' },
    target_tenant_id: { type: 'text' },
    learned_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    key_key_id: { type: 'text', nullable: true },
    account_link_id: { type: 'text', nullable: true },
    account_id: { type: 'text', nullable: true },
    device_id: { type: 'text', nullable: true }
  }
});

/** Runs one pairing write inside the transaction that holds the host's admission. */
export type DeviceTrustTransaction = <T>(
  work: (tx: StorageTransaction) => Promise<T>
) => Promise<T>;

export interface DeviceTrustOptions {
  /** Captures admission for the verified invitation owner; each pairing write runs through it. */
  pairingAdmission?(accountId: string): Promise<DeviceTrustTransaction>;
  /** `resolveDevicePrincipal` reads through it, so a caller's open transaction sees its own writes. */
  principalEngine?: StorageEngine;
  now?: () => Date;
  pairingTtlMs?: number;
  pairingMaxAttempts?: number;
  leaseTtlMs?: number;
  touchIntervalMs?: number;
  /** How recently a device without a live lease must have been seen to list as `pending`. */
  presenceWindowMs?: number;
  crypto?: IdentityCryptoPort;
  /** Offline authorization-cache lifetime from effective time. */
  cacheTtlMs?: number;
  /** Absent: every outbound credential write and read refuses OUTBOUND_SECRETS_UNAVAILABLE. */
  outboundSealer?: OutboundCredentialSealer;
}

type Row = Record<string, EngineValue>;

interface DeviceSession {
  account_id: string;
  device_id: string;
}

interface InvitationRow {
  id: string;
  account_id: string;
  purpose: string;
  max_attempts: number;
  attempts: number;
  expires_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
}

type CredentialState =
  | {
      state: 'valid';
      deviceId: string;
      accountId: string;
      ownerUserId: string | null;
      generation: number;
      expiresAt: string | null;
    }
  | { state: 'unknown' }
  | { state: 'blocked' }
  | { state: 'expired'; expiresAt: string };

function iso(value: EngineValue | undefined): string {
  return String(value);
}

function isoOrNull(value: EngineValue | undefined): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function invitationOf(row: Row): InvitationRow {
  return {
    id: String(row['id']),
    account_id: String(row['account_id']),
    purpose: String(row['purpose']),
    max_attempts: Number(row['max_attempts']),
    attempts: Number(row['attempts']),
    expires_at: iso(row['expires_at']),
    consumed_at: isoOrNull(row['consumed_at']),
    revoked_at: isoOrNull(row['revoked_at'])
  };
}

function mapInvitationState(row: InvitationRow, now: string): never {
  if (row.revoked_at) throw new DeviceTrustError('PAIRING_REVOKED');
  if (row.consumed_at) throw new DeviceTrustError('PAIRING_ALREADY_USED');
  if (isExpiredTimestamp(row.expires_at, now)) throw new DeviceTrustError('PAIRING_EXPIRED');
  if (row.attempts >= row.max_attempts) throw new DeviceTrustError('PAIRING_TOO_MANY_ATTEMPTS');
  throw new DeviceTrustError('PAIRING_NOT_FOUND');
}

/** An absolute http(s) base with a host and no userinfo, query or hash, in one normalized spelling. */
function validateEndpointBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  if (!url.hostname || url.username || url.password || url.search || url.hash)
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  const normalized = url.toString();
  if (normalized.length > 2048) throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  return normalized;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** The target scope is opaque: non-empty, bounded, no control characters. */
function validateOutboundScope(scope: string): string {
  if (
    typeof scope !== 'string' ||
    scope.length === 0 ||
    scope.length > 512 ||
    hasControlCharacter(scope)
  )
    throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  return scope;
}

function canonicalOutboundGeneration(generation: number): number {
  if (
    typeof generation !== 'number' ||
    !Number.isInteger(generation) ||
    generation < 1 ||
    generation > Number.MAX_SAFE_INTEGER
  )
    throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  return generation;
}

function canonicalGenerationOf(value: EngineValue | undefined): number {
  const generation = Number(value);
  if (!Number.isSafeInteger(generation)) throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  return generation;
}

/** The remote deadline in ISO-Z spelling so floored-time comparisons stay lexicographic. */
function normalizeOutboundExpiry(expiresAt: string | null | undefined): string | null {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  return new Date(parsed).toISOString();
}

function isUniqueViolation(error: unknown, table: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, constraint, message } = error as {
    code?: unknown;
    constraint?: unknown;
    message?: unknown;
  };
  if (code === '23505') return typeof constraint === 'string' && constraint.includes(table);
  return (
    typeof message === 'string' &&
    message.includes('UNIQUE constraint failed') &&
    message.includes(table)
  );
}

function isExpectationFailure(error: unknown): boolean {
  return error instanceof StorageEngineError && error.code === 'engine_expectation_failed';
}

class CompareAndSwapMiss extends Error {}

function accountLinkOf(row: Row): Pick<OutboundTargetCredential, 'accountLink'> {
  return row['account_link_id'] && row['account_id'] && row['device_id']
    ? {
        accountLink: {
          linkId: String(row['account_link_id']),
          accountId: String(row['account_id']),
          deviceId: String(row['device_id'])
        }
      }
    : {};
}

/** Equal, or both NULL, for a nullable column. */
function sameNullable(column: string, value: EngineValue | undefined): [string, EngineValue[]] {
  const bound = value ?? null;
  return [`(${column}=? OR (${column} IS NULL AND CAST(? AS TEXT) IS NULL))`, [bound, bound]];
}

const OUTBOUND_COLUMNS =
  'device_key,key_key_id,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at,account_link_id,account_id,device_id';

function audit(input: {
  actorKind: 'account' | 'host';
  actorSubjectId: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  payload: unknown;
  at: string;
}): EngineStatement {
  return {
    sql: `INSERT INTO identity_audit_log
            (tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
          VALUES ('',NULL,?,?,?,?,?,?,?)`,
    params: [
      input.actorKind,
      input.actorSubjectId,
      input.action,
      input.resourceType,
      input.resourceId,
      JSON.stringify(input.payload),
      input.at
    ]
  };
}

async function run(tx: StorageTransaction, statement: EngineStatement) {
  return tx.query(statement.sql, statement.params);
}

/**
 * The device trust authority: pairing invitations, credential generations,
 * connection leases, the endpoint registry, the authorization cache and the
 * sealed outbound credential registry. Every method derives the acting
 * account from presented proof. Each mutation is one transaction whose first
 * write advances the trust floor, and every deadline in it is judged against
 * the floor that transaction holds.
 */
export class DeviceTrustStore
  implements DeviceTrustPort, DeviceEndpointPort, DeviceAuthorizationPort, OutboundCredentialPort
{
  private readonly now: () => Date;
  private readonly pairingTtlMs: number;
  private readonly pairingMaxAttempts: number;
  private readonly leaseTtlMs: number;
  private readonly touchIntervalMs: number;
  private readonly presenceWindowMs: number;
  private readonly cacheTtlMs: number;
  private readonly cryptoOption: IdentityCryptoPort | undefined;
  private readonly sealerOption: OutboundCredentialSealer | undefined;
  private readonly pairingAdmission: DeviceTrustOptions['pairingAdmission'];
  private readonly principalEngine: StorageEngine;

  constructor(
    private readonly engine: StorageEngine,
    options: DeviceTrustOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.pairingTtlMs = options.pairingTtlMs ?? 10 * 60_000;
    this.pairingMaxAttempts = options.pairingMaxAttempts ?? 5;
    this.leaseTtlMs = options.leaseTtlMs ?? 45_000;
    this.touchIntervalMs = options.touchIntervalMs ?? 15_000;
    this.presenceWindowMs = options.presenceWindowMs ?? 15 * 60_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 24 * 60 * 60_000;
    this.cryptoOption = options.crypto;
    this.sealerOption = options.outboundSealer;
    this.pairingAdmission = options.pairingAdmission;
    this.principalEngine = options.principalEngine ?? engine;
  }

  private get identityCrypto(): IdentityCryptoPort {
    return this.cryptoOption ?? requireDefaultIdentityCrypto();
  }

  private async effective(): Promise<string> {
    return (await effectiveTrustNow(this.engine, this.now)).effective;
  }

  private write<T>(
    work: (tx: StorageTransaction, effective: string) => Promise<T>,
    transact: DeviceTrustTransaction = (inner) => this.engine.transact(inner)
  ): Promise<T> {
    return transact(async (tx) => work(tx, await advanceTrustFloor(tx, this.engine, this.now)));
  }

  private async admitted(accountId: string): Promise<DeviceTrustTransaction | undefined> {
    return this.pairingAdmission?.(accountId);
  }

  private async deviceSession(token: string): Promise<DeviceSession> {
    if (!token.startsWith('acs_')) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const effective = await this.effective();
    const row = (
      await this.engine.query(
        `SELECT s.account_id,s.device_id,s.expires_at FROM identity_account_sessions s
         JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version
         JOIN identity_accounts a ON a.id=s.account_id AND a.status='active' AND a.authentication_mode='account'
         JOIN identity_login_devices d ON d.id=s.device_id AND d.account_id=a.id AND d.blocked_at IS NULL
         WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?`,
        [this.identityCrypto.sha256Hex(token), effective]
      )
    ).rows[0];
    if (!row || isExpiredTimestamp(String(row['expires_at']), effective))
      throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    return { account_id: String(row['account_id']), device_id: String(row['device_id']) };
  }

  private async readInvitation(
    db: Pick<StorageEngine, 'query'>,
    code: string
  ): Promise<InvitationRow | undefined> {
    const row = (
      await db.query(
        `SELECT id,account_id,purpose,max_attempts,attempts,expires_at,consumed_at,revoked_at
         FROM identity_pairing_invitations WHERE code_hash=?`,
        [this.identityCrypto.sha256Hex(code)]
      )
    ).rows[0];
    return row && invitationOf(row);
  }

  async createPairingInvitation(input: {
    token: string;
    purpose: PairingPurpose;
    ttlMs?: number;
    maxAttempts?: number;
  }): Promise<PairingInvitationIssued> {
    if (!(PAIRING_PURPOSES as readonly string[]).includes(input.purpose))
      throw new DeviceTrustError('PAIRING_PURPOSE_UNSUPPORTED');
    const session = await this.deviceSession(input.token);
    const maxAttempts = input.maxAttempts ?? this.pairingMaxAttempts;
    const transact = await this.admitted(session.account_id);
    const invitationId = newEntityId();
    // Storage keeps only the hash, so a relay that observes traffic holds no usable credential.
    const code = `pair_${this.identityCrypto.randomUrlSafeToken()}`;
    const expiresAt = await this.write(async (tx, effective) => {
      const expiresAt = new Date(
        Date.parse(effective) + (input.ttlMs ?? this.pairingTtlMs)
      ).toISOString();
      await tx.query(
        `INSERT INTO identity_pairing_invitations
           (id,account_id,issuing_device_id,purpose,code_hash,max_attempts,attempts,created_at,expires_at)
         VALUES (?,?,?,?,?,?,0,?,?)`,
        [
          invitationId,
          session.account_id,
          session.device_id,
          input.purpose,
          this.identityCrypto.sha256Hex(code),
          maxAttempts,
          effective,
          expiresAt
        ]
      );
      await run(
        tx,
        audit({
          actorKind: 'account',
          actorSubjectId: session.account_id,
          action: 'account.pairing.create',
          resourceType: 'pairing_invitation',
          resourceId: invitationId,
          payload: {},
          at: effective
        })
      );
      return expiresAt;
    }, transact);
    return { invitationId, code, purpose: input.purpose, expiresAt, maxAttempts };
  }

  async revokePairingInvitation(input: { token: string; invitationId: string }): Promise<void> {
    const session = await this.deviceSession(input.token);
    await this.write(async (tx, effective) => {
      // A foreign invitation is indistinguishable from a missing one; revoking twice keeps the first time.
      const revoked = await tx.query(
        'UPDATE identity_pairing_invitations SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND account_id=? AND consumed_at IS NULL',
        [effective, input.invitationId, session.account_id]
      );
      if (revoked.changes > 0) return;
      const row = (
        await tx.query(
          'SELECT account_id,consumed_at FROM identity_pairing_invitations WHERE id=?',
          [input.invitationId]
        )
      ).rows[0];
      if (!row || String(row['account_id']) !== session.account_id)
        throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
      if (row['consumed_at']) throw new DeviceTrustError('PAIRING_ALREADY_USED');
    });
  }

  async consumePairingInvitation(input: {
    code: string;
    deviceKey: string;
    metadata: LoginDeviceMetadata;
    endpointHint?: string;
  }): Promise<PairingConsumed> {
    if (!input.code || !input.deviceKey) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
    // A malformed hint must not cost the invitation an attempt.
    const endpointBaseUrl =
      input.endpointHint === undefined ? null : validateEndpointBaseUrl(input.endpointHint);
    const observed = await this.effective();
    const invitation = await this.readInvitation(this.engine, input.code);
    if (!invitation) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
    if (
      invitation.revoked_at ||
      invitation.consumed_at ||
      isExpiredTimestamp(invitation.expires_at, observed) ||
      invitation.attempts >= invitation.max_attempts
    )
      mapInvitationState(invitation, observed);
    const transact = await this.admitted(invitation.account_id);
    // The attempt commits on its own, so repeated hostile confirmations exhaust the invitation.
    await this.write(async (tx, effective) => {
      const burned = await tx.query(
        'UPDATE identity_pairing_invitations SET attempts=attempts+1 WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<max_attempts',
        [invitation.id, effective]
      );
      if (burned.changes === 1) return;
      const current = await this.readInvitation(tx, input.code);
      if (!current) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
      mapInvitationState(current, effective);
    }, transact);
    const deviceId = newEntityId();
    const keyHash = this.identityCrypto.sha256Hex(input.deviceKey);
    const userAgent = input.metadata.userAgent?.slice(0, 1024) ?? null;
    let consumedAt = observed;
    try {
      await this.write(async (tx, effective) => {
        consumedAt = effective;
        // The issuing device keeps primary; pairing never disturbs another device.
        await tx.query(
          `INSERT INTO identity_login_devices
             (id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [
            deviceId,
            invitation.account_id,
            keyHash,
            userAgent,
            input.metadata.ip,
            input.metadata.ip,
            effective,
            effective,
            effective,
            0
          ]
        );
        await tx.query(
          `INSERT INTO identity_device_credential_generations
             (id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at)
           VALUES (?,?,1,?,?,NULL,?,NULL)`,
          [newEntityId(), deviceId, keyHash, effective, `pairing:${invitation.id}`]
        );
        const consumed = await tx.query(
          'UPDATE identity_pairing_invitations SET consumed_at=?,consumed_device_id=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<=max_attempts',
          [effective, deviceId, invitation.id, effective]
        );
        if (consumed.changes !== 1) throw new CompareAndSwapMiss();
        await run(
          tx,
          audit({
            actorKind: 'account',
            actorSubjectId: invitation.account_id,
            action: 'account.pairing.consume',
            resourceType: 'login_device',
            resourceId: deviceId,
            payload: { invitationId: invitation.id, purpose: invitation.purpose },
            at: effective
          })
        );
        if (endpointBaseUrl === null) return;
        await tx.query(
          "INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source) VALUES (?,?,?,'pairing')",
          [deviceId, endpointBaseUrl, effective]
        );
        await run(
          tx,
          audit({
            actorKind: 'account',
            actorSubjectId: invitation.account_id,
            action: 'account.device.endpoint',
            resourceType: 'login_device',
            resourceId: deviceId,
            payload: { source: 'pairing', baseUrl: endpointBaseUrl },
            at: effective
          })
        );
      }, transact);
    } catch (error) {
      if (
        isUniqueViolation(error, 'identity_login_devices') ||
        isUniqueViolation(error, 'identity_device_credential_generations')
      )
        throw new DeviceTrustError('DEVICE_KEY_ALREADY_BOUND');
      if (error instanceof CompareAndSwapMiss) {
        const current = await this.readInvitation(this.engine, input.code);
        if (!current) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
        mapInvitationState(current, consumedAt);
      }
      throw error;
    }
    // Accounts are created with their membership and owner user together; an
    // account that lost every tenant spelling is not consumable.
    const tenant = (
      await this.engine.query(
        `SELECT COALESCE(u.tenant_id, m.tenant_id) AS tenant_id
         FROM identity_accounts a
         LEFT JOIN identity_account_memberships m ON m.account_id=a.id
         LEFT JOIN identity_users u ON u.id=a.owner_user_id
         WHERE a.id=?`,
        [invitation.account_id]
      )
    ).rows[0];
    const tenantId = tenant?.['tenant_id'];
    if (!tenantId) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
    return {
      accountId: invitation.account_id,
      deviceId,
      generation: 1,
      tenantId: String(tenantId),
      expiresAt: null
    };
  }

  async rotateDeviceCredential(input: {
    token: string;
    nextDeviceKey: string;
  }): Promise<DeviceCredentialRotated> {
    if (!input.nextDeviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    const session = await this.deviceSession(input.token);
    const active = (
      await this.engine.query(
        'SELECT generation FROM identity_device_credential_generations WHERE device_id=? AND retired_at IS NULL',
        [session.device_id]
      )
    ).rows[0];
    if (!active) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    return this.swapDeviceCredential({
      accountId: session.account_id,
      deviceId: session.device_id,
      retiredGeneration: Number(active['generation']),
      nextDeviceKey: input.nextDeviceKey,
      unexpired: false
    });
  }

  /**
   * The presented current key is the whole proof: the active, unexpired
   * generation of an unblocked device on an active account. Unknown, retired
   * and blocked keys share one 401; a genuine expired key is typed.
   */
  async rotateDeviceCredentialWithKey(input: {
    currentDeviceKey: string;
    nextDeviceKey: string;
  }): Promise<DeviceCredentialRotated> {
    if (!input.nextDeviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    if (!input.currentDeviceKey) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const active = (
      await this.engine.query(
        `SELECT g.device_id,g.generation,g.expires_at,d.account_id
           FROM identity_device_credential_generations g
           JOIN identity_login_devices d ON d.id=g.device_id AND d.blocked_at IS NULL
           JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' AND a.authentication_mode='account'
          WHERE g.key_hash=? AND g.retired_at IS NULL`,
        [this.identityCrypto.sha256Hex(input.currentDeviceKey)]
      )
    ).rows[0];
    if (!active) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const expiresAt = isoOrNull(active['expires_at']);
    if (expiresAt !== null && isExpiredTimestamp(expiresAt, trustTime.effective)) {
      await checkpointObservedExpiries(this.engine, trustTime, [expiresAt]);
      throw new DeviceTrustError('DEVICE_CREDENTIAL_EXPIRED', 401);
    }
    return this.swapDeviceCredential({
      accountId: String(active['account_id']),
      deviceId: String(active['device_id']),
      retiredGeneration: Number(active['generation']),
      nextDeviceKey: input.nextDeviceKey,
      unexpired: true
    });
  }

  private async swapDeviceCredential(input: {
    accountId: string;
    deviceId: string;
    retiredGeneration: number;
    nextDeviceKey: string;
    /** The retired generation must still be within its deadline at the swap. */
    unexpired: boolean;
  }): Promise<DeviceCredentialRotated> {
    const { accountId, deviceId, retiredGeneration } = input;
    const keyHash = this.identityCrypto.sha256Hex(input.nextDeviceKey);
    try {
      await this.write(async (tx, effective) => {
        const retired = await tx.query(
          `UPDATE identity_device_credential_generations SET retired_at=?
           WHERE device_id=? AND generation=? AND retired_at IS NULL
           ${input.unexpired ? 'AND (expires_at IS NULL OR expires_at>?)' : ''}`,
          [effective, deviceId, retiredGeneration, ...(input.unexpired ? [effective] : [])]
        );
        if (retired.changes !== 1) throw new CompareAndSwapMiss();
        await tx.query(
          `INSERT INTO identity_device_credential_generations
             (id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at)
           VALUES (?,?,?,?,?,NULL,'rotation',NULL)`,
          [newEntityId(), deviceId, retiredGeneration + 1, keyHash, effective]
        );
        // The devices row mirrors the active generation; sessions are untouched.
        const synced = await tx.query(
          'UPDATE identity_login_devices SET key_hash=?,last_seen_at=? WHERE id=? AND blocked_at IS NULL',
          [keyHash, effective, deviceId]
        );
        if (synced.changes !== 1) throw new DeviceTrustError('DEVICE_NOT_FOUND', 404);
        await run(
          tx,
          audit({
            actorKind: 'account',
            actorSubjectId: accountId,
            action: 'account.device.credential.rotate',
            resourceType: 'login_device',
            resourceId: deviceId,
            payload: { retiredGeneration, generation: retiredGeneration + 1 },
            at: effective
          })
        );
      });
    } catch (error) {
      // No key hash is ever reusable, including a retired one.
      if (
        isUniqueViolation(error, 'identity_device_credential_generations') ||
        isUniqueViolation(error, 'identity_login_devices')
      )
        throw new DeviceTrustError('DEVICE_KEY_ALREADY_BOUND');
      if (error instanceof CompareAndSwapMiss)
        throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
      throw error;
    }
    return { deviceId, generation: retiredGeneration + 1, retiredGeneration, expiresAt: null };
  }

  async deviceCredentialStatus(input: {
    deviceKey: string;
  }): Promise<DeviceCredentialStatus | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const row = (
      await this.engine.query(
        `SELECT g.device_id,g.generation,g.expires_at,d.account_id,d.blocked_at
         FROM identity_device_credential_generations g
         JOIN identity_login_devices d ON d.id=g.device_id
         WHERE g.key_hash=? AND g.retired_at IS NULL`,
        [this.identityCrypto.sha256Hex(input.deviceKey)]
      )
    ).rows[0];
    if (!row) return null;
    const deviceId = String(row['device_id']);
    const accountId = String(row['account_id']);
    if (row['blocked_at']) return { state: 'blocked', deviceId, accountId };
    const expiresAt = isoOrNull(row['expires_at']);
    const generation = Number(row['generation']);
    if (expiresAt !== null && isExpiredTimestamp(expiresAt, trustTime.effective)) {
      await checkpointObservedExpiries(this.engine, trustTime, [expiresAt]);
      return { state: 'expired', deviceId, accountId, generation, expiresAt };
    }
    return { state: 'eligible', deviceId, accountId, generation, expiresAt };
  }

  /** Credential first: rotation, revocation, blocking and merge invalidate every cache entry. */
  private async credentialState(
    db: Pick<StorageEngine, 'query'>,
    deviceKey: string,
    effective: string
  ): Promise<CredentialState> {
    const row = (
      await db.query(
        `SELECT g.device_id,g.generation,g.expires_at,d.account_id,d.blocked_at,a.owner_user_id
           FROM identity_device_credential_generations g
           JOIN identity_login_devices d ON d.id=g.device_id
           JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' AND a.authentication_mode='account'
          WHERE g.key_hash=? AND g.retired_at IS NULL`,
        [this.identityCrypto.sha256Hex(deviceKey)]
      )
    ).rows[0];
    if (!row) return { state: 'unknown' };
    if (row['blocked_at']) return { state: 'blocked' };
    const expiresAt = isoOrNull(row['expires_at']);
    if (expiresAt !== null && isExpiredTimestamp(expiresAt, effective))
      return { state: 'expired', expiresAt };
    return {
      state: 'valid',
      deviceId: String(row['device_id']),
      accountId: String(row['account_id']),
      ownerUserId: row['owner_user_id'] ? String(row['owner_user_id']) : null,
      generation: Number(row['generation']),
      expiresAt
    };
  }

  async resolveDevicePrincipal(input: {
    deviceKey: string;
  }): Promise<DeviceAuthorizationPrincipal | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const credential = await this.credentialState(
      this.principalEngine,
      input.deviceKey,
      trustTime.effective
    );
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return null;
    }
    if (credential.state !== 'valid') return null;
    return {
      deviceId: credential.deviceId,
      accountId: credential.accountId,
      ownerUserId: credential.ownerUserId,
      generation: credential.generation,
      expiresAt: credential.expiresAt
    };
  }

  async explainDeviceCredential(input: {
    deviceKey: string;
  }): Promise<DeviceCredentialDenial | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const credential = await this.credentialState(
      this.engine,
      input.deviceKey,
      trustTime.effective
    );
    if (credential.state === 'valid') return null;
    if (credential.state === 'blocked') return 'credential_blocked';
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return 'credential_expired';
    }
    return 'unknown_credential';
  }

  async cacheAuthorization(input: {
    deviceKey: string;
    scopeKey: string;
    decision: CachedAuthorizationDecision;
    authorityTtlMs?: number;
  }): Promise<AuthorizationCacheSeed> {
    return this.write(async (tx, effective) => {
      const credential = await this.credentialState(tx, input.deviceKey, effective);
      if (credential.state === 'unknown') return { stored: false, cause: 'unknown_credential' };
      if (credential.state === 'blocked') return { stored: false, cause: 'credential_blocked' };
      if (credential.state === 'expired') return { stored: false, cause: 'credential_expired' };
      const ttl = Math.min(input.authorityTtlMs ?? Number.MAX_SAFE_INTEGER, this.cacheTtlMs);
      // Offline grace never outlives the credential's own deadline.
      const deadline = Date.parse(effective) + ttl;
      const expiresAt = new Date(
        credential.expiresAt ? Math.min(deadline, Date.parse(credential.expiresAt)) : deadline
      ).toISOString();
      await tx.query(
        `INSERT INTO identity_device_authorization_cache
           (id,device_id,scope_key,allowed,reason,issued_at,expires_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT (device_id,scope_key) DO UPDATE SET
           allowed=excluded.allowed,reason=excluded.reason,
           issued_at=excluded.issued_at,expires_at=excluded.expires_at`,
        [
          newEntityId(),
          credential.deviceId,
          input.scopeKey,
          input.decision.allowed ? 1 : 0,
          input.decision.reason,
          effective,
          expiresAt
        ]
      );
      return { stored: true, expiresAt };
    });
  }

  async cachedAuthorization(input: {
    deviceKey: string;
    scopeKey: string;
  }): Promise<AuthorizationCacheLookup> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const credential = await this.credentialState(
      this.engine,
      input.deviceKey,
      trustTime.effective
    );
    if (credential.state === 'unknown') return { hit: false, cause: 'unknown_credential' };
    if (credential.state === 'blocked') return { hit: false, cause: 'credential_blocked' };
    if (credential.state === 'expired') {
      await checkpointObservedExpiries(this.engine, trustTime, [credential.expiresAt]);
      return { hit: false, cause: 'credential_expired' };
    }
    const row = (
      await this.engine.query(
        'SELECT allowed,reason,expires_at FROM identity_device_authorization_cache WHERE device_id=? AND scope_key=?',
        [credential.deviceId, input.scopeKey]
      )
    ).rows[0];
    if (!row) return { hit: false, cause: 'no_entry' };
    const expiresAt = iso(row['expires_at']);
    if (isExpiredTimestamp(expiresAt, trustTime.effective)) {
      await this.engine.query(
        'DELETE FROM identity_device_authorization_cache WHERE device_id=? AND scope_key=?',
        [credential.deviceId, input.scopeKey]
      );
      await checkpointObservedExpiries(this.engine, trustTime, [expiresAt]);
      return { hit: false, cause: 'entry_expired' };
    }
    return {
      hit: true,
      decision: { allowed: Number(row['allowed']) === 1, reason: String(row['reason']) },
      accountId: credential.accountId,
      expiresAt
    };
  }

  async leaseDeviceConnection(input: {
    token: string;
    connectionId: string;
    /** The origin the transport layer observed for the leasing request; recorded as source='lease'. */
    observedBaseUrl?: string;
  }): Promise<boolean> {
    let session: DeviceSession;
    try {
      session = await this.deviceSession(input.token);
    } catch (error) {
      // Only an unauthenticated caller yields false; storage failures propagate.
      if (error instanceof DeviceTrustError && error.code === 'DEVICE_AUTH_REQUIRED') return false;
      throw error;
    }
    const deviceId = session.device_id;
    const observedEndpoint =
      input.observedBaseUrl === undefined ? null : validateEndpointBaseUrl(input.observedBaseUrl);
    return this.write(async (tx, effective) => {
      const effectiveMs = Date.parse(effective);
      const leased = await tx.query(
        `INSERT INTO identity_device_connections(id,device_id,expires_at) VALUES (?,?,?)
         ON CONFLICT (id) DO UPDATE SET device_id=excluded.device_id,expires_at=excluded.expires_at
         WHERE identity_device_connections.device_id=excluded.device_id`,
        [input.connectionId, deviceId, new Date(effectiveMs + this.leaseTtlMs).toISOString()]
      );
      await tx.query(
        'UPDATE identity_login_devices SET last_seen_at=? WHERE id=? AND last_seen_at<?',
        [effective, deviceId, new Date(effectiveMs - this.touchIntervalMs).toISOString()]
      );
      if (observedEndpoint !== null) {
        await tx.query(
          `INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source)
           VALUES (?,?,?,'lease')
           ON CONFLICT (device_id) DO UPDATE SET
             base_url=excluded.base_url,learned_at=excluded.learned_at,source=excluded.source`,
          [deviceId, observedEndpoint, effective]
        );
        await run(
          tx,
          audit({
            actorKind: 'account',
            actorSubjectId: session.account_id,
            action: 'account.device.endpoint',
            resourceType: 'login_device',
            resourceId: deviceId,
            payload: { source: 'lease', baseUrl: observedEndpoint },
            at: effective
          })
        );
      }
      return leased.changes > 0;
    });
  }

  /** HTTP callers present their session; only trusted host cleanup omits it. */
  async releaseDeviceConnection(connectionId: string, token?: string): Promise<void> {
    const session = token === undefined ? null : await this.deviceSession(token);
    const effective = await this.effective();
    await this.engine.query(
      session === null
        ? 'DELETE FROM identity_device_connections WHERE id=? OR expires_at<=?'
        : 'DELETE FROM identity_device_connections WHERE (id=? AND device_id=?) OR expires_at<=?',
      session === null ? [connectionId, effective] : [connectionId, session.device_id, effective]
    );
  }

  private static peerView(
    deviceId: string,
    userAgent: string | null
  ): DeviceConnectionView['peer'] {
    const fallback = `Device ${deviceId.slice(0, 8)}`;
    if (!userAgent) return { kind: 'desktop', label: fallback };
    const mobile = /Mobile|Android|iPhone|iPad|iPod/i.test(userAgent);
    const web = /Mozilla|Chrome\/|Safari\/|Firefox\/|Edg\//i.test(userAgent);
    const kind: DeviceConnectionView['peer']['kind'] = mobile ? 'mobile' : web ? 'web' : 'desktop';
    const label = userAgent.replace(/\s+/g, ' ').trim().slice(0, 40) || fallback;
    return { kind, label };
  }

  async listDevices(input: { token: string }): Promise<readonly DeviceConnectionView[]> {
    const { account_id } = await this.deviceSession(input.token);
    const effective = await this.effective();
    const pendingFloor = new Date(Date.parse(effective) - this.presenceWindowMs).toISOString();
    const devices = (
      await this.engine.query(
        `SELECT d.id,d.user_agent,d.first_login_at,d.last_seen_at,d.blocked_at,
                (SELECT MAX(c.expires_at) FROM identity_device_connections c
                  WHERE c.device_id=d.id AND c.expires_at>?) AS lease_expires_at,
                (SELECT MAX(g.generation) FROM identity_device_credential_generations g
                  WHERE g.device_id=d.id AND g.retired_at IS NULL) AS generation
           FROM identity_login_devices d
          WHERE d.account_id=?
          ORDER BY d.first_login_at,d.id`,
        [effective, account_id]
      )
    ).rows;
    return devices.map((device) => {
      const id = String(device['id']);
      const lastSeenAt = iso(device['last_seen_at']);
      const leaseExpiresAt = isoOrNull(device['lease_expires_at']);
      const status: DeviceConnectionView['status'] =
        device['blocked_at'] !== null && device['blocked_at'] !== undefined
          ? 'revoked'
          : leaseExpiresAt !== null
            ? 'active'
            : lastSeenAt > pendingFloor
              ? 'pending'
              : 'expired';
      return {
        id,
        status,
        credentialGeneration: Number(device['generation'] ?? 0),
        peer: DeviceTrustStore.peerView(
          id,
          device['user_agent'] === null || device['user_agent'] === undefined
            ? null
            : String(device['user_agent'])
        ),
        establishedAt: iso(device['first_login_at']),
        lastSeenAt,
        // A block wins over any lingering lease.
        expiresAt: status === 'active' ? leaseExpiresAt : null
      };
    });
  }

  async setDeviceEndpoint(input: {
    token: string;
    deviceId: string;
    baseUrl: string | null;
  }): Promise<void> {
    const session = await this.deviceSession(input.token);
    const baseUrl = input.baseUrl === null ? null : validateEndpointBaseUrl(input.baseUrl);
    await this.write(async (tx, effective) => {
      // A foreign device is indistinguishable from a missing one, and stays owned until commit.
      await tx
        .guard([
          {
            sql: 'SELECT id FROM identity_login_devices WHERE id=? AND account_id=?',
            params: [input.deviceId, session.account_id],
            expectRows: 1
          }
        ])
        .catch((error: unknown) => {
          if (isExpectationFailure(error)) throw new DeviceTrustError('DEVICE_NOT_FOUND', 404);
          throw error;
        });
      await tx.query('DELETE FROM identity_device_endpoints WHERE device_id=?', [input.deviceId]);
      if (baseUrl !== null)
        await tx.query(
          "INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source) VALUES (?,?,?,'operator')",
          [input.deviceId, baseUrl, effective]
        );
      await run(
        tx,
        audit({
          actorKind: 'account',
          actorSubjectId: session.account_id,
          action: 'account.device.endpoint',
          resourceType: 'login_device',
          resourceId: input.deviceId,
          payload: baseUrl === null ? { cleared: true } : { source: 'operator', baseUrl },
          at: effective
        })
      );
    });
  }

  /** Null unless the device is unblocked and holds a live unretired generation. */
  async endpointOf(deviceId: string): Promise<DeviceEndpoint | null> {
    const effective = await this.effective();
    const row = (
      await this.engine.query(
        `SELECT e.base_url,e.learned_at,e.source
         FROM identity_device_endpoints e
         JOIN identity_login_devices d ON d.id=e.device_id AND d.blocked_at IS NULL
         WHERE e.device_id=?
           AND EXISTS (
             SELECT 1 FROM identity_device_credential_generations g
             WHERE g.device_id=e.device_id AND g.retired_at IS NULL
               AND (g.expires_at IS NULL OR g.expires_at>?)
           )`,
        [deviceId, effective]
      )
    ).rows[0];
    if (!row) return null;
    return {
      baseUrl: String(row['base_url']),
      learnedAt: Date.parse(iso(row['learned_at'])),
      source: String(row['source']) as DeviceEndpoint['source']
    };
  }

  private requireOutboundSealer(): OutboundCredentialSealer {
    if (!this.sealerOption) throw new DeviceTrustError('OUTBOUND_SECRETS_UNAVAILABLE', 409);
    return this.sealerOption;
  }

  /** An injected sealer is not a usable keyring: a locked ring refuses even with no rows to touch. */
  private async requireReadyOutboundSealer(): Promise<OutboundCredentialSealer> {
    const sealer = this.requireOutboundSealer();
    try {
      await sealer.activeKeyId();
    } catch (error) {
      DeviceTrustStore.sealerFailure(error);
    }
    return sealer;
  }

  /** Binds a ciphertext to its row, so a blob copied between rows does not authenticate. */
  private static outboundAad(targetScope: string): Uint8Array {
    return new TextEncoder().encode(`identity_outbound_target_credentials:v1:${targetScope}`);
  }

  private static sealerFailure(error: unknown): never {
    const code =
      typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code === 'secret_decrypt_failed' || code === 'secret_ciphertext_malformed')
      throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNREADABLE', 409);
    throw new DeviceTrustError('OUTBOUND_SECRETS_UNAVAILABLE', 409);
  }

  private async sealOutboundKey(
    targetScope: string,
    deviceKey: string
  ): Promise<{ ciphertext: string; keyKeyId: string }> {
    const sealer = this.requireOutboundSealer();
    try {
      const keyKeyId = await sealer.activeKeyId();
      const ciphertext = await sealer.seal(deviceKey, DeviceTrustStore.outboundAad(targetScope));
      return { ciphertext, keyKeyId };
    } catch (error) {
      return DeviceTrustStore.sealerFailure(error);
    }
  }

  private async unsealOutboundKey(targetScope: string, ciphertext: string): Promise<string> {
    const sealer = this.requireOutboundSealer();
    try {
      return await sealer.unseal(ciphertext, DeviceTrustStore.outboundAad(targetScope));
    } catch (error) {
      return DeviceTrustStore.sealerFailure(error);
    }
  }

  async recordOutboundCredential(
    input: OutboundCredentialRecordInput
  ): Promise<OutboundTargetCredential> {
    const targetScope = validateOutboundScope(input.targetScope);
    if (!input.deviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    const generation = canonicalOutboundGeneration(input.generation);
    const expiresAt = normalizeOutboundExpiry(input.expiresAt ?? null);
    const baseUrl = validateEndpointBaseUrl(input.baseUrl);
    if (!input.targetTenantId) throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
    if (
      input.accountLink &&
      ![input.accountLink.linkId, input.accountLink.accountId, input.accountLink.deviceId].every(
        (value) => typeof value === 'string' && value.length > 0
      )
    )
      throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
    // Sealed before any write: a keyring refusal leaves no trace and no plaintext ever lands.
    const sealed = await this.sealOutboundKey(targetScope, input.deviceKey);
    const learnedAt = await this.write(async (tx, effective) => {
      await tx.query(
        `INSERT INTO identity_outbound_target_credentials
           (target_scope,device_key,key_key_id,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at,account_link_id,account_id,device_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (target_scope) DO UPDATE SET
           device_key=excluded.device_key,
           key_key_id=excluded.key_key_id,
           generation=excluded.generation,
           expires_at=excluded.expires_at,
           base_url=excluded.base_url,
           target_tenant_id=excluded.target_tenant_id,
           learned_at=excluded.learned_at,
           updated_at=excluded.updated_at,
           account_link_id=excluded.account_link_id,account_id=excluded.account_id,device_id=excluded.device_id`,
        [
          targetScope,
          sealed.ciphertext,
          sealed.keyKeyId,
          generation,
          expiresAt,
          baseUrl,
          input.targetTenantId,
          effective,
          effective,
          input.accountLink?.linkId ?? null,
          input.accountLink?.accountId ?? null,
          input.accountLink?.deviceId ?? null
        ]
      );
      await run(
        tx,
        audit({
          actorKind: 'host',
          actorSubjectId: null,
          action: 'account.outbound_credential.record',
          resourceType: 'outbound_credential',
          resourceId: targetScope,
          payload: { generation, baseUrl, targetTenantId: input.targetTenantId, expiresAt },
          at: effective
        })
      );
      return Date.parse(effective);
    });
    return {
      targetScope,
      deviceKey: input.deviceKey,
      generation,
      expiresAt,
      baseUrl,
      targetTenantId: input.targetTenantId,
      ...(input.accountLink
        ? {
            accountLink: {
              linkId: input.accountLink.linkId,
              accountId: input.accountLink.accountId,
              deviceId: input.accountLink.deviceId
            }
          }
        : {}),
      learnedAt,
      updatedAt: learnedAt
    };
  }

  /** Advances only the key of a registered target, and only from the snapshot the caller holds. */
  async rotateOutboundCredential(
    input: OutboundCredentialRotateInput
  ): Promise<OutboundTargetCredential> {
    const targetScope = validateOutboundScope(input.targetScope);
    if (!input.deviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    const generation = canonicalOutboundGeneration(input.generation);
    const expiresAt = normalizeOutboundExpiry(input.expiresAt ?? null);
    const sealed = await this.sealOutboundKey(targetScope, input.deviceKey);
    return this.engine.coordinate('identity-pairing', async () => {
      const existing = (
        await this.engine.query(
          `SELECT ${OUTBOUND_COLUMNS} FROM identity_outbound_target_credentials WHERE target_scope=?`,
          [targetScope]
        )
      ).rows[0];
      if (!existing) throw new DeviceTrustError('OUTBOUND_NOT_REGISTERED', 404);
      if (!existing['key_key_id']) throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNSEALED', 409);
      assertOutboundRotationSnapshot(input, {
        targetScope,
        deviceKey: await this.unsealOutboundKey(targetScope, String(existing['device_key'])),
        generation: Number(existing['generation']),
        expiresAt: isoOrNull(existing['expires_at']),
        baseUrl: String(existing['base_url']),
        targetTenantId: String(existing['target_tenant_id']),
        learnedAt: Date.parse(iso(existing['learned_at'])),
        updatedAt: Date.parse(iso(existing['updated_at'])),
        ...accountLinkOf(existing)
      });
      const unchanged = OUTBOUND_COLUMNS.split(',').map((column) =>
        sameNullable(column, existing[column])
      );
      const updatedAt = await this.write(async (tx, effective) => {
        const updated = await tx.query(
          `UPDATE identity_outbound_target_credentials
              SET device_key=?,key_key_id=?,generation=?,expires_at=?,updated_at=?
            WHERE target_scope=? AND ${unchanged.map(([sql]) => sql).join(' AND ')}`,
          [
            sealed.ciphertext,
            sealed.keyKeyId,
            generation,
            expiresAt,
            effective,
            targetScope,
            ...unchanged.flatMap(([, params]) => params)
          ]
        );
        if (updated.changes !== 1) throw new DeviceTrustError('OUTBOUND_CREDENTIAL_CHANGED', 409);
        await run(
          tx,
          audit({
            actorKind: 'host',
            actorSubjectId: null,
            action: 'account.outbound_credential.rotate',
            resourceType: 'outbound_credential',
            resourceId: targetScope,
            payload: { generation, expiresAt },
            at: effective
          })
        );
        return Date.parse(effective);
      });
      return {
        targetScope,
        deviceKey: input.deviceKey,
        generation,
        expiresAt,
        baseUrl: String(existing['base_url']),
        targetTenantId: String(existing['target_tenant_id']),
        ...accountLinkOf(existing),
        learnedAt: Date.parse(iso(existing['learned_at'])),
        updatedAt
      };
    });
  }

  /** Idempotent: nothing on record, nothing to revoke. */
  async forgetOutboundCredential(targetScope: string): Promise<void> {
    const scope = validateOutboundScope(targetScope);
    await this.write(async (tx, effective) => {
      const deleted = (
        await tx.query(
          'DELETE FROM identity_outbound_target_credentials WHERE target_scope=? RETURNING generation',
          [scope]
        )
      ).rows[0];
      if (!deleted) return;
      await run(
        tx,
        audit({
          actorKind: 'host',
          actorSubjectId: null,
          action: 'account.outbound_credential.forget',
          resourceType: 'outbound_credential',
          resourceId: scope,
          payload: { generation: canonicalGenerationOf(deleted['generation']) },
          at: effective
        })
      );
    });
  }

  private async accountLink(targetScope: string) {
    const links = (
      await this.engine.query(
        'SELECT id,state FROM identity_account_connections WHERE target_scope=?',
        [targetScope]
      )
    ).rows;
    const active = links.filter((entry) => entry['state'] !== 'revoked');
    return {
      usable: links.length === 0 || (active.length === 1 && active[0]!['state'] === 'connected'),
      id: active[0]?.['id'] ?? null
    };
  }

  /**
   * An expired enrollment stays on disk answering `unavailable`, judged on
   * floored time so a rolled-back clock cannot revive it, and the observed
   * expiry is persisted so the refusal survives a restart.
   */
  async outboundCredentialOf(targetScope: string): Promise<OutboundCredentialLookup | null> {
    const trustTime = await effectiveTrustNow(this.engine, this.now);
    const row = (
      await this.engine.query(
        `SELECT ${OUTBOUND_COLUMNS} FROM identity_outbound_target_credentials WHERE target_scope=?`,
        [targetScope]
      )
    ).rows[0];
    if (!row) return null;
    const link = await this.accountLink(targetScope);
    if (!link.usable) return { kind: 'unavailable', reason: '统一账号连接尚未完成或已停止。' };
    const expiresAt = isoOrNull(row['expires_at']);
    if (expiresAt !== null && isExpiredTimestamp(expiresAt, trustTime.effective)) {
      await checkpointObservedExpiries(this.engine, trustTime, [expiresAt]);
      return { kind: 'unavailable', reason: '该目标凭据已过离线硬期限，需轮换后恢复。' };
    }
    // A row without a keyring id is legacy plaintext and is never handed out.
    if (row['key_key_id'] === null || row['key_key_id'] === undefined)
      throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNSEALED', 409);
    const deviceKey = await this.unsealOutboundKey(targetScope, String(row['device_key']));
    // The keystore may have waited: the key and its link must still be what was read.
    const currentTrustTime = await effectiveTrustNow(this.engine, this.now);
    const live = (
      await this.engine.query(
        `WITH links AS (
           SELECT id,state FROM identity_account_connections WHERE target_scope=?
         ) SELECT ${OUTBOUND_COLUMNS.split(',')
           .map((column) => `c.${column}`)
           .join(',')},
           (SELECT COUNT(*) FROM links) AS link_count,
           (SELECT COUNT(*) FROM links WHERE state<>'revoked') AS active_links,
           (SELECT id FROM links WHERE state<>'revoked' LIMIT 1) AS link_id,
           (SELECT state FROM links WHERE state<>'revoked' LIMIT 1) AS link_state
         FROM identity_outbound_target_credentials c WHERE c.target_scope=?`,
        [targetScope, targetScope]
      )
    ).rows[0];
    const effectiveAfterRead = Math.max(
      Date.parse(currentTrustTime.effective),
      this.now().getTime()
    );
    const expiredAfterRead =
      expiresAt !== null &&
      (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= effectiveAfterRead);
    if (
      !live ||
      Object.keys(row).some((key) => row[key] !== live[key]) ||
      (Number(live['link_count']) > 0 &&
        (Number(live['active_links']) !== 1 || live['link_state'] !== 'connected')) ||
      (live['link_id'] ?? null) !== link.id ||
      expiredAfterRead
    ) {
      if (expiredAfterRead)
        await checkpointObservedExpiries(
          this.engine,
          { ...currentTrustTime, effective: new Date(effectiveAfterRead).toISOString() },
          [expiresAt]
        );
      return { kind: 'unavailable', reason: '目标凭据或账号连接已变化。' };
    }
    return {
      kind: 'ok',
      targetScope,
      deviceKey,
      generation: canonicalGenerationOf(row['generation']),
      expiresAt,
      baseUrl: String(row['base_url']),
      targetTenantId: String(row['target_tenant_id']),
      ...accountLinkOf(row),
      learnedAt: Date.parse(iso(row['learned_at'])),
      updatedAt: Date.parse(iso(row['updated_at']))
    };
  }

  /** Enrollment facts only, whatever the credential's state. */
  async endpointFor(targetScope: string): Promise<OutboundEnrollmentEndpoint | null> {
    const row = (
      await this.engine.query(
        'SELECT base_url,target_tenant_id FROM identity_outbound_target_credentials WHERE target_scope=?',
        [targetScope]
      )
    ).rows[0];
    if (!row) return null;
    return { baseUrl: String(row['base_url']), tenantId: String(row['target_tenant_id']) };
  }

  /**
   * Seals each legacy plaintext row under the active key. Every write is a
   * compare-and-swap on the legacy state, so concurrent runs converge and a
   * rerun finishes what a crash left. Sealing changes provenance only, so the
   * floor does not move.
   */
  async sealLegacyOutboundCredentials(): Promise<OutboundSealMigrationResult> {
    await this.requireReadyOutboundSealer();
    return this.engine.coordinate('identity-pairing', async () => {
      const effective = await this.effective();
      const totalRow = (
        await this.engine.query('SELECT COUNT(*) AS n FROM identity_outbound_target_credentials')
      ).rows[0];
      const legacy = (
        await this.engine.query(
          'SELECT target_scope,device_key,generation FROM identity_outbound_target_credentials WHERE key_key_id IS NULL'
        )
      ).rows;
      let sealed = 0;
      let alreadySealed = Number(totalRow?.['n'] ?? 0) - legacy.length;
      for (const row of legacy) {
        const targetScope = String(row['target_scope']);
        const material = await this.sealOutboundKey(targetScope, String(row['device_key']));
        try {
          await this.engine.transaction([
            {
              sql: 'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=? WHERE target_scope=? AND key_key_id IS NULL',
              params: [material.ciphertext, material.keyKeyId, targetScope],
              expectRows: 1
            },
            audit({
              actorKind: 'host',
              actorSubjectId: null,
              action: 'account.outbound_credential.seal',
              resourceType: 'outbound_credential',
              resourceId: targetScope,
              payload: {
                keyKeyId: material.keyKeyId,
                generation: canonicalGenerationOf(row['generation'])
              },
              at: effective
            })
          ]);
          sealed += 1;
        } catch (error) {
          if (!isExpectationFailure(error)) throw error;
          alreadySealed += 1;
        }
      }
      return { sealed, alreadySealed };
    });
  }

  /** Re-seals every readable row under the active slot, with the same compare-and-swap discipline. */
  async resealOutboundCredentials(): Promise<OutboundResealResult> {
    const sealer = await this.requireReadyOutboundSealer();
    return this.engine.coordinate('identity-pairing', async () => {
      const effective = await this.effective();
      const rows = (
        await this.engine.query(
          'SELECT target_scope,device_key,key_key_id,generation FROM identity_outbound_target_credentials WHERE key_key_id IS NOT NULL'
        )
      ).rows;
      let resealed = 0;
      let alreadyActive = 0;
      for (const row of rows) {
        const targetScope = String(row['target_scope']);
        const aad = DeviceTrustStore.outboundAad(targetScope);
        const ciphertext = String(row['device_key']);
        let underActive = false;
        if (sealer.sealedByActiveKey) {
          try {
            underActive = await sealer.sealedByActiveKey(ciphertext, aad);
          } catch (error) {
            DeviceTrustStore.sealerFailure(error);
          }
        }
        if (underActive) {
          alreadyActive += 1;
          continue;
        }
        const material = await this.sealOutboundKey(
          targetScope,
          await this.unsealOutboundKey(targetScope, ciphertext)
        );
        try {
          await this.engine.transaction([
            {
              sql: 'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=? WHERE target_scope=? AND device_key=?',
              params: [material.ciphertext, material.keyKeyId, targetScope, ciphertext],
              expectRows: 1
            },
            audit({
              actorKind: 'host',
              actorSubjectId: null,
              action: 'account.outbound_credential.reseal',
              resourceType: 'outbound_credential',
              resourceId: targetScope,
              payload: {
                fromKeyId: String(row['key_key_id']),
                toKeyId: material.keyKeyId,
                generation: canonicalGenerationOf(row['generation'])
              },
              at: effective
            })
          ]);
          resealed += 1;
        } catch (error) {
          if (!isExpectationFailure(error)) throw error;
          alreadyActive += 1;
        }
      }
      return { resealed, alreadyActive };
    });
  }
}

/** A SQLite host applies the identity migrations before the store opens. */
export async function openSqliteDeviceTrustStore(
  db: SqliteOwnerDatabase,
  options: DeviceTrustOptions = {}
): Promise<DeviceTrustStore> {
  await applyIdentitySqliteMigrations(db);
  return new DeviceTrustStore(sqliteEngine(db), options);
}
