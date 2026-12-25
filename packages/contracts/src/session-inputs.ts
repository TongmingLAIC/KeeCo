import { z } from 'zod';
import { externalAgentSelectionSchema } from './external-agents.js';
import { projectIdSchema } from './projects.js';
import { sessionDocumentReferencesSchema } from './session-document.js';
import { sessionExecutionOptionsSchema, sessionModelBudgetSchema } from './execution-options.js';
import { sessionPluginSelectionSchema } from './session-plugins.js';
import { sessionConnectorSelectionSchema } from './session-connectors.js';
import { productSessionIdSchema, sessionRunRefSchema } from './session.js';

export const sessionRecoveryRequestSchema = z.strictObject({
  inputSeq: z.number().int().positive(),
  expectedRevision: z.number().int().nonnegative(),
  expectedControlRevision: z.number().int().nonnegative(),
  expectedPolicyRevision: z.number().int().nonnegative(),
  expectedEventHead: z.number().int().nonnegative()
});
export type SessionRecoveryRequest = z.infer<typeof sessionRecoveryRequestSchema>;

export interface SessionSenderDevice {
  id: string;
  label: string;
}

export const sessionDiscussionReferenceSchema = z.strictObject({
  kind: z.enum(['reply', 'correction', 'review']),
  inputId: z.uuidv7()
});
export type SessionDiscussionReference = z.infer<typeof sessionDiscussionReferenceSchema>;

/**
 * Unified input admission — the single acceptance path (contract §4).
 *
 * One gesture, one server transaction: the first send creates the Session,
 * the Input and the Run intent together, or nothing at all. The
 * submission token is the idempotency credential; the same token with the
 * same payload replays the original receipt, a different payload is a 409.
 */

// ---- Content blocks -------------------------------------------------------------

export const sessionContentBlockSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('text'),
    text: z.string().min(1)
  }),
  z.strictObject({
    type: z.literal('attachment'),
    /** Server-issued, currently readable attachment version id. */
    versionId: z.string().min(1).max(200),
    name: z.string().min(1).max(300).optional(),
    /** Local anchor inside the message (not a business identity). */
    anchor: z.string().max(120).optional()
  }),
  z.strictObject({
    type: z.literal('interaction_response'),
    interactionId: z.string().min(1).max(200),
    /** Response credential issued with the interaction. */
    responseToken: z.string().min(16).max(200)
  })
]);
export type SessionContentBlock = z.infer<typeof sessionContentBlockSchema>;

// ---- Submission -------------------------------------------------------------------

export const agentSessionDebugReferenceSchema = z.strictObject({
  agentId: z.string().uuid(),
  snapshotId: z.string().uuid(),
  behaviorDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/)
});
export type AgentSessionDebugReference = z.infer<typeof agentSessionDebugReferenceSchema>;

export const sessionInputKindSchema = z.enum(['advance', 'steer', 'queue', 'context']);
export type SessionInputKind = z.infer<typeof sessionInputKindSchema>;

/**
 * Target annotation on a steer input: a
 * human element mark bound to the interaction observation it was made in —
 * source observation id + surface revision, plus the frame transform
 * revision when a capture backs the picker. The interaction face proves
 * freshness at record time; here this is the sealed wire shape the Session
 * boundary re-validates.
 */
export const sessionTargetAnnotationSchema = z.strictObject({
  resourceId: z.string().min(1).max(128),
  targetRef: z.string().min(1).max(200),
  observationId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
  transformRevision: z.number().int().min(1).optional(),
  note: z.string().max(2000).optional()
});
export type SessionTargetAnnotation = z.infer<typeof sessionTargetAnnotationSchema>;

/** Immutable source reference plus the Session state the human reviewed. */
export const sessionPlanReferenceSchema = z.strictObject({
  sourceInputId: z.string().uuid(),
  runId: sessionRunRefSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  nextInputSeq: z.number().int().positive(),
  controlRevision: z.number().int().nonnegative(),
  policyRevision: z.number().int().nonnegative(),
  projectId: projectIdSchema.nullable()
});
export type SessionPlanReference = z.infer<typeof sessionPlanReferenceSchema>;
export interface SessionPlanReview {
  reference: SessionPlanReference;
  objective: string;
  markdown: string;
}

