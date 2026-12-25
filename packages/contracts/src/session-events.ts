import { z } from 'zod';
import { sessionProcessSchema } from './session-process.js';
import { truncateText } from './utf8.js';
import {
  productSessionIdSchema,
  sessionPolicyRevisionSchema,
  sessionRunRefSchema
} from './session.js';

/**
 * Durable session events, semantic items and transient preview frames
 * (contract §9). Facts enter one causal chain input→run→step→call/attempt→
 * receipt→artifact; preview deltas travel separately and are always
 * correctable by committed snapshots.
 */

export const sessionItemsQuerySchema = z.strictObject({
  after: z.number().int().nonnegative().nullish(),
  before: z.number().int().nonnegative().nullish(),
  limit: z.number().int().min(1).max(1000).nullish(),
  conversation: z.boolean().nullish(),
  roundBoundary: z.boolean().nullish(),
  history: z.boolean().nullish()
});
export type SessionItemsQuery = z.infer<typeof sessionItemsQuerySchema>;

const sequence = z.string().regex(/^\d+$/).transform(Number);
const flag = z.enum(['0', '1']).transform((value) => value === '1');
export const sessionItemsHttpQuerySchema = z
  .strictObject({
    // The empty timeline has watermark -1, immediately before event zero.
    after: z.union([sequence, z.literal('-1').transform(() => undefined)]).nullish(),
    before: sequence.nullish(),
    limit: sequence.nullish(),
    conversation: flag.nullish(),
    roundBoundary: flag.nullish(),
    history: flag.nullish()
  })
  .pipe(sessionItemsQuerySchema);

// ---- Event source and cause ---------------------------------------------------------

export const sessionEventSourceSchema = z.strictObject({
  kind: z.enum(['session', 'run', 'document', 'artifact']),
  id: z.string().min(1).max(200),
  /** Source-log event id, for cross-log dedup (projection offsets). */
  eventId: z.string().min(1).max(200)
});
export type SessionEventSource = z.infer<typeof sessionEventSourceSchema>;

export const sessionEventCauseSchema = z.strictObject({
  inputId: z.string().min(1).optional(),
  runId: sessionRunRefSchema.optional(),
  callId: z.string().min(1).optional()
});
export type SessionEventCause = z.infer<typeof sessionEventCauseSchema>;

export const sessionEventActorSchema = z.strictObject({
  type: z.enum(['human', 'agent', 'service']),
  id: z.string().min(1).max(128)
});
export type SessionEventActor = z.infer<typeof sessionEventActorSchema>;

// ---- Durable event ---------------------------------------------------------------------

/**
 * Durable session event. `seq` is a decimal string (bigint on the wire,
 * never a JS number) allocated transactionally under the session lock.
 */
