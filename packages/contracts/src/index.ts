import { z } from 'zod';
export * from './context-statistics.js';
export type * from './monitor-performance.js';
export * from './harness-observation.js';
export * from './review-protocol.js';
export type {
  AutomationSignalReader,
  ContentTrust,
  OwnerAutomationSignal,
  OwnerSignalSource,
  ScheduledTaskHandoff
} from './automation-signals.js';
export {
  automationSignalSourceLabel,
  automationSignalSourceLabels,
  lowestTrust,
  recordTrust
} from './automation-signals.js';
export { automationRunReasonLabel, automationRunReasonLabels } from './automation-run-reasons.js';
export * from './mcp-profile.js';
export * from './plugin-resources.js';
export * from './retired-application.js';
export * from './plugin-display.js';
export * from './plugin-references.js';
export * from './resource-icon.js';
export * from './plugin-delivery.js';
export * from './plugin-definition.js';
export * from './capability-origin.js';
export * from './recorded-capability.js';
export type {
  NativeToolDispatchReference,
  PlanReadDispatchReference,
  NativeToolPreparationReference
} from './native-tool-dispatch.js';
export {
  nativeToolReceiptLocator,
  goalCompletionErrorCodes,
  memoryErrorCodes
} from './native-tool-dispatch.js';
export * from './model-origin.js';
export * from './model-preference.js';
export * from './provider-model-capabilities.js';
export * from './product-rum.js';
export * from './session-commands.js';
export * from './research.js';
export * from './authoring-execution.js';
export * from './execution-options.js';
import {
  toolApprovalModeSchema,
  modelSpendSchema,
  modelParameterSelectionsSchema,
  thinkingEffortSchema,
  speedPreferenceSchema
} from './execution-options.js';
export * from './collaboration-work.js';

export const eventSchema = z.object({
  id: z.string(),
  sequence: z.string().regex(/^\d+$/),
  time: z.iso.datetime(),
  level: z.enum(['info', 'warn', 'error']),
  layer: z.enum(['L0', 'L1', 'L2', 'L3', 'L4', 'L5']),
  component: z.string(),
  name: z.string(),
  message: z.string(),
  requestId: z.string().optional()
});
export type RuntimeEvent = z.infer<typeof eventSchema>;

export const monitorSnapshotSchema = z.object({
  instanceId: z.uuid(),
  cursor: z.string(),
  retention: z.literal('memory'),
  capacity: z.number().int().positive(),
  evicted: z.number().int().nonnegative(),
  listenerErrors: z.number().int().nonnegative(),
  events: z.array(eventSchema)
});
export type DecisionSupervisor = (scope: {
  point: string;
  provider: string;
  model?: string;
  optional: boolean;
}) => {
  blocked: boolean;
  finish(
    status: 'answered' | 'resolved' | 'pending' | 'expired' | 'failed' | 'cancelled' | 'abstained',
    reason?: string
  ): void;
};

export type MonitorSnapshot = z.infer<typeof monitorSnapshotSchema>;

export const systemStatusSchema = z.object({
  name: z.literal('KeeCo'),
  version: z.string(),
  profile: z.literal('foundation'),
  ui: z.enum(['bundled', 'not-imported', 'dev-proxy']),
  ready: z.boolean(),
  startedAt: z.iso.datetime(),
  uptimeSeconds: z.number().nonnegative(),
  nodeVersion: z.string(),
  cordisVersion: z.string(),
  compositionRevisionId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  instanceId: z.uuid(),
  memory: z.object({ rssBytes: z.number(), heapUsedBytes: z.number() }),
  database: z.enum(['disabled', 'ready', 'unavailable', 'migration-required']),
  components: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      state: z.enum(['active', 'disabled', 'planned', 'unavailable']),
      description: z.string()
    })
  )
});
export type SystemStatus = z.infer<typeof systemStatusSchema>;

export const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), requestId: z.string() })
});

