/**
 * Identity-claim read-only view (interfaces.md §9.7 `IdentityClaimState`,
 * contracts `identityClaimStateSchema`).
 *
 * This is a PURE projection over facts owned by other authorities; the
 * composition root gathers them and serves the result through the
 * frozen connection-view DTO. Nothing here reads a store or decides something
 * it cannot see:
 *
 *   - `localDefaultId` is A02's local default identity fact;
 *   - `claimable` is exactly "A02 proved the same human AND A03 accepted the
 *     plan AND no claim is already in flight or decided";
 *   - `blockers` is the literal union of A02's and A03's reasons — this
 *     function never invents one;
 *   - `claiming` comes from the claim store's unfinished plan, while
 *     `claimed`/`declined` only ever come from a bound terminal fact or an
 *     explicit user decision (a terminal fact wins over a stale in-flight
 *     marker).
 *
 * A client never infers its own claim state: without an explicit decision the
 * view stays `unclaimed`/`claiming`, never `claimed`.
 */

export type AccountClaimDecision = 'claimed' | 'declined';

export interface AccountClaimStateFacts {
  /** A02's local default account id; empty means this host cannot render. */
  readonly localDefaultId: string;
  /** A02's server-verified same-human decision for this attempt. */
  readonly provenSameHuman: boolean;
  /** `planAccountClaim(...).status === 'planned'` for the current request. */
  readonly planned: boolean;
  /** The claim store holds an unfinished plan for this local default. */
  readonly claiming: boolean;
  /** A bound terminal fact or an explicit user decision; null when none. */
  readonly decision: AccountClaimDecision | null;
  /** A02's and A03's refusal reasons, passed through verbatim. */
  readonly blockers: readonly string[];
}

export interface AccountClaimStateView {
  readonly state: 'unclaimed' | 'claiming' | 'claimed' | 'declined';
  readonly localDefaultId: string;
  readonly claimable: boolean;
  readonly blockers: string[];
}

export type AccountClaimStateErrorCode = 'account_claim_state_unavailable';

export class AccountClaimStateError extends Error {
  readonly code: AccountClaimStateErrorCode;
  constructor(code: AccountClaimStateErrorCode, message: string) {
    super(message);
    this.name = 'AccountClaimStateError';
    this.code = code;
  }
}

export function viewAccountClaimState(facts: AccountClaimStateFacts): AccountClaimStateView {
  const localDefaultId = facts.localDefaultId.trim();
  // The frozen DTO requires a non-empty id (`z.string().min(1)`); rendering a
  // view without one would hand the client an unrepresentable fact.
  if (localDefaultId === '')
    throw new AccountClaimStateError(
      'account_claim_state_unavailable',
      'A local default account id is required to render a claim view'
    );

  const blockers: string[] = [];
  for (const blocker of facts.blockers) {
    const reason = blocker.trim();
    if (reason !== '' && !blockers.includes(reason)) blockers.push(reason);
  }

  const state = facts.decision ?? (facts.claiming ? 'claiming' : 'unclaimed');
  // A blocker contradicts "nothing stands in the way", so an inconsistent
  // fact set fails closed instead of advertising a claimable identity.
  const claimable =
    facts.decision === null &&
    !facts.claiming &&
    facts.provenSameHuman &&
    facts.planned &&
    blockers.length === 0;

  return { state, localDefaultId, claimable, blockers };
}