export const sessionEventSchema = z.strictObject({
  eventId: z.string().min(1).max(200),
  sessionId: productSessionIdSchema,
  seq: z.string().regex(/^\d+$/),
  schemaVersion: z.number().int().positive(),
  source: sessionEventSourceSchema,
  actor: sessionEventActorSchema,
  cause: sessionEventCauseSchema.optional(),
  type: z.string().min(1).max(120),
  /** Semantic item this event updates; absent for non-item facts. */
  itemId: z.string().min(1).optional(),
  itemRevision: z.number().int().nonnegative().optional(),
  audience: z.enum(['members', 'editors', 'owner']).optional(),
  payload: z.unknown()
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const sessionModelRetrySchema = z
  .strictObject({
    attempt: z.number().int().positive(),
    /** Absent while the host waits for the network, which has no limit. */
    maxRetries: z.number().int().positive().optional(),
    reason: z.enum([
      'provider_timeout',
      'provider_unreachable',
      'provider_stream_interrupted',
      'provider_rate_limited',
      'provider_quota_exceeded',
      'provider_service_unavailable',
      'connected_model_unavailable'
    ])
  })
  .refine(({ attempt, maxRetries }) => maxRetries === undefined || attempt <= maxRetries);
export type SessionModelRetry = z.infer<typeof sessionModelRetrySchema>;

export const SESSION_PREVIEW_FRAME_BYTES = 16 * 1024;

export function* splitSessionPreviewText(text: string): IterableIterator<string> {
  // JSON can expand a code unit to six bytes. Leave room for frame metadata.
  for (let offset = 0; offset < text.length;) {
    const chunk = truncateText(text.slice(offset), 2048);
    offset += chunk.length;
    yield chunk;
  }
}

/**
 * Transient preview frame: droppable, deduplicated by
 * item/attempt/epoch/chunkIndex, corrected by the committed item.
 */
const previewFrame = z.strictObject({
  sessionId: productSessionIdSchema,
  runId: sessionRunRefSchema,
  itemId: z.string().min(1),
  /** Existing dispatch trace beside which this provisional reply renders. */
  anchorItemId: z.string().min(1).optional(),
  attemptId: z.string().min(1),
  /** Stream identity: frames from an old epoch never append after a final item. */
  streamEpoch: z.string().min(1),
  chunkIndex: z.number().int().nonnegative(),
  /** `tool`: raw JSON arguments of a tool call the model is still writing. */
  contentKind: z.enum(['text', 'reasoning', 'reasoning_summary', 'tool']).optional(),
  /** Tool name for `tool` frames, as requested by the model. */
  toolName: z.string().min(1).max(200).optional(),
  /** Producer-owned placement; runtime controls do not become chat drafts. */
  processRole: z.enum(['progress', 'control']).optional(),
  /** Latest model retry status; null clears the indicator for this dispatch. */
  modelRetry: sessionModelRetrySchema.nullable().optional(),
  /** Status only. Private reasoning never enters the Session stream. */
  modelThinking: z.boolean().optional(),
  delta: z.string().max(8192)
});
export type SessionPreviewFrame = z.infer<typeof previewFrame>;

export function isSessionThinkingFrame(frame: SessionPreviewFrame) {
  return (
    typeof frame.modelThinking === 'boolean' &&
    frame.itemId === `model-thinking:${frame.runId}:${frame.attemptId}` &&
    (frame.anchorItemId?.startsWith(`native-call:${frame.runId}:`) ||
      frame.anchorItemId?.startsWith('call:')) &&
    frame.delta === '' &&
    frame.modelRetry === undefined &&
    !frame.contentKind &&
    !frame.toolName
  );
}

export const sessionPreviewFrameSchema = previewFrame.refine(
  (frame) => frame.modelThinking === undefined || isSessionThinkingFrame(frame)
);

// ---- Items (semantic projection rows) ------------------------------------------------

/**
 * Item kinds the timeline renders. Items aggregate events: multiple events
 * update the same item in place; heartbeats and token deltas never create
 * items (UX §5).
 */
export const sessionItemKindSchema = z.enum([
  'user_message',
  'agent_message',
  'call',
  'question',
  'artifact_version',
  'plan',
  'surface',
  'notice',
  'resource_notice',
  'delivery'
]);
export type SessionItemKind = z.infer<typeof sessionItemKindSchema>;

export const sessionItemViewSchema = z.strictObject({
  itemId: z.string().min(1),
  sessionId: productSessionIdSchema,
  kind: sessionItemKindSchema,
  parentItemId: z.string().min(1).nullable(),
  revision: z.number().int().nonnegative(),
  /** Cursor of the last event folded into this item. */
  throughCursor: z.string().min(1),
  audience: z.enum(['members', 'editors', 'owner']),
  /** Hydrated only for a saved answer from a pinned, named Agent execution. */
  contribution: z
    .strictObject({
      runId: z.string().min(1),
      agentId: z.string().min(1),
      revisionId: z.string().min(1),
      name: z.string().min(1)
    })
    .optional(),
  /** Carried by the initiating human input, under that input's own read authority. */
  requestedExecution: z
    .strictObject({
      runId: z.string().min(1),
      actorId: z.string().min(1)
    })
    .optional(),
  /** Derived from authorized facts. Never accepted as a client command. */
  process: sessionProcessSchema.optional(),
  payload: z.unknown()
});
export type SessionItemView = z.infer<typeof sessionItemViewSchema>;

// ---- Cursors -------------------------------------------------------------------------

/**
 * Opaque, audience- and policy-bound cursor. Clients never interpret seq
 * gaps: ACL filtering makes raw seq non-contiguous by design (E02). The
 * `previousCursor` chain lets the server verify continuity; an invalid chain
 * yields `resync_required`, not silent gap-filling.
 */
export const sessionCursorSchema = z.string().min(1).max(512);
export type SessionCursor = z.infer<typeof sessionCursorSchema>;

export const sessionEventsPageSchema = z.strictObject({
  events: z.array(sessionEventSchema),
  cursor: sessionCursorSchema,
  previousCursor: sessionCursorSchema.optional(),
  /** True when the server cannot continue from the given cursor. */
  resyncRequired: z.boolean(),
  policyRevision: sessionPolicyRevisionSchema
});
export type SessionEventsPage = z.infer<typeof sessionEventsPageSchema>;

// ---- SSE envelope ----------------------------------------------------------------------

/**
 * Wire envelope for GET /api/v1/sessions/:id/events. Durable events, resync
 * notices and transient preview frames are explicitly separated so a dropped
 * preview is never confused with a lost fact.
 */
export const sessionStreamEnvelopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('events'), page: sessionEventsPageSchema }),
  z.strictObject({ kind: z.literal('preview_reset') }),
  z.strictObject({
    kind: z.literal('preview'),
    frame: sessionPreviewFrameSchema
  }),
  z.strictObject({
    kind: z.literal('resync_required'),
    reason: z.enum(['policy_changed', 'cursor_expired', 'retention_window', 'unknown_schema']),
    policyRevision: sessionPolicyRevisionSchema
  }),
  z.strictObject({ kind: z.literal('heartbeat'), at: z.iso.datetime() })
]);
export type SessionStreamEnvelope = z.infer<typeof sessionStreamEnvelopeSchema>;