// ---- Agent runtime wire contracts (browser-safe; no Node/Cordis/DB references) ----

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const entityIdWithLegacy = (legacy: RegExp) =>
  z.string().refine((value) => uuidV7Pattern.test(value) || legacy.test(value));

/** Stable resource identity: opaque strings, no OS/path meaning. */
export const resourceIdsSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  runId: entityIdWithLegacy(/^run_[A-Za-z0-9]{8,64}$/),
  taskId: entityIdWithLegacy(/^task_[A-Za-z0-9]{8,64}$/),
  callId: entityIdWithLegacy(/^call_[A-Za-z0-9]{8,64}$/),
  attemptId: entityIdWithLegacy(/^att_[A-Za-z0-9]{8,64}$/)
});

export const runStatusSchema = z.enum([
  'pending',
  'running',
  'canceling',
  'succeeded',
  'failed',
  'canceled'
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const runFailureCodeSchema = z.enum([
  'task_blocked',
  'budget_exhausted',
  'unknown_side_effect',
  'model_unavailable',
  'provider_truncated',
  'internal_error',
  'bridge_receipt_failed',
  'bridge_settled_failed',
  // E01 H1: the run's accepted multi-turn history could not be loaded or
  // revalidated — never degraded into empty-history execution.
  'history_unavailable',
  // H-1: the executor declared 'restart-only' recovery and its advancing
  // lease was provably lost — the persisted checkpoint is never resumed;
  // explicit re-submission from standard Session history continues the work.
  'recovery_unavailable'
]);
export type RunFailureCode = z.infer<typeof runFailureCodeSchema>;

/** Null means no configured limit; persisted numeric budgets remain explicit limits. */
export const runBudgetSchema = z.strictObject({
  maxCalls: z.number().int().min(1).max(1000).nullable(),
  maxAttemptsPerCall: z.number().int().min(1).max(10).nullable(),
  runDeadlineMs: z.number().int().min(1000).max(86_400_000).nullable(),
  /** Lifetime inference limits shared with the root's children and explicit continuations. */
  maxModelCalls: z.number().int().positive().optional(),
  maxModelTokens: z.number().int().positive().optional(),
  modelSpend: modelSpendSchema.optional()
});
export type RunBudget = z.infer<typeof runBudgetSchema>;

export const toolApprovalDecisionSchema = z.strictObject({
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approved', 'rejected'])
});

export const runApprovalModeChangeSchema = z.strictObject({
  mode: toolApprovalModeSchema,
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
});

export const collaborationDefaultsSchema = z.strictObject({
  modelPreference: z.string().trim().max(256),
  permissionMode: toolApprovalModeSchema,
  thinkingEffort: thinkingEffortSchema,
  speedPreference: speedPreferenceSchema,
  pluginIds: z.array(z.string().trim().min(1).max(256)).max(64).default([])
});
export type CollaborationDefaults = z.infer<typeof collaborationDefaultsSchema>;

export const runSubmitSchema = z.strictObject({
  idempotencyKey: z.string().min(8).max(200),
  prompt: z.string().min(1),
  modelPreference: z.string().trim().min(1).max(256).optional(),
  modelParameters: modelParameterSelectionsSchema.optional(),
  modelParameterProfileRevision: z.string().trim().min(1).max(128).optional(),
  thinkingEffort: thinkingEffortSchema.optional(),
  speedPreference: speedPreferenceSchema.optional(),
  budget: runBudgetSchema.partial().optional(),
  tools: z.array(z.string().min(1).max(120)).max(32).optional(),
  approvalMode: toolApprovalModeSchema.optional()
});
export type RunSubmit = z.infer<typeof runSubmitSchema>;

export const runPublicSchema = z.strictObject({
  runId: resourceIdsSchema.shape.runId,
  tenantId: resourceIdsSchema.shape.tenantId,
  workspaceId: resourceIdsSchema.shape.workspaceId,
  status: runStatusSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  // Persisted executor receipts may carry a historical or driver-specific failure code.
  failure: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  output: z.string().nullable(),
  budget: runBudgetSchema,
  usage: z.strictObject({
    callsCreated: z.number().int().nonnegative(),
    attemptsCreated: z.number().int().nonnegative()
  }),
  leaseGeneration: z.number().int().positive(),
  barrier: z.strictObject({ active: z.boolean(), reason: z.string().nullable() }).nullable()
});
export type RunPublic = z.infer<typeof runPublicSchema>;

export const runEventSchema = z.strictObject({
  eventId: z.string().regex(/^\d+$/),
  runId: resourceIdsSchema.shape.runId,
  type: z.string().min(1).max(120),
  occurredAt: z.iso.datetime(),
  payload: z.record(z.string(), z.unknown())
});
export type RunEvent = z.infer<typeof runEventSchema>;

export const runEventsPageSchema = z.strictObject({
  events: z.array(runEventSchema),
  cursor: z.string().regex(/^\d+$/),
  gap: z.boolean(),
  snapshotRequired: z.boolean()
});
export type RunEventsPage = z.infer<typeof runEventsPageSchema>;

// ---- Execution plane: targets, capabilities, commands, receipts ----

export const sideEffectSchema = z.enum(['none', 'idempotent', 'external-unknown']);
export type SideEffect = z.infer<typeof sideEffectSchema>;

export const capabilitySchema = z.strictObject({
  id: z.string().min(1).max(120),
  version: z.string().min(1).max(40),
  sideEffect: sideEffectSchema,
  inputSchema: z.record(z.string(), z.unknown())
});
export type Capability = z.infer<typeof capabilitySchema>;

export const executionTargetSchema = z.strictObject({
  id: z.string().min(1).max(120),
  kind: z.enum(['local-trusted', 'sandbox', 'remote-device']),
  trusted: z.boolean(),
  capabilities: z.array(capabilitySchema)
});
export type ExecutionTarget = z.infer<typeof executionTargetSchema>;

export const authorizationBindingSchema = z.strictObject({
  tenantId: resourceIdsSchema.shape.tenantId,
  workspaceId: resourceIdsSchema.shape.workspaceId,
  subject: z.string().min(1).max(200),
  grants: z.array(z.string().min(1).max(200))
});
export type AuthorizationBinding = z.infer<typeof authorizationBindingSchema>;

export const executionCommandSchema = z.strictObject({
  callId: resourceIdsSchema.shape.callId,
  attemptId: resourceIdsSchema.shape.attemptId,
  leaseGeneration: z.number().int().positive(),
  capabilityId: z.string().min(1).max(120),
  capabilityVersion: z.string().min(1).max(40),
  input: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(1).max(200),
  deadlineMs: z.number().int().positive(),
  authorization: authorizationBindingSchema,
  target: z.strictObject({ id: z.string(), kind: executionTargetSchema.shape.kind })
});
export type ExecutionCommand = z.infer<typeof executionCommandSchema>;

export const executionReceiptSchema = z.strictObject({
  attemptId: resourceIdsSchema.shape.attemptId,
  leaseGeneration: z.number().int().positive(),
  /**
   * `external-unknown` (E01 R): the executor could not observe a terminal
   * outcome — connection lost, timeout, or evidence never arrived after the
   * send. It settles the attempt and the call as UNKNOWN and never fabricates
   * `failed` (a fabricated failure would drive a blind retry and a possible
   * double send). Receipts for the same attempt are never re-delivered as new
   * work; a later REAL terminal outcome arrives as a late receipt and is
   * archived as fact without advancing state.
   */
  outcome: z.enum(['succeeded', 'failed', 'timed-out', 'canceled', 'external-unknown']),
  output: z.record(z.string(), z.unknown()).optional(),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional(),
  /** Executor's own statement about effects it actually performed. */
  effectReport: z
    .strictObject({
      sideEffect: sideEffectSchema,
      completed: z.boolean(),
      detail: z.string().max(500).optional()
    })
    .optional()
});
export type ExecutionReceipt = z.infer<typeof executionReceiptSchema>;

// ---- Collaboration wire contracts (coordination above the run ledger) ----

export const collaborationIdsSchema = z.strictObject({
  collaborationId: entityIdWithLegacy(/^colb_[A-Za-z0-9_]{8,64}$/),
  participantId: entityIdWithLegacy(/^prt_[A-Za-z0-9_]{8,64}$/),
  messageId: entityIdWithLegacy(/^msg_[A-Za-z0-9_]{8,64}$/),
  outerRunId: entityIdWithLegacy(/^crun_[A-Za-z0-9_]{8,64}$/)
});

export const collaborationKindSchema = z.enum(['personal', 'group', 'task']);
export const collaborationPurposeSchema = z.enum(['general', 'conversion', 'automation']);
export const principalTypeSchema = z.enum(['human', 'agent', 'service']);
export const participantRoleSchema = z.enum([
  'owner',
  'coordinator',
  'contributor',
  'reviewer',
  'observer'
]);
export const participantScopeSchema = z.enum(['collaboration', 'plan', 'task']);
export const participantStatusSchema = z.enum(['active', 'invited', 'removed']);
export const messageTypeSchema = z.enum([
  'text',
  'proposal',
  'decision',
  'question',
  'task_update',
  'artifact',
  'system_notice'
]);

export const outerStatusSchema = z.enum([
  'received',
  'planning',
  'queued',
  'running',
  'waiting_input',
  'paused',
  'interrupted',
  'cancelling',
  'succeeded',
  'partial',
  'failed',
  'cancelled'
]);
export type OuterStatus = z.infer<typeof outerStatusSchema>;

export const outerFailureCodeSchema = z.enum([
  'model_unavailable',
  'budget_exhausted',
  'unknown_side_effect',
  'internal_error',
  'auth_invalid',
  'config_invalid',
  'quota_exceeded',
  'payload_invalid'
]);

export const outerCommandSchema = z.enum([
  'cancel',
  'interrupt',
  'resume',
  'retry',
  'pause',
  'continue'
]);
export type OuterCommand = z.infer<typeof outerCommandSchema>;

export const collaborationCreateSchema = z.strictObject({
  kind: collaborationKindSchema,
  purpose: collaborationPurposeSchema,
  title: z.string().min(1).max(200),
  ownerId: z.string().min(1).max(128)
});
export type CollaborationCreate = z.infer<typeof collaborationCreateSchema>;

export const collaborationPublicSchema = z.strictObject({
  collaborationId: collaborationIdsSchema.shape.collaborationId,
  tenantId: resourceIdsSchema.shape.tenantId,
  workspaceId: resourceIdsSchema.shape.workspaceId,
  kind: collaborationKindSchema,
  purpose: collaborationPurposeSchema,
  title: z.string(),
  /** US08 one-way session binding; null while unbound. */
  sessionId: z.string().min(1).max(128).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
});
export type CollaborationPublic = z.infer<typeof collaborationPublicSchema>;

export const participantAddSchema = z.strictObject({
  principalType: principalTypeSchema,
  principalId: z.string().min(1).max(128),
  role: participantRoleSchema,
  scope: participantScopeSchema,
  actorType: principalTypeSchema,
  actorId: z.string().min(1).max(128),
  reason: z.string().min(1).max(2000).optional()
});
export type ParticipantAdd = z.infer<typeof participantAddSchema>;

export const participantPublicSchema = z.strictObject({
  participantId: collaborationIdsSchema.shape.participantId,
  collaborationId: collaborationIdsSchema.shape.collaborationId,
  principalType: principalTypeSchema,
  principalId: z.string(),
  role: participantRoleSchema,
  scope: participantScopeSchema,
  status: participantStatusSchema,
  addedBy: z.string(),
  reason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
});
export type ParticipantPublic = z.infer<typeof participantPublicSchema>;

export const messagePostSchema = z.strictObject({
  threadId: z
    .string()
    .regex(/^[A-Za-z0-9:_-]{1,120}$/)
    .optional(),
  type: messageTypeSchema,
  authorType: principalTypeSchema,
  authorId: z.string().min(1).max(128),
  replyTo: collaborationIdsSchema.shape.messageId.nullable().optional(),
  content: z.string().min(1)
});
export type MessagePost = z.infer<typeof messagePostSchema>;

export const messagePublicSchema = z.strictObject({
  messageId: collaborationIdsSchema.shape.messageId,
  collaborationId: collaborationIdsSchema.shape.collaborationId,
  threadId: z.string(),
  seq: z.number().int().positive(),
  type: messageTypeSchema,
  authorType: principalTypeSchema,
  authorId: z.string(),
  replyTo: collaborationIdsSchema.shape.messageId.nullable(),
  content: z.string(),
  withdrawnAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime()
});
export type MessagePublic = z.infer<typeof messagePublicSchema>;

export const outerRunSubmitSchema = z.strictObject({
  requestKey: z.string().min(8).max(200),
  prompt: z.string().min(1),
  modelPreference: z.string().trim().min(1).max(256).optional(),
  modelParameters: modelParameterSelectionsSchema.optional(),
  modelParameterProfileRevision: z.string().trim().min(1).max(128).optional(),
  thinkingEffort: thinkingEffortSchema.optional(),
  speedPreference: speedPreferenceSchema.optional(),
  approvalMode: toolApprovalModeSchema.optional(),
  contextPolicy: z.enum(['smart', 'isolated', 'explicit']).optional(),
  /** Selected published Agents (1–8 unique ids); omitted = free execution. */
  agents: z
    .array(z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/))
    .min(1)
    .max(8)
    .refine((agents) => new Set(agents).size === agents.length, {
      message: 'agent ids must be unique'
    })
    .optional()
});
export type OuterRunSubmit = z.infer<typeof outerRunSubmitSchema>;

export const outerBranchStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled'
]);
export type OuterBranchStatus = z.infer<typeof outerBranchStatusSchema>;

