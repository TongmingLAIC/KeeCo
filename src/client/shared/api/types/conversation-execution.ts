import type { PlatformJsonValue } from './common';
import type {
  AgentAttachmentView,
  CollaborationApprovalHistoryView,
  CollaborationInputHistoryView,
  CollaborationRunApprovalRequestView,
  CollaborationRunInputRequestView,
  CollaborationRunInputResultView
} from './execution-interactions';
import type { PluginLifecycleActivityView } from './execution-plugins';
import type { MatterRunContextRequest } from './matters';
import type { ModelParameterValue, PluginCombinationView } from './models';
import type {
  AgentWorkflowExecutionObservationView,
  WorkflowExecutionStatusView
} from './workflow-execution';

export type AgentExecutionStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'dead_letter';

export type CollaborationRunStatus =
  | 'received'
  | 'planning'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'pausing'
  | 'paused'
  | 'interrupting'
  | 'interrupted'
  | 'cancelling'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type CollaborationRunLifecycle = 'active' | 'waiting' | 'terminal';

export type CollaborationRunAction = 'pause' | 'continue' | 'cancel' | 'retry' | 'resume';

export interface CollaborationRunPresentationView {
  lifecycle: CollaborationRunLifecycle;
  stage: number;
  label: string;
  detail: string;
  activity: string;
  tone: string;
  allowedActions: CollaborationRunAction[];
}

export interface CollaborationRunFailureView {
  code: string;
  stage: string;
  message: string;
  retryable: boolean;
  attempt?: number;
  maxAttempts?: number;
  occurredAt: string;
}

export interface CollaborationRunRetryView {
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
}

export type CollaborationRunStrategy =
  'direct' | 'supervisor' | 'pipeline' | 'parallel' | 'debate' | 'adaptive';

export interface CollaborationRunStepView {
  id: string;
  role: 'delegate' | 'review' | 'synthesize';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  agentName: string;
  attempt: number;
  dependsOn: string[];
  /** Safe durable failure; absent on older snapshots. Never contains provider errors. */
  failure?: Pick<CollaborationRunFailureView, 'code' | 'message'>;
  /** Agent output exactly as returned for this step. */
  output?: PlatformJsonValue;
  /** Message-surface provider reasoning and assistant answer chunks in cursor order. */
  outputDeltas?: CollaborationRunOutputDeltaView[];
  /** Convergence quality once the step's Agent succeeded; degraded marks a forced-synthesis answer. */
  completeness?: 'full' | 'degraded';
  /** The step Agent's folded billed usage (per-agent level). */
  usage?: CollaborationRunStepUsageView;
  /** Present only for platform-developed Agents with observable internal execution. */
  agentLoop?: CollaborationRunInnerLoopView;
}

export interface CollaborationRunOutputDeltaView {
  sequence: number;
  /** message is native host prose; legacy planning answer deltas are private control data. */
  kind: 'reasoning' | 'answer' | 'message';
  turn: number;
  text: string;
  createdAt: string;
}

/** Per-agent (L1) usage: one step's folded billed share. */
export interface CollaborationRunStepUsageView {
  tokens: number;
  costMicros: number;
}

/** Per-Run usage: the folded execution ledger. */
export interface CollaborationRunUsageView {
  tokens: number;
  /** Added by the detailed usage ledger; absent only on legacy cached snapshots. */
  promptTokens?: number;
  completionTokens?: number;
  cacheHitTokens?: number;
  costMicros: number;
  maxTokens: number;
  maxCostMicros: number;
  handoffs: number;
  replans: number;
}

/** Per-call (L0) usage: one model call's billed split. */
export interface CollaborationRunCallUsageView {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens?: number;
  costMicros: number;
}

export interface CollaborationRunProcessAttributionView {
  name: string;
  vendor: string;
  version: string;
  homepage?: string;
}

export interface CollaborationRunProcessCopyKeyView {
  contractId: string;
  contractVersion: string;
  method: string;
  status: string;
}

export interface CollaborationRunProcessFailureView {
  code: string;
  retryable: boolean;
  /** Diagnostic data only; clients must not promote it to conversation copy. */
  detail?: string;
}

/** Lossless Harness process data. Copy is admitted declaration data, not a message body. */
export interface CollaborationRunProcessView {
  attribution: CollaborationRunProcessAttributionView;
  method: string;
  status: string;
  copyKey: CollaborationRunProcessCopyKeyView;
  copy?: Record<string, string>;
  failure?: CollaborationRunProcessFailureView;
  /** Numeric work reported by this invocation. A zero total means unknown. */
  progress?: { completed: number; total: number };
}

