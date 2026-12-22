/**
 * 统一 Session — browser-side wire types.
 *
 * Page-specific views extend the browser-safe `@keeco/contracts`. Submission
 * receipts and recovery statuses use the shared HTTP contracts directly.
 * All business ids (sessionId, inputId, runId, itemId, surfaceId…) are
 * server-generated; the browser only echoes values the API issued. The one
 * client-generated string is the control idempotency token, which names a
 * retry of the user's own gesture — never a business entity.
 */

// ---- Session lifecycle ------------------------------------------------------------

export type SessionLifecycle = 'open' | 'archived' | 'tombstoned';

export interface SessionSummary {
  preview?: string;
  inputPreview?: string;
  scheduledTask?: boolean;
  scheduledAt?: string;
  scheduledTaskId?: string;
  scheduledTaskName?: string;
  liveRun?: { runId: string; status: string } | null;
  externalAgent?: import('@keeco/contracts').NativeAgentSource;
  externalHistoryOnly?: boolean;
  projectId?: string | null;
  id: string;
  title: string;
  lifecycle: SessionLifecycle;
  revision: number;
  mainRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionGoalView {
  attention?: import('@keeco/contracts').SessionGoalAttention | null;
  completion?: import('@keeco/contracts').SessionGoalCompletion | null;
  id: string;
  sessionId: string;
  revision: number;
  objective: string;
  status: 'active' | 'paused' | 'complete' | 'stopped' | 'budget_exhausted';
  nextWake: string | null;
  quota: { maxWakes?: number; maxElapsedMs?: number; maxTokens?: number } | null;
  tokenUsage?:
    | { status: 'unavailable' }
    | {
        status: 'available';
        charged: number;
        reserved: number;
        remaining: number;
      };
  authorization?: {
    principalId: string;
    calendarWatch?: import('@keeco/contracts').SessionGoalCalendarWatch;
    calendarDecision?: { phase: 'pending' | 'admitted' | 'applied' | 'unconfirmed' };
  } | null;
}

export interface SessionRecoveryView {
  id: string;
  inputSeq: number;
  draft: {
    text: string;
    attachmentVersionIds: string[];
    runtimeMode: { id: string; revision: string } | null;
  };
}

export interface SessionView {
  viewer?: { tenantId: string; userId: string };
  agentDraftTarget?: { agentId: string; version: number; tenantId: string };
  remoteAccess?: {
    deviceId: string;
    viewerDeviceId?: string;
    label?: string;
    actions: (
      'read' | 'input.submit' | 'control.stop' | 'approval.respond' | 'attachment.submit'
    )[];
  };
  lastTaskMode?: import('@keeco/contracts').SessionTaskMode;
  nativeHistory?: import('@keeco/contracts').NativeAgentHistory;
  externalAgent?: import('@keeco/contracts').NativeAgentSource;
  externalHistoryOnly?: boolean;
  projectId?: string | null;
  recovery?: SessionRecoveryView;
  id: string;
  title: string;
  lifecycle: SessionLifecycle;
  revision: number;
  controlRevision: number;
  policyRevision: number;
  stopEpoch: number;
  dispatchPaused?: boolean;
  mainRunId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present on a fork; the source is named only to its readers. */
  forkOrigin?: {
    sourceSessionId: string | null;
    sourceTitle: string | null;
    throughSeq: number;
    inheritedMessages: number;
  };
}

/** GET /api/v1/sessions/:sessionId/fork-origin */
export interface SessionForkOriginView {
  sourceSessionId: string | null;
  sourceTitle: string | null;
  throughSeq: number;
  messages: { role: 'input' | 'agent'; text: string; index: number }[];
  before: number;
  hasMore: boolean;
  policyRevision: number;
}

export type SessionInputKind = 'advance' | 'steer' | 'queue' | 'context';

export type SessionInputStatus =
  | 'accepted'
  | 'queued'
  | 'runtime_received'
  | 'applied'
  | 'processed'
  | 'failed'
  | 'canceled'
  | 'scheduled'
  | 'claimed'
  | 'attached'
  | 'steer_pending'
  | 'withdrawn'
  | 'blocked'
  | 'rejected';

export interface SessionInputView {
  remoteWithdrawAllowed?: boolean;
  taskMode?: import('@keeco/contracts').SessionTaskMode;
  id: string;
  inputSeq: number;
  kind: SessionInputKind;
  text?: string;
  attachmentVersionIds?: string[];
  /** Dispatch order among queued messages; unset ones follow their sequence. */
  queuePosition?: number | null;
  status: SessionInputStatus;
  targetRunId: string | null;
  claim: unknown;
  /** Server-verified question lineage; never inferred from message text. */
  questionContinuation?: {
    questionId: string;
    runId: string;
    responseMode: 'continue' | 'respond';
  } | null;
  blockedReason: string | null;
  createdAt: string;
}

/** GET /api/v1/sessions/:sessionId — the authoritative page the store folds. */
export interface SessionDetail {
  session: SessionView;
  role: string;
  liveRun: unknown;
  inputs: SessionInputView[];
  hasMoreInputs?: boolean;
  eventHead: number;
}

export type SessionSubmissionAccepted = import('@keeco/contracts').SessionSubmissionAccepted;

export interface CreateSessionDraftResponse {
  draftId: string;
  submissionToken: string;
  expiresAt: string;
}

export type SessionSubmissionStatus = import('@keeco/contracts').SessionSubmissionStatus;

export interface SessionControlResult {
  ok: true;
  outcome: string;
  runId?: string | null;
  controlRevision?: number;
  stopEpoch?: number;
}

// ---- Items (semantic timeline, contracts sessionItemViewSchema) -------------------

export type SessionItemKind = import('@keeco/contracts').SessionItemKind;

export type SessionItemView = import('@keeco/contracts').SessionItemView;

// ---- Events (durable tail + transient previews) -----------------------------------

export interface SessionEventSourceRef {
  kind: 'session' | 'run' | 'document' | 'artifact';
  id: string;
  eventId: string;
}

export interface SessionEventActor {
  type: 'human' | 'agent' | 'service';
  id: string;
}

export interface SessionEventView {
  eventId: string;
  sessionId: string;
  /** Decimal string — bigint on the wire, never a JS number. */
  seq: string;
  schemaVersion: number;
  source: SessionEventSourceRef;
  actor: SessionEventActor;
  cause?: { inputId?: string; runId?: string; callId?: string };
  type: string;
  itemId?: string;
  itemRevision?: number;
  audience?: 'members' | 'editors' | 'owner';
  payload: unknown;
}

export interface SessionEventsPageView {
  events: SessionEventView[];
  /** Opaque, audience/policy-bound cursor — never interpreted client-side. */
  cursor: string;
  previousCursor?: string;
  resyncRequired: boolean;
  policyRevision: number;
}

export interface SessionPreviewFrameView {
  modelRetry?: import('@keeco/contracts').SessionModelRetry | null;
  modelThinking?: boolean;
  processRole?: 'progress' | 'control';
  /** `tool`: raw JSON arguments of a tool call the model is still writing. */
  contentKind?: 'text' | 'reasoning' | 'reasoning_summary' | 'tool';
  toolName?: string;
  sessionId: string;
  runId: string;
  itemId: string;
  anchorItemId?: string;
  attemptId: string;
  streamEpoch: string;
  chunkIndex: number;
  delta: string;
}

export type SessionStreamEnvelope =
  | { kind: 'preview_reset' }
  | { kind: 'events'; page: SessionEventsPageView }
  | { kind: 'preview'; frame: SessionPreviewFrameView }
  | {
      kind: 'resync_required';
      reason: 'policy_changed' | 'cursor_expired' | 'retention_window' | 'unknown_schema';
      policyRevision: number;
    }
  | { kind: 'heartbeat'; at: string };

// ---- Surfaces (GenUI, contracts sessionSurfaceSchema) ------------------------------

export type SurfaceComponent =
  | { component: 'intent_suggestion'; suggestionId: string }
  | { component: 'web_search'; engine: 'baidu'; query: string }
  | { component: 'a2ui'; jsonl: string }
  | { component: 'text'; text: string }
  | { component: 'table'; columns: string[]; rows: unknown[][] }
  | { component: 'metric'; label: string; value: string | number | boolean; unit?: string }
  | {
      component: 'chart';
      chartKind: 'line' | 'bar' | 'pie';
      series: { name: string; points: { x: number; y: number }[] }[];
    }
  | {
      component: 'form';
      fields: {
        key: string;
        label: string;
        i18n?: import('@keeco/contracts').AssetI18n;
        input: 'text' | 'textarea' | 'number' | 'select' | 'multiselect';
        required?: boolean;
        placeholder?: string;
        help?: string;
        options?: (
          string | { value: string; label: string; i18n?: import('@keeco/contracts').AssetI18n }
        )[];
        initialValue?: unknown;
      }[];
    }
  | {
      component: 'version_compare';
      resourceId?: string;
      baseVersionRef: string;
      headVersionRef: string;
    }
  | { component: 'unknown'; raw: Record<string, unknown> };

export interface SurfaceAdmittedAction {
  actionKey: string;
  label: string;
  /** Short-lived server token; one action, one idempotent result. */
  actionToken: string;
  expiresAt: string;
  state?: 'ready' | 'pending' | 'accepted' | 'rejected';
  inputRef?: string;
}

export interface SessionSurfaceView {
  surfaceId: string;
  sessionId: string;
  schemaVersion: number;
  rendererKey: string;
  dataRevision: number;
  components: SurfaceComponent[];
  sourceCallId?: string;
  sourceInputSeq?: number;
  audience?: 'members' | 'editors' | 'owner';
  actions: SurfaceAdmittedAction[];
}

export interface SurfaceActionRequestView {
  actionToken: string;
  actionKey: string;
  baseDataRevision: number;
  params: Record<string, unknown>;
}

export type SurfaceActionResult =
  | { outcome: 'accepted' }
  | { outcome: 'duplicate' }
  | { outcome: 'rejected' }
  | { outcome: 'conflict'; dataRevision: number };

// ---- Attachments -------------------------------------------------------------------

export interface SessionAttachmentRef {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * 交互目标标注（§12.3 / WP09 步骤 4）：在交互面板里标记、绑定来源观察
 * revision 的元素标记。服务端 annotateTargets 已在记录时证过新鲜度并
 * 持久化；这里持有的条目等待随下一次补充（steer）进入模型——那是标注
 * 到模型的唯一路径。targetName 仅供本地展示，不进线。
 */
export interface SessionTargetAnnotationMark {
  resourceId: string;
  targetRef: string;
  observationId: string;
  revision: number;
  transformRevision?: number;
  note?: string;
  targetName?: string;
}

export type { SessionPluginSelection } from '@keeco/contracts';

// ---- Members (US11 target write path) -----------------------------------------------

export interface SessionMemberView {
  principalType: 'human' | 'agent';
  principalId: string;
  role: string;
  status: 'active' | 'invited' | 'removed';
  historyGrant: boolean;
  historyFromInputSeq: number | null;
  memberSince: string;
  updatedAt: string;
}

export interface SessionMembersView {
  members: SessionMemberView[];
}

// ---- Durable questions --------------------------------------------------------

export interface SessionAnswerResult {
  outcome: 'answered' | 'replay';
  questionId: string;
  followUpInputId?: string;
}
