// P15/runtime-independence — the P14 partition proven over ONE ledger
// (WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification).
//
// The worker/API composition runs TWO AgentRunServices over the SAME
// PgRunStore: the agent loop (canServeRun excludes graph-bound runs) and the
// workflow graph service (canServeRun admits ONLY graph-bound runs). On top
// of that, EACH PROCESS composes its own PgWorkflowRuntime, so two live
// execution owners share one workflow_executions/agent_runs ledger. What this
// suite proves:
//
// - the loop service NEVER advances a graph-bound run: after the workflow
//   runtime claims and submits, a full loop recover+dispatchAll pass leaves
//   zero calls and zero upstream model requests, and the run stays unsettled;
// - the graph service advances that same run to a real terminal receipt;
// - two independent runtimes (workerId A and B, each bound to its own graph
//   service — the two-process shape) interleaving pump/dispatch passes
//   converge to exactly ONE agent_runs row (durable `workflow:{executionId}`
//   key) and ONE upstream model request — no double lease, no second run.
//
// Recorded scope (not asserted here): the reverse direction — the graph
// service never serving plain non-graph runs — is the same canServeRun guard
// inverted; plain-run loop serving is exercised by the pre-P14 loop suites.
// Deviation: both services share one resolver instance (the fixture's
// workflowBindingAuthority); production gives the loop its own agent-pin
// authority, but the partition under test is the canServeRun guard, which
// does not depend on which resolver a service holds.
//
// PostgreSQL-only: silently skipped without `.local/test-database.yaml`
// (same convention as every *.pg.test.ts suite).
import { createHash, randomBytes } from 'node:crypto';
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
  type ExecutionTarget
} from '@keeco/agent-runtime';
import {
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  modelAuthorityOf,
  workflowBindingAuthority
} from '@keeco/execution-plane';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import type { NodeSpec, ValueSchema, WorkflowSpec } from '@keeco/contracts/graph-definition';
import {
  baseNode,
  definition,
  edge,
  end,
  literal,
  ref,
  scalar,
  start,
  string
} from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const suite = !existsSync('.local/test-database.yaml') ? describe.skip : describe;

const TENANT = graphPrincipal.tenantId;
const WORKSPACE = graphPrincipal.workspaceId;
const ACTOR = graphPrincipal.subject.id;
const modelDigestOf = (catalogId: string): string =>
  `sha256:${createHash('sha256').update(catalogId, 'utf8').digest('hex')}`;

// The client's model wire contracts, copied exactly (same source as the P14
// suite — the graph port's prepare/decode speak these shapes).
const MODEL_MESSAGE_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'role', schema: string },
    { name: 'content', schema: string }
  ],
  required: ['role', 'content']
};
const MODEL_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'model', schema: string },
    {
      name: 'messages',
      schema: { type: 'array', enum: [], properties: [], required: [], items: MODEL_MESSAGE_SCHEMA }
    },
    { name: 'stream', schema: scalar('boolean') }
  ],
  required: ['model', 'messages', 'stream']
};
const MODEL_TOOL_CALL_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'id', schema: string },
    { name: 'name', schema: string },
    { name: 'arguments', schema: string }
  ],
  required: ['id', 'name', 'arguments']
};
const MODEL_RESPONSE_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'text', schema: string },
    {
      name: 'tool_calls',
      schema: {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        items: MODEL_TOOL_CALL_SCHEMA
      }
    }
  ],
  required: ['text']
};

function modelCallNode(modelDependencyId: string, instructions: string): NodeSpec {
  const request: NodeSpec['inputs'][number]['expression'] = {
    kind: 'object',
    object: {
      fields: [
        { name: 'model', value: literal('independence-main') },
        {
          name: 'messages',
          value: {
            kind: 'array',
            array: {
              items: [
                {
                  kind: 'object',
                  object: {
                    fields: [
                      { name: 'role', value: literal('user') },
                      { name: 'content', value: ref('start.value') }
                    ]
                  }
                }
              ]
            }
          }
        },
        {
          name: 'stream',
          value: { kind: 'literal', literal: { value: { kind: 'boolean', boolean: false } } }
        }
      ]
    }
  };
  return {
    ...baseNode('model'),
    kind: 'ModelCall',
    config: { modelCall: { modelDependencyId, instructions } },
    inputs: [{ name: 'request', schemaRef: '#/schemas/ModelRequest', expression: request }],
    outputs: [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }]
  } as NodeSpec;
}

