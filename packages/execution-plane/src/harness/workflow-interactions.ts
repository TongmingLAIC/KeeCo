import { createHash } from 'node:crypto';
import { GraphWaitInteractions } from './graph-waits.js';
import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import { SqlWorkflowInteractionStore } from './workflow-interactions-sql.js';
import type {
  WorkflowInteractionStore,
  WorkflowExecutionAttention,
  WorkflowWaitRecord,
  WorkflowWaitUpdate,
  WorkflowEffectRecord,
  WorkflowEffectResolution
} from './workflow-interaction-store.js';
import type { CallRecord, RunRecord } from '@keeco/agent-runtime';
import {
  parseGraphValue,
  type GraphValue,
  type GraphNodeRequest,
  type GraphPortPollResult
} from '@keeco/agent-runtime/graph';

export class WorkflowInteractionError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
const refused = (code: string, message: string): never => {
  throw new WorkflowInteractionError(code, message);
};
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)])
    );
  return value;
}
export const workflowDigest = (value: unknown): string =>
  `sha256:${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}`;
function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192)
    return refused('workflow_interaction_invalid', `${name} must be nonempty text`);
  return value;
}
export function projectNodeOutputs(request: GraphNodeRequest, value: GraphValue): GraphValue {
  return {
    kind: 'object',
    fields: Object.fromEntries(
      request.node.outputs.map((output) => [
        output.name,
        value.kind === 'object' && Object.hasOwn(value.fields, output.name)
          ? value.fields[output.name]!
          : value
      ])
    )
  };
}
const valueOf = (value: unknown): GraphValue => parseGraphValue(JSON.stringify(value));

