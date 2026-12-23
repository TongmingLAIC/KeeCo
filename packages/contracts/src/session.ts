import { z } from 'zod';

/**
 * Unified product Session — browser-safe identity and lifecycle contracts.
 *
 * One neutral Session identity above conversation, long-horizon work and
 * on-demand collaboration (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §1). The
 * Session carries no assistant/plain/collaboration mode: titles, participant
 * counts, capabilities and execution strategy are never part of identity.
 *
 * All business identities are server-issued. The browser only echoes tokens
 * the API handed out; client UI keys never become business identity.
 */

// ---- Identity kinds ----------------------------------------------------------

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Product Session id. Distinguishable from RuntimeSession ids and login
 * session ids by validation surface, never by trusting a shared string
 * shape: passing one where another is expected must fail schema validation.
 */
export const productSessionIdSchema = z.string().regex(uuidV7Pattern);
export type ProductSessionId = z.infer<typeof productSessionIdSchema>;

/** Run id as referenced from the session domain (issued by agent-runtime). */
export const sessionRunRefSchema = z.string().min(1).max(128);
export type SessionRunRef = z.infer<typeof sessionRunRefSchema>;

export const sessionCreateRequestSchema = z.strictObject({
  commandKey: z.string().min(8).max(200),
  title: z.string().trim().min(1).max(200),
  projectId: z.string().uuid().optional()
});

export const sessionDeleteRequestSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative()
});
export const sessionRenameRequestSchema = sessionDeleteRequestSchema.extend({
  title: sessionCreateRequestSchema.shape.title
});
export const sessionArchiveRequestSchema = sessionDeleteRequestSchema.extend({
  archive: z.boolean()
});
export const sessionPatchRequestSchema = z.union([
  sessionRenameRequestSchema,
  sessionArchiveRequestSchema
]);

export const sessionListQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(512).nullish(),
  limit: z.number().int().min(1).max(200).nullish(),
  historyOnly: z.boolean().nullish(),
  runningOnly: z.boolean().nullish()
});

const queryFlag = (value: unknown) => value === 'true' || value === true;
export function sessionListQuery(query: Record<string, unknown>) {
  const limit = Number(query['limit']);
  return {
    ...(queryFlag(query['runningOnly']) ? { runningOnly: true } : {}),
    ...(queryFlag(query['historyOnly']) ? { historyOnly: true } : {}),
    ...(query['cursor'] ? { cursor: query['cursor'] } : {}),
    ...(Number.isInteger(limit) && limit > 0 ? { limit: Math.min(limit, 200) } : {})
  };
}

// ---- Lifecycle ---------------------------------------------------------------

export const sessionLifecycleSchema = z.enum(['open', 'archived', 'tombstoned']);
export type SessionLifecycle = z.infer<typeof sessionLifecycleSchema>;

/**
 * Monotonic stop epoch (contract §4.4/T3): every stop control increments it;
 * dispatch admission re-checks it at one linearization point so late wakeups
 * cannot revive stopped work.
 */
export const sessionStopEpochSchema = z.number().int().nonnegative();

/**
 * Access-policy revision: membership/grant changes bump it, invalidating
 * outstanding view credentials (cursors, SSE subscriptions, cached
 * projections) with `resync_required`.
 */
export const sessionPolicyRevisionSchema = z.number().int().nonnegative();

// ---- Principals and membership ----------------------------------------------

export const sessionPrincipalTypeSchema = z.enum(['human', 'agent', 'service']);
export type SessionPrincipalType = z.infer<typeof sessionPrincipalTypeSchema>;

export const sessionPrincipalRefSchema = z.strictObject({
  type: sessionPrincipalTypeSchema,
  id: z.string().min(1).max(128)
});
export type SessionPrincipalRef = z.infer<typeof sessionPrincipalRefSchema>;

export const sessionMemberRoleSchema = z.enum(['owner', 'editor', 'reviewer', 'viewer']);
export type SessionMemberRole = z.infer<typeof sessionMemberRoleSchema>;

export const sessionMemberStatusSchema = z.enum(['active', 'invited', 'removed']);
export type SessionMemberStatus = z.infer<typeof sessionMemberStatusSchema>;