export const outerBranchPublicSchema = z.strictObject({
  agentId: z.string(),
  innerRunId: resourceIdsSchema.shape.runId.nullable(),
  status: outerBranchStatusSchema
});
export type OuterBranchPublic = z.infer<typeof outerBranchPublicSchema>;

export const outerRunPublicSchema = z.strictObject({
  runId: collaborationIdsSchema.shape.outerRunId,
  collaborationId: collaborationIdsSchema.shape.collaborationId,
  status: outerStatusSchema,
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  prompt: z.string(),
  innerRunId: resourceIdsSchema.shape.runId.nullable(),
  continuationRunId: resourceIdsSchema.shape.runId.nullable(),
  /** Present only for multi-agent parallel submissions. */
  branches: z.array(outerBranchPublicSchema).nullable(),
  failure: z.strictObject({ code: outerFailureCodeSchema, message: z.string() }).nullable(),
  waiting: z.strictObject({ question: z.string(), askedAt: z.iso.datetime() }).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
});
export type OuterRunPublic = z.infer<typeof outerRunPublicSchema>;

export const collaborationEventSchema = z.strictObject({
  collaborationId: collaborationIdsSchema.shape.collaborationId,
  seq: z.number().int().positive(),
  type: z.string().min(1).max(120),
  occurredAt: z.iso.datetime(),
  payload: z.record(z.string(), z.unknown())
});
export type CollaborationEvent = z.infer<typeof collaborationEventSchema>;