export const sessionSubmissionRequestSchema = z
  .strictObject({
    /** Server-issued idempotency credential (from POST /api/v1/session-drafts). */
    submissionToken: z.string().min(16).max(200),
    /** Absent on the first send: the same transaction creates the session. */
    sessionId: productSessionIdSchema.optional(),
    /** First-send project association; changing an existing association uses its owner API. */
    projectId: projectIdSchema.optional(),
    kind: sessionInputKindSchema,
    budget: sessionModelBudgetSchema.optional(),
    /** Required for steer: the run being steered (never silently retargeted). */
    targetRunId: sessionRunRefSchema.optional(),
    /** Explicit human recovery of one failed run; the host validates ownership and seals ancestry. */
    retryRunId: sessionRunRefSchema.optional(),
    /** Control revision check for steer/control-bearing submissions. */
    expectedControlRevision: z.number().int().nonnegative().optional(),
    discussionPolicyRevision: z.number().int().nonnegative().optional(),
    discussionReference: sessionDiscussionReferenceSchema.optional(),
    /** Omitted means "no explicit selection": ordinary host plugin defaults
     *  apply. An explicit empty list on a `queue` turn is its own plugin
     *  admission, so the host omits its session-plugin defaults,
     *  on-demand plugin context (`onDemandPluginContext`), and inherited
     *  session-plugin tools (while published-agent, debug, and workflow
     *  bindings retain their own sealed binding). */
    plugins: z.array(sessionPluginSelectionSchema).max(32).optional(),
    /** T6 connector selections: references to the submitter's own authorized
     *  external-service accounts. The server re-validates each authorization
     *  (owner/organization visibility, active, granted operations) and seals
     *  only the reference facts; credentials never ride the input or spec. */
    connectors: z.array(sessionConnectorSelectionSchema).max(16).default([]),
    /** Explicit fixed skill revisions from the tenant's skill catalog. The
     *  server re-verifies each revision (live, ready, digest-covered) and
     *  seals it into the run binding; ids alone grant nothing. */
    skills: z
      .array(
        z.strictObject({
          skillId: z.string().min(1).max(200),
          revisionId: z.string().min(1).max(200),
          /** Explicit store origin; the server resolves all binding facts. */
          storeInstallationId: z.uuidv7().optional(),
          storeInstallationRevisionId: z.uuidv7().optional()
        })
      )
      .max(8)
      .refine((skills) => new Set(skills.map((skill) => skill.skillId)).size === skills.length, {
        message: '每个技能只能选择一个版本。'
      })
      .optional(),
    modelId: z.string().min(1).max(200).optional(),
    externalAgent: externalAgentSelectionSchema.optional(),
    externalProjectGrantId: z.string().uuid().optional(),
    agentId: z.string().min(1).max(128).optional(),
    /** Explicit App Store instance; all revision and authorization facts resolve server-side. */
    agentInstallationId: z.uuidv7().optional(),
    agentInstallationRevisionId: z.uuidv7().optional(),
    agentDebug: agentSessionDebugReferenceSchema.optional(),
    /** G1 multi-agent selection: each entry becomes ONE delegation child of
     *  this input's mainline run; per-agent execution options ride that
     *  child's own binding. Mutually exclusive with agentId — a single
     *  selection stays the direct mainline binding. */
    agents: z
      .array(
        z.strictObject({
          agentId: z.string().min(1).max(128),
          installationId: z.uuidv7().optional(),
          installationRevisionId: z.uuidv7().optional(),
          executionOptions: sessionExecutionOptionsSchema.optional()
        })
      )
      .max(8)
      .refine((agents) => new Set(agents.map((entry) => entry.agentId)).size === agents.length, {
        message: '同一智能体不能被选择两次。'
      })
      .optional(),
    knowledgeBaseIds: z.array(z.string().min(1).max(200)).max(16).optional(),
    /** Explicit fixed versions from the current Session; names alone grant no access. */
    resourceReferences: z
      .array(
        z.strictObject({
          resourceId: z.string().min(1).max(200),
          versionRef: z.string().min(1).max(200)
        })
      )
      .max(16)
      .optional(),
    documentReferences: sessionDocumentReferencesSchema.optional(),
    runtimeMode: z
      .strictObject({ id: z.string().min(1).max(200), revision: z.string().min(1).max(200) })
      .optional(),
    text: z.string().optional(),
    content: z
      .union([
        z.array(sessionContentBlockSchema).min(1),
        // Steer content object: text plus optional target annotations. Text
        // may be empty only when annotations carry the input — the Session
        // boundary refuses a steer with neither (steer_content_invalid).
        // Length is deliberately uncapped: input length belongs to the model
        // provider (session-input-no-length-limit), presence does not.
        z
          .strictObject({
            text: z.string().optional(),
            annotations: z.array(sessionTargetAnnotationSchema).max(16).optional()
          })
          .refine(
            (content) => Boolean(content.text?.trim()) || (content.annotations?.length ?? 0) > 0,
            { message: '补充内容需要文本或目标标注。' }
          )
      ])
      .optional(),
    /** Real uploaded, currently readable attachment version ids. */
    executionOptions: sessionExecutionOptionsSchema.optional(),
    reviewedPlan: sessionPlanReferenceSchema.optional(),
    attachmentVersionIds: z.array(z.string().min(1).max(200)).max(64).default([])
  })
  .refine((body) => Boolean(body.text?.trim()) || body.content !== undefined, {
    message: '必须提供输入内容。'
  })
  .refine(
    (body) =>
      !body.budget ||
      ((body.kind === 'advance' || body.kind === 'queue') &&
        !body.targetRunId &&
        !body.retryRunId &&
        !body.externalAgent &&
        !body.agentDebug),
    { message: '只能为新发起的原生任务设置模型预算。' }
  )
  .refine((body) => body.kind !== 'steer' || Boolean(body.targetRunId), {
    message: 'steer 必须指定目标 Run。'
  })
  .refine((body) => body.kind === 'steer' || !body.targetRunId || Boolean(body.sessionId), {
    message: '指定目标 Run 时必须提供所属会话。'
  })
  .refine(
    (body) =>
      !body.retryRunId || (!!body.sessionId && body.kind === 'advance' && !body.targetRunId),
    {
      message: '恢复失败任务需要原会话和明确的失败 Run。'
    }
  )
  .refine(
    (body) =>
      !body.agentDebug ||
      (body.kind === 'advance' &&
        !body.agentId &&
        !body.agents?.length &&
        !body.modelId &&
        !body.projectId &&
        !body.connectors.length &&
        !body.skills?.length &&
        !body.runtimeMode &&
        !body.executionOptions &&
        !body.documentReferences?.length &&
        !body.resourceReferences?.length &&
        !body.knowledgeBaseIds?.length &&
        !body.attachmentVersionIds.length &&
        (!Array.isArray(body.content) || body.content.every((block) => block.type === 'text'))),
    { message: '调试快照只能独立用于调试会话。' }
  )
  .refine(
    (body) =>
      (!body.externalProjectGrantId ||
        body.externalAgent === 'codex' ||
        body.externalAgent === 'zcode' ||
        body.externalAgent === 'workbuddy' ||
        body.externalAgent === 'deepseek-harness' ||
        body.externalAgent === 'hermes-agent' ||
        body.externalAgent === 'openclaw' ||
        body.externalAgent === 'cursor') &&
      (!body.externalAgent ||
        (['advance', 'queue'].includes(body.kind) &&
          !body.agentId &&
          !body.agentDebug &&
          !body.agents?.length &&
          !body.plugins?.length &&
          !body.connectors.length &&
          !body.skills?.length &&
          !body.documentReferences?.length &&
          !body.resourceReferences?.length &&
          !body.knowledgeBaseIds?.length &&
          !body.attachmentVersionIds.length &&
          !body.runtimeMode &&
          (!Array.isArray(body.content) || body.content.every((block) => block.type === 'text')))),
    { message: '外部智能体请单独发送明确的文本任务，暂不支持其他资源选择。' }
  )
  .refine((body) => !body.agentInstallationId || !!body.agentId, {
    message: '安装实例必须同时指定智能体。'
  })
  .refine((body) => !body.agentInstallationRevisionId || !!body.agentInstallationId, {
    message: '安装修订必须同时指定安装实例。'
  })
  .refine((body) => !(body.agentId && body.agents?.length), {
    message: 'agentId 与 agents 不能同时提供。'
  })
  .refine((body) => body.kind !== 'steer' || !body.agents?.length, {
    message: '多智能体选择请随下一轮发送。'
  });
