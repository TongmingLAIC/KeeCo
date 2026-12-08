import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import type { AccountIdentityStorePort } from './account-store.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';

/**
 * Identity-owned facts and policy for the sync plane (EC-05). A03's sync
 * module defines the consuming ports (`CatalogOwnerResolver`,
 * `HandoffGovernancePort`, `MaterialPolicyPort`, the `provenSameHuman` claim
 * input); identity cannot import that module (packages never depend on the
 * plugin composition), so every shape below is the NEUTRAL structural
 * equivalent — the composition root injects these where A03 expects the
 * port. Fail-closed everywhere: unreadable facts are a denial, never "none".
 *
 * Policy classification is tenant-kind based and matches `exit-facts.ts`:
 * personal tenants own their data end to end (I02/I08 — export, move, exit);
 * organization tenants keep resources at enterprise authority, so
 * authority handoffs and material transfers out of an org tenant are refused
 * by policy, not by configuration.
 */

// ---------------------------------------------------------------------------
// Structural slices of A03's shapes (assignable FROM them; never imported).

export interface GovernanceAuthorityRef {
  readonly nodeId: string;
  readonly epoch: number;
}

export interface GovernanceManifestSlice {
  readonly governance: { readonly policyRevision: number; readonly source: string };
}

export interface HandoffGovernanceDecision {
  readonly allowed: boolean;
  /** The governance revision this authority currently enforces. */
  readonly policyRevision: number;
  readonly reason?: string;
}

export interface MaterialReviewDescriptor {
  readonly tenantId: string;
  readonly createdBy: string;
  readonly name: string;
  readonly mediaType: string;
  readonly digest: string;
  readonly purpose: string;
  readonly recipients: readonly string[];
  readonly retentionUntil: string;
  readonly resourceId?: string;
  readonly sessionId?: string;
}

export type MaterialDisposition = 'migrate' | 'fixed-copy' | 'external-authority';

export interface MaterialPolicyReview {
  readonly allowed: boolean;
  readonly disposition: MaterialDisposition;
  readonly reason?: string;
}

export interface ClaimProofVerification {
  readonly provenSameHuman: boolean;
  readonly localAccountId: string;
  readonly remoteAccountId: string;
  readonly reason?: string;
}

/**
 * Live-token proof face the claim authorizer drives (ruling
 * `a01-ruling-a02-g4-g5.md` §二.3): "does this live local session token and
 * this attested remote account describe one human?" Both twins below satisfy
 * it; the authorizer only needs the structure, never the storage dialect.
 */
export interface AccountClaimProofPort {
  verifySameHuman(input: {
    localToken: string;
    remote: { accountId: string; attestedBy: string; attestation: string };
  }): Promise<ClaimProofVerification>;
}

/**
 * Shared identity-fact reads for the four ports: tenant policy facts and the
 * (tenant, user) → account resolution every one of them needs.
 */
class IdentityFacts {
  constructor(private readonly engine: StorageEngine) {}

  async tenantKind(
    tenantId: string
  ): Promise<{ kind: 'personal' | 'organization'; status: string } | null> {
    const row = (
      await this.engine.query('SELECT kind,status FROM identity_tenants WHERE id=?', [tenantId])
    ).rows[0];
    if (!row) return null;
    return {
      kind: String(row['kind']) === 'personal' ? 'personal' : 'organization',
      status: String(row['status'])
    };
  }

  /** Resolve the creator through the host authority, never an account alias. */
  async resolveOwnerId(tenantId: string, userId: string): Promise<string | null> {
    const row = (
      await this.engine.query(
        `SELECT h.owner_id FROM host_owners h
      JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE h.tenant_id=? AND h.owner_user_id=?`,
        [tenantId, userId]
      )
    ).rows[0];
    return row ? String(row['owner_id']) : null;
  }

