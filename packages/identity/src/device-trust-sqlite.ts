import { newEntityId } from '@keeco/ids';
import { requireDefaultIdentityCrypto, type IdentityCryptoPort } from './platform-crypto.js';
import type { LoginDeviceMetadata } from './login-devices.js';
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
import { isUniqueViolation, type SqliteOwnerDatabase } from './account-store-sqlite.js';
import { checkpointObservedExpiries, effectiveTrustNow, trustFloorBump } from './trust-clock.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';

export interface SqliteDeviceTrustOptions {
  now?: () => Date;
  /** Invitation lifetime; the design default is ten minutes. */
  pairingTtlMs?: number;
  pairingMaxAttempts?: number;
  /** Cross-process connection lease lifetime (PG 0242 uses 45 seconds). */
  leaseTtlMs?: number;
  /** last_seen refresh throttle for leases (PG uses 15 seconds). */
  touchIntervalMs?: number;
  /**
   * Connection-view presence window: how recently a device without a live
   * lease must have been seen to read as `pending` instead of `expired`
   * (listDevices). A view policy, never a trust decision — callers may tune
   * it at composition. Default fifteen minutes.
   */
  presenceWindowMs?: number;
  /**
   * E 批 (EC-07 M1): platform crypto capability for key hashing and pairing
   * code material. Non-Node hosts inject their bridge here; the desktop
   * barrel installs a process default so existing callers are unchanged.
   * sha256Hex matches hashSessionToken and randomUrlSafeToken matches
   * newSessionToken byte-for-byte.
   */
  crypto?: IdentityCryptoPort;
  /**
   * P1 repair (2026-10-18): host-keyring sealing for the OUTBOUND credential
   * registry. Composition injects an adapter over A02's fail-closed
   * `SecretsAccess` (AES-256-GCM, retired slots readable during rotation).
   * Absent ⇒ every outbound write/read refuses OUTBOUND_SECRETS_UNAVAILABLE:
   * there is deliberately no plaintext or dev-key fallback on this path.
   * The endpoint read face (`endpointFor`) needs no secret and keeps working.
   */
  outboundSealer?: OutboundCredentialSealer;
}

interface DeviceSessionRow {
  account_id: string;
  device_id: string;
}

interface InvitationRow {
  id: string;
  account_id: string;
  issuing_device_id: string;
  purpose: string;
  max_attempts: number;
  attempts: number;
  expires_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
}

function mapInvitationState(row: InvitationRow, now: string): never {
  if (row.revoked_at) throw new DeviceTrustError('PAIRING_REVOKED');
  if (row.consumed_at) throw new DeviceTrustError('PAIRING_ALREADY_USED');
  if (row.expires_at <= now) throw new DeviceTrustError('PAIRING_EXPIRED');
  if (row.attempts >= row.max_attempts) throw new DeviceTrustError('PAIRING_TOO_MANY_ATTEMPTS');
  throw new DeviceTrustError('PAIRING_NOT_FOUND');
}

/**
 * Endpoint write gate: an absolute http(s) URL with a host, no userinfo
 * (embedded credentials — §9.3-adjacent refusal), no query/hash (this is a
 * base, not a request), bounded length. Returns the NORMALIZED form so the
 * registry stores one spelling per device. Fail-closed on anything else —
 * an unroutable or credential-carrying base would be silently trusted by
 * every later delegation send.
 */
function validateEndpointBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) {
    throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  }
  const normalized = url.toString();
  if (normalized.length > 2048) throw new DeviceTrustError('ENDPOINT_INVALID', 400);
  return normalized;
}

/**
 * Outbound write gates (batch 8): the targetScope is an OPAQUE identity (A04's
 * frozen executionScope spelling — never parsed here), so the gate is purely
 * lexical: non-empty, bounded, no control characters. Generation must be a
 * canonical positive integer (the remote's own counter — 1 after consume,
 * +1 per rotation). `expiresAt` is the REMOTE-set hard deadline: absent/empty
 * means none, anything else must parse and is stored in normalized ISO-Z
 * spelling so floored-time comparisons stay lexicographic. All three refuse
 * with OUTBOUND_RECORD_INVALID before any durable write, leaving nothing
 * behind — a malformed mirror must never half-land next to a real remote
 * fact it claims to reflect.
 */
/** C0 controls and DEL are never legitimate in an opaque target scope. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateOutboundScope(scope: string): string {
  if (
    typeof scope !== 'string' ||
    scope.length === 0 ||
    scope.length > 512 ||
    hasControlCharacter(scope)
  ) {
    throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  }
  return scope;
}

function canonicalOutboundGeneration(generation: number): number {
  if (
    typeof generation !== 'number' ||
    !Number.isInteger(generation) ||
    generation < 1 ||
    generation > Number.MAX_SAFE_INTEGER
  ) {
    throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  }
  return generation;
}

function normalizeOutboundExpiry(expiresAt: string | null | undefined): string | null {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) throw new DeviceTrustError('OUTBOUND_RECORD_INVALID', 400);
  return new Date(parsed).toISOString();
}

/**
 * SQLite adapter of the device trust port (B batch). Every mutation is one
 * owner transaction batch; `coordinate('identity-pairing')` serializes
 * in-process callers and the CAS guards (`expectRows`) re-validate state that
 * was pre-read, so a cross-process race can only fail a batch, never corrupt
 * one. Credential generations are the trust authority;
 * `identity_login_devices.key_hash` is kept in sync as the active generation
 * hash because the session/bind queries already key off it.
 */