/** Per-Collaboration usage: summed billed usage of its terminal Runs. */
export interface CollaborationUsageView {
  collaborationId: string;
  tokens: number;
  /** Added by the detailed usage ledger; absent only on legacy cached responses. */
  promptTokens?: number;
  completionTokens?: number;
  cacheHitTokens?: number;
  costMicros: number;
  runsCount: number;
}

export interface CollaborationRunInnerLoopView {
  status: CollaborationRunStepView['status'];
  turns: CollaborationRunInnerTurnView[];
}

export interface CollaborationRunInnerTurnView {
  number: number;
  steps: CollaborationRunActivityView[];
}

export interface CollaborationRunActivityWindowView {
  /** Monotonic reset generation for snapshot/event convergence. */
  epoch: number;
  /** Number of visible activities retained in the hot projection. */
  retained: number;
  /** Older safe activity history is available from the paged trace surface. */
  hasEarlier: boolean;
  /** Opaque initial cursor that skips the retained hot window. */
  historyCursor?: string;
}

export interface CollaborationRunActivityHistoryItemView {
  eventSequence: number;
  epoch: number;
  scope?: 'run' | 'step';
  stepId?: string;
  turn?: number;
  sequence?: number;
  activity: CollaborationRunActivityView;
  occurredAt: string;
}

export interface CollaborationRunActivityHistoryPageView {
  activities: CollaborationRunActivityHistoryItemView[];
  nextBefore: number;
  hasMore: boolean;
}

/** User-safe operational activity for trace and incremental execution surfaces. */
export interface CollaborationActivityDetail {
  label: string;
  items: Array<Array<{ label: string; text: string; url?: string }>>;
}

export interface CollaborationRunActivityView {
  /** Bounded fields selected by the admitted plugin display declaration. */
  details?: CollaborationActivityDetail[];
  scope?: 'run' | 'step';
  /** Opaque attachment lifetime shared by invocation and cleanup activities. */
  usageId?: string;
  lifecycle?: PluginLifecycleActivityView;
  /** Stable opaque identity shared by snapshots and incremental activity events. */
  activityId?: string;
  /** Stable opaque identity of the owning orchestration step. */
  parentActivityId?: string;
  /** Monotonic public projection revision when an activity is projected. */
  revision?: number;
  kind: 'analysis' | 'skill' | 'tool' | 'plugin' | 'workflow' | 'artifact';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** Stable one-based order within the owning turn when ordering is available. */
  sequence?: number;
  /** Public binding/workflow/service identifier for the observable action. */
  subject?: string;
  /** Public allow-listed operation name; request arguments are never exposed. */
  operation?: string;
  /** Server-owned title from the immutable Plugin plan revision. */
  title?: string;
  /** Declarative result surfaces admitted with this exact Plugin call. */
  surfaces?: Array<'card' | 'form' | 'table' | 'link' | 'artifact'>;
  /** Child workflow execution triggered by this workflow activity, if any. */
  workflowExecutionId?: string;
  /** Status of the linked child workflow execution at observation time. */
  workflowExecutionStatus?: WorkflowExecutionStatusView;
  /** Model or operation output exactly as observed for this step. */
  output?: PlatformJsonValue;
  /** Per-call billed usage; present on model-call activities only. */
  usage?: CollaborationRunCallUsageView;
  /** Typed Harness process row; rendered from Attribution + predeclared CopyKey lookup. */
  process?: CollaborationRunProcessView;
  startedAt?: string;
  completedAt?: string;
}

export interface CollaborationRunGoal {
  id: string;
  title: string;
  outcome: string;
  successCriteria: string[];
}

export type CollaborationMode = 'adaptive' | 'focused' | 'parallel';

export type CollaborationPurpose = 'general' | 'conversion' | 'automation';

export interface CollaborationRunUserInputView {
  id: string;
  content: string;
  source: 'composer' | 'form' | 'meeting_transcript' | 'meeting_end';
  createdAt: string;
  attachments?: AgentAttachmentView[];
}

export interface CollaborationRunPreparationStageView {
  sequence: number;
  stage: 'capabilities' | 'runtime' | 'context' | 'model' | 'waiting_model' | 'ready';
  createdAt: string;
}