export const collaborationEventsPageSchema = z.strictObject({
  events: z.array(collaborationEventSchema),
  cursor: z.number().int().nonnegative(),
  head: z.number().int().nonnegative()
});
export type CollaborationEventsPage = z.infer<typeof collaborationEventsPageSchema>;

export const askInputSchema = z.strictObject({ question: z.string().min(1).max(2000) });
export type AskInput = z.infer<typeof askInputSchema>;

export const submitInputSchema = z.strictObject({
  authorId: z.string().min(1).max(128),
  answer: z.string().min(1).max(65_536)
});
export type SubmitInput = z.infer<typeof submitInputSchema>;

export * from './identity.js';
export * from './collaboration-protocol.js';
export * from './session.js';
export * from './session-inputs.js';
export * from './session-goals.js';
export * from './session-plugins.js';
export * from './session-catalog.js';
export * from './capability-lexicon.js';
export * from './capability-index.js';
export * from './knowledge-subscription.js';
export * from './session-connectors.js';
export * from './session-events.js';
export * from './session-resources.js';
export * from './skill-hub.js';

export * from './session-activity.js';
export * from './session-a2ui.js';

export * from './session-document.js';
export * from './session-feedback.js';
export * from './scoped-memory.js';
export * from './model-routing.js';
export * from './language-protocol.js';
export * from './projects.js';
export * from './project-git.js';
export * from './session-creations.js';
export * from './evaluation.js';
export * from './session-optimizations.js';
export * from './highlights.js';

