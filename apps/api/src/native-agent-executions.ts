import type { PluginCatalog } from '@keeco/agent-platform';
import {
  cordisSessionItems,
  cordisSealedItems,
  type CordisCatalogReader
} from './cordis-plugin-views.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, QueryResultRow } from 'pg';
import type {
  AgentRunService,
  RunRecord,
  RunStore,
  CallRecord,
  ExecutionBinding,
  ExecutionPublicationService
} from '@keeco/agent-runtime';
import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import type { AgentRuntimeTrigger } from './agent-runtime-sessions.js';

export interface AgentExecutionRoutesOptions {
  pool: Pool;
  cordis?: CordisCatalogReader;
  catalog?: PluginCatalog | null;
  ledger?: RunStore;
  runs?: AgentRunService;
  workspaceId?: string;
  /** Production runtime-session adapter; absent keeps the honest 501. */
  runtimeTrigger?: AgentRuntimeTrigger | null;
  /**
   * Cordis-native publication derivation (docs/plans/2026-09-24-plugin-revision-cordis-design.md);
   * absent keeps the honest 409 placeholder.
   */
  publications?: ExecutionPublicationService | null;
  resolveActor(request: FastifyRequest): { tenantId: string; userId: string } | null;
}
const query = z.strictObject({ executionID: z.string().min(1).max(256) });
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function savedExecutionReports(calls: readonly CallRecord[]) {
  return calls.flatMap((call) => {
    if (call.kind !== 'tool' || call.capabilityId !== 'report.html' || call.status !== 'succeeded')
      return [];
    const receipt = z
      .object({ saved: z.literal(true), artifactId: z.string(), title: z.string() })
      .safeParse(call.result);
    if (!receipt.success || !isEntityId(receipt.data.artifactId)) return [];
    const { artifactId, title } = receipt.data;
    return [
      {
        artifactId,
        title,
        previewUrl: `/api/v1/reports/${artifactId}/preview`,
        downloadUrl: `/api/v1/reports/${artifactId}/download`
      }
    ];
  });
}
const statusOf = (run: RunRecord, calls: CallRecord[]) => {
  if (run.status === 'pending') return 'queued';
  if (run.status === 'canceling') return 'cancelling';
  if (run.status === 'canceled') return 'cancelled';
  if (
    run.status === 'running' &&
    calls.some(
      (call) =>
        call.status === 'intended' &&
        call.generation === run.leaseGeneration &&
        call.approval?.status === 'pending'
    )
  )
    return 'waiting';
  return run.status;
};

