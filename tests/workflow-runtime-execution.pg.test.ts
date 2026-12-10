// P14/F06 — real workflow execution over the run ledger (WRITTEN, NOT RUN
// (未运行) — executed in the unified K07/F08 verification).
//
// These suites drive the REAL assembly the worker/API compose: the workflow
// lifecycle tables (authoring → candidate → admission → release → runtime
// revision, plus the debug lane), the model catalog with a live openai.chat
// fixture provider, and `PgWorkflowRuntime` bound to a second
// `AgentRunService` whose graph port is the workflow adapter. What is proven:
//
// - claim idempotency: repeated pump() passes claim a pending execution once
//   and the durable `workflow:{executionId}` idempotency key yields exactly
//   one agent_runs row (never a second run per scan);
// - sealed execution identity: an execution admitted against runtime revision
//   A executes A's artifact even after a newer revision B is published, and
//   the run's sealed binding carries A's revision_digest_value;
// - cancel convergence: the cancel marker reaches 'cancelled' only through
//   the ledger run's own cancel path;
// - upstream failure propagates as a durable failed execution;
// - the debug lane executes through workflow_debug_runtime_revisions +
//   authoring snapshots with the same port and ledger;
// - delivery_key deduplication is enforced by the 0160 partial unique index;
// - a revoked release fails the claimed execution closed, before any run
//   exists;
// - unclaimed executions observe as honest empties, never synthesized facts.
//
// PostgreSQL-only: silently skipped without `.local/test-database.yaml`
// (same convention as every *.pg.test.ts suite).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool, QueryResultRow } from 'pg';
import { loadConfig } from '@keeco/config';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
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
import { workflowNodeRuns } from '../packages/execution-plane/src/harness/workflow-node-runs.js';
import {
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  modelAuthorityOf,
  workflowBindingAuthority
} from '@keeco/execution-plane';
import {
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService,
  CandidatePluginResolutionService,
  newPluginDefinition,
  newPluginProviderRevision,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import {
  modelCallGraph as graphSpec,
  shaDigestOf as modelDigestOf,
  definition,
  start,
  end,
  edge,
  baseNode,
  literal,
  ref
} from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';

const suite = !existsSync('.local/test-database.yaml') ? describe.skip : describe;

const TENANT = graphPrincipal.tenantId;
const WORKSPACE = graphPrincipal.workspaceId;
const ACTOR = graphPrincipal.subject.id;
interface Fixture {
  pool: Pool;
  store: PgRunStore;
  runs: AgentRunService;
  runtime: PgWorkflowRuntime;
  authoring: WorkflowAuthoringService;
  lifecycle: WorkflowLifecycleService;
  debug: WorkflowDebugService;
  requests: { model: string; auth: string | undefined }[];
  failUpstream: { value: boolean };
  workflowId: string;
  modelCatalogId: string;
  modelDigest: string;
  releaseId: string;
  admitted: {
    workflowId: string;
    runtimeRevisionId: string;
    runtimeRevisionDigest: string;
    workflowPlanDigest: string;
  };
}

suite('workflow runtime execution (P14/F06)', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  async function fixture(question = false, modelInput?: 'text' | 'invalid'): Promise<Fixture> {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('PostgreSQL required');
    const schema = `wf_runtime_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrate(pool, resolve('migrations'), schema);

    // Live openai.chat upstream fixture: echoes `answer:<upstream-model>`;
    // failUpstream flips it to a permanent 400 for the failure-propagation suite.
    const requests: { model: string; auth: string | undefined }[] = [];
    const failUpstream = { value: false };
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
      requests.push({ model: body.model, auth: request.headers.authorization });
      if (failUpstream.value) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'fixture upstream failure' } }));
        return;
      }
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

    // Catalog: one enabled openai.chat model on an active credentialed
    // provider — the minimum workflowModelPins accepts.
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

    // Real workflow chain over the same throwaway schema.
    const agentPlatformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const authoring = new WorkflowAuthoringService(agentPlatformStore);
    const lifecycle = new WorkflowLifecycleService(agentPlatformStore);
    const debug = new WorkflowDebugService(agentPlatformStore);
    const spec = question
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
      : graphSpec(model.id);
    if (modelInput) {
      const node = spec.graph.nodes.find((entry) => entry.kind === 'ModelCall')!;
      node.inputs = [
        {
          name: 'prompt',
          schemaRef: modelInput === 'text' ? '#/schemas/text' : '#/schemas/list',
          expression:
            modelInput === 'text'
              ? literal('editor prompt')
              : { kind: 'array', array: { items: [literal('invalid')] } }
        }
      ];
    }
    if (question) spec.evaluationPolicy.requiredSuites = [];
    const { workflow } = await authoring.createWorkflow({
      tenantId: TENANT,
      name: 'workflow-runtime-fixture',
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

    // The worker/API composition, minus Cordis: the workflow binding authority
    // (same deps, workflow tables as the release-pin source) over a second
    // AgentRunService whose graph port is the workflow runtime's own port.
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
    // Same composition order as WorkflowRunHost: the runtime (and its graph
    // port) exist first, the service is constructed with that port, and only
    // then does the runtime bind the owning service. A service without its
    // graph port refuses every graph-bound submission ("Graph execution
    // adapter is unavailable") — the port IS the composition.
    const runtime = new PgWorkflowRuntime({
      pool,
      models: catalog,
      runs: store,
      workspaceId: WORKSPACE,
      workerId: 'workflow-test-worker'
    });
    const runs = new AgentRunService({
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
      canServeRun: (run) => !!run.binding?.graph
    });
    runtime.bindService(runs);

    const admitted = await runtime.admitProduction(TENANT, workflow.id);
    return {
      pool,
      store,
      runs,
      runtime,
      authoring,
      lifecycle,
      debug,
      requests,
      failUpstream,
      workflowId: workflow.id,
      modelCatalogId: model.id,
      modelDigest: modelDigestOf(model.id),
      releaseId: published.release.id,
      admitted
    };
  }

  /** Mirrors the production route INSERT (admitted values + sealed input). */
  async function insertExecution(
    f: Fixture,
    options: {
      runtimeAuthority?: 'production' | 'debug';
      runtimeRevisionId?: string;
      runtimeRevisionDigest?: string;
      workflowPlanDigest?: string;
      input?: unknown;
      deliveryKey?: string;
    } = {}
  ): Promise<string> {
    const id = newEntityId();
    await f.pool.query(
      `INSERT INTO workflow_executions
         (id, tenant_id, workflow_id, runtime_authority, runtime_revision_id,
          runtime_revision_digest, workflow_plan_digest, trigger_id, trigger_kind,
          created_by, input, delivery_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        TENANT,
        f.workflowId,
        options.runtimeAuthority ?? 'production',
        options.runtimeRevisionId ?? f.admitted.runtimeRevisionId,
        options.runtimeRevisionDigest ?? f.admitted.runtimeRevisionDigest,
        options.workflowPlanDigest ?? f.admitted.workflowPlanDigest,
        'trigger.manual',
        'manual',
        ACTOR,
        JSON.stringify(options.input ?? 'hello workflow'),
        options.deliveryKey ?? ''
      ]
    );
    return id;
  }

  async function executionRow(f: Fixture, id: string): Promise<QueryResultRow> {
    const row = (await f.pool.query(`SELECT * FROM workflow_executions WHERE id = $1`, [id]))
      .rows[0];
    if (!row) throw new Error(`execution ${id} disappeared`);
    return row;
  }

  async function agentRunCount(f: Fixture, executionId: string): Promise<number> {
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

  /**
   * Drives the exact worker tick shape (pump → recover → dispatchAll) until
   * the execution reaches a terminal projection or the pass budget is spent.
   */
  async function settle(f: Fixture, id: string, maxPasses = 12): Promise<QueryResultRow> {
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

  it('a published Question graph persists its prompt, waits without a Call and returns the actual answer through one sealed Run', async () => {
    const f = await fixture(true);
    const id = await insertExecution(f);
    await f.runtime.pump();
    await f.runs.recover();
    const execution = await executionRow(f, id);
    const runId = String(execution.agent_run_id);
    expect(await agentRunCount(f, id)).toBe(1);
    expect((await f.store.getRun(runId))?.binding?.graph).toBeDefined();
    expect(await f.store.listCalls(runId)).toHaveLength(0);
    const view = await f.runtime.observe(TENANT, id);
    const wait = view?.waits[0];
    expect(wait).toMatchObject({
      question: 'Choose',
      options: ['yes', 'no'],
      requiresAnswer: true
    });
    await f.runtime.graph.interactions.signal(
      TENANT,
      id,
      ACTOR,
      { waitSubscriptionId: wait?.['id'], answer: 'yes', expectedVersion: wait?.['version'] },
      true
    );
    const completed = await settle(f, id);
    expect(completed.status).toBe('succeeded');
    expect(completed.output).toBe('yes');
    expect((await f.runtime.observe(TENANT, id))?.waits[0]).toMatchObject({
      question: 'Choose',
      answer: 'yes',
      status: 'signalled'
    });
    expect(await agentRunCount(f, id)).toBe(1);
    expect(f.requests).toHaveLength(0);
  });

  it('claims once per execution and projects the real terminal receipt', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    await f.runtime.pump();
    // A repeated scan must never create a second run (durable key + CAS).
    await f.runtime.pump();
    expect(await agentRunCount(f, id)).toBe(1);
    const claimed = await executionRow(f, id);
    expect(claimed.status).toBe('running');
    expect(String(claimed.agent_run_id)).not.toBe('');
    expect(claimed.claimed_by).toBe('workflow-test-worker');

    const row = await settle(f, id);
    expect(row.status).toBe('succeeded');
    // Real model dispatch through the catalog route (upstream id on the wire).
    expect(f.requests.map((request) => request.model)).toEqual(['upstream-main']);
    expect(f.requests[0]!.auth).toBe('Bearer fixture-secret');
    expect(row.output).toBe('answer:upstream-main');
    const run = await f.store.getRun(String(claimed.agent_run_id));
    expect(run?.status).toBe('succeeded');
    expect(row.output_digest).toBe(
      `sha256:${createHash('sha256')
        .update(run?.output ?? '', 'utf8')
        .digest('hex')}`
    );

    const result = await f.runtime.result(TENANT, id);
    expect(result).toEqual({
      executionId: id,
      status: 'succeeded',
      outputs: [{ nodeId: 'end', nodeKind: 'End', payload: 'answer:upstream-main' }]
    });

    const observed = await f.runtime.observe(TENANT, id);
    expect(observed?.nodeRuns).toHaveLength(3);
    expect(observed?.nodeRuns.map((node) => node['nodeId'])).toEqual(['start', 'model', 'end']);
    expect(observed?.nodeRuns[1]).toMatchObject({
      nodeId: 'model',
      nodeKind: 'ModelCall',
      status: 'succeeded',
      attemptNumber: 1
    });
    expect(observed?.summary).toMatchObject({
      nodeCount: 3,
      unifiedStatus: 'succeeded',
      failedCount: 0,
      runningCount: 0
    });
    expect((observed?.timeline ?? []).length).toBeGreaterThan(0);
    const calls = await f.store.listCalls(run!.id);
    const legacy = workflowNodeRuns(run!, calls, [], null);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]).toMatchObject({ nodeId: 'model', status: 'succeeded' });
    expect(
      workflowNodeRuns(run!, [{ ...calls[0]!, status: 'unknown' }], [], null)[0]
    ).toMatchObject({ status: 'unknown' });
  });

  it('executes the SEALED runtime revision, not the latest republish', async () => {
    const f = await fixture();
    const revisionA = f.admitted.runtimeRevisionId;
    // Republish changed content as a newer release.
    const draft = await f.authoring.getDraft(TENANT, f.workflowId);
    await f.authoring.saveDraft({
      tenantId: TENANT,
      workflowId: f.workflowId,
      expectedVersion: draft.version,
      spec: graphSpec(f.modelCatalogId, 'Answer with the second revision wording.'),
      actor: ACTOR
    });
    const next = await f.lifecycle.createCandidate({
      tenantId: TENANT,
      workflowId: f.workflowId,
      actor: ACTOR
    });
    await f.lifecycle.recordValidation({
      tenantId: TENANT,
      workflowId: f.workflowId,
      candidateId: next.candidate.id,
      actor: ACTOR
    });
    const nextAdmitted = await f.lifecycle.admitCandidate({
      tenantId: TENANT,
      workflowId: f.workflowId,
      candidateId: next.candidate.id,
      actor: ACTOR
    });
    if (!nextAdmitted.revision) throw new Error('workflow: re-admission did not mint a revision');
    const republished = await f.lifecycle.publishRelease({
      tenantId: TENANT,
      workflowId: f.workflowId,
      revisionId: nextAdmitted.revision.id,
      channel: 'stable',
      environmentId: 'env-fixture',
      actor: ACTOR
    });
    // "Latest" admission now seals B; the already-admitted execution stays on A.
    const latest = await f.runtime.admitProduction(TENANT, f.workflowId);
    expect(latest.runtimeRevisionId).toBe(republished.runtimeRevision.id);
    expect(latest.runtimeRevisionId).not.toBe(revisionA);

    const sealed = await f.runtime.admitProductionRevision(TENANT, revisionA);
    expect(sealed.runtimeRevisionId).toBe(revisionA);
    const id = await insertExecution(f, {
      runtimeRevisionId: sealed.runtimeRevisionId,
      runtimeRevisionDigest: sealed.runtimeRevisionDigest,
      workflowPlanDigest: sealed.workflowPlanDigest
    });
    const row = await settle(f, id);
    expect(row.status).toBe('succeeded');
    expect(row.runtime_revision_id).toBe(revisionA);
    // The sealed binding carries A's revision_digest_value — the content
    // actually executed, proven against the workflow_runtime_revisions row.
    const digestValue = (
      await f.pool.query(
        `SELECT revision_digest_value FROM workflow_runtime_revisions WHERE id = $1`,
        [revisionA]
      )
    ).rows[0].revision_digest_value;
    const run = await f.store.getRun(String(row.agent_run_id));
    expect(run?.binding?.graph?.artifactRevisionDigest).toBe(digestValue);
    expect(run?.binding?.graph?.planDigest).toBe(sealed.workflowPlanDigest);
  });

  it('converges cancel markers through the ledger run', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    await f.runtime.pump();
    expect(await agentRunCount(f, id)).toBe(1);
    const accepted = await f.runtime.requestCancel(TENANT, id);
    expect(accepted).toBe(true);
    expect((await executionRow(f, id)).cancel_requested_at).not.toBeNull();
    const row = await settle(f, id);
    expect(row.status).toBe('cancelled');
    expect((await f.store.getRun(String(row.agent_run_id)))?.status).toBe('canceled');
  });

  it('propagates a permanent upstream refusal as a durable failed execution', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    f.failUpstream.value = true;
    const row = await settle(f, id);
    expect(row.status).toBe('failed');
    expect(String(row.failure_code).length).toBeGreaterThan(0);
    expect(row.output).toBeNull();
    // 0160 seals output_digest as NOT NULL DEFAULT '' — the "no digest"
    // sentinel. A digest is only ever written from a terminal receipt
    // (succeeded), so a durable failure carries the sentinel, never NULL and
    // never a value.
    expect(row.output_digest).toBe('');
  });

  it('executes the debug lane from the compiled debug runtime revision', async () => {
    const f = await fixture();
    const { snapshot } = await f.debug.createDebugSnapshot({
      tenantId: TENANT,
      workflowId: f.workflowId,
      actor: ACTOR
    });
    const { revision } = await f.debug.compileDebugRuntimeRevision({
      tenantId: TENANT,
      workflowId: f.workflowId,
      snapshotId: snapshot.id,
      actor: ACTOR
    });
    const admission = await f.runtime.admitDebug(TENANT, revision.id);
    expect(admission.workflowPlanDigest).not.toBe('');
    // Deviation (ADOPTION-MAP P14): the debug row's plan digest is
    // debugPlanDigest (behavior+triggers provenance), NOT the compiled plan
    // digest — the runtime always recompiles from the sealed snapshot spec.
    expect(revision.planDigest).not.toBe(admission.workflowPlanDigest);
    const id = await insertExecution(f, {
      runtimeAuthority: 'debug',
      runtimeRevisionId: revision.id,
      runtimeRevisionDigest: revision.revisionDigest,
      workflowPlanDigest: revision.planDigest
    });
    const row = await settle(f, id);
    expect(row.status).toBe('succeeded');
    expect(row.runtime_authority).toBe('debug');
    expect(f.requests.map((request) => request.model)).toEqual(['upstream-main']);
  });

  it('loads sealed debug plugin providers from the exact candidate and rejects missing pins', async () => {
    const f = await fixture();
    const platform = new SqlAgentPlatformStore(postgresEngine(f.pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const definition = newPluginDefinition({
      id: newEntityId(),
      key: 'debug-docs',
      interfaceSchemaDigest: modelDigestOf('docs-schema'),
      operations: ['create'],
      actor: ACTOR,
      now: new Date()
    });
    await platform.createOrGetPluginDefinition(definition);
    const provider = newPluginProviderRevision({
      tenantId: TENANT,
      id: newEntityId(),
      definition,
      kind: 'platform',
      protocol: 'builtin',
      sourceId: 'platform',
      sourceRevisionId: 'docs-1',
      sourceRevisionDigest: modelDigestOf('docs-source'),
      operations: ['create'],
      policyDigest: modelDigestOf('docs-policy'),
      mcp: null,
      revoked: false,
      actor: ACTOR,
      now: new Date()
    });
    await platform.createOrGetPluginProviderRevision(provider);
    const spec = graphSpec(f.modelCatalogId);
    spec.pluginBindings = [
      { id: 'plugin-docs', pluginDependencyId: 'debug-docs', operations: ['create'] }
    ];
    spec.dependencyRequirements.push({
      id: 'debug-docs',
      kind: 'plugin',
      revisionDigest: definition.revisionDigest
    });
    const { workflow } = await f.authoring.createWorkflow({
      tenantId: TENANT,
      name: 'debug-plugin-pins',
      actor: ACTOR,
      spec
    });
    const { candidate } = await f.lifecycle.createCandidate({
      tenantId: TENANT,
      workflowId: workflow.id,
      actor: ACTOR
    });
    const [resolution] = await new CandidatePluginResolutionService(
      platform
    ).resolveWorkflowCandidatePlugins(
      { tenantId: TENANT, userId: ACTOR },
      {
        workflowId: workflow.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'plugin-docs', providerRevisionId: provider.id }]
      }
    );
    const { snapshot } = await f.debug.createDebugSnapshot({
      tenantId: TENANT,
      workflowId: workflow.id,
      actor: ACTOR
    });
    const { revision } = await f.debug.compileDebugRuntimeRevision({
      tenantId: TENANT,
      workflowId: workflow.id,
      snapshotId: snapshot.id,
      candidateId: candidate.id,
      actor: ACTOR
    });
    const authority = new WorkflowAgentPinAuthority({
      store: new SqlAgentPlatformStore(postgresEngine(f.pool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      models: new SqlModelCatalogStore(postgresEngine(f.pool, { detached: true }), {
        preferences: { owner: 'account' }
      })
    });
    const view = await authority.resolveInstalledRelease({
      tenantId: TENANT,
      agentId: revision.id
    });
    expect(view.candidate.id).toBe(candidate.id);
    expect(view.configuration?.plugins).toEqual([
      expect.objectContaining({
        dependencyId: 'debug-docs',
        resolutionDigest: resolution!.resolutionDigest,
        provider: expect.objectContaining({ providerRevisionId: provider.id })
      })
    ]);
    // A legacy debug row without sealed provider digests cannot acquire them from the current catalog.
    const legacyId = newEntityId();
    const { candidateId: sealedCandidateId, ...legacyRevision } = revision;
    expect(sealedCandidateId).toBe(candidate.id);
    await platform.insertWorkflowDebugRevision({
      ...legacyRevision,
      id: legacyId,
      revisionDigest: modelDigestOf('legacy-debug'),
      pluginResolutionDigests: []
    });
    await expect(
      authority.resolveInstalledRelease({ tenantId: TENANT, agentId: legacyId })
    ).rejects.toMatchObject({ code: 'plugin_operation_revoked' });
  });

  it('executes the editor Text prompt through the real model call lane', async () => {
    const f = await fixture(false, 'text');
    const id = await insertExecution(f);
    const row = await settle(f, id);
    expect(row.status).toBe('succeeded');
    const calls = await f.store.listCalls(row.agent_run_id);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({
      transcript: [{ role: 'user', content: 'editor prompt' }]
    });
    expect(f.requests).toHaveLength(1);
  });

  it('settles invalid model input as failure instead of retrying an uncommitted step', async () => {
    const f = await fixture(false, 'invalid');
    const id = await insertExecution(f);
    const row = await settle(f, id);
    expect(row.status).toBe('failed');
    expect(await f.store.listCalls(row.agent_run_id)).toEqual([]);
    expect(f.requests).toEqual([]);
  });

  it('deduplicates concurrent delivery keys at the database level (0160)', async () => {
    const f = await fixture();
    const key = `delivery-${randomBytes(6).toString('hex')}`;
    await insertExecution(f, { deliveryKey: key });
    const raced = await f.pool.query(
      `INSERT INTO workflow_executions
         (id, tenant_id, workflow_id, runtime_authority, runtime_revision_id,
          runtime_revision_digest, workflow_plan_digest, trigger_id, trigger_kind,
          created_by, input, delivery_key)
       VALUES ($1,$2,$3,'production',$4,$5,$6,$7,'manual',$8,$9,$10)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        newEntityId(),
        TENANT,
        f.workflowId,
        f.admitted.runtimeRevisionId,
        f.admitted.runtimeRevisionDigest,
        f.admitted.workflowPlanDigest,
        'trigger.manual',
        ACTOR,
        JSON.stringify('duplicate delivery'),
        key
      ]
    );
    expect(raced.rows).toHaveLength(0);
    const survivors = await f.pool.query(
      `SELECT count(*)::int AS n FROM workflow_executions WHERE tenant_id = $1 AND delivery_key = $2`,
      [TENANT, key]
    );
    expect(Number(survivors.rows[0].n)).toBe(1);
  });

  it('fails a claimed execution closed when the release is revoked', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    await f.lifecycle.revokeRelease({
      tenantId: TENANT,
      workflowId: f.workflowId,
      releaseId: f.releaseId,
      reasonCode: 'test-revocation',
      actor: ACTOR
    });
    const row = await settle(f, id);
    expect(row.status).toBe('failed');
    expect(String(row.failure_code)).toMatch(/^agent_release_revoked:/);
    // Refused BEFORE any run exists — no ledger run for a revoked release.
    expect(await agentRunCount(f, id)).toBe(0);
  });

  it('observes unclaimed executions as honest empties', async () => {
    const f = await fixture();
    const id = await insertExecution(f);
    const observed = await f.runtime.observe(TENANT, id);
    expect(observed?.summary).toEqual({ nodeCount: 0, unifiedStatus: 'pending' });
    expect(observed?.nodeRuns).toEqual([]);
    expect(observed?.checkpoints).toEqual([]);
    expect(observed?.timeline).toEqual([{ kind: 'execution', status: 'pending' }]);
    const result = await f.runtime.result(TENANT, id);
    expect(result).toEqual({ executionId: id, status: 'pending', outputs: [] });
  });
});