export * from './authoring-requirements.js';

export * from './plugin-documentation.js';

export * from './intent-router.js';

export * from './local-runtime.js';

export * from './sync-transport.js';

export * from './connection-transport.js';

export * from './exit-plan-transport.js';
export * from './connection-view.js';
export * from './delegation-transport.js';
export * from './delegation-view.js';

export * from './enterprise-access.js';
export * from './enterprise-resource-requests.js';

// 身份、设备与连接器的插件设计（2026-10-30）：统一主体、授权端口、
// 连接器注册表与平台事实的数据契约。
export * from './principal.js';
export * from './authorization.js';
export * from './connector-registry.js';
export * from './host-facts.js';

export * from './meeting.js';
export * from './meeting-agenda.js';
export * from './meeting-links.js';
export * from './external-agents.js';
export * from './repository-connections.js';

export * from './project-workspace-recovery.js';
export * from './project-executions.js';
export * from './project-environments.js';
export * from './host-network.js';
export * from './device-discovery.js';
export * from './peer-connections.js';
export * from './peer-session-fragments.js';
export * from './peer-session-resource.js';
export * from './starmap-agent-groups.js';
export * from './peer-session-attachments.js';

export * from './system-calendar.js';
export * from './system-notification.js';
export * from './system-records.js';

