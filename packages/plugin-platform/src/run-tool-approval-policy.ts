import { toolReviewApprovalPrefix } from '@keeco/contracts';
import type { RunToolApprovalPort } from '@keeco/harness';

type Request = Parameters<RunToolApprovalPort['recordPendingApproval']>[0];
/** The run's live policy revision and state. The level it runs under is the policy's business. */
export interface LiveApprovalPolicy {
  revision: number;
  status: string;
  stopped: boolean | number;
}

/** Both databases record the same exact call under their run lock. A review is evidence for
 * one authority and one policy revision. Only a person, the live recheck or such a review
 * settles a card; neither the level nor the side effect stored with an ask ever does. */
export function bridgedApprovalPolicy(input: Request, live: LiveApprovalPolicy | undefined) {
  const revision =
    input.oncePerRun ||
    input.reason === 'mandatory-confirmation' ||
    input.reason === 'delegation-required'
      ? null
      : (input.policyRevision ?? null);
  let approver: string | null = null;
  if (
    input.reviewedDecision &&
    live?.status === 'running' &&
    !live.stopped &&
    revision !== null &&
    revision === live.revision
  )
    approver =
      toolReviewApprovalPrefix(revision, input.reviewedDecision.authorityDigest) +
      input.reviewedDecision.id;
  return { revision, approver };
}

interface ExistingApproval {
  status: string;
  reason: string | null;
  policy_revision: number | null;
  decided_by: string | null;
}

/** A new explicit ask supersedes a mode waiver. Pending delegation
 * requests can become operation confirmations under the current policy revision. */
export function reconcileBridgedApproval(
  row: ExistingApproval,
  policy: ReturnType<typeof bridgedApprovalPolicy>,
  input: Request,
  live: LiveApprovalPolicy | undefined
) {
  if (live?.status !== 'running' || live.stopped) return null;
  if (
    row.status !== 'pending' &&
    !(row.status === 'approved' && row.decided_by?.startsWith('policy:'))
  )
    return null;
  const delegationResolved =
    row.reason === 'delegation-required' &&
    input.reason === 'operation-confirmation' &&
    ((!!input.reviewedDecision && !!policy.approver) ||
      (row.status === 'pending' && policy.revision === live.revision));
  if (
    row.status === 'pending' &&
    (row.policy_revision === null ||
      row.reason === 'mandatory-confirmation' ||
      row.reason === 'delegation-required') &&
    !delegationResolved &&
    !(row.reason === 'delegation-required' && input.reason === 'mandatory-confirmation')
  )
    return null;
  if (input.reviewedDecision && policy.approver === null) return null;
  if (policy.revision !== null && policy.revision !== live.revision && !policy.approver)
    return null;
  if (
    row.status === 'pending' &&
    !policy.approver &&
    policy.revision !== null &&
    !delegationResolved
  )
    return null;
  if (row.status === 'approved' && row.decided_by === policy.approver) return null;
  return {
    status: policy.approver ? 'approved' : 'pending',
    approver: policy.approver,
    revision: policy.revision,
    reason: input.reason
  };
}