function graphSpec(modelCatalogId: string, instructions: string): WorkflowSpec {
  const spec = definition(
    [start(), modelCallNode(modelCatalogId, instructions), end(ref('model.response.text'))],
    [edge('start', 'model'), edge('model', 'end')]
  );
  spec.graph.schemas.push(
    { name: 'ModelRequest', schema: MODEL_REQUEST_SCHEMA },
    { name: 'ModelResponse', schema: MODEL_RESPONSE_SCHEMA }
  );
  spec.dependencyRequirements = [
    { id: modelCatalogId, kind: 'model', revisionDigest: modelDigestOf(modelCatalogId) }
  ];
  spec.evaluationPolicy.requiredSuites = [];
  return spec;
}

interface IndependenceFixture {
  pool: Pool;
  store: PgRunStore;
  /** The agent-loop service: canServeRun EXCLUDES graph-bound runs (worker.ts shape). */
  loopRuns: AgentRunService;
  /** Process A's workflow graph service + runtime. */
  runtimeA: PgWorkflowRuntime;
  graphRunsA: AgentRunService;
  /** Process B's workflow graph service + runtime (the two-process shape). */
  runtimeB: PgWorkflowRuntime;
  graphRunsB: AgentRunService;
  requests: { model: string }[];
  workflowId: string;
  admitted: {
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  };
}

