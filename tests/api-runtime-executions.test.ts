import {
  AgentRunService,
  PgRunStore,
  LocalTrustedTarget,
  EchoModelAdapter
} from '@keeco/agent-runtime';
import { randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  type CatalogActor,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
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
import { registerRuntimeExecRoutes } from '../apps/api/src/runtime-executions.js';
import { modelCallGraph } from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * Workflow executions surface against real PostgreSQL: the P14/F06 lanes are
 * REAL runtime work items, so the route test composes the same chain the
 * worker/API compose (catalog → authoring → candidate → admission → release →
 * PgWorkflowRuntime bound to a graph-capable AgentRunService) in a throwaway
 * schema. What is proven at the ROUTE layer: trigger seals admission and
 * creates a tracked row (201), list/detail/observation/result project the
 * actual unclaimed state (honest empties, never synthesized facts), cancel
 * records the convergence REQUEST (the flip itself belongs to the ledger run
 * path — proven in tests/workflow-runtime-execution.pg.test.ts), admission
 * failures map honestly, and effects/signals/question-answer answer the
 * documented bounded 503 until the workflow runtime adapters compose.
 * Live-stack verification of the same contract lives in
 * 873f8bd83:scripts/acceptance/p19-live-batch16-executions.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow executions surface (PostgreSQL)', () => {
  it('serves the trigger/projections/cancel chain and the honest boundaries', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    // Throwaway schema: the full workflow chain (catalog, authoring, release
    // pins, executions) never touches the shared integration tables.
    const schema = 'exec_route_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    // Cleanup runs in REVERSE registration order: drop the throwaway schema
    // while the pool still lives, then end the pool.
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);

    const TENANT = graphPrincipal.tenantId;
    const WORKSPACE = graphPrincipal.workspaceId;
    const ACTOR = graphPrincipal.subject.id;
    await pool.query(
      `INSERT INTO identity_tenants(id, name, kind, status)
       VALUES ($1, 'Execution route account', 'personal', 'active')`,
      [TENANT]
    );
    await pool.query(
      `INSERT INTO identity_users(id, tenant_id, email, display_name, status, roles, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, 'Execution route actor', 'active', '[]', 'fixture', now(), now())`,
      [ACTOR, TENANT, `${ACTOR}@exec-route.test.invalid`]
    );

    // Catalog: one enabled openai.chat model on an active credentialed
    // provider — the minimum production admission requires. The provider URL
    // is never contacted in this suite: nothing pumps the execution, so no
    // dispatch ever happens (route layer only, by design).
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
      providerKey: 'exec-route',
      name: 'Exec Route',
      baseUrl: 'http://127.0.0.1:9/unreached',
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

    // Real authoring chain: workflow → candidate → validation → admission →
    // published release. Admission on the route reads exactly this chain.
    const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const authoring = new WorkflowAuthoringService(platform);
    const lifecycle = new WorkflowLifecycleService(platform);
    const { workflow } = await authoring.createWorkflow({
      tenantId: TENANT,
      name: 'exec-route-fixture',
      actor: ACTOR,
      spec: modelCallGraph(model.id)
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
    if (!admittedChain.revision) throw new Error('workflow: admission did not mint a revision');
    await lifecycle.publishRelease({
      tenantId: TENANT,
      workflowId: workflow.id,
      revisionId: admittedChain.revision.id,
      channel: 'stable',
      environmentId: 'env-fixture',
      actor: ACTOR
    });
    const accountId = newEntityId();
    await pool.query('INSERT INTO identity_accounts(id) VALUES ($1) ON CONFLICT DO NOTHING', [
      accountId
    ]);
    await pool.query(
      `INSERT INTO identity_account_memberships(user_id,account_id,tenant_id)
       VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET status='linked',left_at=NULL`,
      [ACTOR, accountId, TENANT]
    );
    await pool.query(
      `INSERT INTO enterprise_resource_grants(
         id,tenant_id,kind,resource_id,resource_binding,scope,subject_id,granted_by_account_id
       ) VALUES ($1,$2,'Workflow',$3,$3,'tenant',$2,$4)`,
      [newEntityId(), TENANT, workflow.id, accountId]
    );

    // P14 composition order, same as WorkflowRunHost: the runtime (and its
    // graph port) exist first, the service is constructed with that port,
    // and only then does the runtime bind the owning service. The service
    // exists to complete the composition; nothing claims the execution, so
    // the echo target is never invoked.
    const store = new PgRunStore(pool);
    const modelAuthority = modelAuthorityOf(catalog, policy, credentials);
    const targets = [new LocalTrustedTarget(new EchoModelAdapter(), [])];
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
    const runtime = new PgWorkflowRuntime({
      pool,
      models: catalog,
      runs: store,
      workspaceId: WORKSPACE,
      workerId: 'exec-route-test-worker'
    });
    const runs = new AgentRunService({
      store,
      targets,
      authority: 'workflow-route-fixture',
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

    const app: FastifyInstance = Fastify({ logger: false });
    registerRuntimeExecRoutes(app, {
      pool,
      workflowRuntime: runtime,
      authorize: async () => true,
      resolveActor: () => ({ tenantId: TENANT, userId: ACTOR })
    });
    cleanup.push(() => app.close());
    await app.ready();

    // Trigger validation and admission mapping, honestly:
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runtime/v1/executions',
          payload: { workflowId: workflow.id }
        })
      ).statusCode
    ).toBe(400); // payload is required
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runtime/v1/executions',
          payload: { workflowId: 'wf_never_published', payload: { ok: true } }
        })
      ).statusCode
    ).toBe(404); // no published runtime revision → admission fails closed

    const started = await app.inject({
      method: 'POST',
      url: '/api/runtime/v1/executions',
      payload: { workflowId: workflow.id, payload: 'route trigger' }
    });
    expect(started.statusCode, started.body).toBe(201);
    const executionId = started.json().id as string;
    expect(executionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    // Admission sealed the executable identity into the row.
    expect(started.json().created).toBe(true);
    expect(started.json().status).toBe('queued');
    expect(String(started.json().runtimeRevisionId)).not.toBe('');
    expect(String(started.json().runtimeRevisionDigest)).not.toBe('');

    const listed = await app.inject({ url: '/api/runtime/v1/executions' });
    expect(listed.statusCode).toBe(200);
    expect((listed.json().items as { id: string }[]).some((item) => item.id === executionId)).toBe(
      true
    );

    const detail = await app.inject({
      url: `/api/runtime/v1/executions/detail?executionID=${executionId}`
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().id).toBe(executionId);
    expect(detail.json().status).toBe('queued');
    expect(
      (
        await app.inject({
          url: '/api/runtime/v1/executions/detail?executionID=wexec_absent_it'
        })
      ).statusCode
    ).toBe(404);

    // Observation of an UNCLAIMED execution: honest empties (no run, no node
    // runs, no synthesized facts) — only the execution timeline entry.
    const observation = await app.inject({
      url: `/api/runtime/v1/executions/observation?executionID=${executionId}`
    });
    expect(observation.statusCode).toBe(200);
    expect(observation.json().execution.id).toBe(executionId);
    expect(observation.json().execution.status).toBe('queued');
    expect(observation.json().nodeRuns).toEqual([]);
    expect(observation.json().tokens).toEqual([]);
    expect(observation.json().timeline).toEqual([{ kind: 'execution', status: 'pending' }]);
    expect(observation.json().summary).toMatchObject({ nodeCount: 0, unifiedStatus: 'pending' });

    const result = await app.inject({
      url: `/api/runtime/v1/executions/result?executionID=${executionId}`
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ executionId, outputs: [] });

    // Cancel is a REQUEST, never a direct state write: the marker is recorded
    // and the wire stays 'queued' until the ledger run's own cancel path
    // converges it (proven in tests/workflow-runtime-execution.pg.test.ts).
    const cancelled = await app.inject({
      method: 'POST',
      url: '/api/runtime/v1/executions/cancel',
      payload: { executionID: executionId }
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe('queued');
    expect(cancelled.json().cancelRequestedAt).not.toBeNull();
    // The execution is NOT terminal (no pump claimed it), so a repeated
    // cancel request stays an accepted idempotent request — the honest 404
    // belongs to terminal executions only.
    const cancelAgain = await app.inject({
      method: 'POST',
      url: '/api/runtime/v1/executions/cancel',
      payload: { executionID: executionId }
    });
    expect(cancelAgain.statusCode).toBe(200);
    expect(cancelAgain.json().cancelRequestedAt).not.toBeNull();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runtime/v1/executions/cancel',
          payload: { executionID: 'wexec_absent_it' }
        })
      ).statusCode
    ).toBe(404);

    for (const [method, path] of [
      ['GET', '/api/runtime/v1/executions/effects/resolve', 'effects_unavailable'],
      ['POST', '/api/runtime/v1/executions/effects/resolve', 'effects_unavailable'],
      ['POST', '/api/runtime/v1/executions/signals', 'signals_unavailable'],
      ['POST', '/api/runtime/v1/executions/question-answer', 'signals_unavailable']
    ] as const) {
      const response = await app.inject({
        method,
        url: path,
        ...(method === 'POST' ? { payload: {} } : {})
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('not_found');
    }
  });

  it('projects native operations, enforces owner isolation and atomically cancels the observed version', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Database required');
    const schema = 'execution_view_' + randomBytes(8).toString('hex');
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(() => pool.end());
    cleanup.push(() => pool.query('DROP SCHEMA "' + schema + '" CASCADE'));
    await migrateTestSchema(pool, schema);
    const ledger = new PgRunStore(pool);
    const runs = new AgentRunService({
      store: ledger,
      authority: 'test',
      scope: { tenantId: 'owner-tenant', workspaceId: 'default' },
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
      principalScope: true
    });
    let actor = { tenantId: 'owner-tenant', userId: 'owner-user' };
    const accepted = await runs.submit(
      { idempotencyKey: 'native-view-cancel', prompt: 'Pending native operation' },
      {
        principal: {
          tenantId: actor.tenantId,
          workspaceId: 'default',
          subject: { kind: 'user', id: actor.userId },
          source: 'http-session',
          delegatedBy: null
        }
      }
    );
    if (accepted.outcome !== 'created') throw new Error('Run missing');
    const executionId = 'aexec_projection';
    await pool.query(
      'INSERT INTO agent_executions(id,tenant_id,agent_id,created_by,native_run_id,workspace_id) VALUES($1,$2,$3,$4,$5,$6)',
      [executionId, actor.tenantId, 'fixture-agent', actor.userId, accepted.run.id, 'default']
    );
    const app = Fastify();
    cleanup.push(() => app.close());
    registerRuntimeExecRoutes(app, {
      pool,
      ledger,
      runs,
      workspaceId: 'default',
      authorize: async () => true,
      resolveActor: () => actor
    });
    const oldPath = '/api/runtime/v1/agent-executions';
    const newPath = '/api/v1/agent-executions';
    expect(
      (await app.inject({ method: 'POST', url: oldPath, payload: { agentId: 'not-real' } }))
        .statusCode
    ).toBe(501);
    expect((await pool.query('SELECT 1 FROM agent_executions')).rowCount).toBe(1);
    const detail = await app.inject({ url: oldPath + '/detail?executionID=' + executionId });
    expect(detail.json()).toMatchObject({
      id: executionId,
      status: 'running',
      nativeRunId: accepted.run.id
    });
    expect(
      (await app.inject({ url: newPath + '/detail?executionID=' + executionId })).json()
    ).toEqual(detail.json());
    const observation = await app.inject({
      url: oldPath + '/observation?executionID=' + executionId
    });
    expect(observation.json().operations).toMatchObject([
      { kind: 'model_call', status: 'pending', hasResult: false, turn: 0, generation: 1 }
    ]);
    expect(
      (await app.inject({ url: oldPath + '/result?executionID=' + executionId })).statusCode
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: oldPath + '/plugins/revisions',
          payload: { executionId, attachPluginIds: ['other'] }
        })
      ).statusCode
    ).toBe(409);
    expect((await pool.query('SELECT 1 FROM agent_execution_plugin_pins')).rowCount).toBe(0);
    for (const foreign of [
      { tenantId: 'other-tenant', userId: 'owner-user' },
      { tenantId: 'owner-tenant', userId: 'other-user' }
    ]) {
      actor = foreign;
      for (const suffix of ['detail', 'observation', 'result', 'plugins'])
        expect(
          (await app.inject({ url: newPath + '/' + suffix + '?executionID=' + executionId }))
            .statusCode
        ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: newPath + '/cancel?executionID=' + executionId,
            payload: { expectedVersion: detail.json().version }
          })
        ).statusCode
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: newPath + '/plugins/revisions',
            payload: { executionId }
          })
        ).statusCode
      ).toBe(404);
    }
    actor = { tenantId: 'owner-tenant', userId: 'owner-user' };
    const stale = await app.inject({
      method: 'POST',
      url: newPath + '/cancel?executionID=' + executionId,
      payload: { expectedVersion: detail.json().version + 1 }
    });
    expect(stale.statusCode).toBe(409);
    expect((await ledger.getRun(accepted.run.id))?.status).toBe('running');
    const outcomes = await Promise.all(
      [1, 2].map(() =>
        app.inject({
          method: 'POST',
          url: oldPath + '/cancel?executionID=' + executionId,
          payload: { expectedVersion: detail.json().version }
        })
      )
    );
    expect(outcomes.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await ledger.getRun(accepted.run.id))?.status).toBe('canceled');
    expect(
      (await pool.query('SELECT 1 FROM agent_attempts WHERE run_id=$1', [accepted.run.id])).rowCount
    ).toBe(0);
    await pool.query(
      "INSERT INTO agent_executions(id,tenant_id,agent_id,created_by,status,result) VALUES('historical',$1,'old-agent',$2,'succeeded','preserved')",
      [actor.tenantId, actor.userId]
    );
    expect(
      (await app.inject({ url: newPath + '/detail?executionID=historical' })).json()
    ).toMatchObject({ executionSource: 'historical-record', status: 'succeeded' });
    expect((await app.inject({ url: newPath + '/result?executionID=historical' })).json()).toEqual({
      executionId: 'historical',
      payload: 'preserved'
    });
  });
});