/** Subordinate interaction facts. Only the ordinary Run/Graph CAS advances execution. */
export class StoredWorkflowInteractions {
  constructor(
    private readonly store: WorkflowInteractionStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async poll(
    request: GraphNodeRequest,
    run: RunRecord,
    call?: CallRecord,
    context?: { deadlineAt: Date }
  ): Promise<GraphPortPollResult | null> {
    if (call?.status === 'unknown') {
      const resolution = await this.store.resolution(run.tenantId, run.id, {
        callId: call.id,
        generation: call.generation
      });
      if (!resolution) return { kind: 'waiting' };
      if (resolution.outcome === 'confirmed_not_applied')
        return {
          kind: 'ready',
          outcome: 'failed',
          code: 'workflow_effect_not_applied',
          message: resolution.reason
        };
      return {
        kind: 'ready',
        outcome: 'succeeded',
        outputs: projectNodeOutputs(request, valueOf(resolution.result)),
        port: 'success'
      };
    }
    if (call) return null;
    return new GraphWaitInteractions(this.store, this.now).poll(request, run, call, context);
  }
  private async execution(tenantId: string, executionId: string) {
    const row = await this.store.execution(tenantId, executionId);
    return row ?? refused('workflow_interaction_not_found', 'Execution not found');
  }
  private waitView(row: WorkflowWaitRecord, executionId: string): Record<string, unknown> {
    return {
      id: row.id,
      executionId,
      nodeRunId: row.request_key,
      ...(row.configuration.nodeI18n ? { i18n: row.configuration.nodeI18n } : {}),
      ...(typeof row.configuration.nodeDisplayName === 'string'
        ? { displayName: row.configuration.nodeDisplayName }
        : {}),
      pathId: row.path_id,
      kind: row.kind,
      subscriptionKey: row.configuration.eventType ?? row.id,
      status: row.status,
      notBefore: row.not_before.toISOString(),
      deadline: row.deadline.toISOString(),
      hasSignalDigest: row.signal_digest !== null,
      requiresAnswer: row.node_kind === 'Question',
      ...(row.node_kind === 'Question'
        ? {
            question: row.configuration.prompt,
            options: row.configuration.options,
            ...(typeof row.payload?.answer === 'string' ? { answer: row.payload.answer } : {})
          }
        : {}),
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    };
  }
  private humanView(row: WorkflowWaitRecord, executionId = ''): Record<string, unknown> {
    return {
      ...this.waitView(row, executionId),
      policyRef: row.configuration.policyRef,
      approverUserIds: row.configuration.approverUserIds ?? [],
      approvalMode: row.configuration.approvalMode ?? 'any',
      decisionCount: row.decisions.length,
      status: row.status === 'signalled' ? 'approved' : row.status,
      hasDecision: row.decisions.length > 0,
      decidedBy: row.decided_by ?? ''
    };
  }
  private pending(row: WorkflowWaitRecord, version: unknown, now: Date) {
    if (
      row.run_status !== 'running' ||
      row.status !== 'pending' ||
      row.deadline <= now ||
      !Number.isSafeInteger(version) ||
      row.version !== version
    )
      refused('workflow_interaction_conflict', 'Interaction version or status changed');
  }
  private updated(
    row: WorkflowWaitRecord,
    update: WorkflowWaitUpdate,
    now: Date
  ): WorkflowWaitRecord {
    return { ...row, ...update, version: row.version + 1, updated_at: now };
  }
  async signal(
    tenantId: string,
    executionId: string,
    userId: string,
    body: Record<string, unknown>,
    answer = false
  ): Promise<Record<string, unknown>> {
    const execution = await this.execution(tenantId, executionId);
    const id = requireText(body.waitSubscriptionId, 'waitSubscriptionId');
    // One retry only to recognize an identical concurrent write after a CAS loss.
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.store.wait(tenantId, id);
      if (!row || row.run_id !== execution.runId)
        return refused('workflow_interaction_not_found', 'Wait not found');
      if (
        row.node_kind === 'HumanApproval' ||
        (answer ? row.node_kind !== 'Question' : row.node_kind === 'Question')
      )
        return refused('workflow_interaction_invalid', 'Use the matching decision/answer endpoint');
      const payload = answer
        ? { answer: requireText(body.answer, 'answer') }
        : (body.payload ?? { signalKey: requireText(body.signalKey, 'signalKey') });
      const digest = workflowDigest(payload),
        key = answer ? digest : requireText(body.signalKey, 'signalKey');
      if (!answer && requireText(body.signalDigest, 'signalDigest') !== digest)
        return refused('workflow_interaction_invalid', 'Signal digest does not match payload');
      if (
        answer &&
        row.configuration.options?.length &&
        !row.configuration.options.includes((payload as { answer: string }).answer)
      )
        return refused('workflow_interaction_invalid', 'Answer is outside the declared options');
      if (row.signal_key === key && row.signal_digest === digest)
        return this.waitView(row, executionId);
      const now = this.now();
      this.pending(row, body.expectedVersion, now);
      const update: WorkflowWaitUpdate = {
        status: 'signalled',
        payload: payload as Record<string, unknown>,
        signal_key: key,
        signal_digest: digest,
        decisions: row.decisions,
        decided_by: userId
      };
      if (await this.store.updateWait(row, update, now))
        return this.waitView(this.updated(row, update, now), executionId);
    }
    return refused('workflow_interaction_conflict', 'Wait changed during signal');
  }
  async decide(
    tenantId: string,
    userId: string,
    taskId: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.store.wait(tenantId, taskId);
      if (!row) return refused('workflow_interaction_not_found', 'Task not found');
      if (row.node_kind !== 'HumanApproval')
        return refused('workflow_interaction_invalid', 'Not an approval task');
      const config = row.configuration;
      if (!config.approverUserIds?.includes(userId))
        return refused('workflow_interaction_forbidden', 'User is not a declared approver');
      if (typeof body.approved !== 'boolean')
        return refused('workflow_interaction_invalid', 'approved must be boolean');
      const key = requireText(body.decisionKey, 'decisionKey'),
        digest = workflowDigest({ approved: body.approved });
      if (requireText(body.decisionDigest, 'decisionDigest') !== digest)
        return refused('workflow_interaction_invalid', 'Decision digest mismatch');
      const existing = row.decisions.find(
        (decision) => decision.userId === userId || decision.key === key
      );
      if (existing) {
        if (existing.userId !== userId || existing.key !== key || existing.digest !== digest)
          return refused('workflow_interaction_conflict', 'Decision identity conflicts');
        return this.humanView(row, row.execution_id);
      }
      const now = this.now();
      this.pending(row, body.expectedVersion, now);
      const decisions = [...row.decisions, { userId, key, digest, approved: body.approved }];
      const approved =
        body.approved &&
        (config.approvalMode !== 'all' ||
          config.approverUserIds.every((id) =>
            decisions.some((decision) => decision.userId === id && decision.approved)
          ));
      const update: WorkflowWaitUpdate = {
        status: !body.approved ? 'rejected' : approved ? 'signalled' : 'pending',
        payload: row.payload,
        signal_key: row.signal_key,
        signal_digest: row.signal_digest,
        decisions,
        decided_by: userId
      };
      if (await this.store.updateWait(row, update, now))
        return this.humanView(this.updated(row, update, now), row.execution_id);
    }
    return refused('workflow_interaction_conflict', 'Task changed during decision');
  }
  private canAttest(call: WorkflowEffectRecord) {
    return (
      call.status === 'unknown' &&
      call.side_effect !== 'none' &&
      Boolean(call.provider_ref) &&
      !call.resolved_outcome &&
      !call.attestation &&
      call.generation === call.lease_generation &&
      ['running', 'failed', 'canceled'].includes(call.run_status)
    );
  }
  async effectCandidate(
    tenantId: string,
    executionId: string,
    callId: string,
    evidenceOnly = false
  ): Promise<Record<string, unknown>> {
    const execution = await this.execution(tenantId, executionId),
      call = await this.store.effect(tenantId, execution.runId, callId);
    if (
      !call ||
      call.status !== 'unknown' ||
      call.resolved_outcome ||
      (evidenceOnly && !this.canAttest(call))
    )
      return refused('workflow_interaction_not_found', 'Unknown effect not found');
    return {
      effectId: call.id,
      effectKey: call.id,
      status: 'unknown',
      version: call.attempt_count,
      fenceToken: call.generation,
      requestDigest: workflowDigest(call.input),
      providerRef: call.provider_ref,
      attemptNumber: call.attempt_count,
      failureCode: call.error?.code ?? 'unknown_side_effect'
    };
  }
  async resolveEffect(
    tenantId: string,
    executionId: string,
    userId: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    return this.saveEffectEvidence(tenantId, executionId, userId, body, false);
  }
  async attestation(tenantId: string, executionId: string, callId: string) {
    const execution = await this.execution(tenantId, executionId);
    const call = await this.store.effect(tenantId, execution.runId, callId);
    const receipt =
      call &&
      (await this.store.resolution(
        tenantId,
        execution.runId,
        { callId, generation: call.generation },
        true
      ));
    if (!receipt) return refused('workflow_interaction_not_found', 'Attestation not found');
    return this.resolutionView(receipt, false, true);
  }
  async recordAttestation(
    tenantId: string,
    executionId: string,
    userId: string,
    body: Record<string, unknown>
  ) {
    return this.saveEffectEvidence(tenantId, executionId, userId, body, true);
  }
  private async saveEffectEvidence(
    tenantId: string,
    executionId: string,
    userId: string,
    body: Record<string, unknown>,
    evidenceOnly: boolean
  ) {
    const execution = await this.execution(tenantId, executionId),
      callId = requireText(body.effectKey, 'effectKey'),
      key = requireText(body.resolutionKey, 'resolutionKey');
    const outcome = body.outcome;
    if (outcome !== 'confirmed_applied' && outcome !== 'confirmed_not_applied')
      return refused('workflow_interaction_invalid', 'Invalid resolution outcome');
    const receiptRef = requireText(body.receiptRef, 'receiptRef'),
      reason = requireText(body.reason, 'reason'),
      result = body.result ?? null,
      receiptDigest = requireText(body.receiptDigest, 'receiptDigest');
    if (
      !evidenceOnly &&
      outcome === 'confirmed_applied' &&
      (result === null || workflowDigest(result) !== receiptDigest)
    )
      return refused(
        'workflow_interaction_invalid',
        'Applied resolution needs result bytes matching receiptDigest'
      );
    if (evidenceOnly && body.result !== undefined)
      return refused(
        'workflow_interaction_invalid',
        'An attestation cannot supply an execution result'
      );
    const intentDigest = workflowDigest(evidenceOnly ? { userId, body } : body);
    for (let attempt = 0; attempt < 2; attempt++) {
      const replay = await this.store.resolution(tenantId, execution.runId, { key }, evidenceOnly);
      if (replay) {
        if (replay.intent_digest !== intentDigest)
          return refused('workflow_interaction_conflict', 'Resolution key conflicts');
        return this.resolutionView(replay, false, evidenceOnly);
      }
      const call = await this.store.effect(tenantId, execution.runId, callId);
      if (
        !call ||
        !call.provider_ref ||
        call.status !== 'unknown' ||
        (evidenceOnly ? !this.canAttest(call) : call.run_status !== 'running') ||
        call.lease_generation !== call.generation ||
        call.attempt_count !== body.expectedVersion ||
        call.generation !== body.expectedFenceToken ||
        workflowDigest(call.input) !== body.expectedRequestDigest ||
        call.provider_ref !== body.expectedProviderRef
      ) {
        // A concurrent writer may have committed this same key after our first lookup.
        if (attempt === 0) continue;
        return refused(
          'workflow_interaction_conflict',
          'Effect identity, version or fence changed'
        );
      }
      const resolution: WorkflowEffectResolution = {
        tenant_id: tenantId,
        run_id: execution.runId,
        call_id: callId,
        generation: call.generation,
        resolution_key: key,
        intent_digest: intentDigest,
        outcome,
        request_digest: workflowDigest(call.input),
        provider_ref: call.provider_ref,
        receipt_ref: receiptRef,
        receipt_digest: receiptDigest,
        result,
        reason,
        resolved_by: userId,
        created_at: this.now()
      };
      if (await this.store.insertResolution(call, resolution, evidenceOnly))
        return this.resolutionView(resolution, true, evidenceOnly);
    }
    return refused('workflow_interaction_conflict', 'Resolution identity or effect changed');
  }
  private resolutionView(row: WorkflowEffectResolution, created: boolean, evidenceOnly: boolean) {
    return {
      created,
      effect: {
        effectKey: row.call_id,
        ...(evidenceOnly ? {} : { status: row.outcome, version: 1 }),
        fenceToken: row.generation,
        requestDigest: row.request_digest,
        providerRef: row.provider_ref
      },
      resolution: {
        resolutionKey: row.resolution_key,
        outcome: row.outcome,
        ...(evidenceOnly ? {} : { effectVersion: 1 }),
        receiptRef: row.receipt_ref,
        receiptDigest: row.receipt_digest,
        resolvedByUserId: row.resolved_by,
        reason: row.reason,
        createdAt: row.created_at.toISOString()
      }
    };
  }
  async attention(
    tenantId: string,
    userId: string,
    executionIds: string[]
  ): Promise<Map<string, WorkflowExecutionAttention>> {
    const result = new Map(
      executionIds.map((id) => [id, { approvals: 0, questions: 0, actionable: 0 }])
    );
    for (const wait of await this.store.pendingHumanWaits(
      tenantId,
      userId,
      executionIds,
      this.now()
    )) {
      const attention = result.get(wait.execution_id);
      if (!attention) continue;
      if (wait.node_kind === 'Question') {
        attention.questions++;
        attention.actionable++;
      } else {
        attention.approvals++;
        if (
          wait.configuration.approverUserIds?.includes(userId) &&
          !wait.decisions.some((decision) => decision.userId === userId)
        )
          attention.actionable++;
      }
    }
    return result;
  }

  async observe(
    tenantId: string,
    executionId: string,
    runId: string
  ): Promise<{
    waits: Record<string, unknown>[];
    humanTasks: Record<string, unknown>[];
    effects: Record<string, unknown>[];
  }> {
    // Never let a caller combine one execution's presentation ID with another Run's facts.
    const execution = await this.execution(tenantId, executionId);
    if (execution.runId !== runId)
      return refused('workflow_interaction_not_found', 'Execution not found');
    const { waits, effects } = await this.store.observe(tenantId, runId, this.now());
    return {
      waits: waits
        .filter((row) => row.node_kind !== 'HumanApproval')
        .map((row) => this.waitView(row, executionId)),
      humanTasks: waits
        .filter((row) => row.node_kind === 'HumanApproval')
        .map((row) => this.humanView(row, executionId)),
      effects: effects.map((row) => ({
        id: row.id,
        nodeRunId: row.id,
        effectKey: row.id,
        class: row.side_effect,
        canAttest: this.canAttest(row),
        status: row.resolved_outcome ?? row.status,
        ...(row.attestation ? { attestation: row.attestation } : {}),
        requestDigest: workflowDigest(row.input),
        hasResult: row.result !== null,
        attemptNumber: row.attempt_count,
        version: row.attempt_count,
        failureCode: row.error?.code,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString()
      }))
    };
  }
}

/** Existing PostgreSQL composition entry; the domain behavior above is storage-neutral. */
export class WorkflowInteractions extends StoredWorkflowInteractions {
  constructor(pool: Pool, now?: () => Date) {
    super(new SqlWorkflowInteractionStore(postgresEngine(pool, { detached: true })), now);
  }
}