/** These are projections of native authority; the legacy row contributes identities only. */
export function registerAgentExecutionRoutes(
  app: FastifyInstance,
  options: AgentExecutionRoutesOptions
): void {
  const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
    reply.code(status).send({ error: { code, message } });
  const read = async (request: FastifyRequest, reply: FastifyReply, executionId?: string) => {
    const actor = options.resolveActor(request);
    if (!actor) {
      fail(reply, 401, 'authentication_required', 'Authentication is required.');
      return null;
    }
    const parsed = query.safeParse(executionId ? { executionID: executionId } : request.query);
    if (!parsed.success) {
      fail(reply, 400, 'invalid_request', 'executionID is required.');
      return null;
    }
    const row = (
      await options.pool.query<QueryResultRow>(
        'SELECT * FROM agent_executions WHERE id=$1 AND tenant_id=$2 AND created_by=$3',
        [parsed.data.executionID, actor.tenantId, actor.userId]
      )
    ).rows[0];
    if (!row) {
      fail(reply, 404, 'not_found', 'Execution not found.');
      return null;
    }
    if (!row['native_run_id']) return { row, run: null, calls: [] as CallRecord[] };
    if (!options.ledger) {
      fail(reply, 503, 'execution_authority_unavailable', 'Execution authority unavailable.');
      return null;
    }
    const run = await options.ledger.getRun(String(row['native_run_id']));
    if (
      !run ||
      run.tenantId !== actor.tenantId ||
      run.workspaceId !== options.workspaceId ||
      run.workspaceId !== row['workspace_id'] ||
      run.input.principal?.subject.kind !== 'user' ||
      run.input.principal.subject.id !== actor.userId
    ) {
      fail(reply, 404, 'not_found', 'Execution not found.');
      return null;
    }
    const calls = await options.ledger.listCalls(run.id);
    return { row, run, calls };
  };
  const wire = ({
    row,
    run,
    calls
  }: {
    row: QueryResultRow;
    run: RunRecord | null;
    calls: CallRecord[];
  }) =>
    run
      ? {
          id: row['id'],
          tenantId: run.tenantId,
          agentId: run.binding?.agent?.agentId ?? row['agent_id'],
          runtimeRevisionId: run.binding?.agent?.revisionId ?? '',
          runtimeAuthority: 'production',
          runtimeRevisionDigest: run.binding?.agent?.revisionDigest ?? '',
          agentPlanDigest: run.binding?.agent?.behaviorDigest ?? '',
          triggerId: row['trigger_id'],
          triggerKind: row['trigger_kind'],
          runtimeSessionId: row['runtime_session_id'],
          conversationId: row['conversation_id'],
          nativeRunId: run.id,
          status: statusOf(run, calls),
          failureCode: run.failure?.code ?? '',
          deadline:
            run.budget.runDeadlineMs === null
              ? null
              : new Date(run.createdAt.getTime() + run.budget.runDeadlineMs).toISOString(),
          attemptCount: run.usage.attemptsCreated,
          maxAttempts: run.budget.maxAttemptsPerCall,
          version: run.driverVersion + 1,
          createdAt: run.createdAt.toISOString(),
          updatedAt: run.updatedAt.toISOString()
        }
      : {
          id: row['id'],
          tenantId: row['tenant_id'],
          agentId: row['agent_id'],
          runtimeRevisionId: row['runtime_revision_id'],
          runtimeAuthority: 'production',
          runtimeRevisionDigest: row['runtime_revision_digest'],
          agentPlanDigest: row['agent_plan_digest'],
          triggerId: row['trigger_id'],
          triggerKind: row['trigger_kind'],
          runtimeSessionId: row['runtime_session_id'],
          conversationId: row['conversation_id'],
          status:
            row['status'] === 'pending'
              ? 'queued'
              : row['status'] === 'waiting_input'
                ? 'waiting'
                : row['status'],
          failureCode: row['failure_code'],
          deadline: row['deadline'],
          cancelRequestedAt: row['cancel_requested_at'],
          attemptCount: Number(row['attempt_count']),
          maxAttempts: Number(row['max_attempts']),
          version: Number(row['version']),
          createdAt: row['created_at'],
          updatedAt: row['updated_at'],
          executionSource: 'historical-record'
        };
  const detail = async (request: FastifyRequest, reply: FastifyReply) => {
    const execution = await read(request, reply);
    return execution ? reply.send(wire(execution)) : reply;
  };
  const observation = async (request: FastifyRequest, reply: FastifyReply) => {
    const execution = await read(request, reply);
    if (!execution) return reply;
    if (!execution.run)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Historical execution has no connected execution authority.'
      );
    return reply.send({
      execution: wire(execution),
      operations: execution.calls.map((call, index) => ({
        id: call.id,
        sequence: index + 1,
        turn: typeof call.input.round === 'number' ? call.input.round : 0,
        generation: call.generation,
        kind: call.kind === 'model' ? 'model_call' : 'plugin_call',
        status:
          (
            { intended: 'pending', dispatched: 'running', canceled: 'cancelled' } as Record<
              string,
              string
            >
          )[call.status] ?? call.status,
        operation: call.capabilityId,
        requestDigest: sha(call.input),
        ...(call.result ? { resultDigest: sha(call.result) } : {}),
        failureCode: call.error?.code ?? '',
        hasResult: call.result !== null
      }))
    });
  };
  const result = async (request: FastifyRequest, reply: FastifyReply) => {
    const execution = await read(request, reply);
    if (!execution) return reply;
    if (!execution.run) {
      if (!['succeeded', 'failed', 'cancelled'].includes(String(execution.row['status'])))
        return fail(
          reply,
          503,
          'execution_authority_unavailable',
          'Historical execution has no connected execution authority.'
        );
      return reply.send({
        executionId: execution.row['id'],
        payload: execution.row['result'] || null
      });
    }
    if (!['succeeded', 'failed', 'canceled'].includes(execution.run.status))
      return fail(reply, 409, 'execution_not_terminal', 'Execution has not finished.');
    const reports = savedExecutionReports(execution.calls);
    return reply.send({
      executionId: execution.row['id'],
      payload: execution.run.output,
      ...(reports.length ? { reports } : {})
    });
  };
  const cancel = async (request: FastifyRequest, reply: FastifyReply) => {
    const execution = await read(request, reply);
    if (!execution) return reply;
    if (!execution.run)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Historical execution has no connected execution authority.'
      );
    const body = z
      .strictObject({ expectedVersion: z.number().int().positive() })
      .safeParse(request.body);
    if (!body.success) return fail(reply, 400, 'invalid_request', 'expectedVersion is required.');
    if (!options.runs)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Execution authority unavailable.'
      );
    const canceled = await options.runs.cancel(execution.run.id, body.data.expectedVersion - 1);
    if (canceled.outcome === 'rejected')
      return fail(reply, 409, canceled.reason, 'Execution changed or is terminal.');
    return reply.send(wire({ ...execution, run: canceled.run }));
  };
  /** Frozen plugin-snapshot projection shared by the plugins read and the derive response. */
  const pluginItemsOf = (binding: ExecutionBinding) => {
    const bound = new Map(
      binding.tools
        .filter((tool) => tool.plugin)
        .map((tool) => [tool.plugin!.installationId, tool.plugin!])
    );
    return [...bound.values()].map((plugin) => ({
      id: plugin.installationId,
      installationHandle: plugin.installationId,
      packageKey: plugin.packageKey,
      pluginKey: plugin.packageKey,
      contract: 'plugin.invoke',
      category: 'tool',
      name: plugin.packageKey,
      summary: '',
      providerName: '',
      availability: 'unavailable',
      configurationRequired: false,
      configurationStatus: 'not_required',
      configurationRevision: plugin.packageDigest,
      selectable: false,
      removable: false,
      statusDetail: 'Frozen publication snapshot; current authorization is checked at execution.',
      abilities: binding.tools
        .filter((tool) => tool.plugin?.installationId === plugin.installationId)
        .flatMap((tool) => tool.operations.map((operation) => ({ id: operation, kind: 'tool' }))),
      surfaces: []
    }));
  };
  const plugins = async (request: FastifyRequest, reply: FastifyReply) => {
    const execution = await read(request, reply);
    if (!execution) return reply;
    if (!execution.run)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Historical execution has no connected execution authority.'
      );
    const actor = options.resolveActor(request)!;
    const current = options.cordis
      ? cordisSessionItems(
          await options.cordis(actor),
          options.catalog
            ? await options.catalog.listPlugins(
                {
                  ...actor,
                  workspaceIds: options.workspaceId ? [options.workspaceId] : [],
                  includeAllScopes: false
                },
                0
              )
            : []
        )
      : null;
    const sealed = execution.run.binding ? pluginItemsOf(execution.run.binding) : [];
    return reply.send({
      revision: execution.run.leaseGeneration + 1,
      revisionToken: execution.run.binding?.closureDigest ?? '',
      items: current ? cordisSealedItems(sealed, current) : sealed,
      availableItems: current
        ? current.map((item) => ({
            ...item,
            selectable: false,
            removable: false,
            statusDetail: `${item.statusDetail} 本轮已密封，变更用于新一轮执行。`
          }))
        : []
    });
  };
  const revise = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = z.object({ executionId: z.string().min(1) }).safeParse(request.body);
    if (!body.success) return fail(reply, 400, 'invalid_request', 'executionId is required.');
    const execution = await read(request, reply, body.data.executionId);
    if (!execution) return reply;
    if (!execution.run)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Historical execution has no connected execution authority.'
      );
    const publications = options.publications ?? null;
    if (!publications) {
      return fail(
        reply,
        409,
        'execution_configuration_immutable',
        'Running executions retain their approved publication; publish a new configuration for a new execution.'
      );
    }
    const actor = options.resolveActor(request);
    if (!actor) {
      return fail(reply, 401, 'authentication_required', 'Authentication is required.');
    }
    // Cordis-native revision (2026-09-24 design): derive the NEXT publication
    // from this run's sealed closure. The in-flight run keeps its own
    // publication and runs it to completion; the derived generation becomes
    // the default binding for NEW triggers. Nothing is hot-swapped.
    const derived = await publications.deriveFromExecution({
      run: execution.run,
      baseExecutionId: String(execution.row['id']),
      actor
    });
    if (!derived.ok) {
      return fail(
        reply,
        derived.reason === 'forbidden' ? 403 : 409,
        derived.reason,
        derived.message
      );
    }
    return reply.code(201).send({
      revision: execution.run.leaseGeneration + derived.publication.generation,
      revisionToken: derived.publication.closureDigest,
      items: pluginItemsOf(derived.publication.binding),
      availableItems: []
    });
  };
  const trigger = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = options.resolveActor(request);
    if (!actor) return fail(reply, 401, 'authentication_required', 'Authentication is required.');
    const adapter = options.runtimeTrigger ?? null;
    if (!adapter)
      return fail(
        reply,
        501,
        'runtime_session_not_migrated',
        'Manual execution requires the production runtime session adapter.'
      );
    const result = await adapter.trigger(actor, request.body);
    if (!result.ok) return fail(reply, result.status, result.code, result.message);
    const execution = await read(request, reply, result.executionId);
    if (!execution) return reply;
    if (!execution.run)
      return fail(
        reply,
        503,
        'execution_authority_unavailable',
        'Execution authority unavailable.'
      );
    return reply.code(201).send({ ...wire(execution), created: true });
  };
  app.post('/api/v1/agent-executions/conversation', async (request, reply) => {
    const actor = options.resolveActor(request);
    const body = z.object({ runtimeSessionId: z.string().min(1).max(120) }).safeParse(request.body);
    if (!actor) return fail(reply, 401, 'authentication_required', 'Authentication is required.');
    if (!body.success) return fail(reply, 400, 'invalid_request', 'Runtime session is required.');
    if (!options.runtimeTrigger)
      return fail(reply, 503, 'session_entry_unavailable', '会话暂不可用。');
    try {
      return await options.runtimeTrigger.openConversation(actor, body.data.runtimeSessionId);
    } catch {
      return fail(
        reply,
        409,
        'runtime_conversation_unavailable',
        '当前智能体无法打开会话，请重新打开应用。'
      );
    }
  });
  app.post('/api/v1/agent-executions', trigger);
  app.post('/api/runtime/v1/agent-executions', trigger);
  app.get('/api/v1/agent-executions/detail', detail);
  app.get('/api/runtime/v1/agent-executions/detail', detail);
  app.get('/api/v1/agent-executions/observation', observation);
  app.get('/api/runtime/v1/agent-executions/observation', observation);
  app.get('/api/v1/agent-executions/result', result);
  app.get('/api/runtime/v1/agent-executions/result', result);
  app.post('/api/v1/agent-executions/cancel', cancel);
  app.post('/api/runtime/v1/agent-executions/cancel', cancel);
  app.get('/api/v1/agent-executions/plugins', plugins);
  app.get('/api/runtime/v1/agent-executions/plugins', plugins);
  app.post('/api/v1/agent-executions/plugins/revisions', revise);
  app.post('/api/runtime/v1/agent-executions/plugins/revisions', revise);
}
