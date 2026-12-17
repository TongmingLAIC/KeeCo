import { isDeepStrictEqual } from 'node:util';
import { permissionSource } from '@keeco/plugin-permissions';
import {
  GenuiInteractions,
  type GenuiService,
  type GenuiConnectionInteractionsPort
} from '@keeco/plugins/interactions';
import {
  permissionDigest,
  runApprovalRoutes,
  runPermissionDecision,
  type BridgedApprovals,
  type BridgedApprovalRecordView,
  type CapabilityPermissions,
  type RunApprovalRouteContext
} from '@keeco/execution-plane';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MonitorService } from '@keeco/monitor';
import type { RunEventsPage, RunEvent, RunPublic } from '@keeco/contracts';
import {
  connectionInteractionDecisionSchema,
  productSessionIdSchema,
  resourceIdsSchema,
  runEventsPageSchema,
  runPublicSchema,
  runSubmitSchema,
  toolApprovalDecisionSchema
} from '@keeco/contracts';
import type {
  AgentRunService,
  EventsPage,
  ExecutionBinding,
  ExecutionPrincipal,
  RunEventRow,
  RunRecord,
  RunScope,
  RunStore,
  SubmissionRefusal
} from '@keeco/agent-runtime';
import {
  isBindingIntact,
  isDriverState,
  toolUserArguments,
  approvalDigest
} from '@keeco/agent-runtime';

const retryModelSchema = z.strictObject({
  sessionId: productSessionIdSchema,
  attemptId: resourceIdsSchema.shape.attemptId,
  modelId: z.string().trim().min(1).max(200)
});

export interface RunRoutesOptions {
  connectionInteractions?: GenuiConnectionInteractionsPort;
  /** A private transport adapter may reuse the already-bound original interaction owner. */
  bindInteractions?: boolean;
  capabilityPermissions?: CapabilityPermissions;
  genui?: GenuiService;
  /** Shared interaction owner when this host does not mount the full Genui surface service. */
  interactionOwner?: GenuiInteractions;
  service: Pick<AgentRunService, 'submit' | 'cancel' | 'rewind'> &
    Partial<Pick<AgentRunService, 'prepareModelSelection'>>;
  retryModel?: (runId: string, attemptId: string, binding: ExecutionBinding) => boolean;
  store: RunStore;
  scope: RunScope;
  monitor: MonitorService;
  /**
   * Non-blocking execution kick (R09): handlers call it after a durable
   * accept so a long model call never blocks the submission response. The
   * app's single-flight pump owns the actual dispatch loop.
   */
  kickExecution: () => void;
  /**
   * E01 server-side principal derivation: turns the session-guarded request
   * principal into the ExecutionPrincipal the run binds to. Absent on the
   * trusted-local profile (no identity) — runs stay binding-free there.
   */
  principalOf?: (request: import('fastify').FastifyRequest) => ExecutionPrincipal | null;
  /**
   * Live progress of one tool call that has not returned yet, for the conversation waiting on
   * it. The host does not interpret it: the plugin executing the call describes its own state.
   */
  callProgress?: (input: {
    run: RunRecord;
    callId: string;
    principal: ExecutionPrincipal;
  }) => unknown | null | Promise<unknown | null>;
  /**
   * B08 single-loop routing: called after a durable accept. 'bridge' → the
   * orchestrator's DSH loop advances this run (the ledger dispatch loop
   * excludes it); 'legacy' → the ledger loop as before (I-12 either/or);
   * 'unrouted' → a sealed run this process cannot legitimately serve was
   * refused or left pending for a matching execution owner — never handed
   * to the legacy loop (R09.2).
   */
  routeRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * P11/V94 cancel convergence: the API's orchestrator-side hook for a run
   * the DSH bridge loop serves in THIS process. The ledger cancel above
   * flips the run row terminal; without this the bridged loop would keep
   * dispatching until its next model-call boundary — and its settlement
   * callback would retry forever against a row that can no longer settle.
   * Monitored and non-blocking: the HTTP verdict is the durable row, this
   * only converges the in-process side. Runs held by another process
   * converge through the beginDispatch `run-not-running` refusal.
   */
  cancelBridgedRun?: (runId: string) => Promise<boolean>;
  /**
   * P11/V94 (审批继续): the durable bridged-approvals port — the
   * agent_run_tool_approvals rows behind the DSH loop's `ask` decisions —
   * merged into this surface beside the legacy run_calls approvals. The two
   * stores are disjoint by loop (I-12): reads merge both, and a decision
   * routes by which store carries the call. Structurally typed: the API
   * needs only the surface operations, not the port's in-loop waiter.
   */
  bridgedApprovals?: BridgedApprovals;
  /** Best-effort read-model convergence after an approval decision. */
  onApprovalDecided?: (run: RunRecord) => Promise<void>;
}

