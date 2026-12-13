/**
 * US11 workflow entry (migration map §2, Workflows row): graph 编译产物作为
 * Session 的 sealed_strategy='graph' root Run. Two describes: (1) the
 * projection over the REAL SqlSessionStore/PgSessionAdmission twins and REAL
 * agent_runs rows — per-execution Session convergence, root/graph/mainline
 * binding, replay idempotency, tenant namespaces, title derivation, honest
 * run_already_bound; (2) the REAL PgWorkflowRuntime + second AgentRunService
 * over the real workflow lifecycle chain — a claimed execution submits,
 * projects its Session root, and records the CAS mapping; a projection
 * failure keeps the claim stale-reclaimable (never failExecution) and heals
 * to the SAME run via the durable workflow key; repeated pumps add nothing.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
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
import { AgentRunService, LocalTrustedTarget, PgRunStore } from '@keeco/agent-runtime';
import {
  PgWorkflowRuntime,
  SessionWorkflowProjection,
  WorkflowAgentPinAuthority,
  modelAuthorityOf,
  workflowBindingAuthority
} from '@keeco/execution-plane';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { PgSessionAdmission, pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { modelCallGraph as graphSpec } from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-wf-entry';
const WORKSPACE = 'ws-1';
const CREATOR = 'usr-wf-owner';

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `wf_entry_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

/** A real pending agent_runs row — the durable fact the projection binds. */
async function insertRun(pool: Pool, id: string, tenantId = TENANT): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'workflow-entry-test', $4, 'digest', 'pending',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [id, tenantId, WORKSPACE, `wf-test:${id}`]
  );
}

interface Harness {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  projection: SessionWorkflowProjection;
}

async function harness(): Promise<Harness> {
  const pool = await freshSchema();
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  return {
    pool,
    store,
    admission,
    projection: new SessionWorkflowProjection({
      store,
      admission,
      workflows: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    })
  };
}

function submission(input: {
  executionId?: string;
  runId: string;
  tenantId?: string;
  workflowId?: string;
  createdBy?: string;
}) {
  return {
    executionId: input.executionId ?? newEntityId(),
    tenantId: input.tenantId ?? TENANT,
    workspaceId: WORKSPACE,
    workflowId: input.workflowId ?? newEntityId(),
    createdBy: input.createdBy ?? CREATOR,
    runId: input.runId
  };
}