/** Historical document evidence, retained independently of the optional trace window. */
export interface CollaborationDocumentReceiptView {
  activityId: string;
  revision: number;
  documentId: string;
  version: number;
  digest: string;
  format: 'docx' | 'pptx' | 'xlsx' | 'pdf';
  name: string;
  attachmentId?: string;
  sizeBytes?: number;
}

export interface CollaborationEventWaitView {
  id: string;
  matterId: string;
  objectType: 'test_result' | 'document_version';
  objectRef: string;
  expectedCondition: string;
  state:
    | 'pending'
    | 'paused'
    | 'cancelling'
    | 'satisfied'
    | 'cancelled'
    | 'expired'
    | 'invalidated'
    | 'unmet'
    | 'interrupted';
  label: string;
  detail: string;
  startedAt: string;
  deadline?: string;
  completedAt?: string;
  receipt?: string;
}

export interface CollaborationRunView {
  runtimeMode?: import('.././runtimeModes').RuntimeModeView;
  /** Exact completed-agent output and the durable receipt at the orchestration boundary. */
  deliveries?: Array<{
    stepId: string;
    agentName: string;
    output: PlatformJsonValue;
    receivedByHost: boolean;
    attachments?: AgentAttachmentView[];
  }>;
  /** Durable requirement reviews, distinct from step execution success. */
  goalProgress?: CollaborationGoalProgressView;
  /** Run-scoped lifecycle activity; never model output or a fabricated step. */
  activities?: CollaborationRunActivityView[];
  /** Complete document references from the durable execution fold, not current document state. */
  documentReceipts?: CollaborationDocumentReceiptView[];
  /** Ordered condition waits and sealed terminal receipts from the original Run. */
  eventWaits?: CollaborationEventWaitView[];
  collaborationId: string;
  threadId?: string;
  runId: string;
  /** Present on collaboration-history projections. */
  message?: string;
  goal: CollaborationRunGoal;
  status: CollaborationRunStatus;
  /** Server-owned product state; clients render it instead of deriving a second state machine. */
  presentation: CollaborationRunPresentationView;
  strategy: CollaborationRunStrategy;
  /** Effective built-in Orchestrator preset; omitted only by historical callers. */
  collaborationMode?: CollaborationMode;
  /** Effective operation-confirmation policy sealed with this Run. */
  permissionMode?: 'always_ask' | 'on_demand' | 'on_risk' | 'full_access';
  /** User model preferences sealed with this run, restored when reopening a collaboration. */
  modelPreference?: string;
  thinkingEffort?: 'low' | 'standard' | 'high';
  speedPreference?: 'fast' | 'balanced' | 'stable';
  modelParameters?: Record<string, ModelParameterValue>;
  modelParameterProfileRevision?: string;
  /** Immutable Plugin combination admitted for this collaboration run. */
  plugins?: PluginCombinationView;
  capabilityMode?: 'auto' | 'manual' | '';
  /** User selections, separate from automatically discovered execution tools. */
  requestedPlugins?: PluginCombinationView;
  /** Working matter identity only; new turns resolve current facts and access. */
  matterSelection?: MatterRunContextRequest | null;
  /** Current durable plan revision; increments after a successful replan. */
  planRevision?: number;
  /** Bounded hot activity projection; direct Runs may omit it. */
  activityWindow?: CollaborationRunActivityWindowView;
  /** Server-verified Office results for this Run, including calls outside the hot trace window. */
  officeEvidence?: {
    totalCalls: number;
    truncated: boolean;
    receipts: Array<{
      callId: string;
      operation: string;
      documentId: string;
      version: number;
      digest: string;
      format: string;
    }>;
  };
  steps: CollaborationRunStepView[];
  /** Owner-scoped file metadata; parsed content is loaded only for preview/model context. */
  attachments?: AgentAttachmentView[];
  /** User messages applied at model boundaries inside this Run. */
  userInputs?: CollaborationRunUserInputView[];
  /** Planning-model reasoning chunks received through Collaboration Runtime. */
  planningOutputDeltas?: CollaborationRunOutputDeltaView[];
  /** Observed startup work, restored from the same durable events as the live channel. */
  preparationStages?: CollaborationRunPreparationStageView[];
  result?: PlatformJsonValue;
  /** User-safe durable failure projection for retry and terminal error UI. */
  failure?: CollaborationRunFailureView;
  /** Present while the backend has scheduled another planning attempt. */
  retry?: CollaborationRunRetryView;
  /** Durable owner-scoped execution gate; absent after a decision. */
  approvalRequest?: CollaborationRunApprovalRequestView;
  /** Present only while an inner Workflow Question is durably waiting. */
  inputRequests?: CollaborationRunInputRequestView[];
  inputResults?: CollaborationRunInputResultView[];
  /** Settled information-collection receipts; readonly history after the pending wait disappears. */
  inputHistory?: CollaborationInputHistoryView[];
  /** Decided approvals with their user-safe request snapshots. */
  approvalHistory?: CollaborationApprovalHistoryView[];
  usage: CollaborationRunUsageView;
  createdAt: string;
  updatedAt: string;
  /** Set once the owner requested cancellation. */
  cancelRequestedAt?: string;
  /** Effective hard deadline after any fully-paused interval has been restored. */
  deadline?: string;
  /** Set as soon as the cooperative dispatch gate closes. */
  pauseRequestedAt?: string;
  /** Set only after every already-dispatched child reached a durable safe boundary. */
  pausedAt?: string;
  /** Auditable sum of fully-paused wall time; draining time is excluded. */
  totalPausedMillis?: number;
}