export type SessionSubmissionRequest = z.infer<typeof sessionSubmissionRequestSchema>;

export const sessionSubmissionDispositionSchema = z.enum([
  'scheduled',
  'queued',
  'steer_pending',
  'attached'
]);
export type SessionSubmissionDisposition = z.infer<typeof sessionSubmissionDispositionSchema>;

export const sessionSubmissionAcceptedSchema = z.strictObject({
  status: z.literal('accepted'),
  sessionId: productSessionIdSchema,
  inputId: z.string().min(1),
  inputSeq: z.number().int().positive(),
  disposition: sessionSubmissionDispositionSchema,
  /** Durable command receipt id — the "definitely accepted" proof. */
  commandReceiptId: z.string().min(1),
  /** Event-stream cursor the client should subscribe from. */
  eventCursor: z.string().min(1),
  runId: sessionRunRefSchema.optional(),
  /** Present when a leading `/goal` started a goal for this input. */
  goalId: z.string().min(1).optional()
});
export type SessionSubmissionAccepted = z.infer<typeof sessionSubmissionAcceptedSchema>;

/** GET /api/v1/session-submissions/:token — unknown-outcome recovery. */
export const sessionSubmissionStatusSchema = z.strictObject({
  status: z.enum(['accepted', 'pending', 'not_accepted', 'not_found']),
  sessionId: productSessionIdSchema.optional(),
  inputId: z.string().min(1).optional(),
  reason: z.string().max(500).optional()
});
export type SessionSubmissionStatus = z.infer<typeof sessionSubmissionStatusSchema>;