suite('runtime independence: one ledger, partitioned services (P15)', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  async function fixture(): Promise<IndependenceFixture> {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('PostgreSQL required');
    const schema = `wf_indep_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);

    const requests: { model: string }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
      requests.push({ model: body.model });
      response.writeHead(200, { 'content-type': 'application/json' });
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
      providerKey: 'independence-route',
      name: 'Independence Route',
      baseUrl,
      apiKey: 'fixture-secret',
      rpmLimit: null,
      tpmLimit: null
    });
    const model = await catalogService.createModel(own, {
      providerId: provider.id,
      modelId: 'independence-main',
      legacyModelIds: [],
      upstreamModelId: 'upstream-independence',
      name: 'Independence main',
      protocol: 'openai.chat'
    });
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
    const targets: ExecutionTarget[] = [new LocalTrustedTarget(dispatchClient, [])];

    const agentPlatformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const authoring = new WorkflowAuthoringService(agentPlatformStore);
    const lifecycle = new WorkflowLifecycleService(agentPlatformStore);
    const spec = graphSpec(model.id, 'Answer in one short sentence.');
    const { workflow } = await authoring.createWorkflow({
      tenantId: TENANT,
      name: 'independence-fixture',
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
    // Admission only mints a revision on approval — a denied fixture must
    // fail loudly here, not as an undefined deref below.
    if (!admittedChain.revision)
      throw new Error('runtime-independence: admission did not mint a revision');
    await lifecycle.publishRelease({
      tenantId: TENANT,
      workflowId: workflow.id,
      revisionId: admittedChain.revision.id,
      channel: 'stable',
      environmentId: 'env-fixture',
      actor: ACTOR
    });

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
    const store = new PgRunStore(pool);
    // The loop service, composed exactly like worker.ts's agentRunPlugin
    // canServeRun: graph-bound runs are NOT this loop's work.
    const loopRuns = new AgentRunService({
      store,
      targets,
      authority: 'independence-fixture',
      scope: graphPrincipal,
      principalScope: true,
      resolver,
      revalidator: resolver,
      instructions: resolver,
      defaultExecutionKind: () => 'legacy',
      canServeRun: (run) => !run.binding?.graph
    });
    const graphService = (runtime: PgWorkflowRuntime) =>
      new AgentRunService({
        store,
        targets,
        authority: 'independence-fixture',
        scope: graphPrincipal,
        principalScope: true,
        resolver,
        revalidator: resolver,
        instructions: resolver,
        defaultExecutionKind: () => 'legacy',
        // The graph execution adapter is the runtime's own port — a graph
        // service without it refuses every graph-bound run (missing_service),
        // exactly like the P14 composition.
        graph: runtime.graph,
        canServeRun: (run) => !!run.binding?.graph
      });
    const runtimeA = new PgWorkflowRuntime({
      pool,
      models: catalog,
      runs: store,
      workspaceId: WORKSPACE,
      workerId: 'independence-a'
    });
    const graphRunsA = graphService(runtimeA);
    runtimeA.bindService(graphRunsA);
    const runtimeB = new PgWorkflowRuntime({
      pool,
      models: catalog,
      runs: store,
      workspaceId: WORKSPACE,
      workerId: 'independence-b'
    });
    const graphRunsB = graphService(runtimeB);
    runtimeB.bindService(graphRunsB);

    const admitted = await runtimeA.admitProduction(TENANT, workflow.id);
    return {
      pool,
      store,
      loopRuns,
      runtimeA,
      graphRunsA,
      runtimeB,
      graphRunsB,
      requests,
      workflowId: workflow.id,
      admitted
    };
  }

  async function insertExecution(f: IndependenceFixture): Promise<string> {
    const id = newEntityId();
    await f.pool.query(
      `INSERT INTO workflow_executions
         (id, tenant_id, workflow_id, runtime_authority, runtime_revision_id,
          runtime_revision_digest, workflow_plan_digest, trigger_id, trigger_kind,
          created_by, input, delivery_key)
       VALUES ($1,$2,$3,'production',$4,$5,$6,$7,'manual',$8,$9,'')`,
      [
        id,
        TENANT,
        f.workflowId,
        f.admitted.runtimeRevisionId,
        f.admitted.runtimeRevisionDigest,
        f.admitted.workflowPlanDigest,
        'trigger.manual',
        ACTOR,
        JSON.stringify('hello independence')
      ]
    );
    return id;
  }

  async function executionRow(f: IndependenceFixture, id: string): Promise<QueryResultRow> {
    const row = (await f.pool.query(`SELECT * FROM workflow_executions WHERE id = $1`, [id]))
      .rows[0];
    if (!row) throw new Error(`execution ${id} disappeared`);
    return row;
  }

  async function agentRunCount(f: IndependenceFixture, executionId: string): Promise<number> {
    return Number(
      (
        await f.pool.query(
          `SELECT count(*)::int AS n FROM agent_runs
           WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
          [TENANT, WORKSPACE, `workflow:${executionId}`]
        )
      ).rows[0].n
    );
  }

  it('the agent loop never advances a graph-bound run; the graph service does', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    // Claim + submit through process A's runtime only.
    await f.runtimeA.pump();
    const claimed = await executionRow(f, id);
    expect(String(claimed.agent_run_id)).not.toBe('');

    // A FULL loop pass (the worker tick's recover+dispatchAll) must not touch
    // the graph-bound run: no calls, no upstream request, no settlement.
    await f.loopRuns.recover();
    await f.loopRuns.dispatchAll();
    const calls = await f.store.listCalls(String(claimed.agent_run_id));
    expect(calls).toHaveLength(0);
    expect(f.requests).toHaveLength(0);
    expect((await executionRow(f, id)).status).toBe('running');

    // The graph service advances the same run to a real terminal receipt.
    let row = await executionRow(f, id);
    for (
      let pass = 0;
      pass < 12 && !['succeeded', 'failed', 'cancelled'].includes(String(row.status));
      pass++
    ) {
      await f.runtimeA.pump();
      await f.graphRunsA.recover();
      await f.graphRunsA.dispatchAll();
      row = await executionRow(f, id);
    }
    expect(row.status).toBe('succeeded');
    expect(f.requests.map((request) => request.model)).toEqual(['upstream-independence']);
  });

  it('two in-process service instances converge to one run and one model request', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    // Both processes run their full tick shape, strictly interleaved — the
    // worst case for double claiming. The CAS claim, the durable
    // `workflow:{executionId}` key and the ledger lease must keep this to ONE
    // run with exactly ONE upstream model call.
    let row = await executionRow(f, id);
    for (
      let pass = 0;
      pass < 12 && !['succeeded', 'failed', 'cancelled'].includes(String(row.status));
      pass++
    ) {
      await f.runtimeA.pump();
      await f.runtimeB.pump();
      await f.graphRunsA.recover();
      await f.graphRunsB.recover();
      await f.graphRunsA.dispatchAll();
      await f.graphRunsB.dispatchAll();
      await f.loopRuns.recover();
      await f.loopRuns.dispatchAll();
      row = await executionRow(f, id);
    }
    expect(row.status).toBe('succeeded');
    expect(await agentRunCount(f, id)).toBe(1);
    expect(f.requests).toHaveLength(1);
    // Exactly one process holds the claim — never both.
    expect(['independence-a', 'independence-b']).toContain(String(row.claimed_by));
    expect(row.output).toBe('answer:upstream-independence');
  });
});