export type { BridgedApprovalRecordView };

function sameRetryOwner(owner: ExecutionPrincipal, principal: ExecutionPrincipal): boolean {
  if (owner.delegatedBy || principal.delegatedBy || owner.peerAccess || principal.peerAccess)
    return false;
  if (owner.source === 'trusted-local') {
    // Session admission records a host proof, while an HTTP request carries a loopback proof.
    const local = owner.localOwnerAuthentication;
    const caller = principal.localOwnerAuthentication;
    return (
      principal.source === 'trusted-local' &&
      local?.kind === 'local-owner' &&
      caller?.kind === 'local-owner' &&
      local.ownerId === caller.ownerId &&
      local.deviceId === caller.deviceId
    );
  }
  return (
    (owner.source === 'http-session' || owner.source === 'ws-session') &&
    principal.source === 'http-session' &&
    owner.accountAuthentication?.kind === 'account-session' &&
    principal.accountAuthentication?.kind === 'account-session' &&
    owner.accountAuthentication.accountId === principal.accountAuthentication.accountId
  );
}

/**
 * E01 refusal → HTTP status. Authority degradations are retryable (503);
 * identity/authorization refusals are 403; an undeclared capability is a
 * client error (400). Nothing about a refusal ever reaches the ledger.
 * E01 H1: a missing history authority is retryable (503), malformed history
 * references are a client error (400), ownership/drift refusals stay 403.
 */
function refusalStatus(reason: SubmissionRefusal): number {
  switch (reason) {
    case 'missing_service':
    case 'model_unavailable':
    case 'history_unavailable':
      return 503;
    case 'unknown_capability':
    case 'model_parameters_invalid':
    case 'graph_semantics_unsupported':
    case 'history_invalid':
      return 400;
    case 'model_parameter_profile_drift':
      return 409;
    default:
      return 403;
  }
}

function toPublic(run: RunRecord): RunPublic {
  return runPublicSchema.parse({
    runId: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    status: run.status,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    failure: run.failure,
    output: run.output,
    budget: run.budget,
    usage: run.usage,
    leaseGeneration: run.leaseGeneration,
    barrier: run.barrier ? { active: run.barrier.active, reason: run.barrier.reason } : null
  });
}

function toEvent(row: RunEventRow): RunEvent {
  return {
    eventId: String(row.eventSeq),
    runId: row.runId,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    payload: row.payload
  };
}

function toEventPage(page: EventsPage): RunEventsPage {
  return runEventsPageSchema.parse({
    events: page.events.map(toEvent),
    cursor: String(page.cursor),
    gap: page.gap,
    snapshotRequired: page.snapshotRequired
  });
}

/**
 * S1 run API. Long tasks survive client disconnects: submission hands the run
 * to the ledger, the background dispatcher drives it to completion, and these
 * handlers only read authority state. Scope is local-trusted until S2 auth.
 */
