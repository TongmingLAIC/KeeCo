// T4 工作流执行闭环 — real PostgreSQL chain for agent-bound workflow
// sub-tasks (WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08
// verification).
//
// What these suites prove over the unit file (tests/workflow-task-target.test.ts):
//
// - the full production composition: a published workflow, a captured model
//   publication revision, an agent draft bound to that workflow
//   (boundWorkflowId), an AgentSessionDebugAuthority snapshot sealing the
//   workflow pin, and the workflow-lane AgentRunService (graph port +
//   workflowBindingAuthority + WorkflowAgentPinAuthority) with
//   withAgentPins(null, debugAuthority) — the exact worker shape;
// - the agent's model calls the `workflow.task` tool through a LIVE
//   openai.chat fixture (wire name workflow_task) and the dispatch creates
//   ONE tracked workflow_executions row with the sealed pin identity, the
//   `agent-task:{parentRunId}:{callId}` delivery key and parent_run_id set;
// - the child execution is claimed by the same runtime/pump machinery
//   (idempotency key `workflow:{executionId}` → exactly one ledger run) and
//   its output returns through the tool receipt into the parent's transcript;
// - the on_demand approval gate holds the external-unknown sub-task dispatch
//   until an explicit decision, and the decision executes it exactly once;
// - raced duplicate createSubtask inserts converge to the same row (0160
//   partial unique index over delivery_key);
// - a revoked release fails a later debug submission closed;
// - parent cancellation propagates: parent run cancel → target requestCancel
//   → child execution cancelled + child ledger run canceled → parent call
//   settled canceled (workflow_task_canceled);
// - a sub-task deadline routes through the runtime's cancel path and (with an
//   actively converging loop) settles canceled — the never-converging
//   external-unknown branch is covered deterministically in the unit file.
//
// The convergence loop mirrors the worker tick shape but uses dispatchReady
// (claim without awaiting attempts): the parent's tool attempt polls the
// workflow_executions row while later passes pump/reconcile the child — a
// pass that awaited dispatchAll would self-deadlock on that poll.
//
// PostgreSQL-only: silently skipped without `.local/test-database.yaml`
// (same convention as every *.pg.test.ts suite).
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool, QueryResultRow } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ModelCatalogService,
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  createDispatchModelClient,
  type CatalogActor,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  type CallRecord,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  AgentSessionDebugAuthority,
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  WorkflowTaskTarget,
  modelAuthorityOf,
  workflowBindingAuthority
} from '@keeco/execution-plane';
import {
  AgentAuthoringService,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  isGraphAgentSpec,
  parseAgentSpec,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import {
  fixtures,
  modelCallGraph,
  definition,
  start,
  end,
  edge,
  baseNode,
  literal,
  ref,
  shaDigestOf as modelDigestOf
} from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { runApproval } from './helpers/permission-policy.js';

const suite = !existsSync('.local/test-database.yaml') ? describe.skip : describe;

const TENANT = graphPrincipal.tenantId;
const WORKSPACE = graphPrincipal.workspaceId;
const ACTOR = graphPrincipal.subject.id;

interface Fixture {
  pool: Pool;
  store: PgRunStore;
  runs: AgentRunService;
  runtime: PgWorkflowRuntime;
  lifecycle: WorkflowLifecycleService;
  requests: { model: string; auth: string | undefined }[];
  workflowId: string;
  releaseId: string;
  admitted: {
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  };
  target: WorkflowTaskTarget;
  kick(): void;
  pass(): Promise<void>;
  converge(runId: string, maxPasses?: number): Promise<RunRecord>;
  submit(options?: {
    approvalMode?: 'on_demand' | 'full_access';
    key?: string;
  }): ReturnType<AgentRunService['submit']>;
  executionRow(id: string): Promise<QueryResultRow>;
  subtaskRow(parentRunId: string): Promise<QueryResultRow>;
  agentRunCount(executionId: string): Promise<number>;
  untilToolCall(runId: string): Promise<CallRecord>;
  untilToolSettled(runId: string): Promise<CallRecord>;
  untilSubtask(parentRunId: string): Promise<QueryResultRow>;
}

suite('workflow sub-tasks over the real lanes (T4)', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  async function fixture(options?: {
    question?: boolean;
    taskTimeoutMs?: number;
    cancelGraceMs?: number;
  }): Promise<Fixture> {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('PostgreSQL required');
    const schema = `wf_task_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    await pool.query(
      "INSERT INTO identity_tenants (id, name, status) VALUES ($1, 'Workflow test', 'active') ON CONFLICT DO NOTHING",
      [TENANT]
    );

    // Live openai.chat upstream fixture. Plain calls echo `answer:<model>`;
    // a request whose tools include the sanitized `workflow_task` name and
    // which has not yet seen a tool receipt answers with ONE workflow.task
    // tool call (the wire name is restored to `workflow.task` per request).
    const requests: { model: string; auth: string | undefined }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        tools?: { function?: { name?: string } }[];
        messages?: { role?: string }[];
      };
      requests.push({ model: body.model, auth: request.headers.authorization });
      const wantsTask = (body.tools ?? []).some((tool) => tool.function?.name === 'workflow_task');
      const hasToolReceipt = (body.messages ?? []).some((message) => message.role === 'tool');
      response.writeHead(200, { 'content-type': 'application/json' });
      if (wantsTask && !hasToolReceipt) {
        response.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'wt-1',
                      type: 'function',
                      function: {
                        name: 'workflow_task',
                        arguments: JSON.stringify({
                          operation: 'run',
                          payload: 'etl input'
                        })
                      }
                    }
                  ]
                },
                finish_reason: 'tool_calls'
              }
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          })
        );
        return;
      }
      response.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `answer:${body.model}` },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanup.push(
      () =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        })
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    // Catalog: one enabled openai.chat model on an active credentialed
    // provider, plus a CAPTURED publication revision (the debug authority
    // resolves model dependencies through it, so the agent spec must pin the
    // captured digest — exactly what authoring does in production).
    const catalog = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
      preferences: { owner: 'account' }
    });
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const policy = new TenantScopeModelAccessPolicy(catalog);
    const catalogService = new ModelCatalogService(
      catalog,
      credentials,
      new ProviderProbe({ store: catalog, credentials, fetchImpl: fetch }),
      policy
    );
    const own: CatalogActor = { tenantId: TENANT, userId: ACTOR, admin: false };
    const provider = await catalogService.createProvider(own, {
      providerKey: 'workflow-route',
      name: 'Workflow Route',
      baseUrl,
      apiKey: 'fixture-secret',
      rpmLimit: null,
      tpmLimit: null
    });
    const model = await catalogService.createModel(own, {
      providerId: provider.id,
      modelId: 'workflow-main',
      legacyModelIds: [],
      upstreamModelId: 'upstream-main',
      name: 'Workflow main',
      protocol: 'openai.chat'
    });
    const publicationRevisions = new ModelPublicationRevisionService(
      catalog,
      policy,
      new SqlModelPublicationRevisionStore(postgresEngine(pool, { detached: true }))
    );
    if (!own.userId) throw new Error('Expected authenticated model owner');
    const captured = await publicationRevisions.capture({ ...own, userId: own.userId }, model.id);
    const modelAuthority = modelAuthorityOf(catalog, policy, credentials);
    const dispatchClient = createDispatchModelClient({
      store: catalog,
      credentials,
      policy,
      fallbackPrincipal: { tenantId: 'forbidden-worker', userId: 'forbidden-worker' },
      async resolveDefaultIdentifier() {
        throw new Error('Workflow graph dispatch must not use a default');
      }
    });

    // The bound workflow (the sub-task target): a ModelCall whose input is a
    // literal, so ANY payload the tool call supplies is admissible; the
    // question variant waits for a signal that never comes (cancel/timeout
    // observability without racing a fast model call).
    const agentPlatformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const authoring = new WorkflowAuthoringService(agentPlatformStore);
    const lifecycle = new WorkflowLifecycleService(agentPlatformStore);
    const spec = options?.question
      ? definition(
          [
            start(),
            {
              ...baseNode('question'),
              kind: 'Question',
              outputs: [{ name: 'answer', schemaRef: '#/schemas/text' }],
              config: {
                question: {
                  question: literal('Choose'),
                  options: ['yes', 'no'],
                  timeoutSeconds: 30
                }
              }
            },
            end(ref('question.answer')),
            { ...end(literal('timeout')), id: 'timeout-end' }
          ],
          [
            edge('start', 'question'),
            edge('question', 'end'),
            edge('question', 'timeout-end', 'timeout')
          ]
        )
      : modelCallGraph(model.id);
    spec.dependencyRequirements = [
      { id: model.id, kind: 'model', revisionDigest: modelDigestOf(model.id) }
    ];
    if (options?.question) spec.evaluationPolicy.requiredSuites = [];
    const { workflow } = await authoring.createWorkflow({
      tenantId: TENANT,
      name: 'workflow-subtask-fixture',
      actor: ACTOR,
      spec
    });
    const { candidate } = await lifecycle.createCandidate({
      tenantId: TENANT,
      workflowId: workflow.id,
      actor: ACTOR
    });
    await lifecycle.recordValidation({
      tenantId: TENANT,
      workflowId: workflow.id,
      candidateId: candidate.id,
      actor: ACTOR
    });
    const admittedChain = await lifecycle.admitCandidate({
      tenantId: TENANT,
      workflowId: workflow.id,
      candidateId: candidate.id,
      actor: ACTOR
    });
    if (!admittedChain.revision)
      throw new Error(
        `workflow: admission did not mint a revision: ${admittedChain.decision.reasonCodes.join(', ')}`
      );
    const published = await lifecycle.publishRelease({
      tenantId: TENANT,
      workflowId: workflow.id,
      revisionId: admittedChain.revision.id,
      channel: 'stable',
      environmentId: 'env-fixture',
      actor: ACTOR
    });

    // The worker composition, minus Cordis: the workflow runtime (graph port
    // + sub-task lane), the workflow.task target over the same ledger, the
    // debug authority over the platform store (model publication revisions +
    // the runtime's production admission lane), and the graph-only
    // AgentRunService with withAgentPins(null, debugAuthority).
    const store = new PgRunStore(pool);
    const runtime = new PgWorkflowRuntime({
      pool,
      models: catalog,
      runs: store,
      workspaceId: WORKSPACE,
      workerId: 'workflow-test-worker'
    });
    let kicking = false;
    let kickAgain = false;
    let kickStopped = false;
    let kickPass = Promise.resolve();
    const kick = (): void => {
      if (kickStopped) return;
      if (kicking) {
        kickAgain = true;
        return;
      }
      kicking = true;
      kickPass = (async () => {
        try {
          do {
            kickAgain = false;
            await runtime.pump();
            await runs.recover();
            await runs.dispatchReady().catch(() => undefined);
          } while (kickAgain && !kickStopped);
        } finally {
          kicking = false;
        }
      })();
    };
    const target = new WorkflowTaskTarget({
      store,
      subtasks: () => runtime,
      wake: () => kick(),
      pollIntervalMs: 25,
      ...(options?.taskTimeoutMs !== undefined ? { taskTimeoutMs: options.taskTimeoutMs } : {}),
      ...(options?.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {})
    });
    const targets = [new LocalTrustedTarget(dispatchClient, []), target];
    const debugAuthority = new AgentSessionDebugAuthority({
      store: agentPlatformStore,
      models: publicationRevisions,
      // Same admission semantics the worker wires: snapshot create seals the
      // latest production revision; every resolve re-proves the pinned one.
      workflows: {
        admitLatestProduction: (actor, workflowId) =>
          runtime.admitProduction(actor.tenantId, workflowId),
        verifyPinned: async (actor, pin) => {
          const admitted = await runtime.admitProductionRevision(
            actor.tenantId,
            pin.runtimeRevisionId
          );
          if (
            admitted.workflowId !== pin.workflowId ||
            admitted.runtimeRevisionId !== pin.runtimeRevisionId ||
            admitted.runtimeRevisionDigest !== pin.runtimeRevisionDigest ||
            admitted.workflowPlanDigest !== pin.workflowPlanDigest
          )
            throw new Error('调试快照固定的工作流版本与当前授权不一致');
        }
      }
    });
    // The debugged agent: runnableAgent graph pinned to the captured model
    // revision and bound to the workflow above.
    const agentSpec = parseAgentSpec(fixtures.runnableAgent);
    if (!isGraphAgentSpec(agentSpec)) throw new Error('graph agent spec required');
    for (const node of agentSpec.graph.nodes)
      if (node.kind === 'AgentStep') node.failurePolicy.maxAttempts = 1;
    agentSpec.dependencyRequirements = agentSpec.dependencyRequirements.map((dependency) =>
      dependency.kind === 'model'
        ? { ...dependency, revisionDigest: captured.revisionDigest }
        : dependency
    );
    const agents = new AgentAuthoringService(agentPlatformStore);
    const { agent } = await agents.createAgent({
      tenantId: TENANT,
      actor: ACTOR,
      name: 'Sub-task Agent',
      spec: agentSpec,
      boundWorkflowId: workflow.id
    });
    const reference = await debugAuthority.create(
      { tenantId: TENANT, userId: ACTOR },
      agent.id,
      agentSpec
    );
    const resolver = workflowBindingAuthority(
      {
        account: {
          async userById() {
            return { status: 'active' };
          }
        },
        services: null,
        model: modelAuthority,
        skills: null,
        plugins: null,
        agentDebug: debugAuthority,
        targets,
        scope: graphPrincipal
      },
      new WorkflowAgentPinAuthority({
        store: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        }),
        models: catalog
      })
    );
    const runs = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      targets,
      authority: 'workflow-fixture',
      scope: graphPrincipal,
      principalScope: true,
      resolver,
      revalidator: resolver,
      instructions: resolver,
      defaultExecutionKind: () => 'legacy',
      graph: runtime.graph,
      canServeRun: (run) => !!run.binding?.graph,
      maxConcurrentAttempts: 4
    });
    runtime.bindService(runs).withAgentPins(null, debugAuthority);
    const admitted = await runtime.admitProduction(TENANT, workflow.id);

    cleanup.push(async () => {
      kickStopped = true;
      await kickPass;
      await runs.quiesce({ abort: true });
      await target.close();
    });

    async function executionRow(id: string): Promise<QueryResultRow> {
      const row = (await pool.query(`SELECT * FROM workflow_executions WHERE id = $1`, [id]))
        .rows[0];
      if (!row) throw new Error(`execution ${id} disappeared`);
      return row;
    }
    const until = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!(await predicate())) {
        if (Date.now() > deadline) {
          const evidence = await pool.query('SELECT status, failure FROM agent_runs');
          const calls = await pool.query('SELECT capability_id, status, error FROM agent_calls');
          throw new Error(
            'condition not reached: ' +
              JSON.stringify({
                runs: evidence.rows,
                calls: calls.rows,
                requests: requests.map((r) => r.model)
              })
          );
        }
        kick();
        await kickPass;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const subtaskRow = async (parentRunId: string): Promise<QueryResultRow> => {
      const row = (
        await pool.query(`SELECT * FROM workflow_executions WHERE parent_run_id = $1`, [
          parentRunId
        ])
      ).rows[0];
      if (!row) throw new Error(`no sub-task row for ${parentRunId}`);
      return row;
    };
    const fixtureApi: Fixture = {
      pool,
      store,
      runs,
      runtime,
      lifecycle,
      requests,
      workflowId: workflow.id,
      releaseId: published.release.id,
      admitted,
      target,
      kick,
      pass: () => kickPass,
      converge: async (runId, maxPasses = 200) => {
        for (let passCount = 0; passCount < maxPasses; passCount++) {
          kick();
          await kickPass;
          const run = await store.getRun(runId);
          if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) return run;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`run ${runId} did not settle`);
      },
      submit: (overrides) =>
        runs.submit(
          {
            idempotencyKey: overrides?.key ?? `agent-task-${randomBytes(8).toString('hex')}`,
            prompt: JSON.stringify({ question: 'run the etl' }),
            tools: ['workflow.task'],
            budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 120_000 },
            approvalMode: overrides?.approvalMode ?? 'full_access'
          },
          { principal: graphPrincipal, agentDebug: reference }
        ),
      executionRow,
      subtaskRow,
      agentRunCount: async (executionId) =>
        Number(
          (
            await pool.query(
              `SELECT count(*)::int AS n FROM agent_runs
               WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
              [TENANT, WORKSPACE, `workflow:${executionId}`]
            )
          ).rows[0].n
        ),
      untilToolCall: async (runId) => {
        await until(async () =>
          Boolean((await store.listCalls(runId)).some((call) => call.kind === 'tool'))
        );
        const tool = (await store.listCalls(runId)).find((call) => call.kind === 'tool');
        if (!tool) throw new Error('tool call expected');
        return tool;
      },
      untilToolSettled: async (runId) => {
        await until(async () => {
          const tool = (await store.listCalls(runId)).find((call) => call.kind === 'tool');
          return Boolean(
            tool && ['succeeded', 'failed', 'canceled', 'unknown'].includes(tool.status)
          );
        });
        const tool = (await store.listCalls(runId)).find((call) => call.kind === 'tool');
        if (!tool) throw new Error('tool call expected');
        return tool;
      },
      untilSubtask: async (parentRunId) => {
        await until(async () =>
          Boolean(
            (
              await pool.query(`SELECT 1 FROM workflow_executions WHERE parent_run_id = $1`, [
                parentRunId
              ])
            ).rows.length
          )
        );
        return subtaskRow(parentRunId);
      }
    };
    return fixtureApi;
  }

  it('runs the bound workflow as one sealed, approved sub-task end to end', async () => {
    const f = await fixture();
    const submitted = await f.submit({ approvalMode: 'on_demand' });
    if (submitted.outcome !== 'created') throw new Error(`created expected: ${submitted.outcome}`);
    const runId = submitted.run.id;
    // Round 1 reaches the model and the external-unknown sub-task call HOLDS.
    const holding = await f.untilToolCall(runId);
    expect(holding).toMatchObject({
      status: 'intended',
      attemptCount: 0,
      approval: { status: 'pending' }
    });
    const decision = await f.store.decideApproval({
      runId,
      callId: holding.id,
      requestDigest: holding.approval!.requestDigest,
      decision: 'approved',
      principal: graphPrincipal,
      now: new Date()
    });
    expect(decision).toMatchObject({ outcome: 'decided' });
    const run = await f.converge(runId);
    expect(run.status).toBe('succeeded');
    expect(String(run.output)).toContain('answer:upstream-main');
    // The sealed binding carried exactly the workflow pin the snapshot sealed.
    expect(run.binding?.tools[0]?.workflow).toMatchObject({
      workflowId: f.workflowId,
      runtimeRevisionId: f.admitted.runtimeRevisionId,
      runtimeRevisionDigest: f.admitted.runtimeRevisionDigest,
      workflowPlanDigest: f.admitted.workflowPlanDigest
    });
    const calls = await f.store.listCalls(runId);
    expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
    const tool = calls.find((call) => call.kind === 'tool');
    if (!tool) throw new Error('tool call expected');
    expect(
      tool.status,
      JSON.stringify({
        error: tool.error,
        runs: (await f.pool.query('SELECT status, failure FROM agent_runs')).rows
      })
    ).toBe('succeeded');
    expect(tool.result).toMatchObject({
      status: 'succeeded',
      workflowId: f.workflowId,
      output: 'answer:upstream-main'
    });
    const executionId = String((tool.result as { executionId: string }).executionId);
    const row = await f.executionRow(executionId);
    expect(row.parent_run_id).toBe(runId);
    expect(row.delivery_key).toBe(`agent-task:${runId}:${tool.id}`);
    expect(row.trigger_kind).toBe('manual');
    expect(row.runtime_revision_id).toBe(f.admitted.runtimeRevisionId);
    expect(row.status).toBe('succeeded');
    // The child is ONE ledger run claimed by the same pump machinery.
    const childRun = await f.store.getRun(String(row.agent_run_id));
    expect(childRun?.status).toBe('succeeded');
    expect(childRun?.binding?.graph).toBeDefined();
    expect(await f.agentRunCount(executionId)).toBe(1);
    const events = (await f.store.listEvents(runId, 0, 100)).events;
    expect(events.filter((event) => event.type === 'call.approval_requested')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'call.approval_decided')).toHaveLength(1);
    // Parent round 1 (tool offer) → child ModelCall → parent round 2 (receipt).
    expect(f.requests).toHaveLength(3);
    expect(f.requests.every((request) => request.auth === 'Bearer fixture-secret')).toBe(true);
  }, 30_000);

  it('refuses mismatched sub-task input before creating a child execution', async () => {
    const f = await fixture();
    await expect(
      f.runtime.createSubtask({
        tenantId: TENANT,
        createdBy: ACTOR,
        parentRunId: 'invalid-parent',
        callId: 'invalid-call',
        pin: f.admitted,
        payload: { unexpected: 'object for a text workflow' }
      })
    ).rejects.toMatchObject({ code: 'workflow_input_invalid' });
    expect(
      (
        await f.pool.query(
          "SELECT id FROM workflow_executions WHERE parent_run_id='invalid-parent'"
        )
      ).rows
    ).toHaveLength(0);
  });

  it('a raced duplicate sub-task insert converges to the same execution row', async () => {
    const f = await fixture();
    const pin = {
      workflowId: f.workflowId,
      runtimeRevisionId: f.admitted.runtimeRevisionId,
      runtimeRevisionDigest: f.admitted.runtimeRevisionDigest,
      workflowPlanDigest: f.admitted.workflowPlanDigest
    };
    const input = {
      tenantId: TENANT,
      createdBy: ACTOR,
      parentRunId: 'run-dup-parent',
      callId: 'call-dup-1',
      pin,
      payload: 'same named task'
    };
    const first = await f.runtime.createSubtask(input);
    const second = await f.runtime.createSubtask(input);
    expect(second.executionId).toBe(first.executionId);
    const count = Number(
      (
        await f.pool.query(
          `SELECT count(*)::int AS n FROM workflow_executions WHERE parent_run_id = $1`,
          ['run-dup-parent']
        )
      ).rows[0].n
    );
    expect(count).toBe(1);
  });

  it('a revoked release fails a later debug submission closed', async () => {
    const f = await fixture();
    await f.lifecycle.revokeRelease({
      tenantId: TENANT,
      workflowId: f.workflowId,
      releaseId: f.releaseId,
      reasonCode: 'test-revoked',
      actor: ACTOR
    });
    const submitted = await f.submit();
    expect(submitted.outcome).toBe('refused');
  });

  it('parent cancellation propagates into the sub-task and its ledger run', async () => {
    const f = await fixture({ question: true });
    const submitted = await f.submit();
    if (submitted.outcome !== 'created') throw new Error(`created expected: ${submitted.outcome}`);
    const runId = submitted.run.id;
    f.kick();
    await f.pass();
    const row = await f.untilSubtask(runId);
    // Cancel the PARENT: the sub-task must be cancelled through the runtime's
    // own path, not abandoned.
    await f.runs.cancel(runId);
    const run = await f.converge(runId);
    expect(run.status).toBe('canceled');
    const tool = (await f.store.listCalls(runId)).find((call) => call.kind === 'tool');
    if (!tool) throw new Error('tool call expected');
    expect(tool.status).toBe('canceled');
    // The run ledger settles cancellation; verify child terminal state below.
    const settled = await f.executionRow(String(row.id));
    expect(settled.status).toBe('cancelled');
    const childRun = await f.store.getRun(String(settled.agent_run_id));
    expect(childRun?.status).toBe('canceled');
  }, 30_000);

  it('a sub-task past its deadline is cancelled through the runtime and reported canceled', async () => {
    const f = await fixture({ question: true, taskTimeoutMs: 400, cancelGraceMs: 5_000 });
    const submitted = await f.submit();
    if (submitted.outcome !== 'created') throw new Error(`created expected: ${submitted.outcome}`);
    const runId = submitted.run.id;
    f.kick();
    await f.pass();
    await f.untilSubtask(runId);
    // The deadline routes through requestCancel; the loop keeps pumping, the
    // child converges cancelled inside the grace window, and the call settles
    // canceled (the never-converging external-unknown branch is unit-tested).
    const tool = await f.untilToolSettled(runId);
    expect(tool.status).toBe('canceled');
    // The run ledger settles cancellation; verify child terminal state below.
    const row = await f.subtaskRow(runId);
    expect(row.status).toBe('cancelled');
    const childRun = await f.store.getRun(String(row.agent_run_id));
    expect(childRun?.status).toBe('canceled');
    // The parent step never completes on a canceled tool call — drain it.
    await f.runs.cancel(runId);
    const run = await f.converge(runId);
    expect(run.status).toBe('canceled');
  }, 30_000);
});