describePg('US11 workflow session projection (execution = graph root Run)', () => {
  it('preserves the submitted conversation text once without scheduling another input', async () => {
    const h = await harness();
    const runId = newEntityId();
    const input = { ...submission({ runId }), userInput: { question: '请计算 31 乘 37' } };
    await insertRun(h.pool, runId);
    await h.projection.projectSubmittedExecution(input);
    await h.projection.projectSubmittedExecution(input);
    const alias = await h.store.resolveAlias(TENANT, 'workflow', input.executionId);
    const events = await h.pool.query(
      "SELECT payload FROM session_events WHERE session_id=$1 AND type='history.user_message'",
      [alias!.sessionId]
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].payload.text).toBe('请计算 31 乘 37');
    expect(
      (await h.pool.query('SELECT id FROM session_inputs WHERE session_id=$1', [alias!.sessionId]))
        .rows
    ).toHaveLength(0);
  });

  it('converges one Session per execution with a root, graph-sealed, mainline run', async () => {
    const h = await harness();
    const runId = newEntityId();
    const input = submission({ runId });
    await insertRun(h.pool, runId);
    await h.projection.projectSubmittedExecution(input);
    const alias = await h.store.resolveAlias(TENANT, 'workflow', input.executionId);
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerType: 'human',
      ownerId: CREATOR,
      mainRunId: runId
    });
    // No roster add by design: the executing graph identity is sealed in the
    // run binding; the creator's owner membership is the only participant.
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      principalType: 'human',
      principalId: CREATOR,
      role: 'owner'
    });
    const row = await h.pool.query<{
      session_id: string | null;
      run_role: string | null;
      sealed_strategy: string | null;
      parent_run_id: string | null;
    }>(
      `SELECT session_id, run_role, sealed_strategy, parent_run_id FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]).toMatchObject({
      session_id: alias!.sessionId,
      run_role: 'root',
      sealed_strategy: 'graph',
      parent_run_id: null
    });
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
  });

  it('replays idempotently — one session, one membership, one run.started fact', async () => {
    const h = await harness();
    const runId = newEntityId();
    const input = submission({ runId });
    await insertRun(h.pool, runId);
    await h.projection.projectSubmittedExecution(input);
    await h.projection.projectSubmittedExecution(input);
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const alias = await h.store.resolveAlias(TENANT, 'workflow', input.executionId);
    expect(alias).not.toBeNull();
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    const started = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
  });

  it('two executions of the same workflow are two sessions, each with its own root', async () => {
    const h = await harness();
    const workflowId = newEntityId();
    const runA = newEntityId();
    const runB = newEntityId();
    const first = submission({ runId: runA, workflowId });
    const second = submission({ runId: runB, workflowId });
    await insertRun(h.pool, runA);
    await insertRun(h.pool, runB);
    await h.projection.projectSubmittedExecution(first);
    await h.projection.projectSubmittedExecution(second);
    const aliasA = await h.store.resolveAlias(TENANT, 'workflow', first.executionId);
    const aliasB = await h.store.resolveAlias(TENANT, 'workflow', second.executionId);
    expect(aliasA!.sessionId).not.toBe(aliasB!.sessionId);
    const sessionA = await h.store.getSession({ tenantId: TENANT }, aliasA!.sessionId);
    const sessionB = await h.store.getSession({ tenantId: TENANT }, aliasB!.sessionId);
    expect(sessionA!.mainRunId).toBe(runA);
    expect(sessionB!.mainRunId).toBe(runB);
    const liveRoots = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = $1 AND session_id IN ($2, $3)
         AND run_role = 'root' AND parent_run_id IS NULL`,
      [TENANT, aliasA!.sessionId, aliasB!.sessionId]
    );
    expect(Number(liveRoots.rows[0]!.count)).toBe(2);
  });

  it('the alias namespace is per-tenant — the same execution key never crosses', async () => {
    const h = await harness();
    const otherTenant = 'tenant-wf-other';
    const executionId = newEntityId();
    const runA = newEntityId();
    const runB = newEntityId();
    await insertRun(h.pool, runA, TENANT);
    await insertRun(h.pool, runB, otherTenant);
    await h.projection.projectSubmittedExecution(submission({ executionId, runId: runA }));
    await h.projection.projectSubmittedExecution(
      submission({ executionId, runId: runB, tenantId: otherTenant })
    );
    const aliasA = await h.store.resolveAlias(TENANT, 'workflow', executionId);
    const aliasB = await h.store.resolveAlias(otherTenant, 'workflow', executionId);
    expect(aliasA).not.toBeNull();
    expect(aliasB).not.toBeNull();
    expect(aliasA!.sessionId).not.toBe(aliasB!.sessionId);
  });

  it('derives the title from the authored workflow name, with honest fallbacks', async () => {
    const h = await harness();
    const namedId = newEntityId();
    await h.pool.query(
      `INSERT INTO workflows (id, tenant_id, name, created_by, updated_by)
       VALUES ($1, $2, to_jsonb($3::text), $4, $4)`,
      [namedId, TENANT, 'Quarterly close', CREATOR]
    );
    const named = submission({ runId: newEntityId(), workflowId: namedId });
    await insertRun(h.pool, named.runId);
    await h.projection.projectSubmittedExecution(named);
    const namedSession = await h.store.getSession(
      { tenantId: TENANT },
      (await h.store.resolveAlias(TENANT, 'workflow', named.executionId))!.sessionId
    );
    expect(namedSession!.title).toBe('Quarterly close');
    const missing = submission({ runId: newEntityId() });
    await insertRun(h.pool, missing.runId);
    await h.projection.projectSubmittedExecution(missing);
    const missingSession = await h.store.getSession(
      { tenantId: TENANT },
      (await h.store.resolveAlias(TENANT, 'workflow', missing.executionId))!.sessionId
    );
    expect(missingSession!.title).toBe('Workflow execution');
    const longId = newEntityId();
    await h.pool.query(
      `INSERT INTO workflows (id, tenant_id, name, created_by, updated_by)
       VALUES ($1, $2, to_jsonb($3::text), $4, $4)`,
      [longId, TENANT, 'x'.repeat(80), CREATOR]
    );
    const long = submission({ runId: newEntityId(), workflowId: longId });
    await insertRun(h.pool, long.runId);
    await h.projection.projectSubmittedExecution(long);
    const longSession = await h.store.getSession(
      { tenantId: TENANT },
      (await h.store.resolveAlias(TENANT, 'workflow', long.executionId))!.sessionId
    );
    expect([...longSession!.title].length).toBe(60);
    expect(longSession!.title.endsWith('…')).toBe(true);
  });

  it('refuses honestly when the run already belongs to another session', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    const first = submission({ runId });
    await h.projection.projectSubmittedExecution(first);
    const second = submission({ runId });
    await expect(h.projection.projectSubmittedExecution(second)).rejects.toMatchObject({
      code: 'run_already_bound'
    });
  });
});

