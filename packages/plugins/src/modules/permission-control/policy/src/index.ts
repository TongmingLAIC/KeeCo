export const toolApprovalModes = ['always_ask', 'on_demand', 'on_risk', 'full_access'] as const;
export type ToolApprovalMode = (typeof toolApprovalModes)[number];

export function modeRequiresToolApproval(
  mode: ToolApprovalMode | undefined,
  sideEffect: 'none' | 'idempotent' | 'external-unknown'
): boolean {
  switch (mode ?? 'on_demand') {
    case 'full_access':
      return false;
    case 'on_risk':
    case 'on_demand':
      return sideEffect !== 'none';
    default:
      return true;
  }
}

/** Portable decision for both live dispatch and the ledger transaction that rechecks it.
 * Resource facts must come from the executing host. Only the live service performs a review. */
export function toolPermissionRule(input: {
  mode: ToolApprovalMode | undefined;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  authority?: 'granted' | 'missing' | 'denied';
  mandatory?: boolean;
  sessionOwned?: boolean | undefined;
  taskCoversOperation?: boolean | undefined;
}) {
  if (input.authority === 'denied') return 'authority';
  if (input.mandatory) return 'mandatory';
  if (input.authority === 'missing') return 'delegation';
  if (input.sessionOwned) return 'session-owned';
  if (input.mode !== 'always_ask' && input.taskCoversOperation) return 'task-grant';
  if (!modeRequiresToolApproval(input.mode, input.sideEffect)) return 'allow';
  return input.mode === 'on_risk' ? 'review' : 'ask';
}

/** Live dispatch and synchronous ledger rechecks interpret a rule identically.
 * When a review is unavailable its decision stays with the user. */
export function permissionDisposition(
  rule: ReturnType<typeof toolPermissionRule>,
  review?: 'allow' | 'ask' | 'deny'
): 'allow' | 'ask' | 'deny' {
  switch (rule) {
    case 'authority':
      return 'deny';
    case 'mandatory':
    case 'delegation':
    case 'ask':
      return 'ask';
    case 'review':
      return review ?? 'ask';
    default:
      return 'allow';
  }
}

/** The storage transaction applies this same decision to pending calls in bulk. */
export function allowedToolEffectsForMode(mode: ToolApprovalMode) {
  return (['none', 'idempotent', 'external-unknown'] as const).filter(
    (sideEffect) => toolPermissionRule({ mode, sideEffect }) === 'allow'
  );
}

/** Audit identity for a host-reviewed exact call; never impersonates a human approver. */
export const toolReviewApprovalPrefix = (revision: number, authorityDigest: string) =>
  `policy:tool-review:${revision}:${authorityDigest}:`;
