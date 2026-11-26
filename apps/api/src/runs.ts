import { permissionSource } from '@keeco/plugin-permissions';
import {
  GenuiInteractions,
  type GenuiService,
  type GenuiConnectionInteractionsPort
} from '@keeco/plugins/interactions';
import { permissionDigest, type CapabilityPermissions } from '@keeco/execution-plane';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { MonitorService } from '@keeco/monitor';
import type { RunEventsPage, RunEvent, RunPublic } from '@keeco/contracts';
import {
  connectionInteractionDecisionSchema,
  runEventsPageSchema,
  runPublicSchema,
  runSubmitSchema,
  toolApprovalDecisionSchema
} from '@keeco/contracts';
import { runApprovalModeChangeSchema } from '@keeco/contracts';
import { effectiveApprovalMode } from '@keeco/agent-runtime';
import type {
  AgentRunService,
  EventsPage,
  ExecutionPrincipal,
  RunEventRow,
  RunRecord,
  RunScope,
  RunStore,
  SubmissionRefusal
} from '@keeco/agent-runtime';
import { isDriverState, toolUserArguments, approvalDigest } from '@keeco/agent-runtime';

export interface RunRoutesOptions {
  connectionInteractions?: GenuiConnectionInteractionsPort;
  /** A private transport adapter may reuse the already-bound original interaction owner. */
  bindInteractions?: boolean;
  capabilityPermissions?: CapabilityPermissions;
  genui?: GenuiService;
  /** Shared interaction owner when this host does not mount the full Genui surface service. */
  interactionOwner?: GenuiInteractions;
  service: Pick<AgentRunService, 'submit' | 'cancel' | 'rewind'>;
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
  bridgedApprovals?: {
    listApprovals(runId: string): Promise<readonly BridgedApprovalRecordView[]>;
    decideApproval(input: {
      readonly runId: string;
      readonly callId: string;
      readonly decision: 'approved' | 'rejected';
      readonly requestDigest: string;
      readonly decidedBy: string;
      readonly now: Date;
    }): Promise<
      | { readonly outcome: 'decided'; readonly record: BridgedApprovalRecordView }
      | {
          readonly outcome: 'refused';
          readonly reason: 'not-found' | 'not-pending' | 'expired' | 'digest-mismatch';
        }
    >;
  };
  /** Best-effort read-model convergence after an approval decision. */
  onApprovalDecided?: (run: RunRecord) => Promise<void>;
}

/**
 * Read-side projection of one durable bridged approval row (P11). Mirrors
 * the harness record's surface fields; `cancelled` covers expiry and
 * terminal-run convergence, which the legacy pending/approved/rejected
 * vocabulary has no word for.
 */
export interface BridgedApprovalRecordView {
  readonly approvalReason?:
    'mandatory-confirmation' | 'operation-confirmation' | 'delegation-required';
  readonly callId: string;
  readonly toolName: string;
  readonly argumentsDigest: string;
  readonly argumentsJson: string | null;
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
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