/**
 * History grant: explicit, revocable permission to read session history
 * before a member joined. Absent by default — inviting a reviewer never
 * leaks past private turns (contract §6).
 */
export const sessionHistoryGrantSchema = z.strictObject({
  granted: z.boolean(),
  /** Boundary the grant covers; the empty string means "from the beginning". */
  fromInputSeq: z.string().regex(/^\d+$/).optional()
});
export type SessionHistoryGrant = z.infer<typeof sessionHistoryGrantSchema>;

export const sessionMemberViewSchema = z.strictObject({
  principal: sessionPrincipalRefSchema,
  role: sessionMemberRoleSchema,
  status: sessionMemberStatusSchema,
  historyGrant: sessionHistoryGrantSchema,
  /** Policy revision this view was rendered against. */
  policyRevision: sessionPolicyRevisionSchema
});
export type SessionMemberView = z.infer<typeof sessionMemberViewSchema>;

// ---- Session summary / snapshot ----------------------------------------------

export const sessionSummarySchema = z.strictObject({
  sessionId: productSessionIdSchema,
  title: z.string().max(200),
  lifecycle: sessionLifecycleSchema,
  /** Short live-work label ("2 项处理中 · 1 项待回应") from the projection. */
  activityLabel: z.string().max(120).optional(),
  updatedAt: z.iso.datetime()
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/**
 * "Current work" projection (contract §12.8): five read-only groups rebuilt
 * from authoritative facts. Never a second task ledger — every entry links
 * back to its source fact.
 */
export const sessionCurrentWorkSchema = z.strictObject({
  /** Effective requirements/decisions with source input references. */
  requirements: z.array(
    z.strictObject({
      summary: z.string().max(2000),
      sourceInputId: z.string().min(1),
      supersededByInputId: z.string().min(1).optional(),
      status: z.enum(['effective', 'superseded', 'pending_adoption'])
    })
  ),
  /** Confirmed findings with their evidence reference. */
  findings: z.array(
    z.strictObject({
      summary: z.string().max(2000),
      evidenceRef: z.string().min(1),
      verified: z.boolean()
    })
  ),
  /** Open interactions/blockers still awaiting a response. */
  pending: z.array(
    z.strictObject({
      interactionId: z.string().min(1),
      kind: z.string().min(1),
      blockingScope: z.enum(['none', 'dependencies', 'run'])
    })
  ),
  /** Live runs/background operations (from the run ledger). */
  operations: z.array(
    z.strictObject({
      runId: sessionRunRefSchema,
      status: z.string().min(1),
      label: z.string().max(200)
    })
  ),
  /** Artifact/validation/delivery states (from artifacts authority). */
  artifacts: z.array(
    z.strictObject({
      resourceId: z.string().min(1),
      versionRef: z.string().min(1),
      validation: z.enum(['unverified', 'verified', 'stale', 'failed']),
      delivery: z.enum(['not_delivered', 'delivered', 'partial', 'unknown']).optional()
    })
  )
});
export type SessionCurrentWork = z.infer<typeof sessionCurrentWorkSchema>;

export const sessionSnapshotMetaSchema = z.strictObject({
  sessionId: productSessionIdSchema,
  title: z.string().max(200),
  lifecycle: sessionLifecycleSchema,
  revision: z.number().int().nonnegative(),
  policyRevision: sessionPolicyRevisionSchema,
  stopEpoch: sessionStopEpochSchema,
  /** Watermark of the durable event stream this snapshot reflects. */
  throughCursor: z.string().min(1),
  /** Cursor of the previous page when paginating history. */
  previousCursor: z.string().min(1).optional()
});
export type SessionSnapshotMeta = z.infer<typeof sessionSnapshotMetaSchema>;

// ---- Controls ------------------------------------------------------------

export const sessionControlActionSchema = z.enum([
  'stop',
  'continue',
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
]);
export type SessionControlAction = z.infer<typeof sessionControlActionSchema>;

export const sessionControlRequestSchema = z.strictObject({
  action: sessionControlActionSchema,
  targetRunId: z.string().min(1).max(128).optional(),
  inputId: z.string().min(1).max(128).optional(),
  text: z.string().trim().min(1).optional(),
  /** For reorder_queued: the queued message this one is placed before; null is the end. */
  beforeInputId: z.string().min(1).max(128).nullable().optional(),
  /** Server-issued control credential bound to the session revision. */
  controlToken: z.string().min(16).max(200),
  /** Optimistic concurrency against the session control revision. */
  expectedControlRevision: z.number().int().nonnegative(),
  /** For continue: which frozen work to resume (contract §4.4). */
  scope: z
    .strictObject({
      runId: sessionRunRefSchema.optional(),
      queuedInputIds: z.array(z.string().min(1)).max(100).optional(),
      resumeGoal: z.boolean().optional()
    })
    .optional()
});
export type SessionControlRequest = z.infer<typeof sessionControlRequestSchema>;

/**
 * Stop acknowledgment: proves the request was accepted, NOT that work has
 * converged. Convergence arrives as durable events.
 */
export const sessionControlAckSchema = z.strictObject({
  action: sessionControlActionSchema,
  outcome: z.enum(['accepted', 'duplicate', 'nothing_to_do']),
  stopEpoch: sessionStopEpochSchema.optional(),
  commandReceiptId: z.string().min(1).optional()
});
export type SessionControlAck = z.infer<typeof sessionControlAckSchema>;

// ---- Forks (contract §12.6) ----------------------------------------------------

export const sessionForkRequestSchema = z.strictObject({
  /** Committed boundary to fork from; uncommitted previews are excluded. */
  boundaryInputSeq: z.string().regex(/^\d+$/),
  title: z.string().min(1).max(200),
  /** Resource versions to inherit (each re-checked against current ACL). */
  inheritedResourceIds: z.array(z.string().min(1)).max(200).default([])
});
export type SessionForkRequest = z.infer<typeof sessionForkRequestSchema>;

export const sessionForkResultSchema = z.strictObject({
  sessionId: productSessionIdSchema,
  parentSessionId: productSessionIdSchema,
  boundaryInputSeq: z.string().regex(/^\d+$/)
});
export type SessionForkResult = z.infer<typeof sessionForkResultSchema>;

// ---- Error codes ---------------------------------------------------------------

/**
 * Stable error codes for the session admission surface. `submission_conflict`
 * (S07): same token, different payload. `target_settled`: steer target
 * already terminal. `resync_required`: cursor/policy no longer valid.
 */
export const sessionErrorCodeSchema = z.enum([
  'submission_conflict',
  'submission_not_found',
  'target_settled',
  'control_revision_conflict',
  'session_not_writable',
  'archive_blocked',
  'resync_required',
  'permission_denied',
  'attachment_not_readable',
  'quota_exceeded'
]);
export type SessionErrorCode = z.infer<typeof sessionErrorCodeSchema>;

export interface RecoveryRange {
  fromInputSeq: number;
  throughInputSeq: number;
  afterEventSeq: number;
  throughEventSeq: number;
}
export interface RecoveryDraft {
  text: string;
  attachmentVersionIds: string[];
  runtimeMode: { id: string; revision: string } | null;
}
export interface RecoveryReceipt {
  id: string;
  actorId: string;
  commandKey: string;
  inputSeq: number;
  throughInputSeq: number;
  draft: RecoveryDraft;
}
export interface ConversationRecovery {
  version: 1;
  ranges: RecoveryRange[];
  latest?: RecoveryReceipt;
}

/** Used by the memory reader and mirrored by both SQL stores before pagination. */
export function itemInRecovery(
  recovery: ConversationRecovery | undefined,
  payload: unknown,
  throughSeq: number
): boolean {
  const p = (payload ?? {}) as Record<string, unknown>;
  const first = Number(p.firstSeq ?? throughSeq);
  // sourceInputSeq is the history visibility floor. Use it as a legacy
  // fallback only when the item has no explicit input or answering turn.
  const turns = [p.inputSeq, p.answeringInputSeq].filter((seq) => typeof seq === 'number');
  if (!turns.length && typeof p.sourceInputSeq === 'number') turns.push(p.sourceInputSeq);
  return (
    recovery?.ranges.some(
      (range) =>
        (first > range.afterEventSeq && first <= range.throughEventSeq) ||
        turns.some((seq) => seq >= range.fromInputSeq && seq <= range.throughInputSeq)
    ) ?? false
  );
}