export * from './asset-localization.js';

export type { ConversationSpec } from './graph-definition.js';
export * from './user-terminal.js';
export * from './peer-files.js';
export * from './memory-call-record.js';
export * from './personal-todos.js';
export * from './operation-result.js';
export * from './owner-items.js';

export * from './running-agents.js';

export * from './session-import.js';

export type * from './desktop-local-files.js';
export { desktopOriginalFileSchema, isPrivateArtifactPathSegment } from './desktop-local-files.js';
export * from './connection-code.js';
export * from './gateway-key-transfer.js';
export * from './agent-card-link.js';
export * from './linkee-community.js';
export * from './peer-connection-reference.js';
export * from './node-pairing-qr.js';

export * from './session-attention.js';
export * from './session-process.js';

export * from './connection-interaction.js';

export * from './application-invocation.js';

export * from './agent-authoring-path.js';
export * from './agent-authoring-assist.js';
export * from './personal-todo-time.js';

export * from './personal-contacts.js';
export * from './personal-agenda.js';
export * from './todo-sharing.js';

export * from './device-model-conversation.js';
export * from './account-resources.js';
export * from './feishu-permissions.js';
export * from './feishu-work.js';
export * from './mcp-registry.js';
export * from './installed-skill-catalog.js';
export * from './session-plan.js';
export * from './keeco-creation.js';
export * from './native-browser.js';
export * from './browser-network-policy.js';
export { actionText as capabilityActionText } from './capability-query.js';