// ---- Input state chain --------------------------------------------------------

/**
 * Input processing evidence, one dimension at a time — acceptance, runtime
 * hand-off and adoption are different facts and never collapse into one
 * status:
 *
 * accepted → queued | attached → runtime_received → applied | processed
 *
 * plus terminal alternatives `rejected` (permission loss keeps the reason,
 * S13), `withdrawn` (queue removal before claim, S05) and `blocked`
 * (admission-time hold with the blocking cause).
 */
export const sessionInputStatusSchema = z.enum([
  'accepted',
  'queued',
  'attached',
  'runtime_received',
  'applied',
  'processed',
  'failed',
  'canceled',
  'rejected',
  'withdrawn',
  'blocked'
]);
export type SessionInputStatus = z.infer<typeof sessionInputStatusSchema>;

export const sessionInputViewSchema = z.strictObject({
  inputId: z.string().min(1),
  sessionId: productSessionIdSchema,
  inputSeq: z.string().regex(/^\d+$/),
  kind: sessionInputKindSchema,
  actor: z.strictObject({ type: z.enum(['human', 'agent', 'service']), id: z.string().min(1) }),
  status: sessionInputStatusSchema,
  targetRunId: sessionRunRefSchema.nullable(),
  /** Adoption evidence: which step/request claimed this input. */
  adoptedBy: z
    .strictObject({
      runId: sessionRunRefSchema,
      /** Step/request reference issued by the runtime authority. */
      requestRef: z.string().min(1)
    })
    .optional(),
  blockedReason: z.string().max(500).optional(),
  createdAt: z.iso.datetime()
});
export type SessionInputView = z.infer<typeof sessionInputViewSchema>;

// ---- Draft tokens --------------------------------------------------------------------

export const sessionDraftResponseSchema = z.strictObject({
  draftId: z.string().min(1),
  submissionToken: z.string().min(16),
  expiresAt: z.iso.datetime()
});
export type SessionDraftResponse = z.infer<typeof sessionDraftResponseSchema>;
