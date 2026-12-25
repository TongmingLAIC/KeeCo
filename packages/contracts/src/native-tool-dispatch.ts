/** Non-secret locator of one admitted native dispatch. It is not a grant:
 * resource boundaries must verify the original writer fence against the ledger. */
export interface NativeToolDispatchReference {
  readonly kind: 'native-tool';
  readonly runId: string;
  readonly runtimeSessionId: string;
  readonly writerFence: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly bindingDigest: string;
}

/** Locator of one read a session plan dispatched through the run ledger. Like the
 * reference above it is not a grant: the ledger still has to show the call. */
export interface PlanReadDispatchReference {
  readonly kind: 'plan-read';
  readonly runId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly bindingDigest: string;
}

/** Original writer reference before dispatch intent exists. This cannot authorize
 * a connector effect; the later admitted dispatch has a separate reference. */
export interface NativeToolPreparationReference {
  readonly kind: 'native-tool-preparation';
  readonly runId: string;
  readonly runtimeSessionId: string;
  readonly writerFence: string;
  readonly callId: string;
  readonly generation: number;
  readonly bindingDigest: string;
}

export function nativeToolReceiptLocator(callId: string): string {
  return 'Receipt callId: ' + JSON.stringify(callId);
}

export const goalCompletionErrorCodes = Object.freeze([
  'goal_completion_context_required',
  'goal_completion_context_unavailable',
  'goal_completion_objective_mismatch',
  'goal_verification_required',
  'goal_completion_evidence_required',
  'goal_completion_evidence_failed',
  'goal_attachment_coverage_incomplete',
  'goal_attachment_page_count_changed'
] as const);

export const memoryErrorCodes = Object.freeze([
  'memory_denied',
  'memory_conflict',
  'memory_invalid',
  'memory_deleted',
  'memory_duplicate'
] as const);