  /**
   * Monotone per-tenant policy revision: the count of audit rows the identity
   * authority recorded for the tenant. Audit rows only append, so the number
   * never regresses, and every identity-side governance event (space
   * provisioning, pairing, role changes, claim proofs…) moves it forward —
   * a sealed handoff whose policy facts changed mid-flight re-verifies
   * against a strictly higher revision.
   */
  async policyRevision(tenantId: string): Promise<number> {
    const row = (
      await this.engine.query('SELECT count(*) AS n FROM identity_audit_log WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    return Number(row?.['n'] ?? 0);
  }
}

/**
 * A03 `CatalogOwnerResolver` (personal model-catalog preferences are
 * host-owner-scoped). Without a resolution the catalog fails closed
 * (`modelhub_unauthorized`); this adapter is that resolution.
 */
export class HostCatalogOwnerResolver {
  constructor(private readonly engine: StorageEngine) {}
  async resolveOwnerId(tenantId: string, userId: string): Promise<string | null> {
    const row = (
      await this.engine.query(
        `SELECT h.owner_id FROM host_owners h
      JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE h.tenant_id=? AND h.owner_user_id=?`,
        [tenantId, userId]
      )
    ).rows[0];
    return row ? String(row['owner_id']) : null;
  }
}

export async function openSqliteCatalogOwnerResolver(
  db: SqliteOwnerDatabase
): Promise<HostCatalogOwnerResolver> {
  await applyIdentitySqliteMigrations(db);
  return new HostCatalogOwnerResolver(sqliteEngine(db));
}

/**
 * The handoff governance of every host, re-verified at every authority-handoff
 * activation and never cached. Only a proven active personal tenant may move
 * its own resource authority:
 * - unknown tenant → deny `unknown_tenant`;
 * - any status other than active → deny `tenant_suspended`;
 * - organization tenant → deny `enterprise_authority`;
 * - any other kind → deny `tenant_kind_not_governed`.
 *
 * The policy revision is the tenant's audit-row count. Audit rows only append,
 * so every identity governance event moves a sealed handoff's re-verification
 * strictly forward.
 */
export class SqlHandoffGovernance {
  constructor(private readonly engine: StorageEngine) {}

  async policyRevision(tenantId: string): Promise<number> {
    const row = (
      await this.engine.query('SELECT count(*) AS n FROM identity_audit_log WHERE tenant_id=?', [
        tenantId
      ])
    ).rows[0];
    return Number(row?.['n'] ?? 0);
  }

  async verify(input: {
    tenantId: string;
    resourceKind: string;
    resourceId: string;
    target: GovernanceAuthorityRef;
    manifest: GovernanceManifestSlice;
  }): Promise<HandoffGovernanceDecision> {
    const tenant = (
      await this.engine.query('SELECT kind, status FROM identity_tenants WHERE id=?', [
        input.tenantId
      ])
    ).rows[0];
    const revision = await this.policyRevision(input.tenantId);
    if (!tenant) return { allowed: false, policyRevision: 0, reason: 'unknown_tenant' };
    if (tenant['status'] !== 'active')
      return { allowed: false, policyRevision: revision, reason: 'tenant_suspended' };
    if (tenant['kind'] === 'personal') return { allowed: true, policyRevision: revision };
    if (tenant['kind'] === 'organization')
      return { allowed: false, policyRevision: revision, reason: 'enterprise_authority' };
    return { allowed: false, policyRevision: revision, reason: 'tenant_kind_not_governed' };
  }
}

/** A SQLite host creates the identity schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteHandoffGovernance(
  db: SqliteOwnerDatabase
): Promise<SqlHandoffGovernance> {
  await applyIdentitySqliteMigrations(db);
  return new SqlHandoffGovernance(sqliteEngine(db));
}

/**
 * A03 `MaterialPolicyPort` — the source policy for EC-05a single material
 * transfers. Policy:
 * - unknown/suspended tenant → deny; unresolved creator (no active verified
 *   host owner for the (tenant, user)) → deny: bytes never move under an
 *   identity the authority cannot confirm;
 * - nonsense retention windows (unparseable or already past) → deny;
 * - personal tenant → allow as `fixed-copy`: EC-05a moves bytes, never
 *   authority (that is EC-05c, governed above);
 * - organization tenant → deny `external-authority`.
 */
export class HostMaterialPolicy {
  private readonly facts: IdentityFacts;
  private readonly now: () => Date;

  constructor(engine: StorageEngine, options: { now?: () => Date } = {}) {
    this.facts = new IdentityFacts(engine);
    this.now = options.now ?? (() => new Date());
  }

  async review(descriptor: MaterialReviewDescriptor): Promise<MaterialPolicyReview> {
    const deny = (reason: string): MaterialPolicyReview => ({
      allowed: false,
      disposition: 'external-authority',
      reason
    });
    const tenant = await this.facts.tenantKind(descriptor.tenantId);
    if (!tenant) return deny('unknown_tenant');
    if (tenant.status === 'suspended') return deny('tenant_suspended');
    if (tenant.kind === 'organization') return deny('enterprise_authority');
    const owner = await this.facts.resolveOwnerId(descriptor.tenantId, descriptor.createdBy);
    if (!owner) return deny('creator_unresolved');
    const until = Date.parse(descriptor.retentionUntil);
    if (!Number.isFinite(until) || until <= this.now().getTime()) {
      return deny('invalid_retention');
    }
    return { allowed: true, disposition: 'fixed-copy' };
  }
}

export async function openSqliteMaterialPolicy(
  db: SqliteOwnerDatabase,
  options: { now?: () => Date } = {}
): Promise<HostMaterialPolicy> {
  await applyIdentitySqliteMigrations(db);
  return new HostMaterialPolicy(sqliteEngine(db), options);
}

/**
 * Neutral port for the claim-plan proof gate: the
 * plan route derives the principal from the authenticated session and calls
 * THIS authority instead of trusting a body-carried boolean. The route uses
 * the returned `provenSameHuman` to override the DTO field; a composition
 * without a proofs provider must refuse claim planning outright. Only
 * 'account' principals name a human account here — every other kind is a
 * typed denial (service accounts and devices never prove same-human).
 */
export interface AccountClaimPrincipalProofPort {
  verifySameHumanForPrincipal(input: {
    tenantId: string;
    principal: { type: string; id: string };
    remote: { accountId: string; attestedBy: string; attestation: string };
  }): Promise<ClaimProofVerification>;
}

/**
 * The A02 judgment behind A03's `provenSameHuman` claim input (I14 first
 * cloud claim / dual-account conflict): A03 never decides identity itself.
 *
 * What this judgment IS: the caller presented a LIVE proof for the local
 * account (a session token resolving through the account authority) plus a
 * complete remote attestation naming the cloud account and the authority that
 * attested it. What it deliberately IS NOT: verification of the cloud side —
 * the attestation's authenticity is the transporting channel's guarantee
 * (A01's authenticated route; the cloud authority checks its own account
 * state), and identity records `attestedBy` in the audit trail rather than
 * trusting the blob. Incomplete evidence → `provenSameHuman: false` with a
 * reason; A03's claim plan then refuses (`unproven-identity`), isolating the
 * conflict instead of auto-swapping ids.
 */
export class AccountClaimProofs implements AccountClaimPrincipalProofPort, AccountClaimProofPort {
  private readonly accounts: AccountIdentityStorePort | undefined;
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    options: { accounts?: AccountIdentityStorePort; now?: () => Date } = {}
  ) {
    this.accounts = options.accounts;
    this.now = options.now ?? (() => new Date());
  }

  /** Without the session authority a token resolves to nothing, so the claim is unproven. */
  async verifySameHuman(input: {
    localToken: string;
    remote: { accountId: string; attestedBy: string; attestation: string };
  }): Promise<ClaimProofVerification> {
    const principal = this.accounts ? await this.accounts.resolve(input.localToken) : null;
    if (!principal) {
      return {
        provenSameHuman: false,
        localAccountId: '',
        remoteAccountId: input.remote.accountId,
        reason: 'local_proof_invalid'
      };
    }
    return this.recordProofAndDecide(principal.authentication.accountId, input.remote);
  }

  /**
   * The route derives the principal from the authenticated session, so no
   * bearer token travels in a request body. Identity re-verifies the account
   * facts it owns: unknown account, non-active account, or an account with no
   * linked membership in the named tenant is a typed denial. Remote-side
   * semantics are those of `verifySameHuman`.
   */
  async verifySameHumanForPrincipal(input: {
    tenantId: string;
    principal: { type: string; id: string };
    remote: { accountId: string; attestedBy: string; attestation: string };
  }): Promise<ClaimProofVerification> {
    if (input.principal.type !== 'account' || !input.principal.id) {
      return {
        provenSameHuman: false,
        localAccountId: input.principal?.id ?? '',
        remoteAccountId: input.remote.accountId,
        reason: 'principal_kind_unsupported'
      };
    }
    const localAccountId = input.principal.id;
    const deny = (reason: string): ClaimProofVerification => ({
      provenSameHuman: false,
      localAccountId,
      remoteAccountId: input.remote.accountId,
      reason
    });
    const account = (
      await this.engine.query('SELECT status FROM identity_accounts WHERE id = ?', [localAccountId])
    ).rows[0];
    if (!account) return deny('local_account_unknown');
    if (String(account['status']) !== 'active') return deny('local_account_inactive');
    const membership = await this.engine.query(
      "SELECT account_id FROM identity_account_memberships WHERE account_id = ? AND tenant_id = ? AND status = 'linked'",
      [localAccountId, input.tenantId]
    );
    if (membership.rows.length === 0) return deny('local_account_not_in_tenant');
    return this.recordProofAndDecide(localAccountId, input.remote);
  }

  private async recordProofAndDecide(
    localAccountId: string,
    remote: { accountId: string; attestedBy: string; attestation: string }
  ): Promise<ClaimProofVerification> {
    if (!remote.accountId || !remote.attestedBy || !remote.attestation) {
      return {
        provenSameHuman: false,
        localAccountId,
        remoteAccountId: remote.accountId,
        reason: 'remote_attestation_missing'
      };
    }
    // The audit names the attester, never the transported attestation.
    await this.engine.query(
      "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.claim.proof', 'account', ?, ?, ?)",
      [
        localAccountId,
        remote.accountId,
        JSON.stringify({ attestedBy: remote.attestedBy }),
        this.now().toISOString()
      ]
    );
    return { provenSameHuman: true, localAccountId, remoteAccountId: remote.accountId };
  }
}

/** A SQLite host applies the identity migrations before the proofs open. */
export async function openSqliteAccountClaimProofs(
  db: SqliteOwnerDatabase,
  options: { accounts: AccountIdentityStorePort; now?: () => Date }
): Promise<AccountClaimProofs> {
  await applyIdentitySqliteMigrations(db);
  return new AccountClaimProofs(sqliteEngine(db), options);
}
