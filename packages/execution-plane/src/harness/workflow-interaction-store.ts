import type { GraphWaitFacts, GraphWaitPersistence } from './graph-waits.js';

export interface WorkflowWaitDecision {
  userId: string;
  key: string;
  digest: string;
  approved: boolean;
}
export interface WorkflowWaitRecord extends Omit<GraphWaitFacts, 'input'> {
  /** Historical adapters stored either encoded graph values or ordinary JSON. */
  input: unknown;
  status: string;
  configuration: Record<string, unknown> & {
    approverUserIds?: string[];
    options?: string[];
    approvalMode?: string;
  };
  payload: Record<string, unknown> | null;
  signal_key: string | null;
  signal_digest: string | null;
  decisions: WorkflowWaitDecision[];
  decided_by: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  run_status: string;
  execution_id: string;
}
export interface WorkflowWaitUpdate {
  status: string;
  payload: Record<string, unknown> | null;
  signal_key: string | null;
  signal_digest: string | null;
  decisions: WorkflowWaitDecision[];
  decided_by: string;
}
export interface WorkflowEffectRecord {
  id: string;
  tenant_id: string;
  run_id: string;
  status: string;
  run_status: string;
  generation: number;
  lease_generation: number;
  attempt_count: number;
  provider_ref: string | null;
  input: unknown;
  result: unknown;
  error: { code?: string } | null;
  side_effect: string;
  resolved_outcome: string | null;
  attestation: {
    outcome: string;
    reason: string;
    receiptRef: string;
    decidedBy: string;
    decidedAt: string;
  } | null;
  created_at: Date;
  updated_at: Date;
}
export interface WorkflowEffectResolution {
  tenant_id: string;
  run_id: string;
  call_id: string;
  generation: number;
  resolution_key: string;
  intent_digest: string;
  outcome: 'confirmed_applied' | 'confirmed_not_applied';
  request_digest: string;
  provider_ref: string;
  receipt_ref: string;
  receipt_digest: string;
  result: unknown;
  reason: string;
  resolved_by: string;
  created_at: Date;
}
export interface WorkflowExecutionAttention {
  approvals: number;
  questions: number;
  actionable: number;
}
/** Persistence/CAS only. No adapter decides approval policy or accepts an external receipt. */
export interface WorkflowInteractionStore extends GraphWaitPersistence {
  execution(tenantId: string, executionId: string): Promise<{ runId: string } | null>;
  wait(tenantId: string, id: string): Promise<WorkflowWaitRecord | null>;
  /** Atomically recheck Run running/current graph request, wait version and deadline before changing subordinate facts. */
  updateWait(expected: WorkflowWaitRecord, update: WorkflowWaitUpdate, now: Date): Promise<boolean>;
  effect(tenantId: string, runId: string, callId: string): Promise<WorkflowEffectRecord | null>;
  resolution(
    tenantId: string,
    runId: string,
    identity: { key: string } | { callId: string; generation: number },
    evidenceOnly?: boolean
  ): Promise<WorkflowEffectResolution | null>;
  /** Atomically verify live Run/Call generation, attempt, provider and unknown status. */
  insertResolution(
    expected: WorkflowEffectRecord,
    resolution: WorkflowEffectResolution,
    evidenceOnly?: boolean
  ): Promise<boolean>;
  /** Current unexpired human waits for owned executions, read in one bounded batch. */
  pendingHumanWaits(
    tenantId: string,
    userId: string,
    executionIds: string[],
    now: Date
  ): Promise<WorkflowWaitRecord[]>;
  observe(
    tenantId: string,
    runId: string,
    now: Date
  ): Promise<{ waits: WorkflowWaitRecord[]; effects: WorkflowEffectRecord[] }>;
}

const date = (value: unknown): Date =>
  value instanceof Date ? value : new Date(value as string | number);
// Stores read JSON columns as their text.
const json = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : value);
export function workflowWaitRecord(raw: Record<string, unknown>): WorkflowWaitRecord {
  return {
    id: String(raw.id),
    tenant_id: String(raw.tenant_id),
    run_id: String(raw.run_id),
    request_key: String(raw.request_key),
    node_id: String(raw.node_id),
    node_kind: String(raw.node_kind),
    path_id: String(raw.path_id),
    kind: String(raw.kind),
    status: String(raw.status),
    not_before: date(raw.not_before),
    deadline: date(raw.deadline),
    configuration: json(raw.configuration) as WorkflowWaitRecord['configuration'],
    input: json(raw.input),
    payload: (json(raw.payload) ?? null) as WorkflowWaitRecord['payload'],
    signal_key: raw.signal_key == null ? null : String(raw.signal_key),
    signal_digest: raw.signal_digest == null ? null : String(raw.signal_digest),
    decisions: (json(raw.decisions) ?? []) as WorkflowWaitDecision[],
    decided_by: raw.decided_by == null ? null : String(raw.decided_by),
    version: Number(raw.version),
    created_at: date(raw.created_at),
    updated_at: date(raw.updated_at),
    run_status: String(raw.run_status ?? ''),
    execution_id: String(raw.execution_id ?? '')
  };
}
export function workflowEffectRecord(raw: Record<string, unknown>): WorkflowEffectRecord {
  return {
    id: String(raw.id),
    tenant_id: String(raw.tenant_id),
    run_id: String(raw.run_id),
    status: String(raw.status),
    run_status: String(raw.run_status),
    generation: Number(raw.generation),
    lease_generation: Number(raw.lease_generation),
    attempt_count: Number(raw.attempt_count),
    provider_ref: raw.provider_ref == null ? null : String(raw.provider_ref),
    input: json(raw.input),
    result: json(raw.result) ?? null,
    error: (json(raw.error) ?? null) as WorkflowEffectRecord['error'],
    side_effect: String(raw.side_effect),
    attestation:
      raw.attested_outcome == null
        ? null
        : {
            outcome: String(raw.attested_outcome),
            reason: String(raw.attested_reason),
            receiptRef: String(raw.attested_receipt),
            decidedBy: String(raw.attested_by),
            decidedAt: date(raw.attested_at).toISOString()
          },
    resolved_outcome: raw.resolved_outcome == null ? null : String(raw.resolved_outcome),
    created_at: date(raw.created_at),
    updated_at: date(raw.updated_at)
  };
}
export function workflowEffectResolution(raw: Record<string, unknown>): WorkflowEffectResolution {
  return {
    tenant_id: String(raw.tenant_id),
    run_id: String(raw.run_id),
    call_id: String(raw.call_id),
    generation: Number(raw.generation),
    resolution_key: String(raw.resolution_key),
    intent_digest: String(raw.intent_digest),
    outcome: raw.outcome as WorkflowEffectResolution['outcome'],
    request_digest: String(raw.request_digest),
    provider_ref: String(raw.provider_ref),
    receipt_ref: String(raw.receipt_ref),
    receipt_digest: String(raw.receipt_digest),
    result: json(raw.result) ?? null,
    reason: String(raw.reason),
    resolved_by: String(raw.resolved_by),
    created_at: date(raw.created_at)
  };
}
