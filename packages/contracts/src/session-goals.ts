import { timedAgendaChangeSchema } from './personal-agenda.js';
import { z } from 'zod';
import { sessionSubmissionRequestSchema } from './session-inputs.js';
import { modelSpendSchema } from './execution-options.js';

/** User selections, not an authorization snapshot. Every wake re-runs admission. */
export const sessionGoalExecutionSchema = z.strictObject({
  modelId: sessionSubmissionRequestSchema.shape.modelId,
  agentId: sessionSubmissionRequestSchema.shape.agentId,
  agentInstallationId: sessionSubmissionRequestSchema.shape.agentInstallationId,
  agentInstallationRevisionId: sessionSubmissionRequestSchema.shape.agentInstallationRevisionId,
  plugins: sessionSubmissionRequestSchema.shape.plugins,
  connectors: sessionSubmissionRequestSchema.shape.connectors,
  skills: sessionSubmissionRequestSchema.shape.skills,
  knowledgeBaseIds: sessionSubmissionRequestSchema.shape.knowledgeBaseIds,
  resourceReferences: sessionSubmissionRequestSchema.shape.resourceReferences,
  attachmentVersionIds: sessionSubmissionRequestSchema.shape.attachmentVersionIds,
  runtimeMode: sessionSubmissionRequestSchema.shape.runtimeMode,
  executionOptions: sessionSubmissionRequestSchema.shape.executionOptions
});
export const storedSessionGoalExecutionSchema = z.preprocess((value) => {
  if (
    value &&
    typeof value === 'object' &&
    'applications' in value &&
    Array.isArray(value.applications) &&
    !value.applications.length
  ) {
    const { applications: _retired, ...execution } = value;
    return execution;
  }
  return value;
}, sessionGoalExecutionSchema);
export type SessionGoalExecution = z.infer<typeof sessionGoalExecutionSchema>;

export const sessionGoalSourceSchema = z.strictObject({
  inputId: z.string().min(1).max(200),
  inputSeq: z.number().int().positive()
});
export type SessionGoalSource = z.infer<typeof sessionGoalSourceSchema>;

const calendarBinding = z.strictObject({
  todoId: z.uuidv7().lowercase(),
  eventId: z.uuidv7().lowercase()
});
export const sessionGoalCalendarWatchSchema = z
  .tuple([calendarBinding, calendarBinding])
  .refine(
    ([a, b]) => a.todoId !== b.todoId && a.eventId !== b.eventId,
    '请选择两项不同的待办和日程'
  );
export type SessionGoalCalendarWatch = z.infer<typeof sessionGoalCalendarWatchSchema>;

export const sessionGoalCalendarChoiceSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  eventId: calendarBinding.shape.eventId,
  time: timedAgendaChangeSchema
});
export type SessionGoalCalendarChoice = z.infer<typeof sessionGoalCalendarChoiceSchema>;

export const sessionGoalAttentionSchema = z.strictObject({
  kind: z.enum(['admission_refused', 'execution_failed', 'blocked']),
  reason: z.enum([
    'model_unavailable',
    'project_unavailable',
    'resources_unavailable',
    'capability_unavailable',
    'authorization_required',
    'execution_unavailable',
    'calendar_conflict',
    'calendar_watch_unavailable',
    'calendar_watch_authority_changed',
    'calendar_change_unconfirmed',
    'awaiting_answer',
    'no_progress',
    'needs_user',
    'plan_review'
  ]),
  occurredAt: z.iso.datetime()
});
export type SessionGoalAttention = z.infer<typeof sessionGoalAttentionSchema>;

export const SESSION_GOAL_CRITERION_CALL_LIMIT = 20;

const attachmentVersion = z.strictObject({
  attachmentId: z.string().min(1).max(200),
  contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/)
});

/** Only the human creating the goal can specify a subset of the selected inputs. */
export const sessionGoalAcceptanceSchema = z.strictObject({
  semanticReview: z
    .boolean()
    .optional()
    .describe(
      'Require an independent check by the session model, with at most one revision per run.'
    ),
  purpose: z.enum(['verification', 'observation']).optional(),
  attachments: z
    .array(
      attachmentVersion.partial({ contentDigest: true }).extend({
        pages: z.union([z.literal('all'), z.array(z.int().positive()).min(1).max(4000)]).optional()
      })
    )
    .max(64)
    .optional()
    .describe(
      'Omit to keep the requested scope. An explicit empty list marks all files as reference only.'
    )
});
export type SessionGoalAcceptance = z.infer<typeof sessionGoalAcceptanceSchema>;

/** A model's assertion of whole-objective completion, with ledger references. */
export const sessionGoalCompletionReportSchema = z.strictObject({
  objective: z.string().trim().min(1).max(20_000),
  summary: z.string().trim().min(1).max(8000),
  criteria: z
    .array(
      z.strictObject({
        requirement: z.string().trim().min(1).max(2000),
        purpose: z.enum(['verification', 'observation']).optional(),
        wholeAttachment: attachmentVersion
          .describe(
            `For a whole attachment cite covering session.attachment.read receipts. Split long reads into groups of up to ${SESSION_GOAL_CRITERION_CALL_LIMIT} calls with the same wholeAttachment ID, digest and purpose. Cover every page or consecutive text range. For selected pages only, omit wholeAttachment and cite the requested pages.`
          )
          .optional(),
        callIds: z.array(z.string().min(1).max(200)).min(1).max(SESSION_GOAL_CRITERION_CALL_LIMIT)
      })
    )
    .min(1)
    .max(50)
});
export type SessionGoalCompletionReport = z.infer<typeof sessionGoalCompletionReportSchema>;
export interface SessionGoalCompletionEvidence {
  callId: string;
  tool: string;
  resultDigest: string;
  /** Observation alone does not establish success; omitted preserves existing verification receipts. */
  purpose?: 'observation';
}
export type SessionGoalCompletion =
  | {
      kind: 'agent_reported';
      runId: string;
      inputId: string;
      finishCallId: string;
      reportedAt: string;
      objectiveDigest: string;
      report: SessionGoalCompletionReport;
      evidence: SessionGoalCompletionEvidence[];
      reviewDecisionId?: string;
    }
  | { kind: 'user_confirmed'; confirmedBy: string; reportedAt: string };

export const sessionGoalCreateRequestSchema = z.strictObject({
  creationToken: z.string().min(16).max(200),
  draftId: z.string().uuid().optional(),
  objective: z.string().trim().min(1).max(20_000),
  execution: sessionGoalExecutionSchema.optional(),
  acceptance: sessionGoalAcceptanceSchema.optional(),
  calendarWatch: sessionGoalCalendarWatchSchema.optional(),
  sourceInput: sessionGoalSourceSchema.optional(),
  nextWake: z.iso.datetime().optional(),
  // Without a quota the goal is natural: it starts now and ends when the objective is achieved.
  quota: z
    .strictObject({
      maxWakes: z.number().int().min(1).max(1000),
      maxTokens: z.number().int().min(1).max(1_000_000_000).optional(),
      modelSpend: modelSpendSchema.optional(),
      maxElapsedMs: z.number().int().min(60_000).max(2_592_000_000).optional()
    })
    .optional(),
  continuationPolicy: z
    .strictObject({
      intervalMs: z.number().int().min(1000).max(86_400_000),
      maxWakes: z.number().int().min(1).max(1000).optional()
    })
    .optional()
});
export const sessionGoalControlRequestSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  status: z.enum(['active', 'paused', 'complete', 'stopped'])
});
