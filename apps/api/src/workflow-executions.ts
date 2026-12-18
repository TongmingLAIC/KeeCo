import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { AgentPlatformStore } from '@keeco/plugins/agents';
import type {
  WorkflowRuntime,
  WorkflowExecutionStore,
  WorkflowExecutionRecord,
  WorkflowExecutionAttention
} from '@keeco/execution-plane';
import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import { managementRequestContext } from './management-credentials.js';

type Actor = { tenantId: string; userId: string };
export interface WorkflowExecutionRouteOptions {
  executions: WorkflowExecutionStore;
  platform: AgentPlatformStore;
  workflowRuntime?: WorkflowRuntime | null;
  wakeWorkflow?: () => void;
  canRunWorkflow?(actor: Actor, workflowId: string, createdBy: string): Promise<boolean>;
  pendingAttestations?: (actor: Actor, executionIds: string[]) => Promise<Map<string, number>>;
  receiptMetadata?: (
    actor: Actor,
    id: string
  ) => Promise<{ digest: string; name?: string; sizeBytes?: number }>;
  authorize(actor: Actor, permission: string): Promise<boolean>;
  resolveActor(request: FastifyRequest): Actor | null | Promise<Actor | null>;
  /** Resolve the account-owned installation and recheck its current resource authority. */
  resolveInstallation?(
    request: FastifyRequest,
    id: string,
    version: number
  ): Promise<{ workflowId: string; runtimeRevisionId: string }>;
  /** Host verifies the current session membership before exposing a link. */
  sessionId?(actor: Actor, execution: WorkflowExecutionRecord): Promise<string | null>;
}

const executionListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().trim().min(1).max(256).optional(),
  runtimeRevisionId: z.string().trim().min(1).max(256).optional(),
  status: z.enum(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled']).optional()
});

const admissionBody = z
  .object({
    workflowId: z.string().trim().max(256).optional(),
    workflow_id: z.string().trim().max(256).optional(),
    runtimeRevisionId: z.string().trim().max(256).optional(),
    installationId: z.string().trim().min(1).max(256).optional(),
    installationVersion: z.number().int().positive().max(2147483646).optional(),
    deliveryKey: z.string().max(512).optional(),
    triggerId: z.string().trim().max(256).optional(),
    kind: z.string().trim().max(256).optional(),
    payload: z.unknown()
  })
  .refine((body) => {
    if (body.payload === undefined) return false;
    if (body.installationId !== undefined)
      return (
        body.installationVersion !== undefined &&
        body.workflowId === undefined &&
        body.workflow_id === undefined &&
        body.runtimeRevisionId === undefined
      );
    return (
      body.installationVersion === undefined &&
      Boolean(body.workflowId || body.workflow_id || body.runtimeRevisionId)
    );
  });

/** Observation result's execution projection → the wire view (camelCase). */
function wfExecWireOf(execution: {
  id: string;
  tenantId: string;
  workflowId: string;
  runtimeAuthority: string;
  runtimeRevisionId: string;
  runtimeRevisionDigest: string;
  workflowPlanDigest: string;
  triggerId: string;
  triggerKind: string;
  status: string;
  cancelRequestedAt: string | null;
  deadline?: string | null;
  failureCode: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}): Record<string, unknown> {
  const status =
    execution.status === 'pending'
      ? 'queued'
      : execution.status === 'running' && execution.cancelRequestedAt !== null
        ? 'cancelling'
        : execution.status;
  return {
    id: execution.id,
    tenantId: execution.tenantId,
    workflowId: execution.workflowId,
    deliveryId: execution.id,
    runtimeRevisionId: execution.runtimeRevisionId,
    runtimeAuthority: execution.runtimeAuthority,
    runtimeRevisionDigest: execution.runtimeRevisionDigest,
    workflowPlanDigest: execution.workflowPlanDigest,
    triggerId: execution.triggerId,
    triggerKind: execution.triggerKind,
    rootExecutionId: execution.id,
    depth: 0,
    status,
    deadline: execution.deadline ?? null,
    cancelRequestedAt: execution.cancelRequestedAt,
    failureCode: execution.failureCode,
    version: execution.version,
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt
  };
}

