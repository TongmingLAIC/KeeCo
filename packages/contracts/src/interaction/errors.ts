import { z } from 'zod';

/**
 * Interaction error taxonomy — plugin-system design §17.
 *
 * Every failure surfaces a precise code instead of a generic "tool failed",
 * and every code maps to exactly one recovery action so neither model nor
 * client can loop on the same failure. Messages are bounded and must never
 * carry secrets, raw DOM, cookies or full keystrokes.
 */

export const interactionErrorCodeSchema = z.enum([
  /** Provider does not implement the requested action/observation mode. */
  'capability_unavailable',
  /** Task needs image observation but the resolved model cannot see images. */
  'model_vision_required',
  /** OS/user permission missing (AX, screen capture, input monitoring). */
  'permission_required',
  /** Authorization revoked between admission and execution/publication. */
  'authorization_revoked',
  /** Resource/lease currently held by another owner. */
  'resource_busy',
  /** Observation revision predates the current surface revision. */
  'observation_stale',
  /** Target replaced (navigation, iframe swap, window change, multi-DPI). */
  'target_changed',
  /** Execution node offline or past its freshness window. */
  'node_offline',
  /** Control lease expired or was not renewed in time. */
  'lease_expired',
  /** Stale fence/controller attempted to input. */
  'fence_rejected',
  /** Operation id unknown to the node journal after a crash/partition. */
  'operation_unknown',
  /** Observation or result exceeds its bounded budget. */
  'result_too_large',
  /** Caller payload failed schema validation — fix the shape and resubmit. */
  'invalid_request',
  /** Resource cleanup failed; resource stays quarantined. */
  'cleanup_failed'
]);
export type InteractionErrorCode = z.infer<typeof interactionErrorCodeSchema>;

/** The single recovery lane an error code prescribes. */
export const recoveryActionSchema = z.enum([
  'retry',
  'reobserve',
  'takeover',
  'reconfigure',
  'stop'
]);
export type RecoveryAction = z.infer<typeof recoveryActionSchema>;

/**
 * Canonical code → recovery mapping. Exactly one lane per code:
 * - retry: transient contention/offline; safe to retry the same operation.
 * - reobserve: world changed; a fresh observation must precede any action.
 * - takeover: a human must act (permissions, logins, unverifiable state).
 * - reconfigure: capability/budget/config change required before continuing.
 * - stop: no automated continuation; surfaced to the user.
 */
export const RECOVERY_BY_ERROR_CODE: Readonly<Record<InteractionErrorCode, RecoveryAction>> = {
  capability_unavailable: 'reconfigure',
  model_vision_required: 'reconfigure',
  permission_required: 'takeover',
  authorization_revoked: 'stop',
  resource_busy: 'retry',
  observation_stale: 'reobserve',
  target_changed: 'reobserve',
  node_offline: 'retry',
  lease_expired: 'retry',
  fence_rejected: 'stop',
  operation_unknown: 'reobserve',
  result_too_large: 'reconfigure',
  invalid_request: 'reconfigure',
  cleanup_failed: 'reconfigure'
};

export const interactionErrorSchema = z
  .strictObject({
    code: interactionErrorCodeSchema,
    /** Bounded, secret-free explanation for users and logs. */
    message: z.string().min(1).max(500),
    recovery: recoveryActionSchema,
    /** Whether an identical resubmission could succeed later. */
    retryable: z.boolean()
  })
  .superRefine((error, ctx) => {
    if (error.recovery !== RECOVERY_BY_ERROR_CODE[error.code])
      ctx.addIssue({
        code: 'custom',
        message: `恢复必须遵循 ${error.code} 的规范映射`
      });
  });
export type InteractionError = z.infer<typeof interactionErrorSchema>;

/** Build a well-formed interaction error from a code and bounded message. */
export function interactionError(
  code: InteractionErrorCode,
  message: string,
  retryable: boolean
): InteractionError {
  return { code, message, recovery: RECOVERY_BY_ERROR_CODE[code], retryable };
}
