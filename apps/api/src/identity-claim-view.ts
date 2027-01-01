import type { IdentityClaimState } from '@keeco/contracts';
import { AccountClaimStateError, viewAccountClaimState } from '@keeco/session';
import type { AccountClaimDecision } from '@keeco/session';

/**
 * §9.7 IdentityClaimState gatherer (A05 render surface; extracted 2026-10-18
 * for A02's R48 ruling): A03's pure projection over facts the composition
 * owns, with exactly the three steady-state outputs A03 ruled —
 * decision='claimed' (the merge ledger resolved the local default to a
 * different survivor) ⇒ claimed; claimInFlight=true ⇒ claiming; otherwise ⇒
 * unclaimed+claimable. The attempt-time facts (provenSameHuman/planned) are
 * NOT steady state — the neutral true/true means "no known blocker", and
 * /plan re-proves at attempt time. The typed 503 is reserved for exactly two
 * cases: no local default subject yet, and the claim store's optional
 * claimInFlight read face being absent (an older store/fake) or failing —
 * never for 'claiming', which the in-flight fact itself renders. 'declined'
 * needs an explicit user-decision surface no domain owns yet; it stays null.
 *
 * ONE factory for both hosts (local-entry over SQLite, app.ts over
 * PostgreSQL): the semantics live here, and a host supplies only its own
 * facts. Re-deriving this projection in a test or a second host would be a
 * second implementation — the ruling's reason for extracting it.
 */

/** The caller's own account facts; `accountId` absent until a default exists. */
export interface IdentityClaimActor {
  readonly tenantId: string;
  readonly accountId?: string;
}

export interface IdentityClaimViewDeps {
  readonly receivedClaim?: (accountId: string) => Promise<boolean>;
  /** The host's authenticated default subject (lazily resolved per read). */
  readonly actor: () => Promise<IdentityClaimActor | null>;
  /** The merge ledger's forward resolution (old id → survivor). */
  readonly accountMerge: {
    resolveAccountId(accountId: string): Promise<{ accountId: string } | null>;
  };
  /**
   * The claim store's OPTIONAL in-flight read face. Absent ⇒ the typed 503
   * (an older store satisfies the port without it; guessing "not in flight"
   * would render a wrong steady state).
   */
  readonly claims: {
    claimInFlight?(tenantId: string, accountId: string): Promise<boolean>;
  };
}

export function createIdentityClaimView(
  deps: IdentityClaimViewDeps
): () => Promise<IdentityClaimState> {
  return async (): Promise<IdentityClaimState> => {
    const actor = await deps.actor();
    if (!actor?.accountId) {
      throw new AccountClaimStateError(
        'account_claim_state_unavailable',
        '尚无本地默认账户——认领视图仅对已引导的宿主渲染'
      );
    }
    const resolution = await deps.accountMerge.resolveAccountId(actor.accountId);
    const decision: AccountClaimDecision | null =
      (resolution && resolution.accountId !== actor.accountId) ||
      (await deps.receivedClaim?.(actor.accountId))
        ? 'claimed'
        : null;
    // A03 2026-10-18 review: a terminal decision needs no in-flight fact (the
    // projection itself rules a terminal fact over a stale in-flight marker),
    // so the claimed render returns BEFORE the optional read face — a broken
    // or absent claimInFlight must never downgrade a known terminal state to
    // the typed 503.
    if (decision === 'claimed') {
      return viewAccountClaimState({
        localDefaultId: actor.accountId,
        provenSameHuman: true,
        planned: true,
        claiming: false,
        decision,
        blockers: []
      });
    }
    // Optional face by A03's contract: an older store satisfies the port
    // without it, and a fake in tests may lack it — both keep the honest
    // typed 503 rather than guessing "not in flight".
    const claimInFlight = deps.claims.claimInFlight;
    if (typeof claimInFlight !== 'function') {
      throw new AccountClaimStateError(
        'account_claim_state_unavailable',
        '此宿主上认领存储未暴露 claimInFlight 读取面'
      );
    }
    let claiming: boolean;
    try {
      claiming = await claimInFlight.call(deps.claims, actor.tenantId, actor.accountId);
    } catch (error) {
      throw new AccountClaimStateError(
        'account_claim_state_unavailable',
        `进行中认领读取失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
    return viewAccountClaimState({
      localDefaultId: actor.accountId,
      provenSameHuman: true,
      planned: true,
      claiming,
      decision,
      blockers: []
    });
  };
}
