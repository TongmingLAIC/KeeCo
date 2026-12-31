import type {
  AcpObservationSink,
  AcpPermissionOptionView,
  AcpPermissionRequestRecord
} from './types.js';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';

/**
 * Business decision port for ACP `session/request_permission`.
 *
 * The adapter NEVER decides on its own: without a port the default is DENY,
 * and every decision is re-consulted per request — an allow_once decision is
 * never cached into a long-term grant, and a remote prompt can never widen
 * the option set beyond what the peer itself offered in THIS request.
 */
export interface AcpPermissionPort {
  /**
   * Decide one permission request. Receives the peer-offered options; the
   * returned decision must select an optionId from THAT option set. Throws
   * are treated as deny (fail closed), never as allow.
   */
  decide(request: AcpPermissionDecisionRequest): Promise<AcpPermissionDecision>;
  /**
   * Revocation hook: the business side drops previously granted approvals.
   * Because every request re-consults decide(), revocation takes effect on
   * the next request without adapter cooperation.
   */
  revoke?(input: { readonly peerId: string; readonly reason: string }): Promise<void>;
}

export interface AcpPermissionDecisionRequest {
  readonly peerId: string;
  readonly connectionId: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title: string | null;
    readonly kind: string | null;
    readonly rawInput: unknown;
  };
  readonly options: readonly AcpPermissionOptionView[];
}

export type AcpPermissionDecision =
  { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' };

/** Neutralizes peer-supplied options into the adapter's own view. */
export function permissionOptionsOf(
  params: RequestPermissionRequest
): { ok: true; options: AcpPermissionOptionView[] } | { ok: false; reason: string } {
  const offered = params.options ?? [];
  if (offered.length === 0) return { ok: false, reason: '对端未提供任何选项' };
  const seen = new Set<string>();
  const options: AcpPermissionOptionView[] = [];
  for (const option of offered) {
    if (typeof option.optionId !== 'string' || option.optionId.length === 0)
      return { ok: false, reason: '选项缺少 optionId' };
    if (seen.has(option.optionId))
      return { ok: false, reason: `optionId 重复：${option.optionId}` };
    seen.add(option.optionId);
    options.push({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name
    });
  }
  return { ok: true, options };
}

/**
 * Default-deny resolution: pick the strongest rejection the peer itself
 * offered; if the peer offered no rejection option, cancel the request.
 * Never selects an allow option on the adapter's own authority.
 */
export function defaultDenyDecision(
  options: readonly AcpPermissionOptionView[]
): AcpPermissionDecision {
  const rejectAlways = options.find((option) => option.kind === 'reject_always');
  if (rejectAlways) return { outcome: 'selected', optionId: rejectAlways.optionId };
  const rejectOnce = options.find((option) => option.kind === 'reject_once');
  if (rejectOnce) return { outcome: 'selected', optionId: rejectOnce.optionId };
  return { outcome: 'cancelled' };
}

/**
 * Validates a port decision against the option set OF THIS REQUEST. An
 * out-of-set optionId, an invalid kind or a throwing port all resolve to a
 * concrete deny — they can never widen permissions.
 */
export function resolvePermissionDecision(
  decision: AcpPermissionDecision,
  options: readonly AcpPermissionOptionView[]
): AcpPermissionDecision {
  if (decision.outcome === 'cancelled') return decision;
  const match = options.find((option) => option.optionId === decision.optionId);
  if (!match) return defaultDenyDecision(options);
  return decision;
}

/** Whether a settled permission record actually blocks the operation. */
export function decisionBlocksOperation(
  record: Pick<AcpPermissionRequestRecord, 'outcome' | 'selectedOptionId'>,
  options: readonly AcpPermissionOptionView[]
): boolean {
  if (record.outcome === 'cancelled') return true;
  if (record.outcome !== 'selected' || record.selectedOptionId === null) return true;
  const match = options.find((option) => option.optionId === record.selectedOptionId);
  if (!match) return true;
  return match.kind === 'reject_once' || match.kind === 'reject_always';
}

/** Observation helper used by both roles for decision/lateness reporting. */
export function reportPermissionOutcome(
  sink: AcpObservationSink | null,
  requestId: string,
  outcome: 'selected' | 'cancelled' | 'late' | 'default-deny',
  optionId: string | null
): void {
  sink?.observe({ kind: 'permission-decision', requestId, outcome, optionId });
}