export function registerRunRoutes(app: FastifyInstance, options: RunRoutesOptions): void {
  const { service, store, scope, monitor, kickExecution, principalOf } = options;
  const refreshApprovalActivity = async (run: RunRecord): Promise<void> => {
    if (!options.onApprovalDecided) return;
    try {
      await options.onApprovalDecided(run);
    } catch (error) {
      monitor.record({
        layer: 'L3',
        level: 'warn',
        component: 'api',
        name: 'run.approval_activity_refresh_failed',
        message: error instanceof Error ? error.message : 'approval activity refresh failed',
        runId: run.id
      } as Parameters<typeof monitor.record>[0]);
    }
  };

  const scopeOf = (request: import('fastify').FastifyRequest): RunScope => {
    const principal = principalOf?.(request);
    return principal ? { tenantId: principal.tenantId, workspaceId: principal.workspaceId } : scope;
  };
  const visible = (request: import('fastify').FastifyRequest, run: RunRecord): boolean => {
    const current = scopeOf(request);
    const principal = principalOf?.(request);
    return (
      run.tenantId === current.tenantId &&
      run.workspaceId === current.workspaceId &&
      (!principal ||
        (run.input.principal?.subject.kind === principal.subject.kind &&
          run.input.principal.subject.id === principal.subject.id))
    );
  };

  app.post('/api/v1/runs', async (request, reply) => {
    const parsed = runSubmitSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_SUBMISSION',
          message: 'Run submission failed schema validation',
          requestId: request.id
        }
      });
    }
    // E01: the principal is derived from the authenticated context only —
    // never from the body — and every submission (free runs included) must
    // resolve to a sealed binding before any ledger row exists.
    const submitted = await service.submit(parsed.data, {
      principal: principalOf ? principalOf(request) : null,
      // A caller supplying a tool list has selected the scope of this Run.
      // Automatic discovery is available when the list is omitted.
      ...(parsed.data.tools !== undefined ? { includeConnectionTools: false } : {})
    });
    if (submitted.outcome === 'refused') {
      return reply.code(refusalStatus(submitted.reason)).send({
        error: {
          code: 'RUN_REFUSED',
          message: `Run submission refused: ${submitted.reason} (${submitted.message})`,
          requestId: request.id
        }
      });
    }
    if (submitted.outcome === 'conflict') {
      return reply.code(409).send({
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key already used with a different request body',
          requestId: request.id
        }
      });
    }
    if (options.routeRun)
      await options.routeRun({ id: submitted.run.id, tenantId: submitted.run.tenantId });
    // Durable accept only: execution is kicked without awaiting it, so a slow
    // model call never blocks the submission response (R09). The response
    // reflects the accepted ledger state; progress arrives via run polling
    // and the event cursor.
    kickExecution();
    const run = await store.getRun(submitted.run.id);
    return reply.code(submitted.outcome === 'created' ? 202 : 200).send({
      outcome: submitted.outcome,
      run: toPublic(run ?? submitted.run)
    });
  });

  app.get('/api/v1/runs', async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(Number(query['limit'] ?? 20) || 20, 1), 100);
    const afterCreatedAt =
      query['afterCreatedAt'] && !Number.isNaN(Date.parse(query['afterCreatedAt']))
        ? new Date(query['afterCreatedAt'])
        : undefined;
    const afterRunId = query['afterRunId'];
    const runs = await store.listRuns(scopeOf(request), {
      ...(principalOf?.(request) ? { ownerId: principalOf(request)!.subject.id } : {}),
      limit,
      ...(afterCreatedAt && afterRunId ? { afterCreatedAt, afterRunId } : {})
    });
    return { runs: runs.map(toPublic) };
  });

  app.get('/api/v1/runs/:runId', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    if (!run || !visible(request, run)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    return { run: toPublic(run) };
  });

  app.get('/api/v1/runs/:runId/events', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const query = request.query as Record<string, string | undefined>;
    const afterRaw = Number(query['after'] ?? 0);
    const after = Number.isInteger(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
    const limit = Math.min(Math.max(Number(query['limit'] ?? 100) || 100, 1), 500);
    const run = await store.getRun(runId);
    if (!run || !visible(request, run)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    // Cursor protocol: on snapshotRequired the client re-reads the run state
    // and restarts the event cursor from zero.
    return toEventPage(await store.listEvents(runId, after, limit));
  });

  app.get('/api/v1/runs/:runId/checkpoints', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    if (!run || !visible(request, run)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    const checkpoints = await store.listCheckpoints(runId);
    return {
      checkpoints: checkpoints.map((checkpoint) => ({
        checkpointId: checkpoint.id,
        reason: checkpoint.reason,
        generation: checkpoint.generation,
        createdAt: checkpoint.createdAt.toISOString(),
        // The checkpoint payload is internal driver state; expose only whether
        // it is structurally restorable.
        restorable: isDriverState(checkpoint.state)
      }))
    };
  });

  app.get('/api/v1/runs/:runId/calls/:callId/progress', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const { runId, callId } = request.params as { runId: string; callId: string };
    const principal = principalOf?.(request);
    const run = await store.getRun(runId);
    const progress =
      run && principal?.subject.kind === 'user' && visible(request, run)
        ? await options.callProgress?.({ run, callId, principal })
        : null;
    if (progress == null) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    return { progress };
  });

  const genuiInteractions =
    options.interactionOwner ?? options.genui?.interactions ?? new GenuiInteractions();
  if (options.connectionInteractions && options.bindInteractions !== false)
    genuiInteractions.bind({ connection: options.connectionInteractions });
  app.get('/api/v1/sessions/:sessionId/connection-requests', async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string };
    const principal = principalOf?.(request);
    if (principal?.subject.kind !== 'user')
      return reply
        .code(404)
        .send({ error: { code: 'SESSION_NOT_FOUND', message: '会话不存在或无权访问' } });
    if (!options.connectionInteractions)
      return reply.code(503).send({
        error: { code: 'CONNECTION_INTERACTIONS_UNAVAILABLE', message: '连接交互暂不可用' }
      });
    try {
      const interactions = await genuiInteractions.listSessionConnections({ sessionId, principal });
      return interactions
        ? reply.header('x-keeco-server-now', new Date().toISOString()).send({ interactions })
        : reply
            .code(404)
            .send({ error: { code: 'SESSION_NOT_FOUND', message: '会话不存在或无权访问' } });
    } catch {
      return reply.code(503).send({
        error: {
          code: 'CONNECTION_INTERACTIONS_UNAVAILABLE',
          message: '暂时无法读取连接请求，请重试'
        }
      });
    }
  });
  app.get('/api/v1/runs/:runId/connection-requests', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    const principal = principalOf?.(request);
    if (!run || principal?.subject.kind !== 'user' || !visible(request, run))
      return reply
        .code(404)
        .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问' } });
    if (!options.connectionInteractions)
      return reply.code(503).send({
        error: { code: 'CONNECTION_INTERACTIONS_UNAVAILABLE', message: '连接交互暂不可用' }
      });
    try {
      const interactions = await genuiInteractions.listConnections({ runId, principal });
      return interactions
        ? reply.header('x-keeco-server-now', new Date().toISOString()).send({ interactions })
        : reply
            .code(404)
            .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问' } });
    } catch {
      return reply.code(503).send({
        error: {
          code: 'CONNECTION_INTERACTIONS_UNAVAILABLE',
          message: '暂时无法读取连接请求，请重试'
        }
      });
    }
  });
  app.post('/api/v1/genui/runs/:runId/connection-requests/:requestId', async (request, reply) => {
    const { runId, requestId } = request.params as { runId: string; requestId: string };
    const run = await store.getRun(runId);
    const principal = principalOf?.(request);
    if (!run || principal?.subject.kind !== 'user' || !visible(request, run))
      return reply
        .code(404)
        .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问' } });
    const parsed = connectionInteractionDecisionSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'INVALID_CONNECTION_RESPONSE', message: '连接答复无效' } });
    if (!options.connectionInteractions)
      return reply.code(503).send({
        error: { code: 'CONNECTION_INTERACTIONS_UNAVAILABLE', message: '连接交互暂不可用' }
      });
    const result = await genuiInteractions.decideConnection({
      runId,
      requestId,
      principal,
      ...parsed.data
    });
    return result.ok
      ? result
      : reply
          .code(result.missing ? 404 : 409)
          .send({ error: { code: 'CONNECTION_RESPONSE_REFUSED', message: result.reason } });
  });
  app.get('/api/v1/runs/:runId/approvals/:callId/task-authorization', async (request, reply) => {
    const { runId, callId } = request.params as { runId: string; callId: string };
    const run = await store.getRun(runId);
    if (!run || !visible(request, run) || !options.capabilityPermissions)
      return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    const record = (await options.bridgedApprovals?.listApprovals(runId))?.find(
      (r) => r.callId === callId
    );
    if (run.status !== 'running' || run.barrier.active) return { offer: null, offerDigest: null };
    const legacy = record ? undefined : (await store.listCalls(runId)).find((c) => c.id === callId);
    if (
      record
        ? record.status !== 'pending' || Date.parse(record.expiresAt) <= Date.now()
        : !legacy ||
          legacy.status !== 'intended' ||
          legacy.approval?.status !== 'pending' ||
          legacy.approval.requestDigest !== approvalDigest(run, legacy)
    )
      return { offer: null, offerDigest: null };
    if ((record?.approvalReason ?? legacy?.approval?.reason) === 'mandatory-confirmation')
      return { offer: null, offerDigest: null };
    const args = record
      ? record.argumentsJson
        ? JSON.parse(record.argumentsJson)
        : {}
      : toolUserArguments(legacy!.input);
    const offer = await options.capabilityPermissions.offer(
      run,
      record?.toolName ?? legacy!.capabilityId,
      args
    );
    if (!offer?.canAllowTask || !offer.taskScope || !run.input.principal)
      return { offer: null, offerDigest: null };
    const executorName = (
      await options.capabilityPermissions.executors(permissionSource(run.input.principal))
    ).find((entry) => entry.key === offer.executorKey)?.name;
    return {
      offer: {
        capability: offer.capability,
        title: offer.title,
        executorName,
        scope: offer.scope,
        scopeLabel: offer.scopeLabel,
        taskScope: offer.taskScope
      },
      offerDigest: permissionDigest(offer)
    };
  });
  app.post('/api/v1/runs/:runId/approvals/:callId/task-authorization', async (request, reply) => {
    const { runId, callId } = request.params as { runId: string; callId: string };
    const run = await store.getRun(runId),
      principal = principalOf?.(request);
    if (!run || !principal || !visible(request, run) || !options.capabilityPermissions)
      return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      return reply.code(409).send({ error: { code: 'SESSION_AUTHORIZATION_REVOKED' } });
    const parsed = z
      .strictObject({
        requestDigest: toolApprovalDecisionSchema.shape.requestDigest,
        offerDigest: z.string().regex(/^[a-f0-9]{64}$/)
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'INVALID_APPROVAL' } });
    try {
      const authorization = await options.capabilityPermissions.approveTask(
        run,
        callId,
        parsed.data.requestDigest,
        principal,
        parsed.data.offerDigest
      );
      kickExecution();
      await refreshApprovalActivity(run);
      return { outcome: 'decided', authorization };
    } catch {
      return reply.code(409).send({
        error: { code: 'APPROVAL_REFUSED', message: '授权请求或策略已变化，请刷新后重试。' }
      });
    }
  });
  const retiredTaskAuthorization = async (request: FastifyRequest, reply: FastifyReply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    if (!run || !visible(request, run))
      return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    return reply.code(410).send({ error: { code: 'capability_settings_retired' } });
  };
  app.get('/api/v1/runs/:runId/approvals/:callId/persistent-offer', retiredTaskAuthorization);
  app.post('/api/v1/runs/:runId/approvals/:callId/remember', retiredTaskAuthorization);
  if (options.bindInteractions !== false)
    genuiInteractions.bind({
      permission: runPermissionDecision({
        store,
        capabilityPermissions: options.capabilityPermissions,
        bridgedApprovals: options.bridgedApprovals,
        decided: async (run) => {
          kickExecution();
          await refreshApprovalActivity(run);
        }
      })
    });
  mountHostRoutes(app, runApprovalRoutes, {
    context(request): RunApprovalRouteContext {
      const principal = principalOf?.(request) ?? null;
      return {
        store,
        bridgedApprovals: options.bridgedApprovals,
        owner: async (run) => (principal && visible(request, run) ? principal : null),
        decide: (input) => genuiInteractions.decidePermission(input),
        changed: async (run) => {
          kickExecution();
          await refreshApprovalActivity(run);
        }
      };
    },
    invalid: () => new RouteError(400, 'INVALID_APPROVAL', 'The request is not valid'),
    failure(error) {
      throw error;
    }
  });

  app.post('/api/v1/runs/:runId/retry-model', async (request, reply) => {
    const parsed = retryModelSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'INVALID_MODEL_RETRY', message: '切换模型请求无效。' } });
    const { sessionId, attemptId, modelId } = parsed.data;
    const { runId } = request.params as { runId: string };
    const principal = principalOf?.(request);
    const run = await store.getRun(runId);
    const context = run?.input.sessionContext;
    if (
      !run ||
      principal?.subject.kind !== 'user' ||
      !visible(request, run) ||
      run.sessionId !== sessionId ||
      context?.sessionId !== sessionId ||
      !run.input.principal ||
      !sameRetryOwner(run.input.principal, principal)
    )
      return reply
        .code(404)
        .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问。' } });
    const binding = run.binding;
    if (
      !service.prepareModelSelection ||
      !options.retryModel ||
      run.executionKind !== 'harness' ||
      run.status !== 'running' ||
      run.barrier.active ||
      (run.runRole !== 'root' && run.runRole !== 'continuation') ||
      run.parentRunId ||
      context.parentRunId ||
      context.externalAgent ||
      context.goalContinuation ||
      context.discussionReview ||
      !binding?.model ||
      binding.agent ||
      binding.agentDebug ||
      binding.graph ||
      binding.goalOperation ||
      binding.catalogConsultation ||
      !isBindingIntact(binding) ||
      !isDeepStrictEqual(binding.principal, run.input.principal)
    )
      return reply
        .code(409)
        .send({ error: { code: 'MODEL_RETRY_UNAVAILABLE', message: '当前任务无法切换模型。' } });
    if (!(await store.revalidateSessionRun?.(runId, sessionId))?.ok)
      return reply.code(403).send({
        error: { code: 'SESSION_ACCESS_DENIED', message: '会话权限已变更，请刷新后重试。' }
      });
    const selection = await service.prepareModelSelection(
      {
        idempotencyKey: `retry-model:${attemptId}`,
        prompt: run.input.prompt,
        tools: [],
        modelPreference: modelId
      },
      { principal, includeConnectionTools: false }
    );
    if (selection.outcome === 'refused')
      return reply.code(refusalStatus(selection.reason)).send({
        error: { code: 'MODEL_SELECTION_REFUSED', message: '所选模型不可用，请选择其他模型。' }
      });
    const current = await store.getRun(runId);
    if (
      current?.status !== 'running' ||
      current.barrier.active ||
      current.leaseGeneration !== run.leaseGeneration ||
      current.binding?.closureDigest !== binding.closureDigest ||
      !options.retryModel(runId, attemptId, selection.binding)
    )
      return reply.code(409).send({
        error: { code: 'MODEL_RETRY_INACTIVE', message: '重试已结束或不在当前服务上，请刷新会话。' }
      });
    return { modelId };
  });

  app.post('/api/v1/runs/:runId/cancel', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    // Resource scope (same rule as the read routes): the tenant/workspace of
    // the configured scope must match the run before any state-changing
    // service call — a foreign run is indistinguishable from a missing one
    // and cancel must leave zero ledger side effects.
    const run = await store.getRun(runId);
    if (!run || !visible(request, run)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    const canceled = await service.cancel(runId);
    if (canceled.outcome === 'rejected') {
      const code = canceled.reason === 'run-missing' ? 404 : 409;
      return reply.code(code).send({
        error: {
          code: canceled.reason === 'run-missing' ? 'RUN_NOT_FOUND' : 'RUN_TERMINAL',
          message: `Cancel rejected: ${canceled.reason}`,
          requestId: request.id
        }
      });
    }
    // P11/V94: converge the in-process bridge loop after the durable cancel.
    // Monitored and never blocking the response — the row is already the
    // authority; a failure here is recorded, not surfaced as an HTTP error.
    if (options.cancelBridgedRun) {
      void options.cancelBridgedRun(runId).catch((error: unknown) => {
        monitor.record({
          layer: 'L1',
          level: 'error',
          component: 'api',
          name: 'run.bridged_cancel_convergence_failed',
          message: `Bridged cancel convergence failed for ${runId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          requestId: request.id
        });
      });
    }
    return { outcome: canceled.outcome, run: toPublic(canceled.run) };
  });

  app.post('/api/v1/runs/:runId/rewind', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { checkpointId?: unknown } | null;
    if (typeof body?.checkpointId !== 'string' || body.checkpointId.length === 0) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_REWIND',
          message: 'rewind requires a checkpointId',
          requestId: request.id
        }
      });
    }
    // Resource scope before any state change: rewind on a foreign-scope run
    // must 404 without recording a rewind request or touching the ledger
    // (no generation bump, no barrier, no checkpoint side effects).
    const scoped = await store.getRun(runId);
    if (!scoped || !visible(request, scoped)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    monitor.record({
      layer: 'L1',
      level: 'info',
      component: 'api',
      name: 'run.rewind_requested',
      message: `Rewind requested for ${runId}`,
      requestId: request.id
    });
    const rewound = await service.rewind(runId, body.checkpointId);
    if (rewound.outcome === 'rewound') {
      kickExecution();
      return { outcome: 'rewound', run: toPublic((await store.getRun(runId)) ?? rewound.run) };
    }
    const missing = rewound.reason === 'run-missing' || rewound.reason === 'checkpoint-missing';
    return reply.code(missing ? 404 : 409).send({
      error: {
        code: missing ? 'NOT_FOUND' : 'REWIND_REJECTED',
        message: `Rewind rejected: ${rewound.reason}`,
        requestId: request.id
      }
    });
  });
}
