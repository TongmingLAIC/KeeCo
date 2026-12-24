import { createHash } from 'node:crypto';
import type { ModelSubmissionReference, RunContextReference } from '@keeco/agent-runtime';

/**
 * US11 slice (c): the frozen legacy-boundary vocabulary for the collaboration
 * historical read surfaces. `packages/execution-plane` no longer depends on
 * `@keeco/collaboration` — the aggregate is retired, the package stays in-repo
 * only as the transitional outer-run authority the store-seed PG suites drive.
 * The observations/resources projections and the compat read paths keep
 * serving READ-ONLY facts from the historical `collaboration_*` tables.
 *
 * Every shape below is copied verbatim from the retired package (the package's
 * definitions remain the audit reference). This module is a FROZEN legacy
 * boundary: do not evolve it — new product surfaces use packages/session and
 * packages/contracts vocabulary instead.
 */

// ---------------------------------------------------------------------------
// Shared read actor
// ---------------------------------------------------------------------------

/** Public read projections. Native Run/Call and usage ledgers remain authoritative. */
export interface CollaborationReadActor {
  tenantId: string;
  userId: string;
}

// ---------------------------------------------------------------------------
// Observations vocabulary
// ---------------------------------------------------------------------------

export class CollaborationObservationError extends Error {
  constructor(readonly code: 'usage_currency_mismatch' | 'observation_number_overflow') {
    super(code);
  }
}

export interface CollaborationUsageView {
  collaborationId: string;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
  runsCount: number;
  /** Billed micro-units are never combined across currencies. */
  currency: string | null;
  meteredRequests: number;
  unpricedRequests: number;
  pendingRequests: number;
  unmeteredAttempts: number;
}

export interface CollaborationActivity {
  activityId: string;
  parentActivityId: string;
  revision: number;
  scope: 'run' | 'step';
  sequence?: number;
  kind: 'analysis' | 'tool';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  subject: string;
  operation?: string;
  startedAt?: string;
  completedAt?: string;
  details?: { label: string; items: { label: string; text: string }[][] }[];
}

export interface CollaborationActivityItem {
  eventSequence: number;
  epoch: number;
  scope: 'run' | 'step';
  stepId?: string;
  turn?: number;
  sequence?: number;
  activity: CollaborationActivity;
  occurredAt: string;
}

export interface CollaborationActivityPage {
  activities: CollaborationActivityItem[];
  nextBefore: number;
  hasMore: boolean;
}

export interface CollaborationObservedStep {
  /** The native task ID, not a synthetic planner step. */
  id: string;
  role: 'delegate';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  agentName: string;
  attempt: number;
  dependsOn: string[];
  agentLoop: {
    status: CollaborationObservedStep['status'];
    turns: { number: number; steps: CollaborationActivity[] }[];
  };
}

