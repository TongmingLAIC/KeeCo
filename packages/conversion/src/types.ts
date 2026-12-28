/**
 * Conversion domain types, ported from the legacy Go
 * `capabilityconversion/domain/job.go`. A Conversion Job converts a user's
 * requirement (optionally with resolved attachment sources or a sealed Matter
 * experience snapshot) into a draft platform capability (agent / skill /
 * plugin / workflow) through a construction agent, tracked as a long-lived
 * polled job. This domain owns jobs and their closed event vocabulary; it
 * does NOT own Agent, Skill, Workflow or Plugin rows — the product it binds
 * is always a draft in the target domain, referenced by id plus a write
 * receipt.
 */

export type TargetKind = 'agent' | 'skill' | 'plugin' | 'workflow';

export const TARGET_KINDS: readonly TargetKind[] = ['agent', 'skill', 'plugin', 'workflow'];

export type JobStatus =
  | 'queued'
  | 'admitted'
  | 'running'
  | 'waiting_product'
  | 'waiting_approval'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Statuses a recovery sweep may still advance (legacy terminal set inverted). */
export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = [
  'queued',
  'admitted',
  'running',
  'waiting_product',
  'waiting_approval',
  'cancelling'
];

export function isTerminalJobStatus(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Route is the sealed construction-provider class for one Conversion Job. */
export type ConversionRoute = 'platform_native' | 'external_workspace';

export type EventKind =
  | 'connected'
  | 'taskCreated'
  | 'runQueued'
  | 'runStarted'
  | 'assistant'
  | 'tool'
  | 'file'
  | 'runCompleted'
  | 'runFailed'
  | 'runStopped'
  | 'unknown';

export function isTerminalEventKind(kind: EventKind): boolean {
  return kind === 'runCompleted' || kind === 'runFailed' || kind === 'runStopped';
}

export interface ConversionEvent {
  kind: EventKind;
  seq: number;
  occurredAt: Date;
  runId: string;
  taskId: string;
  agentId: string;
  text: string;
  toolName: string;
  filePath: string;
  terminal: boolean;
}

/** Versioned mapping from this job onto one external Task/Queue/Run/Trace.
 * Recovery must reuse these IDs and must not rewrite historical values. */
export interface ExternalExecutionReceipt {
  taskId: string;
  queueId: string;
  runId: string;
  traceId: string;
}

export function emptyExternalExecution(): ExternalExecutionReceipt {
  return { taskId: '', queueId: '', runId: '', traceId: '' };
}

/** True once the provider has produced a durable external Task or Run
 * identity. External-route jobs must not complete from product lookup alone
 * until this holds. */
export function hasExternalIdentity(receipt: ExternalExecutionReceipt): boolean {
  return receipt.taskId.trim() !== '' || receipt.runId.trim() !== '';
}

/** Fill empty receipt fields from next; never rewrite a set identity. */
export function mergeExternalExecutionOnce(
  receipt: ExternalExecutionReceipt,
  next: ExternalExecutionReceipt
): ExternalExecutionReceipt {
  return {
    taskId: receipt.taskId.trim() === '' ? next.taskId.trim() : receipt.taskId,
    queueId: receipt.queueId.trim() === '' ? next.queueId.trim() : receipt.queueId,
    runId: receipt.runId.trim() === '' ? next.runId.trim() : receipt.runId,
    traceId: receipt.traceId.trim() === '' ? next.traceId.trim() : receipt.traceId
  };
}

export interface WriteReceipt {
  tenantId: string;
  operationId: string;
  idempotencyKey: string;
  definitionDigest: string;
  occurredAt: Date | null;
}

export function emptyWriteReceipt(tenantId = ''): WriteReceipt {
  return { tenantId, operationId: '', idempotencyKey: '', definitionDigest: '', occurredAt: null };
}

export interface ProductRef {
  kind: TargetKind;
  id: string;
  name: string;
  revision: string;
  definitionDigest: string;
}

/** Server-resolved, immutable input to a draft job. Acceptance references are
 * human assertions, not verified file contents. */
export interface ExperienceSnapshot {
  version: number;
  id: string;
  digest: string;
  tenantId: string;
  ownerUserId: string;
  matterId: string;
  rowVersion: number;
  factRevision: number;
  title: string;
  description: string;
  memory: string;
  memoryRevision: number;
  goals: ExperienceGoal[];
  acceptance: ExperienceAcceptance;
}

export interface ExperienceGoal {
  goalId: string;
  runId: string;
  checkpointVersion: number;
  goalRevision: number;
  goalDigest: string;
  bindingId: string;
  bindingRevision: number;
  bindingDigest: string;
  criteria: string[];
}

export interface ExperienceAcceptance {
  eventId: string;
  sequence: number;
  actorId: string;
  occurredAt: Date;
  summary: string;
  evidenceRefs: string[];
}

export interface ConversionJob {
  tenantId: string;
  id: string;
  ownerUserId: string;
  targetKind: TargetKind;
  prompt: string;
  experience: ExperienceSnapshot | null;
  status: JobStatus;
  sandboxId: string;
  serviceName: string;
  taskId: string;
  runId: string;
  agentId: string;
  collaborationId: string;
  grantId: string;
  route: ConversionRoute | '';
  reasonCode: string;
  policyRevisionId: string;
  policyDigest: string;
  agentSlotBindingRef: string;
  authoringPluginKey: string;
  externalExecution: ExternalExecutionReceipt;
  resultText: string;
  productId: string;
  productName: string;
  productRevision: string;
  writeReceipt: WriteReceipt;
  lastError: string;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  events: ConversionEvent[];
  /** Recovery lease (new in this port; legacy had pull-only recovery). Empty
   * owner + null deadline means unclaimed. */
  leaseOwner: string;
  leaseUntil: Date | null;
}

export function parseTargetKind(raw: string): TargetKind | null {
  const kind = raw.trim();
  return (TARGET_KINDS as readonly string[]).includes(kind) ? (kind as TargetKind) : null;
}

/**
 * Whether a retry under this job's idempotency key still describes the
 * original create. Different inputs that reuse the key must conflict.
 */
export function sameCreateInput(
  job: ConversionJob,
  kind: TargetKind,
  prompt: string,
  sandboxId: string,
  serviceName: string,
  experienceDigest = ''
): boolean {
  const actual = job.experience?.digest ?? '';
  return (
    job.targetKind === kind &&
    actual === experienceDigest &&
    job.prompt === prompt &&
    job.sandboxId.trim() === sandboxId.trim() &&
    job.serviceName.trim() === serviceName.trim()
  );
}

export type ConversionErrorKind =
  | 'invalid'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  | 'rate_limited'
  | 'unavailable'
  | 'unprocessable'
  | 'not_implemented'
  | 'internal';

/** HTTP status per error kind (legacy infrastructure/httpapi/problem.go). */
export const CONVERSION_ERROR_STATUS: Record<ConversionErrorKind, number> = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  rate_limited: 429,
  unavailable: 503,
  unprocessable: 422,
  not_implemented: 501,
  internal: 500
};

