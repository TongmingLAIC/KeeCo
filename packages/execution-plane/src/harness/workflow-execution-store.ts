import { isDeepStrictEqual } from 'node:util';

export type WorkflowExecutionStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Per-workflow execution tallies for the workflow list. `active` counts
 *  non-terminal rows (pending + running); `failed` counts terminal failures. */
export interface WorkflowExecutionUsage {
  total: number;
  failed: number;
  active: number;
}
export interface WorkflowExecutionRecord {
  id: string;
  tenantId: string;
  workflowId: string;
  runtimeAuthority: string;
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  workflowPlanDigest: string;
  triggerId: string;
  triggerKind: string;
  createdBy: string;
  input: unknown;
  status: WorkflowExecutionStatus;
  agentRunId: string;
  claimedAt: string | null;
  claimedBy: string;
  cancelRequestedAt: string | null;
  deadline: string | null;
  failureCode: string;
  output: unknown;
  outputDigest: string;
  deliveryKey: string;
  parentRunId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface CreateWorkflowExecution {
  tenantId: string;
  workflowId: string;
  runtimeAuthority: 'debug' | 'production';
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  workflowPlanDigest: string;
  triggerId: string;
  triggerKind: string;
  createdBy: string;
  input: unknown;
  deliveryKey?: string;
  parentRunId?: string;
}
export type WorkflowExecutionClaim = Pick<
  WorkflowExecutionRecord,
  'id' | 'tenantId' | 'claimedAt' | 'claimedBy'
>;
export interface WorkflowExecutionOutcome {
  tenantId: string;
  id: string;
  expectedVersion: number;
  status: 'succeeded' | 'failed' | 'cancelled';
  output?: unknown;
  outputDigest?: string;
  failureCode?: string;
}
export interface WorkflowExecutionListFilter {
  beforeId?: string | undefined;
  runtimeRevisionId?: string | undefined;
  status?: 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | undefined;
}
/** Persistence only. Admission, execution and terminal facts belong to the shared runtime. */
export interface WorkflowExecutionStore {
  create(
    input: CreateWorkflowExecution
  ): Promise<{ execution: WorkflowExecutionRecord; created: boolean }>;
  get(tenantId: string, id: string): Promise<WorkflowExecutionRecord | null>;
  listOwned(
    tenantId: string,
    userId: string,
    limit: number,
    filter?: WorkflowExecutionListFilter
  ): Promise<WorkflowExecutionRecord[]>;
  findDelivery(tenantId: string, deliveryKey: string): Promise<WorkflowExecutionRecord | null>;
  countSubtasks(tenantId: string, parentRunId: string): Promise<number>;
  /** Tally executions per workflow for a bounded set of workflow ids. Ids with
   *  no executions are absent from the map; callers treat that as zero. */
  usageByWorkflow(
    tenantId: string,
    workflowIds: readonly string[]
  ): Promise<Map<string, WorkflowExecutionUsage>>;
  claimPending(input: {
    workerId: string;
    now?: Date;
    staleClaimMs: number;
    limit: number;
  }): Promise<WorkflowExecutionRecord[]>;
  attachRun(claim: WorkflowExecutionClaim, runId: string): Promise<boolean>;
  finishClaim(
    claim: WorkflowExecutionClaim,
    outcome: { status: 'failed' | 'cancelled'; failureCode?: string }
  ): Promise<boolean>;
  listActive(limit: number, beforeId?: string): Promise<WorkflowExecutionRecord[]>;
  listCancellationRequests(limit: number, afterId?: string): Promise<WorkflowExecutionRecord[]>;
  requestCancel(tenantId: string, id: string): Promise<WorkflowExecutionRecord | null>;
  settle(outcome: WorkflowExecutionOutcome): Promise<boolean>;
}

export function workflowExecutionRecord(row: Record<string, unknown>): WorkflowExecutionRecord {
  const iso = (value: unknown): string =>
    value instanceof Date ? value.toISOString() : String(value ?? '');
  const json = (value: unknown) =>
    typeof value === 'string' ? (JSON.parse(value) as unknown) : (value ?? null);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    workflowId: String(row.workflow_id),
    runtimeAuthority: String(row.runtime_authority ?? 'production'),
    runtimeRevisionId: String(row.runtime_revision_id ?? ''),
    runtimeRevisionDigest: String(row.runtime_revision_digest ?? ''),
    workflowPlanDigest: String(row.workflow_plan_digest ?? ''),
    triggerId: String(row.trigger_id ?? ''),
    triggerKind: String(row.trigger_kind ?? 'manual'),
    createdBy: String(row.created_by ?? ''),
    input: json(row.input),
    status: String(row.status) as WorkflowExecutionStatus,
    agentRunId: String(row.agent_run_id ?? ''),
    claimedAt: row.claimed_at == null ? null : iso(row.claimed_at),
    claimedBy: String(row.claimed_by ?? ''),
    cancelRequestedAt: row.cancel_requested_at == null ? null : iso(row.cancel_requested_at),
    deadline: row.deadline == null ? null : iso(row.deadline),
    failureCode: String(row.failure_code ?? ''),
    output: json(row.output),
    outputDigest: String(row.output_digest ?? ''),
    deliveryKey: String(row.delivery_key ?? ''),
    parentRunId: String(row.parent_run_id ?? ''),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

export function replayWorkflowExecution(
  execution: WorkflowExecutionRecord | null,
  input: CreateWorkflowExecution
): { execution: WorkflowExecutionRecord; created: false } {
  const fields = [
    'tenantId',
    'workflowId',
    'runtimeAuthority',
    'runtimeRevisionId',
    'runtimeRevisionDigest',
    'workflowPlanDigest',
    'triggerId',
    'triggerKind',
    'createdBy'
  ] as const;
  if (
    !execution ||
    fields.some((field) => execution[field] !== input[field]) ||
    execution.deliveryKey !== (input.deliveryKey ?? '') ||
    execution.parentRunId !== (input.parentRunId ?? '') ||
    !isDeepStrictEqual(execution.input, JSON.parse(JSON.stringify(input.input ?? null)))
  )
    throw Object.assign(new Error('Workflow delivery key belongs to a different request'), {
      code: 'workflow_execution_idempotency_conflict'
    });
  return { execution, created: false };
}
export function assertWorkflowClaimOptions(input: {
  workerId: string;
  now?: Date;
  staleClaimMs: number;
  limit: number;
}): void {
  if (
    !input.workerId.trim() ||
    (input.now !== undefined && !Number.isFinite(input.now.getTime())) ||
    !Number.isSafeInteger(input.staleClaimMs) ||
    input.staleClaimMs < 1 ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 1000
  )
    throw new Error('Invalid workflow claim options');
}
