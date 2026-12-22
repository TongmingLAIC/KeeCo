import { newEntityId } from '@keeco/ids';
import { generateGatewayToken } from './hashing.js';
import {
  CURRENT_HASH_SCHEME,
  GatewayKeyError,
  type GatewayApiKeyRecord,
  type GatewayApiKeyView
} from './types.js';
import type { SecretsBox } from '@keeco/secrets';
import { gatewayKeyContext, toGatewayKeyView } from './service.js';

/**
 * Governed service-account keys, a statement-level port of the
 * legacy TenantAPIKeyCommands (governance_keys.go):
 *
 * - every operation re-checks `api.manage` AND the account grant
 *   (authorizeAccountSQL parity: active accounts only) inside the operation;
 * - the new key's user is the grant's OWNER — attribution, never the acting
 *   principal and never the running identity;
 * - requested scope arrays are subset-or-inherited per dimension: empty
 *   request inherits the account's (cleaned) grant array; a non-empty
 *   request must be a subset of it or the operation is forbidden;
 * - create/revoke/rotate each run in ONE transaction with their audit
 *   record (legacy actions gateway.tenant_api_key.create/revoke/rotate,
 *   rotate carries replacement_id) — an audit failure rolls the key write
 *   back with it;
 * - rotation keeps the OLD key active until the overlap deadline
 *   (rotation_due_at on the old row, default 24h, maximum 720h) and inserts
 *   the replacement immediately; the sweeper (revokeDueRotations) revokes
 *   past-deadline rows;
 * - there is exactly one key authority: the gateway_api_keys table through
 *   this package. No second key store exists anywhere.
 */

/** Legacy governed key request (GovernedAPIKeyCommand fields that matter). */
export interface GovernedKeyCommand {
  readonly serviceAccountId: string;
  readonly name?: string;
  readonly expiresAt?: string | null;
  readonly scopes?: readonly string[];
  readonly endpointScope?: readonly string[];
  readonly modelScope?: readonly string[];
  readonly workspaceScope?: readonly string[];
  readonly ipAllowlist?: readonly string[];
}

export interface GatewayActor {
  readonly tenantId: string;
  readonly userId: string;
}

/** Permission gate — satisfied structurally by the identity adapter. */
export interface GatewayPermissionAuthority {
  authorize(query: {
    readonly tenantId: string;
    readonly userId: string;
    readonly permission: string;
  }): Promise<'allow' | 'deny'>;
}

/** Account facts — satisfied structurally by identity's ServiceAccountAuthority.read. */
export interface GatewayServiceAccountAuthority {
  read(query: {
    readonly tenantId: string;
    readonly subjectId: string;
  }): Promise<GatewayServiceAccountGrant | null>;
}

export interface GatewayServiceAccountGrant {
  readonly ownerUserId: string;
  readonly scopes: readonly string[];
  readonly endpointScope: readonly string[];
  readonly modelScope: readonly string[];
  readonly workspaceScope: readonly string[];
  readonly ipAllowlist: readonly string[];
  readonly status?: string;
}

export type GatewayKeyAuditAction =
  | 'gateway.tenant_api_key.create'
  | 'gateway.tenant_api_key.copy'
  | 'gateway.personal_api_key.copy'
  | 'gateway.tenant_api_key.revoke'
  | 'gateway.tenant_api_key.rotate'
  | 'gateway.tenant_api_key.rotation_link_rejected';

/**
 * Same-transaction audit entry with the actor split plan §5 requires:
 * management operations are performed BY a user (actorUserId, the default
 * 'user' kind); machine-runtime facts — the recoverable long-run
 * rotation-link rejection — are recorded for the SERVICE subject with a
 * null actorUserId and `actorSubjectId` instead. No user is ever invented
 * to satisfy the column.
 */