export interface CollaborationGoalTaskView {
  id: string;
  revision: number;
  objective: string;
  criteria: string[];
  dependsOn: string[];
  assignee: string;
  state: 'queued' | 'running' | 'verifying' | 'accepted' | 'blocked' | 'cancelled';
  attempt: number;
}

export interface CollaborationGoalProgressView {
  id: string;
  /** Exact runtime that wrote this checkpoint; distinct from the collaboration run. */
  sourceRunId?: string;
  revision: number;
  version: number;
  state: 'active' | 'waiting_user' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  title: string;
  tasks: CollaborationGoalTaskView[];
  accepted: number;
  total: number;
  artifactRequired: boolean;
  checks: number;
  verificationScope: string;
}

export interface CollaborationRunHistoryItemView extends CollaborationRunView {
  message: string;
}

export interface CollaborationRunHistoryCursor {
  createdAt: string;
  runId: string;
}

export interface CollaborationStateView {
  collaborationId: string;
  title?: string;
  mainThreadId?: string;
  purpose: CollaborationPurpose;
  triggerKind: 'interactive' | 'manual' | 'schedule' | 'event' | 'webhook' | 'api';
  triggerId: string;
  executionMode: 'interactive' | 'background';
  runs: CollaborationRunHistoryItemView[];
  hasMoreRuns?: boolean;
  nextRunCursor?: CollaborationRunHistoryCursor;
  createdAt: string;
  updatedAt: string;
}

/** Lightweight collaborator-scoped Collaboration projection; full Runs load on selection. */
export interface CollaborationSummaryView {
  collaborationId: string;
  mainThreadId?: string;
  purpose: CollaborationPurpose;
  triggerKind: CollaborationStateView['triggerKind'];
  triggerId: string;
  executionMode: CollaborationStateView['executionMode'];
  title: string;
  /** Latest user message, independent of the collaboration's generated title. */
  message?: string;
  goal: CollaborationRunGoal;
  status: CollaborationRunStatus;
  latestRunId: string;
  /** Passive condition wait from the latest Run's durable projection. */
  waitingForEvent?: boolean;
  agentId?: string;
  grantId?: string;
  createdByUserId?: string;
  participation?: 'initiated' | 'participated';
  createdAt: string;
  updatedAt: string;
}

/** Opaque restriction passed through to the owning collaboration module. */
export type CollaborationGrant = Record<string, unknown>;

export interface StartCollaborationRunRequest {
  /** Explicitly leave the inherited working matter on the next turn. */
  clearMatterContext?: boolean;
  /** Discover authorized, ready tools for this turn, or use only explicit selections. */
  capabilityMode?: 'auto' | 'manual';
  /** Explicit source references; content is resolved and authorized by the server. */
  entryContext?: import('.././superEntry').EntryContextRef[];
  entryScene?: import('.././superEntry').EntryRoutingDecision['scene'];
  /** Context boundary for a new collaboration; existing runs retain their sealed policy. */
  contextPolicy?: 'smart' | 'isolated' | 'explicit';
  runtimeMode?: import('.././runtimeModes').RuntimeModeSelection;
  /** Ordered opaque restrictions sealed by Host and interpreted by the consuming module. */
  grants?: CollaborationGrant[];
  requestKey: string;
  /** Exact text shown as the human's message when `message` contains private execution context. */
  userMessage?: string;
  message: string;
  /** Immutable purpose used only when this request creates a Collaboration. */
  purpose?: CollaborationPurpose;
  /** Optional low-cognition collaboration preference; defaults to adaptive. */
  collaborationMode?: CollaborationMode;