const ADMISSION_STATUS: Record<string, number> = {
  workflow_installation_not_found: 404,
  workflow_installation_conflict: 409,
  workflow_installation_removed: 409,
  workflow_installation_not_authorized: 403,
  workflow_release_not_found: 404,
  agent_binding_drift: 409,
  workflow_not_found: 404,
  workflow_runtime_revision_not_found: 404,
  agent_installation_not_found: 404,
  agent_release_revoked: 409,
  workflow_idempotency_conflict: 409,
  workflow_execution_idempotency_conflict: 409,
  agent_graph_unsupported: 422,
  workflow_node_kind_unsupported: 422,
  model_dependency_unavailable: 422,
  workflow_input_invalid: 422,
  workflow_node_input_invalid: 422,
  workflow_node_output_invalid: 422,
  workflow_admission_failed: 500
};

export function registerWorkflowExecutionRoutes(
  app: FastifyInstance,
  options: WorkflowExecutionRouteOptions
): void {
  const { executions, platform, authorize, resolveActor, workflowRuntime } = options;

  const managedBase = '/api/v1/observability/workflows';
  const isManaged = (request: FastifyRequest) => request.routeOptions.url?.startsWith(managedBase);
  const observedGet = (suffix: string, handler: RouteHandlerMethod) => {
    app.get('/api/runtime/v1/executions' + suffix, handler);
    app.get(managedBase + suffix, handler);
  };
  const requirePermission = async (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = await resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    if (isManaged(request)) {
      const scope = managementRequestContext.getStore()?.scope;
      if (!scope?.tenantId || actor.tenantId !== scope.tenantId || actor.userId !== scope.userId) {
        reply.code(403).send({ error: { code: 'management_scope_mismatch' } });
        return null;
      }
      permission = 'agent.manage';
    }
    if (!(await authorize(actor, permission))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  const sendAdmissionError = (error: unknown, reply: FastifyReply): boolean => {
    const code = String((error as { code?: unknown }).code ?? '');
    const status = ADMISSION_STATUS[code];
    if (status === undefined) return false;
    reply.code(status).send({
      error: {
        code,
        message: error instanceof Error ? error.message : 'workflow admission refused'
      }
    });
    return true;
  };

  const ownedExecution = async (actor: Actor, id: string, reply: FastifyReply) => {
    const row = await executions.get(actor.tenantId, id);
    if (!row || row.createdBy !== actor.userId) {
      reply.code(404).send({ error: { code: 'not_found', message: 'Execution not found.' } });
      return null;
    }
    return row;
  };
  const wire = async (
    actor: Actor,
    row: WorkflowExecutionRecord,
    attention?: WorkflowExecutionAttention
  ) => {
    const sessionId = await options.sessionId?.(actor, row);
    const currentAttention =
      attention ??
      (await workflowRuntime?.attention(actor.tenantId, actor.userId, [row.id]))?.get(row.id);
    return {
      ...wfExecWireOf(row),
      ...(sessionId ? { sessionId } : {}),
      ...(currentAttention ? { attention: currentAttention } : {})
    };
  };

  // ==================== workflow executions ====================
  observedGet('', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const parsed = executionListQuery.safeParse(request.query);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: 'Invalid execution list query.' } });
    const { limit, cursor, ...filter } = parsed.data;
    if (cursor && !(await ownedExecution(actor, cursor, reply))) return reply;
    const rows = await executions.listOwned(actor.tenantId, actor.userId, limit + 1, {
      ...filter,
      beforeId: cursor
    });
    const items = rows.slice(0, limit);
    const attention = await workflowRuntime?.attention(
      actor.tenantId,
      actor.userId,
      items.map((row) => row.id)
    );
    const pending =
      isManaged(request) && options.pendingAttestations
        ? await options.pendingAttestations(
            actor,
            items.map((r) => r.id)
          )
        : null;
    return reply.send({
      items: await Promise.all(
        items.map(async (row) => ({
          ...(await wire(actor, row, attention?.get(row.id))),
          ...(pending ? { pendingAttestations: pending.get(row.id) ?? 0 } : {})
        }))
      ),
      nextCursor: rows.length > limit ? items.at(-1)!.id : null
    });
  });

  app.post('/api/runtime/v1/executions', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    if (!workflowRuntime)
      return reply.code(503).send({
        error: {
          code: 'workflow_runtime_unavailable',
          message:
            'Workflow execution admission requires the workflow runtime, which is not composed in this profile.'
        }
      });
    const parsed = admissionBody.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message:
            'Provide a workflow or runtime revision, or an installation with its version, and a payload.'
        }
      });
    const body = parsed.data;
    let runtimeRevisionId = body.runtimeRevisionId ?? '';
    let workflowId = body.workflowId || body.workflow_id || '';
    if (body.installationId) {
      if (!options.resolveInstallation)
        return reply.code(503).send({ error: { code: 'workflow_installation_unavailable' } });
      try {
        const pin = await options.resolveInstallation(
          request,
          body.installationId,
          body.installationVersion!
        );
        runtimeRevisionId = pin.runtimeRevisionId;
        workflowId = pin.workflowId;
      } catch (error) {
        if (sendAdmissionError(error, reply)) return reply;
        throw error;
      }
    }
    const deliveryKey = body.deliveryKey ?? '';
    const triggerId = body.triggerId ?? '';
    const triggerKind = body.kind || 'manual';
    const payload = body.payload;
    // Resolve resource ownership before compilation or access to its sealed dependencies.
    const revision = runtimeRevisionId
      ? await platform.getWorkflowRuntimeRevision(actor.tenantId, runtimeRevisionId)
      : null;
    const requestedWorkflowId = revision?.workflowId ?? workflowId;
    const workflow = await platform.getWorkflow(actor.tenantId, requestedWorkflowId);
    if (
      (runtimeRevisionId && !revision) ||
      !workflow ||
      (workflowId && workflowId !== requestedWorkflowId) ||
      !(options.canRunWorkflow
        ? await options.canRunWorkflow(actor, requestedWorkflowId, workflow.createdBy)
        : workflow.createdBy === actor.userId)
    )
      return reply
        .code(404)
        .send({ error: { code: 'workflow_not_found', message: 'Workflow not found.' } });
    // Admission seals the executable identity NOW (chain proof, plan
    // compilation, fail-closed node admission, live model pins); the drain
    // later submits under the sealed revision id, so a republication between
    // admission and claim cannot swap the executed content.
    let admitted: {
      workflowId: string;
      runtimeRevisionId: string;
      runtimeRevisionDigest: string;
      workflowPlanDigest: string;
    };
    try {
      admitted =
        runtimeRevisionId !== ''
          ? await workflowRuntime.admitProductionRevision(actor.tenantId, runtimeRevisionId, {
              input: payload
            })
          : await workflowRuntime.admitProduction(actor.tenantId, workflowId, { input: payload });
    } catch (error) {
      if (sendAdmissionError(error, reply)) return reply;
      throw error;
    }
    try {
      const result = await executions.create({
        tenantId: actor.tenantId,
        ...admitted,
        runtimeAuthority: 'production',
        triggerId,
        triggerKind,
        createdBy: actor.userId,
        input: payload,
        deliveryKey
      });
      options.wakeWorkflow?.();
      return reply.code(result.created ? 201 : 200).send({
        ...(await wire(actor, result.execution)),
        deliveryKey,
        created: result.created
      });
    } catch (error) {
      if (sendAdmissionError(error, reply)) return reply;
      throw error;
    }
  });

  // Read-only recovery survives installation update/removal. It never admits a
  // new run and still requires live resource authority and execution ownership.
  app.get('/api/runtime/v1/executions/delivery', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const query = z
      .strictObject({
        deliveryKey: z.string().min(1).max(512),
        runtimeRevisionId: z.string().min(1).max(256)
      })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
    const row = await executions.findDelivery(actor.tenantId, query.data.deliveryKey);
    if (!row) return reply.send({ execution: null });
    if (row.createdBy !== actor.userId || row.runtimeRevisionId !== query.data.runtimeRevisionId)
      return reply.code(404).send({ error: { code: 'not_found' } });
    return reply.send({ execution: await wire(actor, row) });
  });

  app.get('/api/runtime/v1/executions/detail', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const id = String((request.query as { executionID?: string }).executionID ?? '').trim();
    const row = await ownedExecution(actor, id, reply);
    if (!row) return reply;
    return reply.send(await wire(actor, row));
  });

  observedGet('/observation', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    if (!workflowRuntime)
      return reply.code(503).send({
        error: {
          code: 'workflow_runtime_unavailable',
          message: 'Observation projection requires the workflow runtime.'
        }
      });
    const id = String((request.query as { executionID?: string }).executionID ?? '').trim();
    const owned = await ownedExecution(actor, id, reply);
    if (!owned) return reply;
    // Real ledger projection only: node runs from the driver-injected call
    // envelopes, checkpoints/events from the run store, summary derived.
    // Unimplemented token and node-I/O projections remain empty; waits,
    // approvals and effects come from the actual interaction ledger.
    const observed = await workflowRuntime.observe(actor.tenantId, id);
    if (!observed)
      return reply
        .code(404)
        .send({ error: { code: 'not_found', message: 'Execution not found.' } });
    return reply.send({
      execution: { ...(await wire(actor, owned)), ...wfExecWireOf(observed.execution) },
      nodeRuns: observed.nodeRuns,
      tokens: [],
      checkpoints: observed.checkpoints,
      waits: observed.waits,
      humanTasks: observed.humanTasks,
      effects: observed.effects,
      timeline: observed.timeline,
      nodeIO: [],
      summary: observed.summary
    });
  });

  app.get('/api/runtime/v1/executions/result', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    if (!workflowRuntime)
      return reply.code(503).send({
        error: {
          code: 'workflow_runtime_unavailable',
          message: 'Result projection requires the workflow runtime.'
        }
      });
    const id = String((request.query as { executionID?: string }).executionID ?? '').trim();
    if (!(await ownedExecution(actor, id, reply))) return reply;
    const result = await workflowRuntime.result(actor.tenantId, id);
    if (!result)
      return reply
        .code(404)
        .send({ error: { code: 'not_found', message: 'Execution not found.' } });
    return reply.send({ executionId: result.executionId, outputs: result.outputs });
  });

  app.post('/api/runtime/v1/executions/cancel', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    if (!workflowRuntime)
      return reply.code(503).send({
        error: {
          code: 'workflow_runtime_unavailable',
          message: 'Cancellation requires the workflow runtime.'
        }
      });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const queryId = (request.query as { executionID?: unknown }).executionID;
    const bodyId = body['executionID'];
    // Shared clients use the query contract; retain the existing body entry
    // without allowing two different targets in the same cancellation.
    if (
      (queryId !== undefined && (typeof queryId !== 'string' || !queryId.trim())) ||
      (bodyId !== undefined && (typeof bodyId !== 'string' || !bodyId.trim())) ||
      (typeof queryId === 'string' &&
        typeof bodyId === 'string' &&
        queryId.trim() !== bodyId.trim())
    )
      return reply.code(400).send({ error: { code: 'invalid_request' } });
    const id = String(queryId ?? bodyId ?? '').trim();
    if (!(await ownedExecution(actor, id, reply))) return reply;
    // Cancel is a REQUEST, never a direct state write: the marker converges
    // through the ledger run's own cancel path and the execution reaches
    // 'cancelled' only when the run does (the 'cancelling' wire status covers
    // the window).
    const accepted = await workflowRuntime.requestCancel(actor.tenantId, id);
    if (!accepted)
      return reply.code(404).send({
        error: { code: 'not_found', message: 'Execution not found or already terminal.' }
      });
    const row = await executions.get(actor.tenantId, id);
    options.wakeWorkflow?.();
    return reply.send(await wire(actor, row!));
  });

  const interactionStatus: Record<string, number> = {
    workflow_interaction_invalid: 422,
    workflow_interaction_conflict: 409,
    workflow_interaction_not_found: 404,
    workflow_interaction_forbidden: 403
  };
  const interaction = async (
    request: FastifyRequest,
    reply: FastifyReply,
    permission: string,
    action: (
      runtime: WorkflowRuntime,
      actor: { tenantId: string; userId: string }
    ) => Promise<unknown>
  ) => {
    const actor = await requirePermission(request, permission, reply);
    if (!actor) return reply;
    if (!workflowRuntime)
      return reply.code(503).send({
        error: { code: 'workflow_runtime_unavailable', message: 'Workflow runtime unavailable' }
      });
    // Human approvals use the declared approver set inside decide(); being a tenant
    // member or execution owner alone never grants approval authority.
    if (
      request.routeOptions.url !== '/api/runtime/v1/human-tasks/decisions' &&
      !(await ownedExecution(actor, executionId(request), reply))
    )
      return reply;
    try {
      const result = await action(workflowRuntime, actor);
      if (request.method !== 'GET' && !isManaged(request)) options.wakeWorkflow?.();
      return reply.send(result);
    } catch (error) {
      const code = String((error as { code?: string }).code ?? '');
      if (!interactionStatus[code]) throw error;
      return reply
        .code(interactionStatus[code]!)
        .send({ error: { code, message: error instanceof Error ? error.message : code } });
    }
  };
  const executionId = (request: FastifyRequest) =>
    String((request.query as { executionID?: string }).executionID ?? '');
  const bodyOf = (request: FastifyRequest): Record<string, unknown> => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body))
      throw Object.assign(new Error('Interaction body must be an object'), {
        code: 'workflow_interaction_invalid'
      });
    return request.body as Record<string, unknown>;
  };
  app.get('/api/runtime/v1/executions/effects/resolve', (request, reply) =>
    interaction(request, reply, 'workspace.access', (runtime, actor) =>
      runtime.graph.interactions.effectCandidate(
        actor.tenantId,
        executionId(request),
        String((request.query as { effectID?: string }).effectID ?? '')
      )
    )
  );
  app.post('/api/runtime/v1/executions/effects/resolve', (request, reply) =>
    interaction(request, reply, 'agent.manage', (runtime, actor) =>
      runtime.graph.interactions.resolveEffect(
        actor.tenantId,
        executionId(request),
        actor.userId,
        bodyOf(request)
      )
    )
  );
  app.get(managedBase + '/evidence-candidate', (request, reply) =>
    interaction(request, reply, 'agent.manage', (runtime, actor) =>
      runtime.graph.interactions.effectCandidate(
        actor.tenantId,
        executionId(request),
        String((request.query as { effectID?: string }).effectID ?? ''),
        true
      )
    )
  );
  app.get(managedBase + '/attestation', (request, reply) =>
    interaction(request, reply, 'agent.manage', async (runtime, actor) => {
      const record = await runtime.graph.interactions.attestation(
        actor.tenantId,
        executionId(request),
        String((request.query as { effectID?: string }).effectID ?? '')
      );
      const ref = record.resolution.receiptRef;
      let file: { name: string; sizeBytes?: number } | undefined;
      if (options.receiptMetadata && ref.startsWith('agent-attachment:')) {
        try {
          const metadata = await options.receiptMetadata(
            actor,
            ref.slice('agent-attachment:'.length)
          );
          if (metadata.name && metadata.digest === record.resolution.receiptDigest)
            file = {
              name: metadata.name,
              ...(metadata.sizeBytes !== undefined ? { sizeBytes: metadata.sizeBytes } : {})
            };
        } catch (error) {
          if ((error as { code?: string }).code !== 'document_not_found') throw error;
        }
      }
      return { ...record, file };
    })
  );
  app.post(managedBase + '/attestations', (request, reply) =>
    interaction(request, reply, 'agent.manage', async (runtime, actor) => {
      const body = bodyOf(request);
      const receiptId =
        typeof body.receiptRef === 'string' && body.receiptRef.startsWith('agent-attachment:')
          ? body.receiptRef.slice('agent-attachment:'.length)
          : '';
      if (
        !isEntityId(receiptId) ||
        body.result !== undefined ||
        typeof body.receiptDigest !== 'string'
      )
        throw Object.assign(new Error('请选择回执文件。'), {
          code: 'workflow_interaction_invalid'
        });
      if (!options.receiptMetadata)
        throw Object.assign(new Error('回执存储不可用。'), { statusCode: 503 });
      let metadata: { digest: string };
      try {
        metadata = await options.receiptMetadata(actor, receiptId);
      } catch (error) {
        if ((error as { code?: string }).code !== 'document_not_found') throw error;
        throw Object.assign(new Error('无法读取此回执。'), {
          code: 'workflow_interaction_not_found'
        });
      }
      if (metadata.digest !== body.receiptDigest)
        throw Object.assign(new Error('回执摘要与保存内容不符。'), {
          code: 'workflow_interaction_conflict'
        });
      return runtime.graph.interactions.recordAttestation(
        actor.tenantId,
        executionId(request),
        actor.userId,
        body
      );
    })
  );
  app.post('/api/runtime/v1/executions/signals', (request, reply) =>
    interaction(request, reply, 'workspace.access', (runtime, actor) =>
      runtime.graph.interactions.signal(
        actor.tenantId,
        executionId(request),
        actor.userId,
        bodyOf(request)
      )
    )
  );
  app.post('/api/runtime/v1/executions/question-answer', (request, reply) =>
    interaction(request, reply, 'workspace.access', (runtime, actor) =>
      runtime.graph.interactions.signal(
        actor.tenantId,
        executionId(request),
        actor.userId,
        bodyOf(request),
        true
      )
    )
  );
  app.post('/api/runtime/v1/human-tasks/decisions', (request, reply) =>
    interaction(request, reply, 'workspace.access', (runtime, actor) =>
      runtime.graph.interactions.decide(
        actor.tenantId,
        actor.userId,
        String((request.query as { humanTaskID?: string }).humanTaskID ?? ''),
        bodyOf(request)
      )
    )
  );
}