  app.get('/api/v1/runs/:runId/approval-mode', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    const principal = principalOf?.(request);
    if (!run || principal?.subject.kind !== 'user' || !visible(request, run))
      return reply
        .code(404)
        .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问' } });
    return {
      mode: effectiveApprovalMode(run) ?? 'on_demand',
      revision: run.approvalPolicy?.revision ?? 0
    };
  });

  app.post('/api/v1/runs/:runId/approval-mode', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    const principal = principalOf?.(request);
    if (!run || principal?.subject.kind !== 'user' || !visible(request, run))
      return reply
        .code(404)
        .send({ error: { code: 'RUN_NOT_FOUND', message: '任务不存在或无权访问' } });
    const parsed = runApprovalModeChangeSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'INVALID_APPROVAL_MODE', message: '权限设置不合法' } });
    if (!store.changeApprovalMode)
      return reply
        .code(503)
        .send({ error: { code: 'UNAVAILABLE', message: '当前执行器暂不支持切换权限' } });
    const result = await store.changeApprovalMode({
      ...parsed.data,
      runId,
      principal,
      now: new Date()
    });
    if (result.outcome === 'rejected')
      return reply.code(result.reason === 'not-found' ? 404 : 409).send({
        error: { code: 'APPROVAL_MODE_CONFLICT', message: '任务或权限状态已变化，请刷新后重试' }
      });
    kickExecution();
    const current = await store.getRun(runId);
    if (current) await refreshApprovalActivity(current);
    return { mode: result.mode, revision: result.revision };
  });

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

  app.get('/api/v1/runs/:runId/approvals', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = await store.getRun(runId);
    const principal = principalOf?.(request);
    if (!run || !principal || principal.subject.kind !== 'user' || !visible(request, run)) {
      return reply.code(404).send({
        error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
      });
    }
    const calls = await store.listCalls(runId);
    // P11/V94: bridged (DSH-loop) asks merge beside the legacy run_calls
    // surface — same item shape, from the durable agent_run_tool_approvals
    // rows. The two stores are disjoint by loop (I-12): a bridged run has no
    // legacy calls, a legacy run records no bridged asks. Bridged items carry
    // exactly the fields the durable row truthfully owns — no fabricated
    // capability version or side-effect classification — and the generation
    // is the run's lease generation (the sealed loop that would execute).
    const bridged = options.bridgedApprovals
      ? await options.bridgedApprovals.listApprovals(runId)
      : [];
    return {
      approvals: [
        ...calls
          .filter((call) => call.approval)
          .map((call) => ({
            callId: call.id,
            generation: call.generation,
            capabilityId: call.capabilityId,
            capabilityVersion: call.capabilityVersion,
            arguments: toolUserArguments(call.input),
            sideEffect: call.sideEffect,
            ...call.approval,
            actionable:
              call.approval?.status === 'pending' &&
              call.status === 'intended' &&
              run.status === 'running' &&
              !run.barrier.active &&
              call.generation === run.leaseGeneration &&
              (run.budget.runDeadlineMs === null ||
                Date.now() - run.createdAt.getTime() <= run.budget.runDeadlineMs) &&
              call.approval.requestDigest === approvalDigest(run, call)
          })),
        ...bridged.map((record) => ({
          callId: record.callId,
          generation: run.leaseGeneration,
          capabilityId: record.toolName,
          arguments:
            record.argumentsJson === null
              ? {}
              : (JSON.parse(record.argumentsJson) as Record<string, unknown>),
          requestDigest: record.argumentsDigest,
          status: record.status,
          requestedAt: record.requestedAt,
          decidedAt: record.decidedAt,
          decidedBy: record.decidedBy,
          actionable:
            record.status === 'pending' &&
            run.status === 'running' &&
            !run.barrier.active &&
            Date.parse(record.expiresAt) > Date.now()
        }))
      ]
    };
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
        ? { interactions }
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
        ? { interactions }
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
  app.get('/api/v1/runs/:runId/approvals/:callId/persistent-offer', async (request, reply) => {
    const { runId, callId } = request.params as { runId: string; callId: string };
    const run = await store.getRun(runId);
    if (!run || !visible(request, run) || !options.capabilityPermissions)
      return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    const record = (await options.bridgedApprovals?.listApprovals(runId))?.find(
      (r) => r.callId === callId
    );
    if (run.status !== 'running' || run.barrier.active) return { offer: null };
    const legacy = record ? undefined : (await store.listCalls(runId)).find((c) => c.id === callId);
    if (
      record
        ? record.status !== 'pending' || Date.parse(record.expiresAt) <= Date.now()
        : !legacy ||
          legacy.status !== 'intended' ||
          legacy.approval?.status !== 'pending' ||
          legacy.approval.requestDigest !== approvalDigest(run, legacy)
    )
      return { offer: null };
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
    const authorized =
      offer && run.input.principal
        ? await options.capabilityPermissions.allows(
            permissionSource(run.input.principal),
            offer,
            run,
            args
          )
        : false;
    const executorName = offer
      ? (
          await options.capabilityPermissions.executors(permissionSource(run.input.principal!))
        ).find((entry) => entry.key === offer.executorKey)?.name
      : undefined;
    return {
      offer: offer ? { ...offer, accountAuthorized: authorized, executorName } : null,
      offerDigest: offer ? permissionDigest(offer) : null
    };
  });
  app.post('/api/v1/runs/:runId/approvals/:callId/remember', async (request, reply) => {
    const { runId, callId } = request.params as { runId: string; callId: string };
    const run = await store.getRun(runId),
      principal = principalOf?.(request);
    if (!run || !principal || !visible(request, run) || !options.capabilityPermissions)
      return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      return reply.code(409).send({ error: { code: 'SESSION_AUTHORIZATION_REVOKED' } });
    const parsed = toolApprovalDecisionSchema
      .extend({ offerDigest: z.string().regex(/^[a-f0-9]{64}$/), taskOnly: z.boolean().optional() })
      .safeParse(request.body);
    if (!parsed.success || parsed.data.decision !== 'approved')
      return reply.code(400).send({ error: { code: 'INVALID_APPROVAL' } });
    try {
      const authorization = await options.capabilityPermissions.remember(
        run,
        callId,
        parsed.data.requestDigest,
        principal,
        parsed.data.offerDigest,
        parsed.data.taskOnly === true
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
  if (options.bindInteractions !== false)
    genuiInteractions.bind({
      permission: async ({ runId, callId, requestDigest, decision, principal }) => {
        // Per-run authorization stays in the authoritative execution store.
        const run = await store.getRun(runId);
        if (
          !run ||
          run.tenantId !== principal.tenantId ||
          run.workspaceId !== principal.workspaceId ||
          run.input.principal?.subject.id !== principal.subject.id
        )
          return { ok: false, missing: true, reason: 'not-found' };
        if (decision === 'rejected' && options.capabilityPermissions) {
          try {
            await options.capabilityPermissions.reject(run, callId, requestDigest, principal);
          } catch {
            return { ok: false, missing: false, reason: 'permission_request_stale' };
          }
          kickExecution();
          await refreshApprovalActivity(run);
          return { ok: true, result: { outcome: 'decided' } };
        }
        if (options.bridgedApprovals) {
          const bridged = (await options.bridgedApprovals.listApprovals(runId)).find(
            (row) => row.callId === callId
          );
          if (bridged) {
            const decided = await options.bridgedApprovals.decideApproval({
              runId,
              callId,
              requestDigest,
              decision,
              decidedBy: principal.subject.id,
              now: new Date()
            });
            if (decided.outcome === 'refused')
              return { ok: false, missing: decided.reason === 'not-found', reason: decided.reason };
            await refreshApprovalActivity(run);
            return {
              ok: true,
              result: {
                outcome: decided.outcome,
                approval: {
                  requestDigest: decided.record.argumentsDigest,
                  status: decided.record.status,
                  requestedAt: decided.record.requestedAt,
                  decidedAt: decided.record.decidedAt,
                  decidedBy: decided.record.decidedBy
                }
              }
            };
          }
        }
        const result = await store.decideApproval({
          runId,
          callId,
          requestDigest,
          decision,
          principal,
          now: new Date()
        });
        if (result.outcome === 'rejected')
          return { ok: false, missing: result.reason === 'not-found', reason: result.reason };
        kickExecution();
        await refreshApprovalActivity(run);
        return { ok: true, result };
      }
    });
  for (const url of [
    '/api/v1/genui/runs/:runId/permissions/:callId',
    '/api/v1/runs/:runId/approvals/:callId'
  ])
    app.post(url, async (request, reply) => {
      const { runId, callId } = request.params as { runId: string; callId: string };
      const run = await store.getRun(runId);
      const principal = principalOf?.(request);
      if (!run || !principal || principal.subject.kind !== 'user' || !visible(request, run)) {
        return reply.code(404).send({
          error: { code: 'RUN_NOT_FOUND', message: 'Run not found', requestId: request.id }
        });
      }
      const parsed = toolApprovalDecisionSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({
          error: {
            code: 'INVALID_APPROVAL',
            message: 'A decision and exact request digest are required',
            requestId: request.id
          }
        });
      const decided = await genuiInteractions.decidePermission({
        runId,
        callId,
        ...parsed.data,
        principal
      });
      if (!decided.ok)
        return reply.code(decided.missing ? 404 : 409).send({
          error: { code: 'APPROVAL_REFUSED', message: decided.reason, requestId: request.id }
        });
      return decided.result;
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
