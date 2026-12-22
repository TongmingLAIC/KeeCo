import type { PlatformJsonObject, PlatformJsonValue } from './common';

export type WorkflowExecutionStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'suspended'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'dead_letter';

export type TriggerWorkflowExecutionRequest = (
  | {
      runtimeRevisionId: string;
      installationId?: never;
      installationVersion?: never;
    }
  | {
      runtimeRevisionId?: never;
      installationId: string;
      installationVersion: number;
    }
) & {
  triggerId: string;
  kind: 'manual' | 'http' | 'schedule' | 'event' | 'queue' | 'webhook' | 'agent_call';
  deliveryKey: string;
  payload: PlatformJsonValue;
};

export interface SignalWorkflowExecutionRequest {
  /** Optional inline signal value; digest must match its canonical JSON. */
  payload?: PlatformJsonObject;
  waitSubscriptionId: string;
  signalKey: string;
  signalDigest: string;
  expectedVersion: number;
}

export interface AnswerWorkflowQuestionRequest {
  waitSubscriptionId: string;
  answer: string;
  expectedVersion: number;
}

export interface DecideWorkflowHumanTaskRequest {
  approved: boolean;
  decisionKey: string;
  decisionDigest: string;
  expectedVersion: number;
}

export interface WorkflowExecutionView {
  pendingAttestations?: number;
  id: string;
  /** Current unexpired human interactions, scoped to this execution's submitting account. */
  attention?: { approvals: number; questions: number; actionable: number };
  workflowId?: string;
  runtimeAuthority?: 'debug' | 'production';
  triggerKind?: string;
  /** The actual runtime Session, when readable by the current actor. */
  sessionId?: string;
  tenantId: string;
  deliveryId: string;
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  workflowPlanDigest: string;
  rootExecutionId: string;
  parentExecutionId?: string;
  parentNodeRunId?: string;
  depth: number;
  status: WorkflowExecutionStatus;
  deadline: string;
  cancelRequestedAt?: string | null;
  failureCode: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  created?: boolean;
  deliveryKey?: string;
}

