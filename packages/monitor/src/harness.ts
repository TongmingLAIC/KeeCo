import {
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  sessionModelRetrySchema,
  type HarnessDomain,
  type HarnessObservation,
  type MonitorDecision,
  type MonitorPhase,
  type MonitorStep
} from '@keeco/contracts';

const phases = {
  input: 'loop',
  admission: 'runtime',
  queue: 'runtime',
  planning: 'orchestration',
  routing: 'loop',
  context: 'context',
  memory: 'memory',
  decision: 'loop',
  model: 'loop',
  tool: 'tools',
  approval: 'permission',
  question: 'permission',
  retry: 'runtime',
  compaction: 'context',
  child: 'orchestration',
  run: 'runtime',
  output: 'loop',
  persist: 'runtime',
  delivery: 'tools',
  browser: 'tools',
  session: 'loop'
} satisfies Record<MonitorPhase, HarnessDomain>;

const points = {
  'session.read-sources': 'context',
  'session.capabilities': 'tools',
  'session.context': 'context',
  'session.delegation': 'orchestration',
  'workflow.intent': 'orchestration',
  [TOOL_EXECUTION_DECISION]: 'permission',
  [GOAL_COMPLETION_DECISION]: 'verification',
  other: 'loop'
} satisfies Record<MonitorDecision['point'], HarnessDomain>;

const capabilities = new Map<string, HarnessDomain>([
  ['memory.read', 'memory'],
  ['memory.write', 'memory'],
  ['session.delegate', 'orchestration'],
  ['session.delegations', 'orchestration'],
  ['agent.plan', 'orchestration'],
  ['agent.executePlan', 'orchestration'],
  ['session.member.result', 'orchestration'],
  ['agent.finish', 'verification'],
  ['agent.result', 'tools']
]);

type Guidance = NonNullable<HarnessObservation['guidance']>;
const faults = new Map<string, [HarnessDomain, Guidance]>([
  ['TOOL_INPUT_CHANGED', ['permission', 'refresh-input']],
  ['TOOL_APPROVAL_REJECTED', ['permission', 'check-access']],
  ['policy_denied', ['permission', 'check-access']],
  ['memory_denied', ['memory', 'check-access']],
  ['memory_conflict', ['memory', 'reread-memory']],
  ['memory_deleted', ['memory', 'reread-memory']],
  ['memory_duplicate', ['memory', 'reread-memory']],
  ['goal_attachment_coverage_incomplete', ['verification', 'supply-evidence']],
  ['goal_verification_required', ['verification', 'supply-evidence']],
  ['goal_attachment_page_count_changed', ['verification', 'supply-evidence']],
  ['goal_completion_evidence_required', ['verification', 'supply-evidence']],
  ['goal_completion_evidence_failed', ['verification', 'supply-evidence']],
  ['goal_completion_context_unavailable', ['verification', 'check-review']],
  ['goal_completion_context_required', ['verification', 'check-review']],
  ['goal_completion_objective_mismatch', ['verification', 'check-review']],
  ['goal_review_incomplete', ['verification', 'supply-evidence']],
  ['goal_review_revision_required', ['verification', 'revise-report']],
  ['goal_review_limit', ['verification', 'check-review']],
  ['goal_review_unavailable', ['verification', 'check-review']],
  ['budget_exhausted', ['runtime', 'check-budget']],
  ['history_unavailable', ['context', 'check-history']],
  ['recovery_unavailable', ['runtime', 'check-receipt']],
  ['bridge_receipt_failed', ['runtime', 'check-receipt']],
  ['bridge_settled_failed', ['runtime', 'check-receipt']],
  ['task_blocked', ['loop', 'review-progress']]
]);

const toolErrors = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'DISPATCH_REFUSED',
  'EXTERNAL_UNKNOWN',
  'INVALID_ARGS',
  'APPLICATION_CALL_DECLARATION_REQUIRED',
  'invalid_tool_input',
  'native_tool_failed',
  'authentication_error',
  'invalid_request',
  'rate_limited',
  'semantic_violation',
  'dlp_violation',
  'upstream_error',
  'unavailable',
  'cancelled',
  'deadline_exceeded',
  'queue_full',
  'memory_invalid'
]);

export function monitorToolError(code: unknown, capability: string) {
  if (typeof code !== 'string') return;
  if (code.startsWith('goal_') && capability !== 'agent.finish') return;
  if (code.startsWith('memory_') && capabilities.get(capability) !== 'memory') return;
  if (
    toolErrors.has(code) ||
    ['permission', 'memory', 'verification'].includes(faults.get(code)?.[0] ?? '')
  )
    return code;
}

const timingCodes = new Set<string>([
  ...sessionModelRetrySchema.shape.reason.options,
  'network_timeout',
  'tool_failed',
  'projection_skipped',
  'operation_failed'
]);

export function monitorTimingError(code: unknown) {
  if (typeof code === 'string' && code) return timingCodes.has(code) ? code : 'operation_failed';
}

/** One primary owner per step. Child attribution, source phase and wall time remain independent. */
export function observeHarnessStep(step: MonitorStep): HarnessObservation {
  const { phase, name, status, errorCode, decision } = step;
  const domain = decision
    ? points[decision.point]
    : phase === 'tool'
      ? (capabilities.get(name ?? '') ?? 'tools')
      : phases[phase];
  const result = (
    outcome: HarnessObservation['outcome'],
    guidance?: Guidance,
    owner = domain
  ): HarnessObservation => ({
    version: 1,
    domain: owner,
    outcome,
    ...(guidance ? { guidance } : {})
  });
  if (
    status === 'external-unknown' ||
    (phase === 'tool' && status === 'unknown') ||
    name === 'call.side-effect-unknown' ||
    errorCode === 'EXTERNAL_UNKNOWN' ||
    errorCode === 'unknown_side_effect'
  )
    return result('uncertain', 'reconcile-effect');
  if (phase === 'retry' && !['failed', 'cancelled', 'canceled'].includes(status ?? ''))
    return result('recovering');
  const fault = faults.get(errorCode ?? '');
  if (fault) return result('blocked', fault[1], fault[0]);
  if (
    status === 'canceled' ||
    status === 'cancelled' ||
    status === 'superseded' ||
    status === 'withdrawn'
  )
    return result('cancelled');
  if (decision?.disposition === 'adopted') {
    if (decision.review === 'deny') return result('blocked', 'check-access');
    if (decision.review === 'ask') return result('waiting', 'check-access');
    if (decision.verdict === 'revise') return result('blocked', 'revise-report');
    if (decision.verdict === 'insufficient') return result('blocked', 'supply-evidence');
  }
  if (errorCode || status === 'failed' || status === 'expired' || status === 'truncated')
    return result('failed', domain === 'orchestration' ? 'check-dependency' : undefined);
  if (status === 'blocked' || status === 'refused' || status === 'rejected')
    return result('blocked', domain === 'permission' ? 'check-access' : undefined);
  if (['pending', 'waiting', 'queued', 'asked', 'prepared'].includes(status ?? ''))
    return result('waiting');
  if (
    [
      'succeeded',
      'completed',
      'compacted',
      'pruned',
      'applied',
      'answered',
      'approved',
      'processed'
    ].includes(status ?? '')
  )
    return result('completed');
  return result('observed');
}