  /** Uploaded owner-scoped files to inject as untrusted reference documents. */
  attachmentIds?: string[];
  /** Optional super-entry compiled plan reference from plan.confirm flow. */
  planRef?: CollaborationRunPlanRef;
  /** Runs this request with the authorized Agent instead of automatic participant selection. */
  agentId?: string;
  /** Explicit employee-composer Agent selections; resolved against the authorized catalog. */
  agentIds?: string[];
  failurePolicy?: 'fail_fast' | 'continue_independent' | 'replan';
  maxAgents?: number;
  maxParallelism?: number;
  maxDepth?: number;
  maxHandoffs?: number;
  maxReplans?: number;
  deadlineSeconds?: number;
  /** Optional token limit metadata for runtime policy evaluation. */
  maxTokens?: number;
  /** Optional cost limit metadata for runtime policy evaluation. */
  maxCostMicros?: number;
  permissionMode?: 'always_ask' | 'on_demand' | 'on_risk' | 'full_access';
  modelPreference?: string;
  thinkingEffort?: 'low' | 'standard' | 'high';
  speedPreference?: 'fast' | 'balanced' | 'stable';
  /** Canonical values validated against the selected ModelHub parameter profile. */
  modelParameters?: Record<string, ModelParameterValue>;
  modelParameterProfileRevision?: string;
  /** Stable public Plugin identities; executable pins are resolved server-side. */
  plugins?: PluginCombinationView;
  /** Existing Collaboration to append to; omitted to create a new Collaboration. */
  collaborationId?: string;
  /** Optional exact, one-Run Matter boundary selected by the user. */
  matterContext?: MatterRunContextRequest;
}

export interface CollaborationRunPlanRef {
  planId: string;
  planRevision: number;
  digest?: string;
}

export type AgentOperationKind =
  'model_call' | 'plugin_call' | 'workflow_call' | 'artifact_call' | 'skill_call';

export type AgentOperationStatus =
  'pending' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled';

export interface AgentExecutionView {
  id: string;
  tenantId: string;
  agentId: string;
  runtimeRevisionId: string;
  runtimeAuthority: 'production' | 'debug';
  runtimeRevisionDigest: string;
  agentPlanDigest: string;
  triggerId: string;
  triggerKind:
    'conversation' | 'http' | 'schedule' | 'event' | 'queue' | 'webhook' | 'manual' | 'agentCall';
  runtimeSessionId: string;
  conversationId: string;
  status: AgentExecutionStatus;
  failureCode: string;
  deadline: string | null;
  cancelRequestedAt?: string | null;
  attemptCount: number;
  maxAttempts: number | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  created?: boolean;
}

export interface TriggerAgentExecutionRequest {
  runtimeSessionId: string;
  triggerId: string;
  kind: 'conversation' | 'http' | 'manual';
  requestKey: string;
  payload: PlatformJsonValue;
  pluginIds?: string[];
}

export interface AgentOperationView {
  id: string;
  sequence: number;
  turn: number;
  kind: AgentOperationKind;
  status: AgentOperationStatus;
  modelDependencyId?: string;
  pluginBindingId?: string;
  operation?: string;
  /** Skill attribution for skill_call operations (the pinned catalog key). */
  skillKey?: string;
  /** Reference asset path for skill_read disclosures. */
  skillPath?: string;
  workflowId?: string;
  artifactDependencyId?: string;
  nodeId?: string;
  serviceName?: string;
  requestDigest: string;
  resultDigest?: string;
  failureCode?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  hasResult: boolean;
  providerRefHash?: string;
  /** Owner-scoped correlation to the sanitized Gateway trace for model calls. */
  gatewayRequestId?: string;
}

/** Safe per-operation output projection; skill disclosures are attribution only. */
export interface AgentOperationOutputView {
  op?: string;
  key?: string;
  manifestDigest?: string;
  bytes?: number;
  error?: string;
  [key: string]: PlatformJsonValue | undefined;
}

export interface AgentExecutionObservationView {
  execution: AgentExecutionView;
  operations: AgentOperationView[];
  /** Safe output projections keyed by operation id; instruction bodies never appear. */
  operationOutputs?: Record<string, AgentOperationOutputView>;
  workflowExecutions?: AgentWorkflowExecutionObservationView[];
}

export interface AgentExecutionResultView {
  executionId: string;
  payload: PlatformJsonValue;
  reports?: { artifactId: string; title: string; previewUrl: string; downloadUrl: string }[];
}