export interface AgentWorkflowExecutionObservationView {
  linkId: string;
  agentOperationId: string;
  workflowExecutionId: string;
  runtimeRevisionId: string;
  status:
    | 'queued'
    | 'running'
    | 'waiting'
    | 'suspended'
    | 'cancelling'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'dead_letter';
  failureCode: string;
  cancelRequestedAt?: string | null;
  deadline: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowExecutionResultOutputView {
  nodeId: string;
  nodeKind: 'Output' | 'End';
  payload: PlatformJsonValue;
}

export interface WorkflowExecutionResultView {
  executionId: string;
  outputs: WorkflowExecutionResultOutputView[];
}

export interface WorkflowExecutionObservationSummary {
  nodeCount: number;
  runningCount: number;
  waitingCount: number;
  failedCount: number;
  retryCount: number;
  compensationCount?: number;
  checkpointCount: number;
  effectCount: number;
  selectedPathIds: string[];
  unifiedStatus: string;
  fieldPolicy?: string;
}

export interface WorkflowNodeRunView {
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  id: string;
  nodeId: string;
  displayName?: string;
  nodeKind: string;
  pathId: string;
  parentPathId?: string;
  parentIteration?: number;
  iteration?: number;
  status: string;
  attemptNumber: number;
  effectKey?: string;
  failureCode?: string;
  childExecutionId?: string;
  childFailureCode?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  version: number;
}

export type WorkflowControlTokenStatus = 'active' | 'consumed' | 'skipped';

/**
 * Status of a workflow execution as reported by the runtime observation
 * surface; the trailing `| string` keeps unknown future states readable.
 */
export type WorkflowExecutionStatusView =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'suspended'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'dead_letter'
  | string;

export interface WorkflowControlTokenView {
  id: string;
  fromNodeId: string;
  fromPort: string;
  toNodeId: string;
  toPort: string;
  sourcePathId: string;
  sourceIteration: number;
  pathId: string;
  parentPathId?: string;
  parentIteration?: number;
  iteration: number;
  status: WorkflowControlTokenStatus | string;
  version: number;
  fieldPolicy?: string;
}

export interface WorkflowCheckpointObservationView {
  id: string;
  nodeRunId: string;
  nodeId: string;
  pathId: string;
  parentPathId?: string;
  parentIteration?: number;
  iteration?: number;
  sequence: number;
  stateDigest: string;
  version: number;
  createdAt: string;
  hasEncryptedPayload: boolean;
}

export interface WorkflowObservationTimelineEvent {
  kind: string;
  /** Real ledger event type (`run.started`, `graph.transition`, `run.succeeded`, …). */
  type?: string;
  eventId?: string;
  at: string;
  nodeId?: string;
  nodeRunId?: string;
  pathId?: string;
  status?: string;
  detail?: string;
  refId?: string;
}

export interface WorkflowNodeIOPreview {
  nodeRunId: string;
  nodeId: string;
  inputDigest?: string;
  outputDigest?: string;
  redacted: boolean;
  policy: string;
}

export type WorkflowWaitKind = 'timer' | 'event';

export type WorkflowWaitStatus = 'pending' | 'signalled' | 'timed_out' | 'cancelled';

export interface WorkflowWaitSubscriptionView {
  id: string;
  executionId: string;
  nodeRunId: string;
  pathId: string;
  kind: WorkflowWaitKind | string;
  subscriptionKey?: string;
  status: WorkflowWaitStatus | string;
  notBefore: string;
  deadline: string;
  hasSignalDigest?: boolean;
  requiresAnswer?: boolean;
  question?: string;
  options?: string[];
  answer?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  fieldPolicy?: string;
}

export type WorkflowHumanTaskStatus =
  'pending' | 'approved' | 'rejected' | 'timed_out' | 'cancelled';

export interface WorkflowHumanTaskView {
  id: string;
  displayName?: string;
  executionId: string;
  nodeRunId: string;
  pathId: string;
  policyRef: string;
  approverUserIds: string[];
  approvalMode: 'any' | 'all';
  decisionCount: number;
  status: WorkflowHumanTaskStatus | string;
  hasDecision?: boolean;
  decidedBy: string;
  deadline: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  fieldPolicy?: string;
}

export interface WorkflowEffectJournalView {
  canAttest?: boolean;
  attestation?: {
    outcome: string;
    reason: string;
    receiptRef: string;
    decidedBy: string;
    decidedAt: string;
  };
  id: string;
  nodeRunId: string;
  effectKey?: string;
  class: string;
  status: string;
  requestDigest: string;
  hasResult?: boolean;
  attemptNumber: number;
  failureCode?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  fieldPolicy?: string;
}

export interface UnknownWorkflowEffectResolutionCandidate {
  effectId: string;
  effectKey: string;
  status: 'unknown';
  version: number;
  fenceToken: number;
  requestDigest: string;
  providerRef: string;
  attemptNumber: number;
  failureCode: string;
}

export interface ResolveUnknownWorkflowEffectRequest {
  /** Required for confirmed_applied: exact receipt value matching receiptDigest. */
  result?: PlatformJsonObject;
  effectKey: string;
  resolutionKey: string;
  outcome: 'confirmed_applied' | 'confirmed_not_applied';
  expectedVersion: number;
  expectedFenceToken: number;
  expectedRequestDigest: string;
  expectedProviderRef: string;
  receiptRef: string;
  receiptDigest: string;
  reason: string;
}

export interface WorkflowEffectResolutionView {
  created: boolean;
  effect: {
    effectKey: string;
    status: 'confirmed_applied' | 'confirmed_not_applied';
    version: number;
    fenceToken: number;
    requestDigest: string;
    providerRef: string;
  };
  resolution: {
    resolutionKey: string;
    outcome: 'confirmed_applied' | 'confirmed_not_applied';
    effectVersion: number;
    receiptRef: string;
    receiptDigest: string;
    resolvedByUserId: string;
    reason: string;
    createdAt: string;
  };
}

export interface WorkflowEffectAttestationView {
  created: boolean;
  effect: Omit<WorkflowEffectResolutionView['effect'], 'status' | 'version'>;
  resolution: Omit<WorkflowEffectResolutionView['resolution'], 'effectVersion'>;
  file?: { name: string; sizeBytes?: number };
}

export interface WorkflowNodeOverlayMetrics {
  nodeRunId: string;
  nodeId: string;
  pathId: string;
  parentPathId?: string;
  iteration?: number;
  parentIteration?: number;
  status: string;
  attemptNumber: number;
  waiting?: boolean;
  humanReview?: boolean;
  retrying?: boolean;
  compensating?: boolean;
  compensated?: boolean;
  latencyMillis?: number;
  tokenStatus: string;
  costStatus: string;
  resourceStatus: string;
  unavailableReason?: string;
  promptTokens?: number;
  completionTokens?: number;
  costMinorUnits?: number;
  cpuUnits?: number;
  memoryMB?: number;
}

export interface WorkflowObservationLinkage {
  kind: string;
  status: 'available' | 'unavailable' | string;
  refId?: string;
  reason?: string;
}

export interface WorkflowExecutionObservationView {
  execution: WorkflowExecutionView;
  nodeRuns: WorkflowNodeRunView[];
  tokens: WorkflowControlTokenView[];
  checkpoints: WorkflowCheckpointObservationView[];
  waits: WorkflowWaitSubscriptionView[];
  humanTasks: WorkflowHumanTaskView[];
  effects: WorkflowEffectJournalView[];
  timeline: WorkflowObservationTimelineEvent[];
  nodeIO: WorkflowNodeIOPreview[];
  overlay?: WorkflowNodeOverlayMetrics[];
  linkages?: WorkflowObservationLinkage[];
  summary: WorkflowExecutionObservationSummary;
}
