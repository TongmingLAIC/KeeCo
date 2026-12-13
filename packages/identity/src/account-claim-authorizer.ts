import type { AccountIdentityStorePort } from './account-store.js';
import {
  AccountMergeError,
  type AccountMergeExecution,
  type AccountMergePlanView,
  type AccountMergePort,
  type AccountMergeProof
} from './account-merge.js';
import { sqliteEngine } from '@keeco/storage/driver';
import { openSqliteAccountMergeStore } from './account-merge-store.js';
import {
  AccountClaimWrites,
  type AccountClaimWritePort,
  type ClaimedAccountImport
} from './account-claim-writes.js';
import type { AccountPrincipal } from './account-identity.js';
import { openSqliteAccountClaimProofs, type AccountClaimProofPort } from './sync-governance.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';

// The import vocabulary (and its typed code union) lives with the write port;
// re-exported here so every existing importer keeps one entry point.
export { AccountClaimImportError } from './account-claim-writes.js';
export type { ClaimedAccountImport } from './account-claim-writes.js';

/**
 * First-cloud-claim decision face (five-agent doc B batch: A02 设备绑定、认领、
 * 冲突证明与撤销; EC-03b/EC-05c identity half).
 *
 * This is the ONE call a composition site (A01 route) makes for a claim: it
 * verifies the same-human proofs (AccountClaimProofs — live local proof
 * + complete remote attestation), enforces claim sanity, and drives the
 * identity-side merge to the caller's chosen survivor — receipted, resumable,
 * idempotent on re-drive. Without this face every route would hand-assemble
 * the verify→guard→propose→confirm→execute chain (the re-derivation
 * DeviceSubjectAuthorizer eliminated for device subjects).
 *
 * Boundary (slice-8 ruling stands): identity never reads sync state. The
 * route assembles AccountClaimRequest from A03's claim plan + the
 * ClaimPreferencePort outcome; attestation text is never persisted (the
 * proofs face audits `attestedBy` only). Remote CONTROL still requires the
 * remote side's live token — an attestation proves claim eligibility, never
 * the right to retire an account the attester does not hold.
 */

export type AccountClaimRefusal =
  | 'local_proof_invalid'
  | 'remote_attestation_missing'
  | 'claim_same_account'
  | 'claim_remote_proof_required';

export type AccountClaimOutcome =
  | { kind: 'merged'; plan: AccountMergeExecution; survivorAccountId: string }
  | { kind: 'already_claimed'; survivorAccountId: string; mergedAt: string }
  | { kind: 'refused'; reason: AccountClaimRefusal; localAccountId?: string }
  /**
   * The remote side's live proof cannot be resolved (never materialized here).
   * Produced by the authorizer — captured from `propose`, BEFORE any merge row
   * exists — so the wire layer only maps kinds and never imports identity
   * error classes (A01 ruling, 2026-10-18).
   */
  | { kind: 'unresolvable'; reason: 'MERGE_PROOF_REQUIRED' };

export interface AccountClaimRequest {
  /** Live local session token proving control of the local account. */
  localToken: string;
  /** Complete remote attestation facts (assembled by the route). */
  remote: { accountId: string; attestedBy: string; attestation: string };
  /**
   * Which account survives — an EXPLICIT caller decision (human choice or
   * route policy); A03's ClaimPreferencePort only carries model-default
   * preferences for the plan/merge steps, never identity or survivor facts.
   * Identity only enforces proofs and sanity.
   */
  survivor: 'local' | 'remote';
  /** Live token of the remote side — required: retiring needs control, not attestation. */
  remoteToken?: string;
}

export interface AccountClaimAuthorizerDeps {
  accounts: AccountIdentityStorePort;
  /** Injectable for composition/tests; defaults to the SQLite merge store. */
  merge?: AccountMergePort;
  /** Injectable for composition/tests; defaults to the SQLite proofs face. */
  proofs?: AccountClaimProofPort;
  /** Injectable for composition/tests; defaults to the SQLite write face. */
  writes?: AccountClaimWritePort;
  now?: () => Date;
}