// ---------------------------------------------------------------------------
// Glue: the REAL runtime + second AgentRunService over the workflow chain
// ---------------------------------------------------------------------------

interface GlueFixture {
  pool: Pool;
  store: PgRunStore;
  runs: AgentRunService;
  runtime: PgWorkflowRuntime;
  workflowId: string;
  admitted: {
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  };
  projectionMode: { fail: boolean };
  projection: SessionWorkflowProjection;
}

async function glueFixture(): Promise<GlueFixture> {
  const pool = await freshSchema();
  // Live openai.chat upstream fixture: echoes `answer:<upstream-model>`.
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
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
  const own: CatalogActor = {
    tenantId: graphPrincipal.tenantId,
    userId: graphPrincipal.subject.id,
    admin: false
  };
  const provider = await catalogService.createProvider(own, {
    providerKey: 'workflow-session-route',
    name: 'Workflow session route',
    baseUrl,
    apiKey: 'fixture-secret',
    rpmLimit: null,
    tpmLimit: null
  });
  const model = await catalogService.createModel(own, {
    providerId: provider.id,
    modelId: 'workflow-session-main',
    legacyModelIds: [],
    upstreamModelId: 'upstream-main',
    name: 'Workflow session main',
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
  const targets = [new LocalTrustedTarget(dispatchClient, [])];

  const agentPlatformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const authoring = new WorkflowAuthoringService(agentPlatformStore);
  const lifecycle = new WorkflowLifecycleService(agentPlatformStore);
  const spec = graphSpec(model.id);
  const { workflow } = await authoring.createWorkflow({
    tenantId: graphPrincipal.tenantId,
    name: 'workflow-session-fixture',
    actor: graphPrincipal.subject.id,
    spec
  });
  const { candidate } = await lifecycle.createCandidate({
    tenantId: graphPrincipal.tenantId,
    workflowId: workflow.id,
    actor: graphPrincipal.subject.id
  });
  await lifecycle.recordValidation({
    tenantId: graphPrincipal.tenantId,
    workflowId: workflow.id,
    candidateId: candidate.id,
    actor: graphPrincipal.subject.id
  });
  const admittedChain = await lifecycle.admitCandidate({
    tenantId: graphPrincipal.tenantId,
    workflowId: workflow.id,
    candidateId: candidate.id,
    actor: graphPrincipal.subject.id
  });
  if (!admittedChain.revision)
    throw new Error(
      `workflow: admission did not mint a revision: ${admittedChain.decision.reasonCodes.join(', ')}`
    );
  await lifecycle.publishRelease({
    tenantId: graphPrincipal.tenantId,
    workflowId: workflow.id,
    revisionId: admittedChain.revision.id,
    channel: 'stable',
    environmentId: 'env-fixture',
    actor: graphPrincipal.subject.id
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
  const sessionStore = pgSessionStore(pool);
  const sessionAdmission = new PgSessionAdmission(pool);
  const projection = new SessionWorkflowProjection({
    store: sessionStore,
    admission: sessionAdmission,
    workflows: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    })
  });
  const projectionMode = { fail: false };
  const runtime = new PgWorkflowRuntime({
    pool,
    models: catalog,
    runs: store,
    workspaceId: graphPrincipal.workspaceId,
    workerId: 'workflow-session-test-worker',
    // Tiny stale window so the projection-failure heal case re-claims fast.
    staleClaimMs: 40,
    sessionProjection: {
      projectSubmittedExecution: async (input) => {
        if (projectionMode.fail) throw new Error('projection failed');
        await projection.projectSubmittedExecution(input);
      }
    }
  });
  const runs = new AgentRunService({
    store,
    targets,
    authority: 'workflow-session-fixture',
    scope: graphPrincipal,
    principalScope: true,
    resolver,
    revalidator: resolver,
    instructions: resolver,
    defaultExecutionKind: () => 'legacy',
    graph: runtime.graph,
    canServeRun: (run) => !!run.binding?.graph
  });
  runtime.bindService(runs);
  const admitted = await runtime.admitProduction(graphPrincipal.tenantId, workflow.id);
  return {
    pool,
    store,
    runs,
    runtime,
    workflowId: workflow.id,
    admitted,
    projectionMode,
    projection
  };
}

/** Mirrors the production route INSERT (admitted values + sealed input). */
async function insertExecution(f: GlueFixture): Promise<string> {
  const id = newEntityId();
  await f.pool.query(
    `INSERT INTO workflow_executions
       (id, tenant_id, workflow_id, runtime_authority, runtime_revision_id,
        runtime_revision_digest, workflow_plan_digest, trigger_id, trigger_kind,
        created_by, input, delivery_key)
     VALUES ($1,$2,$3,'production',$4,$5,$6,'trigger.manual','manual',$7,$8,'')`,
    [
      id,
      graphPrincipal.tenantId,
      f.workflowId,
      f.admitted.runtimeRevisionId,
      f.admitted.runtimeRevisionDigest,
      f.admitted.workflowPlanDigest,
      graphPrincipal.subject.id,
      JSON.stringify('hello workflow session')
    ]
  );
  return id;
}

async function executionRow(f: GlueFixture, id: string): Promise<QueryResultRow> {
  const row = (await f.pool.query(`SELECT * FROM workflow_executions WHERE id = $1`, [id])).rows[0];
  if (!row) throw new Error(`execution ${id} disappeared`);
  return row;
}

async function runIdOf(f: GlueFixture, executionId: string): Promise<string> {
  const row = await f.pool.query<{ id: string }>(
    `SELECT id FROM agent_runs
     WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
    [graphPrincipal.tenantId, graphPrincipal.workspaceId, `workflow:${executionId}`]
  );
  if (!row.rows[0]) throw new Error(`no run for execution ${executionId}`);
  return row.rows[0].id;
}

async function runCount(f: GlueFixture, executionId: string): Promise<number> {
  return Number(
    (
      await f.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_runs
         WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
        [graphPrincipal.tenantId, graphPrincipal.workspaceId, `workflow:${executionId}`]
      )
    ).rows[0]!.n
  );
}

/** Drives the exact worker tick shape (pump → recover → dispatchAll). */
async function settle(f: GlueFixture, id: string, maxPasses = 12): Promise<QueryResultRow> {
  let row = await executionRow(f, id);
  for (
    let pass = 0;
    pass < maxPasses && !['succeeded', 'failed', 'cancelled'].includes(String(row.status));
    pass++
  ) {
    await f.runtime.pump();
    await f.runs.recover();
    await f.runs.dispatchAll();
    row = await executionRow(f, id);
  }
  return row;
}

describePg('US11 workflow lane session projection (real runtime + graph service)', () => {
  it('a claimed execution submits, projects its Session root, and records the CAS mapping', async () => {
    const f = await glueFixture();
    const executionId = await insertExecution(f);
    const row = await settle(f, executionId);
    expect(row.status).toBe('succeeded');
    expect(String(row.agent_run_id)).not.toBe('');
    expect(await runCount(f, executionId)).toBe(1);
    const runId = String(row.agent_run_id);
    const sessionStore = pgSessionStore(f.pool);
    const alias = await sessionStore.resolveAlias(graphPrincipal.tenantId, 'workflow', executionId);
    expect(alias).not.toBeNull();
    const session = await sessionStore.getSession(
      { tenantId: graphPrincipal.tenantId },
      alias!.sessionId
    );
    expect(session).toMatchObject({
      ownerType: 'human',
      ownerId: graphPrincipal.subject.id,
      mainRunId: runId
    });
    const run = await f.pool.query<{
      session_id: string | null;
      run_role: string | null;
      sealed_strategy: string | null;
    }>(`SELECT session_id, run_role, sealed_strategy FROM agent_runs WHERE id = $1`, [runId]);
    expect(run.rows[0]).toMatchObject({
      session_id: alias!.sessionId,
      run_role: 'root',
      sealed_strategy: 'graph'
    });
    const started = await f.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
  });

  it('a projection failure keeps the claim stale-reclaimable and heals to the same run', async () => {
    const f = await glueFixture();
    const executionId = await insertExecution(f);
    f.projectionMode.fail = true;
    await expect(f.runtime.pump()).rejects.toThrow('projection failed');
    // The run was durably submitted (the workflow key holds it) but the
    // claim mapping is NOT recorded, and the execution is NOT failed.
    expect(await runCount(f, executionId)).toBe(1);
    const after = await executionRow(f, executionId);
    expect(String(after.status)).toBe('running');
    expect(String(after.agent_run_id)).toBe('');
    // Heal: the stale window re-claims, the durable key converges the SAME
    // run, the projection lands, the CAS records.
    await new Promise((done) => setTimeout(done, 120));
    f.projectionMode.fail = false;
    const row = await settle(f, executionId);
    expect(row.status).toBe('succeeded');
    expect(await runCount(f, executionId)).toBe(1);
    expect(String(row.agent_run_id)).toBe(await runIdOf(f, executionId));
    const sessionStore = pgSessionStore(f.pool);
    const alias = await sessionStore.resolveAlias(graphPrincipal.tenantId, 'workflow', executionId);
    expect(alias).not.toBeNull();
    const run = await f.pool.query<{ session_id: string | null; run_role: string | null }>(
      `SELECT session_id, run_role FROM agent_runs WHERE id = $1`,
      [String(row.agent_run_id)]
    );
    expect(run.rows[0]).toMatchObject({ session_id: alias!.sessionId, run_role: 'root' });
  });

  it('repeated pumps after settlement add nothing', async () => {
    const f = await glueFixture();
    const executionId = await insertExecution(f);
    await settle(f, executionId);
    await f.runtime.pump();
    await f.runtime.pump();
    expect(await runCount(f, executionId)).toBe(1);
    const sessionStore = pgSessionStore(f.pool);
    const alias = await sessionStore.resolveAlias(graphPrincipal.tenantId, 'workflow', executionId);
    expect(alias).not.toBeNull();
    const started = await f.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_events WHERE session_id = $1 AND type = 'run.started'`,
      [alias!.sessionId]
    );
    expect(Number(started.rows[0]!.count)).toBe(1);
    const sessions = await f.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [graphPrincipal.tenantId]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
  });
});
