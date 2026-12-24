import {
  AgentRunService,
  EchoModelAdapter,
  ExecutionPublicationService,
  LocalTrustedTarget,
  SqlExecutionPublicationStore,
  PgRunStore,
  buildExecutionBinding,
  isBindingIntact,
  modelSemanticDigest,
  type BoundTool,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { registerRuntimeExecRoutes } from '../apps/api/src/runtime-executions.js';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * POST /api/v1/agent-executions/plugins/revisions — Cordis-native derivation
 * (docs/plans/2026-09-24-plugin-revision-cordis-design.md): the execution
 * owner derives the NEXT approved publication from a run's sealed closure;
 * the wire shape matches the frozen plugins read (revision, revisionToken,
 * items, availableItems); historical executions keep the honest 503; without
 * the publication composition the honest 409 placeholder remains.
 */

const sha = (label: string) => `sha256:${createHash('sha256').update(label).digest('hex')}`;

const MODEL_FACTS = {
  identifier: 'org/test-model.v1',
  modelCatalogId: 'mdl_testcatalog01',
  routeId: 'rte_testroute0001',
  providerId: 'prv_testprovider01',
  routeProtocol: 'openai.chat' as const,
  upstreamModelId: 'upstream-v1',
  providerBaseUrl: 'https://provider.example.test'
};

const AGENT = {
  agentId: 'agt_testagent0001',
  installationId: 'ins_testinstall001',
  installationVersion: 1,
  releaseId: 'rel_testrelease001',
  revisionId: 'rev_testrevision001',
  candidateId: 'cnd_testcandidate01',
  decisionId: 'dec_testdecision001',
  revisionDigest: sha('revision'),
  candidateDigest: sha('candidate'),
  behaviorDigest: sha('behavior'),
  compilerVersion: 'execution-binding-compiler/v1'
};

const pluginTool = (
  installationId: string,
  key: string,
  version: string,
  ops: string[]
): BoundTool => ({
  capability: `plugin.${key}`,
  capabilityVersion: '1.0.0',
  plugin: {
    installationId,
    installationControlVersion: 1,
    packageKey: key,
    packageVersion: version,
    packageDigest: sha(`${key}@${version}`)
  },
  operations: ops
});

const TENANT = 'owner-tenant';
const OWNER = 'owner-user';
const WORKSPACE = 'default';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent execution plugin revisions surface (PostgreSQL)', () => {
  it('derives the next approved publication through the frozen revise wire', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = 'exec_revisions_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(() => pool.end());
    cleanup.push(() => pool.query('DROP SCHEMA "' + schema + '" CASCADE'));
    await migrateTestSchema(pool, schema);

    // The "current authority" surface: v1 first, then a widened v2 after the
    // first derivation — exactly what a real re-resolution would observe.
    let currentTools = [pluginTool('ins_testinstall001', 'pkg-a', '1.0.0', ['probe'])];
    const resolver: SubmissionResolver = {
      resolveForSubmission: async ({ existing }) => {
        if (existing)
          return isBindingIntact(existing)
            ? { ok: true, binding: existing }
            : { ok: false, reason: 'binding_digest_drift', message: 'inherited binding drifted' };
        return {
          ok: true,
          binding: buildExecutionBinding({
            compilerVersion: 'execution-binding-compiler/v1',
            principal: {
              tenantId: TENANT,
              workspaceId: WORKSPACE,
              subject: { kind: 'user', id: OWNER },
              source: 'http-session',
              delegatedBy: null
            },
            agent: AGENT,
            model: { ...MODEL_FACTS, semanticDigest: modelSemanticDigest(MODEL_FACTS) },
            tools: currentTools,
            skills: [],
            budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
            targetRequirements: {
              networkPolicy: null,
              deploymentTarget: null,
              sandboxProvider: null
            }
          })
        };
      }
    };

    const ledger = new PgRunStore(pool);
    const runs = new AgentRunService({
      store: ledger,
      authority: 'test',
      scope: { tenantId: TENANT, workspaceId: WORKSPACE },
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
      principalScope: true,
      resolver
    });
    const admitted = await runs.submit(
      { idempotencyKey: 'revisions-it-submit00001', prompt: 'run the task' },
      {
        principal: {
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          subject: { kind: 'user', id: OWNER },
          source: 'http-session',
          delegatedBy: null
        },
        approvalMode: 'on_demand',
        agent: { agentId: AGENT.agentId, installationId: AGENT.installationId }
      }
    );
    if (admitted.outcome !== 'created') throw new Error(`submit refused: ${admitted.outcome}`);
    const run = admitted.run;
    expect(run.binding?.agent?.installationId).toBe(AGENT.installationId);

    const executionId = newEntityId();
    await pool.query(
      `INSERT INTO agent_executions
         (id, tenant_id, agent_id, created_by, native_run_id, workspace_id, runtime_session_id,
          conversation_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        executionId,
        TENANT,
        AGENT.agentId,
        OWNER,
        run.id,
        WORKSPACE,
        'ses_it_session000001',
        'con_it_conv0000001'
      ]
    );
    // A historical row: identity only, no native run behind it.
    const historicalId = newEntityId();
    await pool.query(
      `INSERT INTO agent_executions (id, tenant_id, agent_id, created_by, workspace_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [historicalId, TENANT, AGENT.agentId, OWNER, WORKSPACE]
    );

    const publications = new ExecutionPublicationService({
      store: new SqlExecutionPublicationStore(postgresEngine(pool, { detached: true })),
      resolver
    });
    const app: FastifyInstance = Fastify({ logger: false });
    registerRuntimeExecRoutes(app, {
      pool,
      ledger,
      runs,
      workspaceId: WORKSPACE,
      publications,
      authorize: async () => true,
      resolveActor: () => ({ tenantId: TENANT, userId: OWNER })
    });
    cleanup.push(() => app.close());
    await app.ready();

    // Frozen-wire validation.
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: {}
    });
    expect(bad.statusCode).toBe(400);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: { executionId: 'exec_absent_00000001' }
    });
    expect(unknown.statusCode).toBe(404);

    // Historical executions keep the documented 503.
    const historical = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: { executionId: historicalId }
    });
    expect(historical.statusCode).toBe(503);
    expect(historical.json().error.code).toBe('execution_authority_unavailable');

    // First derivation: generation 1 on the frozen wire shape.
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: { executionId }
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();
    expect(firstBody.revision).toBe(run.leaseGeneration + 1);
    expect(firstBody.revisionToken).not.toBe(run.binding!.closureDigest);
    expect(firstBody.revisionToken).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(firstBody.items).toHaveLength(1);
    expect(firstBody.items[0]).toMatchObject({
      id: 'ins_testinstall001',
      packageKey: 'pkg-a',
      contract: 'plugin.invoke'
    });
    expect(firstBody.items[0].abilities).toEqual([{ id: 'probe', kind: 'tool' }]);
    // The sealed-snapshot explanation is UI copy; the Chinese console must not
    // show the raw English sentence from the wire.
    expect(firstBody.items[0].statusDetail).toBe(
      '本轮执行已密封；当前授权仍会在每次调用时重新校验。'
    );
    expect(firstBody.availableItems).toEqual([]);

    // The in-flight run itself is untouched: its sealed closure still stands.
    const untouched = await ledger.getRun(run.id);
    expect(untouched?.binding?.closureDigest).toBe(run.binding!.closureDigest);

    // Authority widens the surface; the second derivation seals generation 2
    // and supersedes the first row (chain append-only, audit preserved).
    currentTools = [...currentTools, pluginTool('ins_testinstall002', 'pkg-b', '2.0.0', ['call'])];
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: { executionId }
    });
    expect(second.statusCode).toBe(201);
    const secondBody = second.json();
    expect(secondBody.revision).toBe(run.leaseGeneration + 2);
    expect(secondBody.items).toHaveLength(2);

    const store = new SqlExecutionPublicationStore(postgresEngine(pool, { detached: true }));
    const latest = await store.latestApproved(TENANT, AGENT.agentId, AGENT.installationId);
    expect(latest?.generation).toBe(2);
    expect(latest?.closureDigest).toBe(secondBody.revisionToken);
    const rows = (
      await pool.query<{ publication_id: string; status: string; generation: number }>(
        `SELECT publication_id, status, generation FROM execution_publications
          WHERE tenant_id = $1 AND agent_id = $2 ORDER BY generation`,
        [TENANT, AGENT.agentId]
      )
    ).rows;
    expect(rows.map((row) => row.status)).toEqual(['superseded', 'approved']);
    expect(rows[1]!.generation).toBe(2);
  });

  it('keeps the honest 409 placeholder when the publication composition is absent', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = 'exec_revisions_' + randomBytes(8).toString('hex');
    const pool: Pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(() => pool.end());
    cleanup.push(() => pool.query('DROP SCHEMA "' + schema + '" CASCADE'));
    await migrateTestSchema(pool, schema);

    const ledger = new PgRunStore(pool);
    const runs = new AgentRunService({
      store: ledger,
      authority: 'test',
      scope: { tenantId: TENANT, workspaceId: WORKSPACE },
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
      principalScope: true
    });
    const app: FastifyInstance = Fastify({ logger: false });
    registerRuntimeExecRoutes(app, {
      pool,
      ledger,
      runs,
      workspaceId: WORKSPACE,
      authorize: async () => true,
      resolveActor: () => ({ tenantId: TENANT, userId: OWNER })
    });
    cleanup.push(() => app.close());
    await app.ready();

    const executionId = newEntityId();
    await pool.query(
      `INSERT INTO agent_executions (id, tenant_id, agent_id, created_by, workspace_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [executionId, TENANT, AGENT.agentId, OWNER, WORKSPACE]
    );
    const admitted = await runs.submit(
      { idempotencyKey: 'revisions-it-submit00002', prompt: 'unbound run' },
      {
        principal: {
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          subject: { kind: 'user', id: OWNER },
          source: 'http-session',
          delegatedBy: null
        }
      }
    );
    if (admitted.outcome !== 'created') throw new Error(`submit refused: ${admitted.outcome}`);
    await pool.query(`UPDATE agent_executions SET native_run_id = $1 WHERE id = $2`, [
      admitted.run.id,
      executionId
    ]);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/plugins/revisions',
      payload: { executionId }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('execution_configuration_immutable');
  });
});