export type ConversionErrorCode =
  | 'authentication_required'
  | 'conversion_request_invalid'
  | 'conversion_target_kind_invalid'
  | 'conversion_prompt_invalid'
  | 'conversion_source_invalid'
  | 'conversion_source_too_large'
  | 'conversion_source_unavailable'
  | 'conversion_idempotency_key_invalid'
  | 'conversion_idempotency_conflict'
  | 'conversion_experience_invalid'
  | 'conversion_experience_changed'
  | 'conversion_experience_unavailable'
  | 'conversion_experience_not_accepted'
  | 'conversion_experience_too_large'
  | 'conversion_collaboration_unbound'
  | 'conversion_route_drift'
  | 'conversion_runtime_unbound'
  | 'workspace_session_unbound'
  | 'conversion_start_failed'
  | 'conversion_execution_failed'
  | 'conversion_product_unavailable'
  | 'conversion_job_not_found'
  | 'conversion_job_write'
  | 'conversion_unavailable';

/**
 * Application error mirroring the legacy apperr envelope: a stable code plus
 * a kind the HTTP layer maps to a status. Internal failure details never
 * enter the public contract.
 */
export class ConversionError extends Error {
  constructor(
    readonly kind: ConversionErrorKind,
    readonly code: ConversionErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ConversionError';
  }
}

export function unauthenticatedError(): ConversionError {
  return new ConversionError('unauthenticated', 'authentication_required', '请先登录。');
}

export function jobNotFoundError(): ConversionError {
  return new ConversionError('not_found', 'conversion_job_not_found', '转化任务不存在。');
}

/** Signals the receipt observer reports instead of a receipt (legacy
 * domain/job.go sentinel errors). */
export const CONSTRUCTION_CANCELLED = 'construction_cancelled';
export const EXTERNAL_CONSTRUCTION_FAILED = 'external_construction_failed';
export const CONSTRUCTION_WAITING_APPROVAL = 'construction_waiting_approval';

export class ConstructionSignal extends Error {
  constructor(
    readonly signal:
      | typeof CONSTRUCTION_CANCELLED
      | typeof EXTERNAL_CONSTRUCTION_FAILED
      | typeof CONSTRUCTION_WAITING_APPROVAL
  ) {
    super(signal);
    this.name = 'ConstructionSignal';
  }
}