export class AccountClaimAuthorizer {
  private constructor(
    private readonly proofs: AccountClaimProofPort,
    private readonly merge: AccountMergePort,
    private readonly writes: AccountClaimWritePort,
    private readonly now: () => Date
  ) {}

  static async open(
    db: SqliteOwnerDatabase,
    deps: AccountClaimAuthorizerDeps
  ): Promise<AccountClaimAuthorizer> {
    const now = deps.now ?? (() => new Date());
    const proofs =
      deps.proofs ??
      (await openSqliteAccountClaimProofs(db, {
        accounts: deps.accounts,
        ...(deps.now ? { now: deps.now } : {})
      }));
    const merge =
      deps.merge ??
      (await openSqliteAccountMergeStore(
        db,
        async (token: string) => {
          const principal: AccountPrincipal | null = await deps.accounts.resolve(token);
          return principal ? { accountId: principal.authentication.accountId } : null;
        },
        { ...(deps.now ? { now: deps.now } : {}) }
      ));
    const writes =
      deps.writes ?? new AccountClaimWrites(sqliteEngine(db), { now, claimImport: true });
    return new AccountClaimAuthorizer(proofs, merge, writes, now);
  }

  /**
   * Cloud composition entry (ruling §二.3): the caller supplies every port and
   * the write twin; no SQLite database is implied. Proofs and merge are
   * structurally required here because this path has no `db` to default from —
   * omitting one cannot be silently replaced.
   */
  static openWith(
    writes: AccountClaimWritePort,
    deps: AccountClaimAuthorizerDeps & {
      merge: AccountMergePort;
      proofs: AccountClaimProofPort;
    }
  ): AccountClaimAuthorizer {
    return new AccountClaimAuthorizer(
      deps.proofs,
      deps.merge,
      writes,
      deps.now ?? (() => new Date())
    );
  }

  /**
   * I02 invariant repair when a claim retires the account this device's
   * default pointer names (survivor 'remote'): `localDefault()` logs into the
   * singleton default, and loginExisting requires an active,
   * local-default-shaped row — without this re-point the runtime's next
   * bootstrap would throw account_unavailable forever. CAS on the retired id
   * keeps it idempotent (re-drive after a crash between merge and repair
   * heals; a pointer already moved or naming another account matches 0 rows).
   *
   * Credential normalization touches ONLY 'unusable:*' markers — the imported
   * shape a claimed identity arrives with — never a real password hash.
   * Full login readiness additionally needs owner_user/tenant rows, which are
   * the claim-import shape's job (flagged to A03), not the pointer repair's.
   *
   * The body lives in the write port (`AccountClaimWritePort.repairDefault`):
   * SQLite keeps it byte-identical, the cloud supplies its PG twin. Applied
   * only when the survivor is not the local side.
   */
  private async withDefaultRepair<T extends AccountClaimOutcome>(
    localAccountId: string,
    survivorAccountId: string,
    outcome: T
  ): Promise<T> {
    if (survivorAccountId !== localAccountId) {
      await this.writes.repairDefault({
        retiredLocalId: localAccountId,
        survivorId: survivorAccountId
      });
    }
    return outcome;
  }

  /**
   * Claim import (the local half of I14's remote side): materialize the
   * COMPLETE local identity shape for a cloud-registered account — account
   * row, credential, personal tenant, active owner user, membership, tenant
   * role, and optionally the device/session rows that make the remote side's
   * presented token resolvable locally — so a survivor-'remote' claim leaves
   * a device whose `localDefault()` actually works (repair moves the pointer;
   * import guarantees the rows the login JOIN requires).
   *
   * Boundary: identity rows are identity's job — transport (getting the
   * attestation and session material here authenticated) stays A03/A01. The
   * route only forwards facts it has verified; nothing here trusts the
   * account's self-reported id beyond row identity (control still comes from
   * the presented tokens). Idempotent: a second import of the same account
   * adds no rows and reports created:false; existing owner facts are never
   * overwritten (owner_user_id filled only when NULL).
   */
  async importClaimedAccount(
    input: ClaimedAccountImport
  ): Promise<{ accountId: string; created: boolean; completed: boolean }> {
    return this.writes.importClaimedAccount(input);
  }