export interface GatewayKeyAuditEntry {
  readonly tenantId: string;
  /** User-kind actor; null when actorKind is 'service'. */
  readonly actorUserId?: string | null;
  readonly actorKind?: 'user' | 'service';
  /** Service-kind actor: the service account the runtime acted for. */
  readonly actorSubjectId?: string | null;
  readonly action: GatewayKeyAuditAction;
  readonly resourceType: 'gateway_api_key';
  readonly resourceId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: string;
}

/** Same-transaction audit; a failing record rolls the key write back. */
export interface GatewayKeyAuditWriter {
  record(entry: GatewayKeyAuditEntry, tx: GatewayKeyTx): Promise<void>;
}

/** Branded transaction handle; backends attach their own execution context. */
export interface GatewayKeyTx {
  readonly gatewayKeyTx: 'gateway-key-tx';
}

export interface GatewayKeyTransactor {
  within<T>(work: (tx: GatewayKeyTx) => Promise<T>): Promise<T>;
}

/**
 * Transactional governed-key persistence. Every method requires this
 * backend's own transaction handle and rejects null/undefined/foreign
 * handles before any SQL runs (P01b discipline) — including identity's
 * DirectoryTx, which is a different subsystem's handle.
 */
export interface GovernedKeyStore {
  insertKey(record: GatewayApiKeyRecord, tx: GatewayKeyTx): Promise<void>;
  /** Legacy revokeTenantSQL: active keys bound to the account, or null. */
  revokeTenantKey(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    revokedAt: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null>;
  /**
   * Legacy markTenantRotationSQL + the P01c forward link: set the overlap
   * deadline on the old key AND record the replacement it rotates to, in the
   * same write — the long-run hand-over check reads exactly this pair.
   * Returns the marked row (post-update state), or null when no active
   * bound key matched. ORDERING (round 20): `replacement_key_id` carries an
   * immediate FK to gateway_api_keys(id), so the caller must insert the
   * successor row BEFORE this update — rotate reads the held key via
   * findKey, inserts the successor, then marks, all in one transaction.
   */
  markRotationDue(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    rotationDueAt: string,
    replacementKeyId: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null>;
  /** Legacy locateAccountSQL: the account a key is bound to, or null. */
  locateServiceAccount(tenantId: string, keyId: string): Promise<string | null>;
  /**
   * Raw tenant-scoped key read (deleted rows are absent) for the rotate
   * transaction: the held row's effective scopes build the successor record
   * BEFORE anything is written, because the link update's FK demands the
   * successor exist first. No usability assertion — the transaction's own
   * markRotationDue WHERE clause stays the authority on eligibility.
   */
  findKey(tenantId: string, keyId: string, tx?: GatewayKeyTx): Promise<GatewayApiKeyRecord | null>;
  /** Legacy revokeDueRotationsSQL sweeper: revoke past-deadline keys. */
  revokeDueRotations(now: string): Promise<number>;
}

export interface GovernedGatewayKeyServiceDeps {
  readonly secrets?: SecretsBox | null;
  readonly store: GovernedKeyStore;
  readonly accounts: GatewayServiceAccountAuthority;
  readonly permissions: GatewayPermissionAuthority;
  readonly transactor: GatewayKeyTransactor;
  readonly audit: GatewayKeyAuditWriter;
  readonly now?: () => Date;
}

function cleanScopeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Legacy subsetOrInherited, per dimension. */
function subsetOrInherited(requested: readonly string[], allowed: readonly string[]): string[] {
  const cleanedAllowed = cleanScopeStrings(allowed);
  const cleanedRequested = cleanScopeStrings(requested);
  if (cleanedRequested.length === 0) return [...cleanedAllowed];
  const allowedSet = new Set(cleanedAllowed);
  for (const value of cleanedRequested) {
    if (!allowedSet.has(value)) {
      throw new GatewayKeyError(
        'gateway_key_forbidden',
        'requested scope exceeds the service account grant'
      );
    }
  }
  return cleanedRequested;
}

/**
 * Materialize the legacy scope arrays into the 0010 `scopes` jsonb. Legacy
 * enforcement treats an EMPTY array as unrestricted; this repo's
 * scopeAllows treats an ABSENT key as unrestricted and an empty array as
 * closed. The bridge preserves legacy behavior exactly: empty ⇒ the key is
 * omitted (unrestricted), non-empty ⇒ the array is stored.
 */
function scopeArraysToJsonb(resolved: {
  scopes: string[];
  endpointScope: string[];
  modelScope: string[];
  workspaceScope: string[];
}): Record<string, unknown> {
  const scopes: Record<string, unknown> = {};
  if (resolved.scopes.length > 0) scopes.names = resolved.scopes;
  if (resolved.endpointScope.length > 0) scopes.endpoints = resolved.endpointScope;
  if (resolved.modelScope.length > 0) scopes.models = resolved.modelScope;
  if (resolved.workspaceScope.length > 0) scopes.workspaces = resolved.workspaceScope;
  return scopes;
}

export class GovernedGatewayKeyService {
  private readonly store: GovernedKeyStore;
  private readonly accounts: GatewayServiceAccountAuthority;
  private readonly permissions: GatewayPermissionAuthority;
  private readonly transactor: GatewayKeyTransactor;
  private readonly audit: GatewayKeyAuditWriter;
  private readonly now: () => Date;
  private closedFlag = false;
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(private readonly deps: GovernedGatewayKeyServiceDeps) {
    this.store = deps.store;
    this.accounts = deps.accounts;
    this.permissions = deps.permissions;
    this.transactor = deps.transactor;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date());
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting new work; in-flight transactions still settle. */
  close(): void {
    this.closedFlag = true;
  }

  /** Resolves when every admitted operation has settled (plugin disposal). */
  drain(): Promise<void> {
    if (this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  private assertOpen(): void {
    if (this.closedFlag) {
      throw new GatewayKeyError(
        'gateway_key_unavailable',
        'governed gateway key service is closed'
      );
    }
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        for (const resolve of this.idle.splice(0)) resolve();
      }
    }
  }

  /** api.manage gate + active-account grant (legacy AuthorizeKeyManagement). */
  private async authorizeManagement(
    actor: GatewayActor,
    serviceAccountId: string,
    allowDisabled = false
  ): Promise<GatewayServiceAccountGrant> {
    const verdict = await this.permissions.authorize({
      tenantId: actor.tenantId,
      userId: actor.userId,
      permission: 'api.manage'
    });
    if (verdict !== 'allow') {
      throw new GatewayKeyError('gateway_key_forbidden', 'API management permission is required.');
    }
    const grant = await this.accounts.read({
      tenantId: actor.tenantId,
      subjectId: serviceAccountId
    });
    if (!grant || (!allowDisabled && grant.status === 'disabled')) {
      throw new GatewayKeyError('gateway_key_not_found', 'Gateway API key was not found.');
    }
    return grant;
  }

  async create(
    actor: GatewayActor,
    command: GovernedKeyCommand
  ): Promise<{ key: GatewayApiKeyView; token: string }> {
    return this.track(async () => {
      const name = (command.name ?? '').trim();
      if (command.serviceAccountId === '' || name === '') {
        throw new GatewayKeyError('gateway_key_invalid', 'Gateway API key request is invalid.');
      }
      const grant = await this.authorizeManagement(actor, command.serviceAccountId);
      const resolved = {
        scopes: subsetOrInherited(command.scopes ?? [], grant.scopes),
        endpointScope: subsetOrInherited(command.endpointScope ?? [], grant.endpointScope),
        modelScope: subsetOrInherited(command.modelScope ?? [], grant.modelScope),
        workspaceScope: subsetOrInherited(command.workspaceScope ?? [], grant.workspaceScope)
      };
      // IP allowlist narrows the account grant but is enforced by the wire
      // path, not by scopeAllows; stored verbatim (legacy parity).
      const ipAllowlist = subsetOrInherited(command.ipAllowlist ?? [], grant.ipAllowlist);
      const { token, tokenPreview, tokenHash } = generateGatewayToken();
      const now = this.now().toISOString();
      const id = newEntityId();
      const record: GatewayApiKeyRecord = {
        id,
        tenantId: actor.tenantId,
        // Attribution: the grant's owner, never the acting principal.
        userId: grant.ownerUserId,
        name,
        tokenPreview,
        tokenHash,
        scopes:
          ipAllowlist.length > 0
            ? { ...scopeArraysToJsonb(resolved), ipAllowlist }
            : scopeArraysToJsonb(resolved),
        status: 'active',
        expiresAt: command.expiresAt ?? null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
        serviceAccountId: command.serviceAccountId,
        tokenCiphertext:
          this.deps.secrets?.encrypt(
            token,
            gatewayKeyContext({
              id,
              tenantId: actor.tenantId,
              serviceAccountId: command.serviceAccountId
            })
          ) ?? null,
        rotationDueAt: null,
        replacementKeyId: null,
        hashScheme: CURRENT_HASH_SCHEME
      };
      await this.transactor.within(async (tx) => {
        await this.store.insertKey(record, tx);
        await this.audit.record(
          {
            tenantId: actor.tenantId,
            actorUserId: actor.userId,
            action: 'gateway.tenant_api_key.create',
            resourceType: 'gateway_api_key',
            resourceId: record.id,
            payload: { service_account_id: command.serviceAccountId, name },
            at: now
          },
          tx
        );
      });
      return { key: toGatewayKeyView(record), token };
    });
  }

  /** Revoke a governed key (active, account-bound, same tenant). */
  async revoke(actor: GatewayActor, keyId: string): Promise<GatewayApiKeyView> {
    return this.track(async () => {
      const serviceAccountId = await this.locate(actor.tenantId, keyId);
      await this.authorizeManagement(actor, serviceAccountId, true);
      const revokedAt = this.now().toISOString();
      const revoked = await this.transactor.within(async (tx) => {
        const key = await this.store.revokeTenantKey(
          actor.tenantId,
          serviceAccountId,
          keyId,
          revokedAt,
          tx
        );
        if (!key) {
          throw new GatewayKeyError('gateway_key_not_found', 'Gateway API key was not found.');
        }
        await this.audit.record(
          {
            tenantId: actor.tenantId,
            actorUserId: actor.userId,
            action: 'gateway.tenant_api_key.revoke',
            resourceType: 'gateway_api_key',
            resourceId: keyId,
            payload: { service_account_id: serviceAccountId },
            at: revokedAt
          },
          tx
        );
        return key;
      });
      return toGatewayKeyView(revoked);
    });
  }

  async rotate(
    actor: GatewayActor,
    keyId: string,
    options: { readonly overlapHours?: number; readonly reason?: string } = {}
  ): Promise<{ key: GatewayApiKeyView; token: string }> {
    return this.track(async () => {
      if (options.overlapHours !== undefined && !Number.isFinite(options.overlapHours)) {
        throw new GatewayKeyError('gateway_key_invalid', 'Gateway API key request is invalid.');
      }
      let hours = options.overlapHours ?? 0;
      if (hours <= 0) hours = 24;
      if (hours > 720) {
        throw new GatewayKeyError('gateway_key_invalid', 'Gateway API key request is invalid.');
      }
      const serviceAccountId = await this.locate(actor.tenantId, keyId);
      const grant = await this.authorizeManagement(actor, serviceAccountId);
      const now = this.now();
      const deadline = new Date(now.getTime() + hours * 3_600_000);
      const { token, tokenPreview, tokenHash } = generateGatewayToken();
      const successorId = newEntityId();
      const rotated = await this.transactor.within(async (tx) => {
        // Round 20 FK ordering: gateway_api_keys_replacement_key_id_fkey is
        // immediate, so the successor row must EXIST before the old key's
        // link update. Read the held row first (markRotationDue never touches
        // scopes, so held.scopes ≡ the marked row's scopes), insert the
        // successor, then mark — a failed mark (null) throws and the
        // transactor rolls the insert back, preserving one-transaction
        // atomicity exactly as before.
        const held = await this.store.findKey(actor.tenantId, keyId, tx);
        const heldExpiresAtMs = held?.expiresAt == null ? null : Date.parse(held.expiresAt);
        if (
          !held ||
          held.serviceAccountId !== serviceAccountId ||
          held.rotationDueAt ||
          held.status !== 'active' ||
          (heldExpiresAtMs !== null &&
            (!Number.isFinite(heldExpiresAtMs) || heldExpiresAtMs <= now.getTime()))
        ) {
          throw new GatewayKeyError('gateway_key_not_found', 'Gateway API key was not found.');
        }
        // The successor re-issues what the held key actually held, dimension
        // for dimension — non-expansion by construction.
        const record: GatewayApiKeyRecord = {
          id: successorId,
          tenantId: actor.tenantId,
          userId: grant.ownerUserId,
          name: held.name,
          tokenPreview,
          tokenHash,
          scopes: held.scopes,
          status: 'active',
          expiresAt: held.expiresAt,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          serviceAccountId,
          tokenCiphertext:
            this.deps.secrets?.encrypt(
              token,
              gatewayKeyContext({ id: successorId, tenantId: actor.tenantId, serviceAccountId })
            ) ?? null,
          rotationDueAt: null,
          replacementKeyId: null,
          hashScheme: CURRENT_HASH_SCHEME
        };
        await this.store.insertKey(record, tx);
        const marked = await this.store.markRotationDue(
          actor.tenantId,
          serviceAccountId,
          keyId,
          deadline.toISOString(),
          successorId,
          tx
        );
        if (!marked) {
          throw new GatewayKeyError('gateway_key_not_found', 'Gateway API key was not found.');
        }
        await this.audit.record(
          {
            tenantId: actor.tenantId,
            actorUserId: actor.userId,
            action: 'gateway.tenant_api_key.rotate',
            resourceType: 'gateway_api_key',
            resourceId: keyId,
            payload: { replacement_id: record.id, service_account_id: serviceAccountId },
            at: now.toISOString()
          },
          tx
        );
        return record;
      });
      return { key: toGatewayKeyView(rotated), token };
    });
  }

  /** Legacy ServiceAccountForKey: the account a key belongs to. */
  async locate(tenantId: string, keyId: string): Promise<string> {
    return this.track(async () => {
      const account = await this.store.locateServiceAccount(tenantId, keyId);
      if (!account) {
        throw new GatewayKeyError('gateway_key_not_found', 'Gateway API key was not found.');
      }
      return account;
    });
  }

  /**
   * Record a RECOVERABLE long-run hand-over rejection (plan §5 first
   * implementation): the run stays pending, nothing is mutated, and the
   * durable audit carries the service actor (actor_user_id NULL,
   * actor_kind 'service', the subject in actor_subject_id) — never an
   * invented user. Recoverability is the point: once the correct successor
   * exists, the same run's next hand-over attempt can succeed.
   */
  async recordRotationLinkRejection(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly heldCredentialId: string;
    /** The successor the verdict assessed; null when no link is recorded. */
    readonly proposedCredentialId: string | null;
    readonly reason: string;
  }): Promise<void> {
    return this.track(async () => {
      await this.transactor.within(async (tx) => {
        await this.audit.record(
          {
            tenantId: input.tenantId,
            actorUserId: null,
            actorKind: 'service',
            actorSubjectId: input.subjectId,
            action: 'gateway.tenant_api_key.rotation_link_rejected',
            resourceType: 'gateway_api_key',
            resourceId: input.heldCredentialId,
            payload: {
              subject_kind: 'service',
              subject_id: input.subjectId,
              held_credential_id: input.heldCredentialId,
              proposed_credential_id: input.proposedCredentialId,
              reason: input.reason,
              recoverable: true
            },
            at: this.now().toISOString()
          },
          tx
        );
      });
    });
  }
}