export interface CollaborationRunObservation {
  steps: CollaborationObservedStep[];
  activities: CollaborationActivity[];
  /** Durable Office receipts for this run, independent of the hot activity window. */
  officeEvidence: {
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
  activityWindow: {
    epoch: number;
    retained: number;
    hasEarlier: boolean;
    historyCursor?: string;
  };
  usage: {
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    costMicros: number;
    maxTokens: number;
    maxCostMicros: number;
    handoffs: number;
    replans: number;
    modelCalls: number;
    toolCalls: number;
    attempts: number;
    currency: string | null;
    unpricedRequests: number;
    unmeteredAttempts: number;
  };
}

export interface CollaborationObservations {
  usage(
    actor: CollaborationReadActor,
    collaborationId: string
  ): Promise<CollaborationUsageView | null>;
  activities(
    actor: CollaborationReadActor,
    input: {
      collaborationId: string;
      runId: string;
      before: number;
      beforeActivityId: string;
      limit: number;
    }
  ): Promise<CollaborationActivityPage | null>;
  /** Internal projection maintenance; errors cannot change execution outcomes. */
  refresh(runId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Outer-run vocabulary (historical rows; the run ledger is the authority)
// ---------------------------------------------------------------------------

/** Outer run status — the user-visible lifecycle. */
export type OuterStatus =
  | 'received'
  | 'planning'
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'paused'
  | 'interrupted'
  | 'cancelling'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled';

export type OuterFailureCode =
  // Inherited from the inner agent run, mapped by retryability.
  | 'model_unavailable'
  | 'budget_exhausted'
  | 'unknown_side_effect'
  | 'internal_error'
  // Collaboration-level classes; these four are never retried.
  | 'auth_invalid'
  | 'config_invalid'
  | 'quota_exceeded'
  | 'payload_invalid';

/** Lean persisted principal on the outer run. */
export interface OuterRunPrincipal {
  subjectKind: 'user' | 'service';
  subjectId: string;
  source: string;
}

export interface OuterRuntimeModeBinding {
  key: string;
  packageKey: string;
  revision: string;
}

/** Pinned agent facts captured at branch resolution. */
export interface BranchAgentBinding {
  installationId: string;
  installationVersion: number;
  releaseId: string;
  revisionId: string;
  revisionDigest: string;
}

export type OuterBranchStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Parallel branch state on a multi-agent outer run (null = single branch). */
export interface OuterBranch {
  /** Free-form agent identity supplied at submission (e.g. 'researcher'). */
  agentId: string;
  /** Inner agent-runtime run executing this branch; null before submission. */
  innerRunId: string | null;
  status: OuterBranchStatus;
  /** Bound prompt used for the inner run; recovery must reuse this, not re-invent. */
  prompt?: string;
  /** Bound tool ids from published Agent config; empty until resolved. */
  tools?: string[];
  /**
   * Agent pin snapshot: the installation/release/revision the branch was
   * resolved through. Rebuilds and retries inherit it — a new publication can
   * never drift an accepted branch onto a different release.
   */
  binding?: BranchAgentBinding | null;
  /** Inner output captured at join; null while the branch is unfinished. */
  output?: string | null;
}

export interface OuterRunWaiting {
  question: string;
  askedAt: string;
  kind?: 'input' | 'approval';
  /** Durable identity of the pending interaction, issued at ask time. */
  interactionId?: string;
  /** Outer run version when the wait was raised; answers must match it. */
  expectedVersion?: number;
  /** Exact native intent; approval never restarts or substitutes this call. */
  nativeCall?: {
    runId: string;
    callId: string;
    requestDigest: string;
    capabilityId: string;
    preview: string;
    previewTruncated: boolean;
  };
}

/** Browser-safe value shape; Office validates its per-format semantics. */
export interface OfficeRunReview {
  documentId: string;
  version: number;
  digest: string;
  format: string;
  slideId?: string;
  elementId?: string;
  blockId?: string;
  sheetId?: string;
  cell?: string;
  range?: string;
  startCharacter?: number;
  endCharacter?: number;
  page?: number;
  region?: {
    coordinateSpace: string;
    xMinPt: number;
    yMinPt: number;
    xMaxPt: number;
    yMaxPt: number;
  };
  annotationId?: string;
}

export interface OuterRunRecord {
  /** Exact server-resolved orchestration semantics selected at admission. */
  runtimeMode?: OuterRuntimeModeBinding;
  /** Authorized choice sealed before admission; absent on historical/default runs. */
  model?: ModelSubmissionReference;
  context?: RunContextReference;
  /** User-selected Document revisions sealed at admission, never model arguments. */
  officeReviews?: OfficeRunReview[];
  id: string;
  collaborationId: string;
  tenantId: string;
  workspaceId: string;
  requestKey: string;
  requestDigest: string;
  /**
   * Submitting principal, persisted atomically with the outer run:
   * retry/waiting_input/resume/rewind and branch rebuilds inherit it, and
   * recovery never needs a Cookie or a process Map to know who ran this.
   */
  principal: OuterRunPrincipal | null;
  /** Undefined preserves the policy of historical submissions. */
  approvalMode?: 'always_ask' | 'on_demand' | 'full_access';
  status: OuterStatus;
  attemptCount: number;
  maxAttempts: number;
  prompt: string;
  /** Primary (single-branch) inner run; equals branches[0] on multi runs. */
  innerRunId: string | null;
  continuationRunId: string | null;
  /** Present only for multi-agent parallel submissions. */
  branches: OuterBranch[] | null;
  failure: { code: OuterFailureCode; message: string } | null;
  /** Present while waiting_input or waiting_approval. */
  waiting: OuterRunWaiting | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const OUTER_TERMINALS: OuterStatus[] = ['succeeded', 'partial', 'failed', 'cancelled'];

export function isTerminalOuter(status: OuterStatus): boolean {
  return OUTER_TERMINALS.includes(status);
}

/** Digest over the exact approval intent (historical waiting-run answers). */
export function approvalDecisionDigest(input: {
  runId: string;
  interactionId: string;
  expectedVersion: number;
  decisionKey: 'approve' | 'reject';
}): string {
  return createHash('sha256')
    .update(
      `keeco-approval:${input.runId}:${input.interactionId}:${input.expectedVersion}:${input.decisionKey}`
    )
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Resource vocabulary
// ---------------------------------------------------------------------------

export interface ResourceSource {
  kind: 'document' | 'attachment';
  id: string;
  version: number;
  digest: string;
  name: string;
  mediaType?: string;
  sizeBytes?: number;
}

export interface CollaborationResource {
  id: string;
  collaborationId: string;
  kind: 'artifact' | 'material';
  type:
    | 'document'
    | 'design'
    | 'spreadsheet'
    | 'code'
    | 'dataset'
    | 'presentation'
    | 'report'
    | 'other';
  title: string;
  summary: string;
  status: 'draft' | 'in_progress' | 'reviewing' | 'completed' | 'archived';
  folderPath: string;
  tags: string[];
  matterId?: string;
  derivedFromId?: string;
  source: ResourceSource;
  sourceOwnerId: string;
  runId?: string;
  activityId?: string;
  revision: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type SaveResourceRequest = Pick<
  CollaborationResource,
  | 'collaborationId'
  | 'kind'
  | 'type'
  | 'title'
  | 'summary'
  | 'status'
  | 'folderPath'
  | 'tags'
  | 'matterId'
  | 'derivedFromId'
  | 'source'
> & { requestId: string; expectedRevision: number };

export interface ResourceQuery {
  collaborationId: string;
  kind: '' | CollaborationResource['kind'];
  query: string;
  offset: number;
  limit: number;
}

export class CollaborationResourceError extends Error {
  constructor(
    readonly code:
      | 'resource_invalid'
      | 'resource_conflict'
      | 'resource_not_found'
      | 'collaboration_access_denied'
  ) {
    super(code);
  }
}

export interface ResourceSources {
  /** Returns authority-derived metadata only after checking exact owner/version/digest. */
  verify(actor: CollaborationReadActor, source: ResourceSource): Promise<ResourceSource>;
}

/**
 * US09 structural port: session-side resource relations stay ONE authority
 * (packages/session SessionResources). The collaboration catalog mirrors a
 * fact only after its own verified save/ingest succeeded; the composition
 * root resolves the collaboration→session binding and skips when unbound.
 * Bytes and document versions never move through this port — only the
 * (resource, version, digest, sourceRef) relation facts.
 */
export interface SessionResourceMirror {
  mirrorResource(input: {
    collaborationId: string;
    /** Who created the fact: the saving human, or the run for ingest. */
    actorType: 'human' | 'agent' | 'service';
    actorId: string;
    relation: 'message_reference' | 'working_set' | 'execution_read' | 'artifact_delivery';
    resourceId: string;
    versionRef: string;
    digest: string;
    sourceRef: string;
    reason?: string;
  }): Promise<{ outcome: 'mirrored' | 'duplicate' | 'skipped'; detail?: string }>;
}

export interface ResourceWrite {
  actor: CollaborationReadActor;
  request: SaveResourceRequest;
  id: string;
  digest: string;
  source: ResourceSource;
  sourceOwnerId: string;
  automatic?: { runId: string; activityId: string };
}

export interface ResourceIngestion {
  collaborationId: string;
  runId: string;
  activityId: string;
  kind: CollaborationResource['kind'];
  type: CollaborationResource['type'];
  source: ResourceSource;
}

export interface CollaborationResourceProjection {
  refresh(runId: string): Promise<void>;
  drain(limit: number): Promise<void>;
  reconcileDocuments?(actor: CollaborationReadActor, collaborationId: string): Promise<void>;
  reconcile(
    actor: CollaborationReadActor,
    collaborationId: string,
    runIds: string[]
  ): Promise<void>;
}

export interface CollaborationResourceStore {
  preflight(
    actor: CollaborationReadActor,
    request: SaveResourceRequest,
    id: string,
    digest: string,
    commandKind?: 'manual' | 'automatic'
  ): Promise<{
    previous: CollaborationResource | null;
    replay: CollaborationResource | null;
  }>;
  save(write: ResourceWrite): Promise<CollaborationResource>;
  list(
    actor: CollaborationReadActor,
    query: ResourceQuery
  ): Promise<{ data: CollaborationResource[]; total: number; hasMore: boolean }>;
  history(
    actor: CollaborationReadActor,
    collaborationId: string,
    resourceId: string,
    before: number
  ): Promise<CollaborationResource[]>;
}

/**
 * Structural stand-in for the retired package's write service: catalog
 * membership permits metadata edits; it never grants source ownership. The
 * composition root may keep constructing the transitional in-repo class —
 * it satisfies this interface structurally — while execution-plane and the
 * route faces depend only on the frozen contract below.
 */
export interface CollaborationResourceService {
  save(actor: CollaborationReadActor, input: SaveResourceRequest): Promise<CollaborationResource>;
  /** Internal only: callers must derive the origin from verified execution receipts. */
  ingest(actor: CollaborationReadActor, input: ResourceIngestion): Promise<CollaborationResource>;
  list(
    actor: CollaborationReadActor,
    query: ResourceQuery
  ): Promise<{ data: CollaborationResource[]; total: number; hasMore: boolean }>;
  history(
    actor: CollaborationReadActor,
    collaborationId: string,
    resourceId: string,
    before?: number
  ): Promise<CollaborationResource[]>;
}

export function resourceText(value: unknown, max: number, optional = false): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') <= max &&
    (optional || value.length > 0) &&
    !value.includes('\0')
  );
}
export const resourceId = (value: unknown): value is string => resourceText(value, 128);
export function resourceIdentity(
  request: Pick<SaveResourceRequest, 'collaborationId' | 'kind' | 'source'>
): string {
  return `resource-${createHash('sha256').update([request.collaborationId, request.kind, request.source.kind, request.source.id].join('\0')).digest('hex')}`;
}
export function sameResourceSource(a: ResourceSource, b: ResourceSource): boolean {
  return (
    a.kind === b.kind &&
    a.id === b.id &&
    a.version === b.version &&
    a.digest === b.digest &&
    a.name === b.name &&
    (a.mediaType ?? '') === (b.mediaType ?? '') &&
    (a.sizeBytes ?? 0) === (b.sizeBytes ?? 0)
  );
}