export class SqliteDeviceTrustStore
  implements DeviceTrustPort, DeviceEndpointPort, OutboundCredentialPort
{
  private readonly now: () => Date;
  private readonly pairingTtlMs: number;
  private readonly pairingMaxAttempts: number;
  private readonly leaseTtlMs: number;
  private readonly touchIntervalMs: number;
  private readonly presenceWindowMs: number;
  private readonly cryptoOption: IdentityCryptoPort | undefined;
  private readonly sealerOption: OutboundCredentialSealer | undefined;

  private constructor(
    private readonly db: SqliteOwnerDatabase,
    options: SqliteDeviceTrustOptions
  ) {
    this.now = options.now ?? (() => new Date());
    this.pairingTtlMs = options.pairingTtlMs ?? 10 * 60_000;
    this.pairingMaxAttempts = options.pairingMaxAttempts ?? 5;
    this.leaseTtlMs = options.leaseTtlMs ?? 45_000;
    this.touchIntervalMs = options.touchIntervalMs ?? 15_000;
    this.presenceWindowMs = options.presenceWindowMs ?? 15 * 60_000;
    this.cryptoOption = options.crypto;
    this.sealerOption = options.outboundSealer;
  }

  /**
   * Sealing helpers (P1 repair). The AAD binds each ciphertext to its row's
   * targetScope, so a blob copied between rows fails authentication instead
   * of silently naming the wrong target. Sealer errors are mapped here — one
   * place, no key material in messages — and the absence of a sealer is a
   * typed refusal, never a plaintext write.
   */
  private requireOutboundSealer(): OutboundCredentialSealer {
    if (!this.sealerOption) throw new DeviceTrustError('OUTBOUND_SECRETS_UNAVAILABLE', 409);
    return this.sealerOption;
  }

  /**
   * Migration entry-point readiness: an INJECTED sealer is not a USABLE
   * keyring. Both migration paths can legitimately scan zero rows to touch,
   * yet a locked/missing host ring must still surface the capability refusal
   * instead of a zero-row "success" (T′ C7). Probes the active slot once;
   * failures keep the typed mapping and never echo key material.
   */
  private async requireReadyOutboundSealer(): Promise<OutboundCredentialSealer> {
    const sealer = this.requireOutboundSealer();
    try {
      await sealer.activeKeyId();
    } catch (error) {
      SqliteDeviceTrustStore.sealerFailure(error);
    }
    return sealer;
  }

  private static outboundAad(targetScope: string): Uint8Array {
    return new TextEncoder().encode(`identity_outbound_target_credentials:v1:${targetScope}`);
  }

  private static sealerFailure(error: unknown): never {
    const code =
      typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code === 'secret_decrypt_failed' || code === 'secret_ciphertext_malformed') {
      throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNREADABLE', 409);
    }
    // locked/missing/unsupported/unavailable/shape — and anything unexpected:
    // the credential is unusable either way, and the failure stays typed.
    throw new DeviceTrustError('OUTBOUND_SECRETS_UNAVAILABLE', 409);
  }

  private async sealOutboundKey(
    targetScope: string,
    deviceKey: string
  ): Promise<{ ciphertext: string; keyKeyId: string }> {
    const sealer = this.requireOutboundSealer();
    try {
      const keyKeyId = await sealer.activeKeyId();
      const ciphertext = await sealer.seal(
        deviceKey,
        SqliteDeviceTrustStore.outboundAad(targetScope)
      );
      return { ciphertext, keyKeyId };
    } catch (error) {
      SqliteDeviceTrustStore.sealerFailure(error);
    }
  }

  private async unsealOutboundKey(targetScope: string, ciphertext: string): Promise<string> {
    const sealer = this.requireOutboundSealer();
    try {
      return await sealer.unseal(ciphertext, SqliteDeviceTrustStore.outboundAad(targetScope));
    } catch (error) {
      SqliteDeviceTrustStore.sealerFailure(error);
    }
  }

  /** Rotation-window re-seal: unseal under whichever ring slot authenticates,
   * then seal under the ACTIVE slot, AAD unchanged. */
  private async resealOutboundKey(
    targetScope: string,
    ciphertext: string
  ): Promise<{ ciphertext: string; keyKeyId: string }> {
    const plaintext = await this.unsealOutboundKey(targetScope, ciphertext);
    return this.sealOutboundKey(targetScope, plaintext);
  }

  /** Resolved lazily so opening the store never needs a crypto capability. */
  private get identityCrypto(): IdentityCryptoPort {
    return this.cryptoOption ?? requireDefaultIdentityCrypto();
  }

  /** Applies the identity domain migrations (v1+v2), then returns the store. */
  static async open(
    db: SqliteOwnerDatabase,
    options: SqliteDeviceTrustOptions = {}
  ): Promise<SqliteDeviceTrustStore> {
    await applyIdentitySqliteMigrations(db);
    return new SqliteDeviceTrustStore(db, options);
  }

  /** Account+device facts strictly from a presented session token. */
  private async deviceSession(token: string): Promise<DeviceSessionRow> {
    if (!token.startsWith('acs_')) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const row = (
      await this.db.query(
        `SELECT s.account_id,s.device_id FROM identity_account_sessions s
         JOIN identity_account_credentials c ON c.account_id=s.account_id AND c.version=s.credential_version
         JOIN identity_accounts a ON a.id=s.account_id AND a.status='active' AND a.authentication_mode='account'
         JOIN identity_login_devices d ON d.id=s.device_id AND d.account_id=a.id AND d.blocked_at IS NULL
         WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?`,
        [this.identityCrypto.sha256Hex(token), this.now().toISOString()]
      )
    ).rows[0];
    if (!row) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    return { account_id: String(row['account_id']), device_id: String(row['device_id']) };
  }

  private async readInvitation(code: string): Promise<InvitationRow | undefined> {
    return (
      await this.db.query(
        `SELECT id,account_id,issuing_device_id,purpose,max_attempts,attempts,expires_at,consumed_at,revoked_at
         FROM identity_pairing_invitations WHERE code_hash=?`,
        [this.identityCrypto.sha256Hex(code)]
      )
    ).rows[0] as InvitationRow | undefined;
  }

  async createPairingInvitation(input: {
    token: string;
    purpose: PairingPurpose;
    ttlMs?: number;
    maxAttempts?: number;
  }): Promise<PairingInvitationIssued> {
    if (!(PAIRING_PURPOSES as readonly string[]).includes(input.purpose)) {
      throw new DeviceTrustError('PAIRING_PURPOSE_UNSUPPORTED');
    }
    const session = await this.deviceSession(input.token);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    const expiresAt = new Date(
      Date.parse(effective) + (input.ttlMs ?? this.pairingTtlMs)
    ).toISOString();
    const maxAttempts = input.maxAttempts ?? this.pairingMaxAttempts;
    const invitationId = newEntityId();
    // The raw value exists only in this response; storage keeps its hash, so a
    // relay that observes traffic never holds a usable credential (H07).
    const code = `pair_${this.identityCrypto.randomUrlSafeToken()}`;
    await this.db.coordinate('identity-pairing', async () => {
      await this.db.transaction([
        trustFloorBump(effective),
        {
          sql: 'INSERT INTO identity_pairing_invitations(id,account_id,issuing_device_id,purpose,code_hash,max_attempts,attempts,created_at,expires_at) VALUES (?,?,?,?,?,?,0,?,?)',
          params: [
            invitationId,
            session.account_id,
            session.device_id,
            input.purpose,
            this.identityCrypto.sha256Hex(code),
            maxAttempts,
            now,
            expiresAt
          ]
        },
        {
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.pairing.create','pairing_invitation',?,'{}',?)",
          params: [session.account_id, invitationId, now]
        }
      ]);
    });
    return { invitationId, code, purpose: input.purpose, expiresAt, maxAttempts };
  }

  async revokePairingInvitation(input: { token: string; invitationId: string }): Promise<void> {
    const session = await this.deviceSession(input.token);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    await this.db.coordinate('identity-pairing', async () => {
      // account_id in the guard: a foreign invitation is indistinguishable
      // from a missing one — no cross-account existence leak (I07). An
      // already-revoked invitation still matches (COALESCE keeps the original
      // timestamp), making revoke idempotent.
      const [, revoked] = await this.db.transaction([
        trustFloorBump(effective),
        {
          sql: 'UPDATE identity_pairing_invitations SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND account_id=? AND consumed_at IS NULL',
          params: [now, input.invitationId, session.account_id]
        }
      ]);
      if (!revoked) throw new Error('Missing device revocation transaction result');
      if (revoked.changes === 0) {
        const row = (
          await this.db.query(
            'SELECT account_id,consumed_at FROM identity_pairing_invitations WHERE id=?',
            [input.invitationId]
          )
        ).rows[0];
        if (!row || String(row['account_id']) !== session.account_id) {
          throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
        }
        if (row['consumed_at']) throw new DeviceTrustError('PAIRING_ALREADY_USED');
      }
    });
  }

  async consumePairingInvitation(input: {
    code: string;
    deviceKey: string;
    metadata: LoginDeviceMetadata;
    /** Self-reported by the NEW device at pairing; a hint, recorded as
     * source='pairing' exactly once with the identity it creates. */
    endpointHint?: string;
  }): Promise<PairingConsumed> {
    if (!input.code || !input.deviceKey) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
    // Validate BEFORE the attempt-burning batch: a malformed hint must not
    // cost the invitation one of its hostile-confirmations budget (H07).
    const endpointBaseUrl =
      input.endpointHint === undefined ? null : validateEndpointBaseUrl(input.endpointHint);
    return this.db.coordinate('identity-pairing', async () => {
      const { effective } = await effectiveTrustNow(this.db, this.now);
      const now = effective;
      const invitation = await this.readInvitation(input.code);
      if (!invitation) throw new DeviceTrustError('PAIRING_NOT_FOUND', 404);
      if (
        invitation.revoked_at ||
        invitation.consumed_at ||
        invitation.expires_at <= now ||
        invitation.attempts >= invitation.max_attempts
      ) {
        mapInvitationState(invitation, now);
      }
      // Batch A — burn one attempt under every validity condition. Committed
      // on its own: a failed bind below still spends the attempt, so repeated
      // hostile confirmations exhaust the invitation (H07). It also ratchets
      // the trust clock floor (H14).
      await this.db.transaction([
        {
          sql: 'UPDATE identity_pairing_invitations SET attempts=attempts+1 WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<max_attempts',
          params: [invitation.id, now],
          expectRows: 1
        },
        trustFloorBump(effective)
      ]);
      const deviceId = newEntityId();
      const keyHash = this.identityCrypto.sha256Hex(input.deviceKey);
      const userAgent = input.metadata.userAgent?.slice(0, 1024) ?? null;
      // Batch B — bind atomically: device row first (the consumed pointer and
      // the generation row reference it), then the single-consumption CAS.
      try {
        await this.db.transaction([
          {
            // is_primary=0: the issuing device keeps primary; pairing never
            // disturbs the issuer or any other legitimate device (I15).
            sql: 'INSERT INTO identity_login_devices(id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary) VALUES (?,?,?,?,?,?,?,?,?,0)',
            params: [
              deviceId,
              invitation.account_id,
              keyHash,
              userAgent,
              input.metadata.ip,
              input.metadata.ip,
              now,
              now,
              now
            ]
          },
          {
            sql: 'INSERT INTO identity_device_credential_generations(id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at) VALUES (?,?,1,?,?,NULL,?,NULL)',
            params: [newEntityId(), deviceId, keyHash, now, `pairing:${invitation.id}`]
          },
          {
            sql: 'UPDATE identity_pairing_invitations SET consumed_at=?,consumed_device_id=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<=max_attempts',
            params: [now, deviceId, invitation.id, now],
            expectRows: 1
          },
          {
            sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.pairing.consume','login_device',?,?,?)",
            params: [
              invitation.account_id,
              deviceId,
              JSON.stringify({ invitationId: invitation.id, purpose: invitation.purpose }),
              now
            ]
          },
          // Endpoint learning rides the SAME atomic batch: no state where the
          // device exists with an endpoint its identity row never accepted.
          ...(endpointBaseUrl === null
            ? []
            : [
                {
                  sql: "INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source) VALUES (?,?,?,'pairing')",
                  params: [deviceId, endpointBaseUrl, now]
                },
                {
                  sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.device.endpoint','login_device',?,?,?)",
                  params: [
                    invitation.account_id,
                    deviceId,
                    JSON.stringify({ source: 'pairing', baseUrl: endpointBaseUrl }),
                    now
                  ]
                }
              ])
        ]);
      } catch (error) {
        if (
          isUniqueViolation(error, 'identity_login_devices') ||
          isUniqueViolation(error, 'identity_device_credential_generations')
        ) {
          // The presented key already names a device identity somewhere — it
          // cannot be re-registered through pairing (I05/I07).
          throw new DeviceTrustError('DEVICE_KEY_ALREADY_BOUND');
        }
        throw error;
      }
      // The inviting account's tenant — the consuming side's own membership
      // fact (batch 8 ruling (a)). Accounts are created with their
      // membership and owner user in one transaction, so the COALESCE always
      // resolves; an invitation whose account lost every tenant spelling is
      // not consumable, same 404 as a missing one.
      const tenant = (
        await this.db.query(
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
        // Pairing currently issues no offline deadline; the field completes
        // the protocol for hosts that do (see PairingConsumed.expiresAt).
        expiresAt: null
      };
    });
  }

  async rotateDeviceCredential(input: {
    token: string;
    nextDeviceKey: string;
  }): Promise<DeviceCredentialRotated> {
    if (!input.nextDeviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    const session = await this.deviceSession(input.token);
    const active = (
      await this.db.query(
        'SELECT generation FROM identity_device_credential_generations WHERE device_id=? AND retired_at IS NULL',
        [session.device_id]
      )
    ).rows[0];
    if (!active) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    return this.swapDeviceCredential({
      accountId: session.account_id,
      deviceId: session.device_id,
      retiredGeneration: Number(active['generation']),
      nextDeviceKey: input.nextDeviceKey
    });
  }

  /**
   * Credential-authenticated rotation (03b production gap): the presented
   * CURRENT device key IS the proof. Eligibility is judged exactly like
   * `resolveDevicePrincipal` — the active, unretired generation of an
   * unblocked device on an active account — and the swap is the same atomic
   * batch as the session twin. Unknown, retired and blocked credentials share
   * one generic 401 (no existence leak); a genuine but expired credential is
   * typed `DEVICE_CREDENTIAL_EXPIRED` so the initiator knows re-pairing is the
   * only recovery. A stolen key can spend this rotation once (it retires the
   * caller's generation and is itself retired in turn), never renew silently.
   */
  async rotateDeviceCredentialWithKey(input: {
    currentDeviceKey: string;
    nextDeviceKey: string;
  }): Promise<DeviceCredentialRotated> {
    if (!input.nextDeviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    if (!input.currentDeviceKey) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const active = (
      await this.db.query(
        `SELECT g.device_id,g.generation,g.expires_at,d.account_id
           FROM identity_device_credential_generations g
           JOIN identity_login_devices d ON d.id=g.device_id AND d.blocked_at IS NULL
           JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' AND a.authentication_mode='account'
          WHERE g.key_hash=? AND g.retired_at IS NULL`,
        [this.identityCrypto.sha256Hex(input.currentDeviceKey)]
      )
    ).rows[0];
    if (!active) throw new DeviceTrustError('DEVICE_AUTH_REQUIRED', 401);
    const expiresAt = active['expires_at'];
    if (expiresAt !== null && expiresAt !== undefined && String(expiresAt) <= effective)
      throw new DeviceTrustError('DEVICE_CREDENTIAL_EXPIRED', 401);
    return this.swapDeviceCredential({
      accountId: String(active['account_id']),
      deviceId: String(active['device_id']),
      retiredGeneration: Number(active['generation']),
      nextDeviceKey: input.nextDeviceKey,
      effective
    });
  }

  /** The one atomic generation swap both rotation proofs share. */
  private async swapDeviceCredential(input: {
    accountId: string;
    deviceId: string;
    retiredGeneration: number;
    nextDeviceKey: string;
    effective?: string;
  }): Promise<DeviceCredentialRotated> {
    const effective = input.effective ?? (await effectiveTrustNow(this.db, this.now)).effective;
    const now = effective;
    const { accountId, deviceId, retiredGeneration } = input;
    const keyHash = this.identityCrypto.sha256Hex(input.nextDeviceKey);
    await this.db.coordinate('identity-pairing', async () => {
      try {
        await this.db.transaction([
          trustFloorBump(effective),
          {
            // Retire exactly the pre-read generation; a concurrent rotation
            // makes this guard miss and aborts the whole batch.
            sql: 'UPDATE identity_device_credential_generations SET retired_at=? WHERE device_id=? AND generation=? AND retired_at IS NULL',
            params: [now, deviceId, retiredGeneration],
            expectRows: 1
          },
          {
            sql: "INSERT INTO identity_device_credential_generations(id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at) VALUES (?,?,?,?,?,NULL,'rotation',NULL)",
            params: [newEntityId(), deviceId, retiredGeneration + 1, keyHash, now]
          },
          {
            // Keep the devices row in sync as the active-generation holder;
            // sessions are deliberately untouched (I15).
            sql: 'UPDATE identity_login_devices SET key_hash=?,last_seen_at=? WHERE id=? AND blocked_at IS NULL',
            params: [keyHash, now, deviceId],
            expectRows: 1
          },
          {
            sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.device.credential.rotate','login_device',?,?,?)",
            params: [
              accountId,
              deviceId,
              JSON.stringify({ retiredGeneration, generation: retiredGeneration + 1 }),
              now
            ]
          }
        ]);
      } catch (error) {
        if (isUniqueViolation(error, 'identity_device_credential_generations')) {
          // No key hash is ever reusable, including a retired one.
          throw new DeviceTrustError('DEVICE_KEY_ALREADY_BOUND');
        }
        throw error;
      }
    });
    return {
      deviceId,
      generation: retiredGeneration + 1,
      retiredGeneration,
      // Rotation issues no deadline — see PairingConsumed.expiresAt.
      expiresAt: null
    };
  }

  async deviceCredentialStatus(input: {
    deviceKey: string;
  }): Promise<DeviceCredentialStatus | null> {
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const row = (
      await this.db.query(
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
    const expiresAt = row['expires_at'] ? String(row['expires_at']) : null;
    if (expiresAt && expiresAt <= effective) {
      return {
        state: 'expired',
        deviceId,
        accountId,
        generation: Number(row['generation']),
        expiresAt
      };
    }
    return {
      state: 'eligible',
      deviceId,
      accountId,
      generation: Number(row['generation']),
      expiresAt
    };
  }

  async leaseDeviceConnection(input: {
    token: string;
    connectionId: string;
    /** Route-decided origin fact of the leasing request (what the transport
     * layer trusts — never parsed here); recorded as source='lease'. */
    observedBaseUrl?: string;
  }): Promise<boolean> {
    let session: { account_id: string; device_id: string };
    try {
      session = await this.deviceSession(input.token);
    } catch (error) {
      // Only an unauthenticated caller yields false; owner/storage failures
      // propagate instead of masquerading as an auth denial.
      if (error instanceof DeviceTrustError && error.code === 'DEVICE_AUTH_REQUIRED') return false;
      throw error;
    }
    const deviceId = session.device_id;
    // Validate BEFORE the lease batch: a malformed observation must not fail
    // the lease renewal itself.
    const observedEndpoint =
      input.observedBaseUrl === undefined ? null : validateEndpointBaseUrl(input.observedBaseUrl);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const effectiveMs = Date.parse(effective);
    const expiresAt = new Date(effectiveMs + this.leaseTtlMs).toISOString();
    const results = await this.db.transaction([
      {
        sql: 'INSERT INTO identity_device_connections(id,device_id,expires_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET device_id=excluded.device_id,expires_at=excluded.expires_at WHERE identity_device_connections.device_id=excluded.device_id',
        params: [input.connectionId, deviceId, expiresAt]
      },
      {
        sql: 'UPDATE identity_login_devices SET last_seen_at=? WHERE id=? AND last_seen_at<?',
        params: [effective, deviceId, new Date(effectiveMs - this.touchIntervalMs).toISOString()]
      },
      trustFloorBump(effective),
      // Lease-time learning refreshes the routing fact for the ALREADY
      // authenticated device (unlike the pairing hint, this rides a live
      // credential presentation). Same audit vocabulary as every learn path.
      ...(observedEndpoint === null
        ? []
        : [
            {
              sql: "INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source) VALUES (?,?,?,'lease') ON CONFLICT(device_id) DO UPDATE SET base_url=excluded.base_url,learned_at=excluded.learned_at,source=excluded.source",
              params: [deviceId, observedEndpoint, effective]
            },
            {
              sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.device.endpoint','login_device',?,?,?)",
              params: [
                session.account_id,
                deviceId,
                JSON.stringify({ source: 'lease', baseUrl: observedEndpoint }),
                effective
              ]
            }
          ])
    ]);
    return (results[0]?.changes ?? 0) > 0;
  }

  async releaseDeviceConnection(connectionId: string, token?: string): Promise<void> {
    const session = token === undefined ? null : await this.deviceSession(token);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    await this.db.transaction([
      {
        sql:
          session === null
            ? 'DELETE FROM identity_device_connections WHERE id=? OR expires_at<=?'
            : 'DELETE FROM identity_device_connections WHERE (id=? AND device_id=?) OR expires_at<=?',
        params:
          session === null
            ? [connectionId, effective]
            : [connectionId, session.device_id, effective]
      }
    ]);
  }

  /** Presentation label from the pairing-time user agent; never an address. */
  private static peerView(
    deviceId: string,
    userAgent: string | null
  ): DeviceConnectionView['peer'] {
    // Unknown agents fall back to a truncated device id (A05's ask): every
    // unnamed device stays distinguishable without inventing a name.
    const fallback = `Device ${deviceId.slice(0, 8)}`;
    if (!userAgent) return { kind: 'desktop', label: fallback };
    const ua = userAgent;
    const mobile = /Mobile|Android|iPhone|iPad|iPod/i.test(ua);
    const web = /Mozilla|Chrome\/|Safari\/|Firefox\/|Edg\//i.test(ua);
    const kind: DeviceConnectionView['peer']['kind'] = mobile ? 'mobile' : web ? 'web' : 'desktop';
    const label = ua.replace(/\s+/g, ' ').trim().slice(0, 40) || fallback;
    return { kind, label };
  }

  async listDevices(input: { token: string }): Promise<readonly DeviceConnectionView[]> {
    const { account_id } = await this.deviceSession(input.token);
    // Effective (anti-rollback) clock: a rolled-back wall clock must not
    // resurrect `pending` from a stale last_seen (H14 discipline).
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const pendingFloor = new Date(Date.parse(effective) - this.presenceWindowMs).toISOString();
    const devices = (
      await this.db.query(
        `SELECT id,user_agent,first_login_at,last_seen_at,blocked_at
         FROM identity_login_devices WHERE account_id=? ORDER BY first_login_at,id`,
        [account_id]
      )
    ).rows;
    const views: DeviceConnectionView[] = [];
    for (const device of devices) {
      const id = String(device['id']);
      const liveLease = (
        await this.db.query(
          'SELECT MAX(expires_at) AS expires_at FROM identity_device_connections WHERE device_id=? AND expires_at>?',
          [id, effective]
        )
      ).rows[0];
      const generation = (
        await this.db.query(
          'SELECT MAX(generation) AS generation FROM identity_device_credential_generations WHERE device_id=? AND retired_at IS NULL',
          [id]
        )
      ).rows[0];
      const blockedAt = device['blocked_at'];
      const lastSeenAt = String(device['last_seen_at']);
      const leaseExpiresAt =
        liveLease?.['expires_at'] === null || liveLease?.['expires_at'] === undefined
          ? null
          : String(liveLease['expires_at']);
      const status: DeviceConnectionView['status'] =
        blockedAt !== null && blockedAt !== undefined
          ? 'revoked'
          : leaseExpiresAt !== null
            ? 'active'
            : lastSeenAt > pendingFloor
              ? 'pending'
              : 'expired';
      views.push({
        id,
        status,
        credentialGeneration: Number(generation?.['generation'] ?? 0),
        peer: SqliteDeviceTrustStore.peerView(
          id,
          device['user_agent'] === null || device['user_agent'] === undefined
            ? null
            : String(device['user_agent'])
        ),
        establishedAt: String(device['first_login_at']),
        lastSeenAt,
        // Only an active status carries a lease promise; a revoked row never
        // reports one (the block wins over any lingering lease).
        expiresAt: status === 'active' ? leaseExpiresAt : null
      });
    }
    return views;
  }

  async setDeviceEndpoint(input: {
    token: string;
    deviceId: string;
    baseUrl: string | null;
  }): Promise<void> {
    const session = await this.deviceSession(input.token);
    // Normalize (or clear) BEFORE any durable write; a malformed base never
    // reaches the registry.
    const baseUrl = input.baseUrl === null ? null : validateEndpointBaseUrl(input.baseUrl);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    await this.db.coordinate('identity-pairing', async () => {
      // Ownership pre-check inside the serialized window: a foreign device is
      // indistinguishable from a missing one — no cross-account existence
      // leak (I07) — and the DELETE+INSERT below then run only on proven-own
      // rows (no fragile post-hoc row-count forensics: a FIRST endpoint set
      // legitimately deletes nothing).
      const owned = (
        await this.db.query('SELECT id FROM identity_login_devices WHERE id=? AND account_id=?', [
          input.deviceId,
          session.account_id
        ])
      ).rows[0];
      if (!owned) throw new DeviceTrustError('DEVICE_NOT_FOUND', 404);
      await this.db.transaction([
        trustFloorBump(effective),
        {
          sql: 'DELETE FROM identity_device_endpoints WHERE device_id=?',
          params: [input.deviceId]
        },
        ...(baseUrl === null
          ? []
          : [
              {
                sql: "INSERT INTO identity_device_endpoints(device_id,base_url,learned_at,source) VALUES (?,?,?,'operator')",
                params: [input.deviceId, baseUrl, now]
              }
            ]),
        {
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'account',?,'account.device.endpoint','login_device',?,?,?)",
          params: [
            session.account_id,
            input.deviceId,
            JSON.stringify(baseUrl === null ? { cleared: true } : { source: 'operator', baseUrl }),
            now
          ]
        }
      ]);
    });
  }

  async endpointOf(deviceId: string): Promise<DeviceEndpoint | null> {
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const row = (
      await this.db.query(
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
      learnedAt: Date.parse(String(row['learned_at'])),
      source: String(row['source']) as DeviceEndpoint['source']
    };
  }

  // ---- Outbound credential registry (batch 8, 03b) -----------------------
  //
  // Writes are host-level: they mirror a remote success the trusted
  // composition just observed, so there is no presented proof to derive an
  // account from — audit rows land as actor_kind='host' with no subject,
  // exactly because the ACTOR is the owner host as pairing consumer.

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
    // Seal BEFORE any durable write: a keyring refusal leaves zero trace
    // behind, and the row never holds plaintext even momentarily.
    const sealed = await this.sealOutboundKey(targetScope, input.deviceKey);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    await this.db.coordinate('identity-pairing', async () => {
      await this.db.transaction([
        trustFloorBump(effective),
        {
          sql: `INSERT INTO identity_outbound_target_credentials
                  (target_scope,device_key,key_key_id,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at,account_link_id,account_id,device_id)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(target_scope) DO UPDATE SET
                  device_key=excluded.device_key,
                  key_key_id=excluded.key_key_id,
                  generation=excluded.generation,
                  expires_at=excluded.expires_at,
                  base_url=excluded.base_url,
                  target_tenant_id=excluded.target_tenant_id,
                  learned_at=excluded.learned_at,
                  updated_at=excluded.updated_at,
                  account_link_id=excluded.account_link_id,account_id=excluded.account_id,device_id=excluded.device_id`,
          params: [
            targetScope,
            sealed.ciphertext,
            sealed.keyKeyId,
            generation,
            expiresAt,
            baseUrl,
            input.targetTenantId,
            now,
            now,
            input.accountLink?.linkId ?? null,
            input.accountLink?.accountId ?? null,
            input.accountLink?.deviceId ?? null
          ]
        },
        {
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'host',NULL,'account.outbound_credential.record','outbound_credential',?,?,?)",
          params: [
            targetScope,
            JSON.stringify({
              generation,
              baseUrl,
              targetTenantId: input.targetTenantId,
              expiresAt
            }),
            now
          ]
        }
      ]);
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
      learnedAt: Date.parse(now),
      updatedAt: Date.parse(now)
    };
  }

  async rotateOutboundCredential(
    input: OutboundCredentialRotateInput
  ): Promise<OutboundTargetCredential> {
    const targetScope = validateOutboundScope(input.targetScope);
    if (!input.deviceKey) throw new DeviceTrustError('DEVICE_CREDENTIAL_MISSING');
    const generation = canonicalOutboundGeneration(input.generation);
    const expiresAt = normalizeOutboundExpiry(input.expiresAt ?? null);
    const sealed = await this.sealOutboundKey(targetScope, input.deviceKey);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    return this.db.coordinate('identity-pairing', async () => {
      // Enrollment facts are pre-read inside the serialized window: rotate
      // only advances the credential, never re-learns where the target lives
      // or who it tenants — and an unregistered target is fail-closed.
      const existing = (
        await this.db.query(
          'SELECT * FROM identity_outbound_target_credentials WHERE target_scope=?',
          [targetScope]
        )
      ).rows[0];
      if (!existing) throw new DeviceTrustError('OUTBOUND_NOT_REGISTERED', 404);
      if (!existing.key_key_id) throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNSEALED', 409);
      assertOutboundRotationSnapshot(input, {
        targetScope,
        deviceKey: await this.unsealOutboundKey(targetScope, String(existing.device_key)),
        generation: Number(existing.generation),
        expiresAt: existing.expires_at == null ? null : String(existing.expires_at),
        baseUrl: String(existing.base_url),
        targetTenantId: String(existing.target_tenant_id),
        learnedAt: Date.parse(String(existing.learned_at)),
        updatedAt: Date.parse(String(existing.updated_at)),
        ...(existing.account_link_id && existing.account_id && existing.device_id
          ? {
              accountLink: {
                linkId: String(existing.account_link_id),
                accountId: String(existing.account_id),
                deviceId: String(existing.device_id)
              }
            }
          : {})
      });
      try {
        await this.db.transaction([
          trustFloorBump(effective),
          {
            sql: 'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=?,generation=?,expires_at=?,updated_at=? WHERE target_scope=? AND device_key IS ? AND key_key_id IS ? AND generation IS ? AND expires_at IS ? AND base_url IS ? AND target_tenant_id IS ? AND learned_at IS ? AND updated_at IS ? AND account_link_id IS ? AND account_id IS ? AND device_id IS ?',
            params: [
              sealed.ciphertext,
              sealed.keyKeyId,
              generation,
              expiresAt,
              now,
              targetScope,
              existing.device_key ?? null,
              existing.key_key_id ?? null,
              existing.generation ?? null,
              existing.expires_at ?? null,
              existing.base_url ?? null,
              existing.target_tenant_id ?? null,
              existing.learned_at ?? null,
              existing.updated_at ?? null,
              existing.account_link_id ?? null,
              existing.account_id ?? null,
              existing.device_id ?? null
            ],
            expectRows: 1
          },
          {
            sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'host',NULL,'account.outbound_credential.rotate','outbound_credential',?,?,?)",
            params: [targetScope, JSON.stringify({ generation, expiresAt }), now]
          }
        ]);
      } catch (error) {
        if (isCompareAndSwapFailure(error))
          throw new DeviceTrustError('OUTBOUND_CREDENTIAL_CHANGED', 409);
        throw error;
      }
      return {
        targetScope,
        deviceKey: input.deviceKey,
        generation,
        expiresAt,
        baseUrl: String(existing['base_url']),
        targetTenantId: String(existing['target_tenant_id']),
        ...(existing.account_link_id && existing.account_id && existing.device_id
          ? {
              accountLink: {
                linkId: String(existing.account_link_id),
                accountId: String(existing.account_id),
                deviceId: String(existing.device_id)
              }
            }
          : {}),
        learnedAt: Date.parse(String(existing['learned_at'])),
        updatedAt: Date.parse(now)
      };
    });
  }

  async forgetOutboundCredential(targetScope: string): Promise<void> {
    const scope = validateOutboundScope(targetScope);
    const { effective } = await effectiveTrustNow(this.db, this.now);
    const now = effective;
    await this.db.coordinate('identity-pairing', async () => {
      const existing = (
        await this.db.query(
          'SELECT generation FROM identity_outbound_target_credentials WHERE target_scope=?',
          [scope]
        )
      ).rows[0];
      // Idempotent by contract: nothing on record, nothing to revoke.
      if (!existing) return;
      await this.db.transaction([
        trustFloorBump(effective),
        {
          sql: 'DELETE FROM identity_outbound_target_credentials WHERE target_scope=?',
          params: [scope],
          expectRows: 1
        },
        {
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'host',NULL,'account.outbound_credential.forget','outbound_credential',?,?,?)",
          params: [scope, JSON.stringify({ generation: Number(existing['generation']) }), now]
        }
      ]);
    });
  }

  async outboundCredentialOf(targetScope: string): Promise<OutboundCredentialLookup | null> {
    const trustTime = await effectiveTrustNow(this.db, this.now);
    const { effective } = trustTime;
    const row = (
      await this.db.query(
        'SELECT device_key,key_key_id,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at,account_link_id,account_id,device_id FROM identity_outbound_target_credentials WHERE target_scope=?',
        [targetScope]
      )
    ).rows[0];
    if (!row) return null;
    const linkState = async () => {
      const links = (
        await this.db.query(
          'SELECT id,state FROM identity_account_connections WHERE target_scope=?',
          [targetScope]
        )
      ).rows;
      const active = links.filter((entry) => entry.state !== 'revoked');
      return {
        usable: links.length === 0 || (active.length === 1 && active[0]!.state === 'connected'),
        id: active[0]?.id ?? null
      };
    };
    const link = await linkState();
    if (!link.usable) return { kind: 'unavailable', reason: '统一账号连接尚未完成或已停止。' };

    const expiresAt =
      row['expires_at'] === null || row['expires_at'] === undefined
        ? null
        : String(row['expires_at']);
    // Floored-time judgement lives HERE (H14): the row stays on disk answering
    // `unavailable`, so a rolled-back clock cannot revive the deadline and a
    // later rotation can still recover the enrollment. Persist the observed
    // expiry when rejecting so clock rollback after restart stays closed even
    // while background relay scans are idle.
    if (expiresAt !== null && expiresAt <= effective) {
      await checkpointObservedExpiries(this.db, trustTime, [expiresAt]);
      return { kind: 'unavailable', reason: '该目标凭据已过离线硬期限，需轮换后恢复。' };
    }
    // Sealed-at-rest discipline (P1 repair): a row without a keyring id is
    // legacy plaintext and must not be handed out as if it were sealed; a
    // blob that fails authentication (tamper / missing retired key) refuses
    // loudly. Neither path falls back to plaintext.
    const keyKeyId =
      row['key_key_id'] === null || row['key_key_id'] === undefined
        ? null
        : String(row['key_key_id']);
    if (keyKeyId === null) throw new DeviceTrustError('OUTBOUND_CREDENTIAL_UNSEALED', 409);
    const deviceKey = await this.unsealOutboundKey(targetScope, String(row['device_key']));
    // Read the key and link in one final snapshot after OS-keystore waits.
    const currentTrustTime = await effectiveTrustNow(this.db, this.now);
    const currentTime = currentTrustTime.effective;
    const live = (
      await this.db.query(
        `WITH links AS (
      SELECT id,state FROM identity_account_connections WHERE target_scope=?
    ) SELECT c.*,
      (SELECT COUNT(*) FROM links) AS link_count,
      (SELECT COUNT(*) FROM links WHERE state<>'revoked') AS active_links,
      (SELECT id FROM links WHERE state<>'revoked' LIMIT 1) AS link_id,
      (SELECT state FROM links WHERE state<>'revoked' LIMIT 1) AS link_state
      FROM identity_outbound_target_credentials c WHERE c.target_scope=?`,
        [targetScope, targetScope]
      )
    ).rows[0];
    const effectiveAfterRead = Math.max(Date.parse(currentTime), this.now().getTime());
    const expiredAfterRead = expiresAt !== null && Date.parse(expiresAt) <= effectiveAfterRead;
    if (
      !live ||
      Object.keys(row).some((key) => row[key] !== live[key]) ||
      (Number(live.link_count) > 0 &&
        (Number(live.active_links) !== 1 || live.link_state !== 'connected')) ||
      (live.link_id ?? null) !== link.id ||
      expiredAfterRead
    ) {
      if (expiredAfterRead) {
        await checkpointObservedExpiries(
          this.db,
          { ...currentTrustTime, effective: new Date(effectiveAfterRead).toISOString() },
          [expiresAt]
        );
      }
      return { kind: 'unavailable', reason: '目标凭据或账号连接已变化。' };
    }

    return {
      kind: 'ok',
      targetScope,
      deviceKey,
      generation: Number(row['generation']),
      expiresAt,
      baseUrl: String(row['base_url']),
      targetTenantId: String(row['target_tenant_id']),
      ...(row.account_link_id && row.account_id && row.device_id
        ? {
            accountLink: {
              linkId: String(row.account_link_id),
              accountId: String(row.account_id),
              deviceId: String(row.device_id)
            }
          }
        : {}),
      learnedAt: Date.parse(String(row['learned_at'])),
      updatedAt: Date.parse(String(row['updated_at']))
    };
  }

  async endpointFor(targetScope: string): Promise<OutboundEnrollmentEndpoint | null> {
    // Second read face over the same row (A01 batch-8 revision): plain
    // enrollment FACTS, credential-availability-agnostic — the credentials
    // seam refuses expired enrollments before any wire, so expiry must not
    // null-collapse where traffic (still) resolves. No proof derivation, no
    // clock dependency; unknown scope is total null.
    const row = (
      await this.db.query(
        'SELECT base_url,target_tenant_id FROM identity_outbound_target_credentials WHERE target_scope=?',
        [targetScope]
      )
    ).rows[0];
    if (!row) return null;
    return { baseUrl: String(row['base_url']), tenantId: String(row['target_tenant_id']) };
  }

  // ---- Sealing migration + keyring rotation (P1 repair, 2026-10-18) -------

  async sealLegacyOutboundCredentials(): Promise<OutboundSealMigrationResult> {
    // Fail fast (even on an empty table) when the host has no USABLE keyring:
    // an injected sealer whose ring is locked/missing must still refuse — the
    // caller sees the capability refusal, never a silent zero-row success.
    await this.requireReadyOutboundSealer();
    // No trust-floor bump: sealing changes provenance, not generation/expiry
    // — the credential facts the floor protects are untouched. The plaintext
    // is REPLACED by the authenticated ciphertext of the same secret; no row
    // and no audit history is deleted.
    return this.db.coordinate('identity-pairing', async () => {
      // Effective clock for the audit rows only — provenance is recorded but
      // the trust floor is deliberately NOT bumped (nothing a deadline
      // decision reads changes here).
      const { effective } = await effectiveTrustNow(this.db, this.now);
      const totalRow = (
        await this.db.query('SELECT COUNT(*) AS n FROM identity_outbound_target_credentials')
      ).rows[0];
      const legacy = (
        await this.db.query(
          'SELECT target_scope,device_key,generation FROM identity_outbound_target_credentials WHERE key_key_id IS NULL'
        )
      ).rows;
      let sealed = 0;
      let alreadySealed = Number(totalRow?.['n'] ?? 0) - legacy.length;
      for (const row of legacy) {
        const targetScope = String(row['target_scope']);
        const material = await this.sealOutboundKey(targetScope, String(row['device_key']));
        try {
          await this.db.transaction([
            {
              // CAS on the legacy state: a concurrent migrator that wins the
              // row first makes this update a miss, never a double seal.
              sql: 'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=? WHERE target_scope=? AND key_key_id IS NULL',
              params: [material.ciphertext, material.keyKeyId, targetScope],
              expectRows: 1
            },
            {
              sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'host',NULL,'account.outbound_credential.seal','outbound_credential',?,?,?)",
              params: [
                targetScope,
                JSON.stringify({
                  keyKeyId: material.keyKeyId,
                  generation: Number(row['generation'])
                }),
                effective
              ]
            }
          ]);
          sealed += 1;
        } catch (error) {
          // The row was sealed by another process between the scan and this
          // write (CAS miss): the postcondition holds, so count it as such.
          if (isCompareAndSwapFailure(error)) {
            alreadySealed += 1;
            continue;
          }
          throw error;
        }
      }
      return { sealed, alreadySealed };
    });
  }

  async resealOutboundCredentials(): Promise<OutboundResealResult> {
    // Same fail-closed rule as the legacy migration: zero sealed rows is not
    // evidence that the host ring is usable.
    const sealer = await this.requireReadyOutboundSealer();
    return this.db.coordinate('identity-pairing', async () => {
      const { effective } = await effectiveTrustNow(this.db, this.now);
      const rows = (
        await this.db.query(
          'SELECT target_scope,device_key,key_key_id,generation FROM identity_outbound_target_credentials WHERE key_key_id IS NOT NULL'
        )
      ).rows;
      let resealed = 0;
      let alreadyActive = 0;
      for (const row of rows) {
        const targetScope = String(row['target_scope']);
        const aad = SqliteDeviceTrustStore.outboundAad(targetScope);
        const ciphertext = String(row['device_key']);
        let underActive = false;
        if (sealer.sealedByActiveKey) {
          try {
            underActive = await sealer.sealedByActiveKey(ciphertext, aad);
          } catch (error) {
            SqliteDeviceTrustStore.sealerFailure(error);
          }
        }
        if (underActive) {
          alreadyActive += 1;
          continue;
        }
        const material = await this.resealOutboundKey(targetScope, ciphertext);
        try {
          await this.db.transaction([
            {
              // CAS on the exact old blob: another run that already re-sealed
              // this row makes this a miss rather than a stale overwrite.
              sql: 'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=? WHERE target_scope=? AND device_key=?',
              params: [material.ciphertext, material.keyKeyId, targetScope, ciphertext],
              expectRows: 1
            },
            {
              sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES ('',NULL,'host',NULL,'account.outbound_credential.reseal','outbound_credential',?,?,?)",
              params: [
                targetScope,
                JSON.stringify({
                  fromKeyId: String(row['key_key_id']),
                  toKeyId: material.keyKeyId,
                  generation: Number(row['generation'])
                }),
                effective
              ]
            }
          ]);
          resealed += 1;
        } catch (error) {
          if (isCompareAndSwapFailure(error)) {
            alreadyActive += 1;
            continue;
          }
          throw error;
        }
      }
      return { resealed, alreadyActive };
    });
  }
}

/** CAS miss inside a sealed-row write: the row moved under us (concurrent
 * migration/rotation) — a converged no-op, not a failure. */
function isCompareAndSwapFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'sqlite_compare_and_swap_failed'
  );
}