  /** First historical resolution of either id → the recorded claim outcome. */
  private async claimedBefore(
    localAccountId: string,
    remoteAccountId: string
  ): Promise<{ survivorAccountId: string; mergedAt: string } | null> {
    for (const id of [localAccountId, remoteAccountId]) {
      const resolution = await this.merge.resolveAccountId(id);
      if (resolution && resolution.accountId !== id) {
        return { survivorAccountId: resolution.accountId, mergedAt: resolution.mergedAt };
      }
    }
    return null;
  }

  async authorizeClaim(request: AccountClaimRequest): Promise<AccountClaimOutcome> {
    const verification = await this.proofs.verifySameHuman({
      localToken: request.localToken,
      remote: request.remote
    });
    if (!verification.provenSameHuman) {
      // Map without a cast: the proofs face refuses with exactly these two reasons.
      const reason: AccountClaimRefusal =
        verification.reason === 'remote_attestation_missing'
          ? 'remote_attestation_missing'
          : 'local_proof_invalid';
      return {
        kind: 'refused',
        reason,
        ...(verification.localAccountId ? { localAccountId: verification.localAccountId } : {})
      };
    }
    const localAccountId = verification.localAccountId;
    const remoteAccountId = verification.remoteAccountId;
    if (localAccountId === remoteAccountId) {
      return { kind: 'refused', reason: 'claim_same_account', localAccountId };
    }
    if (!request.remoteToken) {
      // An attestation alone never retires an account its holder did not
      // present control of — the merge port requires both live proofs.
      return { kind: 'refused', reason: 'claim_remote_proof_required', localAccountId };
    }
    const remoteToken: string = request.remoteToken;
    // Idempotent re-drive: either side already merged → recorded outcome, no second plan.
    const claimed = await this.claimedBefore(localAccountId, remoteAccountId);
    if (claimed)
      return this.withDefaultRepair(localAccountId, claimed.survivorAccountId, {
        kind: 'already_claimed',
        ...claimed
      });
    const sourceToken = request.survivor === 'local' ? remoteToken : request.localToken;
    const targetToken = request.survivor === 'local' ? request.localToken : remoteToken;
    const sourceProof: AccountMergeProof = { token: sourceToken };
    const targetProof: AccountMergeProof = { token: targetToken };
    let plan: AccountMergePlanView;
    try {
      plan = await this.merge.propose({ sourceProof, targetProof, note: 'account-claim' });
    } catch (error) {
      // Both proofs resolve BEFORE the INSERT, so this error means the remote
      // side was never materialized here — and the merge ledger holds zero
      // rows for the attempt. The wire layer maps the kind only; identity
      // error classes never cross that boundary.
      if (error instanceof AccountMergeError && error.code === 'MERGE_PROOF_REQUIRED') {
        return { kind: 'unresolvable', reason: 'MERGE_PROOF_REQUIRED' };
      }
      throw error;
    }
    try {
      await this.merge.confirm({ planId: plan.planId, sourceProof, targetProof });
      const execution = await this.merge.execute({ planId: plan.planId });
      return this.withDefaultRepair(localAccountId, execution.targetAccountId, {
        kind: 'merged',
        plan: execution,
        survivorAccountId: execution.targetAccountId
      });
    } catch (error) {
      // Concurrent drive convergence: another authorizeClaim for the same pair
      // may have completed between our resolution check and execution — the
      // merge store then refuses with a history/state error. Re-resolve once;
      // a recorded merge converts to already_claimed instead of a thrown 4xx,
      // anything else propagates as-is (the plan stays receipted, resumable).
      if (
        error instanceof AccountMergeError &&
        (error.code === 'MERGE_HISTORY_CONFLICT' || error.code === 'MERGE_INVALID_STATE')
      ) {
        const converged = await this.claimedBefore(localAccountId, remoteAccountId);
        if (converged) {
          return this.withDefaultRepair(localAccountId, converged.survivorAccountId, {
            kind: 'already_claimed',
            ...converged
          });
        }
      }
      throw error;
    }
  }
}
