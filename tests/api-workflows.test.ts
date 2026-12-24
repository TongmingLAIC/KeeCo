import { accountWorld, managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P12c batch 2 wiring: the workflow authoring REST surface over HTTP — legacy
 * paths (list/create/detail/rename/draft/editor-document/revisions), the
 * agent bound-workflow pair, and CAS/idempotency error mapping. Domain
 * semantics live in tests/agent-platform-workflow.test.ts; this file proves
 * the wiring.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'workflow.tlaic.io/v1alpha1',
  kind: 'Workflow',
  metadata: { key: 'etl-daily', name: 'ETL Daily' },
  graph: { nodes: [{ id: 'n1', kind: 'tool', name: 'Extract' }], controlEdges: [] },
  triggerContract: {
    triggers: [
      { id: 't1', kind: 'schedule', schedule: { cron: '17 9 * * *', timezone: 'Asia/Shanghai' } }
    ]
  }
};

const INVALID_SPEC = { ...SPEC, metadata: { key: '', name: 'ETL Daily' } };

const AGENT_SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

describe('workflow authoring wiring without a database', () => {
  it('leaves routes unregistered', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    expect((await built.app.inject({ url: '/api/v1/workflows' })).statusCode).toBe(404);
    expect(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/agents/bound-workflow/delete?agentId=x'
        })
      ).statusCode
    ).toBe(404);
  });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow authoring wiring (PostgreSQL)', () => {
  async function appWithWorkflows(): Promise<{
    server: FastifyInstance;
    pool: import('pg').Pool;
    cookie: () => Promise<string>;
    adminCookie: () => Promise<string>;
  }> {
    const { app, identity, accounts, config, pool } = await accountWorld(cleanup, 'api_contract');
    const built = { app };
    await identity.createUser({
      email: 'author@example.com',
      displayName: 'Author',
      password: 'author-password-1'
    });
    await identity.createUser({
      email: 'admin@example.com',
      displayName: 'Admin',
      password: 'admin-password-1',
      roles: ['tenant_admin']
    });

    const loginCookie = async (email: string, password: string): Promise<string> => {
      const login = await accounts.login({ email, password, ip: null, userAgent: null });
      if (!login) throw new Error('test login failed');
      return `${config.identity.cookieName}=${login.token}`;
    };
    return {
      pool,
      server: built.app,
      cookie: () => loginCookie('author@example.com', 'author-password-1'),
      adminCookie: async () =>
        managementCookie(
          app,
          await loginCookie('admin@example.com', 'admin-password-1'),
          'admin-password-1',
          config.runtime.tenantId
        )
    };
  }

  async function createWorkflow(server: FastifyInstance, session: string): Promise<string> {
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows',
      headers: { cookie: session },
      payload: { name: 'ETL Daily', spec: SPEC }
    });
    expect(created.statusCode).toBe(201);
    return (created.json() as { id: string }).id;
  }

  it('runs the full authoring chain over HTTP', async () => {
    const { server, cookie } = await appWithWorkflows();
    const session = await cookie();
    const workflowId = await createWorkflow(server, session);

    const list = await server.inject({ url: '/api/v1/workflows', headers: { cookie: session } });
    expect((list.json() as { id: string }[]).map((w) => w.id)).toContain(workflowId);
    const catalog = await server.inject({
      method: 'POST',
      url: '/api/v1/session-catalog/search',
      headers: { cookie: session },
      payload: { kinds: ['workflow', 'model'], query: 'ETL Daily' }
    });
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(catalog.json()).toMatchObject({
      items: [{ kind: 'workflow', id: workflowId, status: 'listed' }],
      unavailableSources: ['models']
    });

    const detail = await server.inject({
      url: `/api/v1/workflows/detail?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect((detail.json() as { name: string; version: number }).name).toBe('ETL Daily');

    const renamed = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/rename?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, name: 'ETL Nightly' }
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { name: string }).name).toBe('ETL Nightly');
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/rename?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, name: 'Stale' }
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe('agent_version_conflict');

    const draft = await server.inject({
      url: `/api/v1/workflows/draft?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect(draft.statusCode).toBe(200);
    const saved = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/draft/save?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: {
        expectedVersion: 1,
        spec: { ...SPEC, metadata: { key: 'etl-daily', name: 'ETL Nightly' } }
      }
    });
    expect(saved.statusCode).toBe(200);
    expect((saved.json() as { version: number }).version).toBe(2);
    const staleDraft = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/draft/save?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, spec: SPEC }
    });
    expect(staleDraft.statusCode).toBe(409);

    const editor = await server.inject({
      url: `/api/v1/workflows/editor-document?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect(editor.statusCode).toBe(200);
    const document = (editor.json() as { document: unknown }).document;
    const savedEditor = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/editor-document/save?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, document }
    });
    expect(savedEditor.statusCode).toBe(200);
    expect((savedEditor.json() as { viewVersion: number }).viewVersion).toBe(2);

    const validation = await server.inject({
      url: `/api/v1/workflows/draft/validation?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect((validation.json() as { issues: unknown[] }).issues).toEqual([]);

    const pinned = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/revisions/pin?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect(pinned.statusCode).toBe(201);
    const revisionId = (pinned.json() as { id: string }).id;
    const revisions = await server.inject({
      url: `/api/v1/workflows/revisions?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect((revisions.json() as { id: string }[]).map((r) => r.id)).toContain(revisionId);
    const revisionDetail = await server.inject({
      url: `/api/v1/workflows/revisions/detail?revisionId=${revisionId}`,
      headers: { cookie: session }
    });
    expect(
      (revisionDetail.json() as { canonicalSpec: { metadata: { key: string } } }).canonicalSpec
        .metadata.key
    ).toBe('etl-daily');
  });

  it('maps domain errors to HTTP statuses', async () => {
    const { server, cookie } = await appWithWorkflows();
    const session = await cookie();

    const anonymous = await server.inject({ url: '/api/v1/workflows' });
    expect(anonymous.statusCode).toBe(401);

    const missing = await server.inject({
      url: '/api/v1/workflows/detail?workflowId=wf_missing',
      headers: { cookie: session }
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe('workflow_not_found');

    // Idempotent create: replay returns 200 with the same id, a divergent
    // fingerprint under the same key is a 409.
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows',
      headers: { cookie: session },
      payload: { name: 'ETL Daily', spec: SPEC, idempotencyKey: 'http-idem-1' }
    });
    expect(first.statusCode).toBe(201);
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows',
      headers: { cookie: session },
      payload: { name: 'ETL Daily', spec: SPEC, idempotencyKey: 'http-idem-1' }
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { id: string }).id).toBe((first.json() as { id: string }).id);
    const divergent = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows',
      headers: { cookie: session },
      payload: {
        name: 'Other',
        spec: { ...SPEC, metadata: { key: 'other', name: 'Other' } },
        idempotencyKey: 'http-idem-1'
      }
    });
    expect(divergent.statusCode).toBe(409);
    expect((divergent.json() as { error: { code: string } }).error.code).toBe(
      'agent_idempotency_conflict'
    );

    // An invalid draft saves fine but pinning it is a 422.
    const workflowId = (first.json() as { id: string }).id;
    const savedInvalid = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/draft/save?workflowId=${workflowId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, spec: INVALID_SPEC }
    });
    expect(savedInvalid.statusCode).toBe(200);
    const pinInvalid = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/revisions/pin?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect(pinInvalid.statusCode).toBe(422);
    expect((pinInvalid.json() as { error: { code: string } }).error.code).toBe(
      'agent_spec_not_valid'
    );
  });

  it('binds and unbinds an agent workflow over the legacy pair', async () => {
    const { server, cookie } = await appWithWorkflows();
    const session = await cookie();
    const workflowId = await createWorkflow(server, session);
    const createdAgent = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'Support Bot', spec: AGENT_SPEC }
    });
    const agentId = (createdAgent.json() as { id: string }).id;

    const bound = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/bound-workflow/upsert?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { workflowId }
    });
    expect(bound.statusCode).toBe(200);
    expect((bound.json() as { boundWorkflowId?: string }).boundWorkflowId).toBe(workflowId);

    // Re-binding the same workflow is an idempotent no-op.
    const rebound = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/bound-workflow/upsert?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { workflowId }
    });
    expect(rebound.statusCode).toBe(200);
    expect((rebound.json() as { version: number }).version).toBe(
      (bound.json() as { version: number }).version
    );

    // Binding a workflow that does not exist fails closed.
    const bindMissing = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/bound-workflow/upsert?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { workflowId: 'wf_missing' }
    });
    expect(bindMissing.statusCode).toBe(404);

    const unbound = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/bound-workflow/delete?agentId=${agentId}`,
      headers: { cookie: session }
    });
    expect(unbound.statusCode).toBe(200);
    expect((unbound.json() as { boundWorkflowId?: string }).boundWorkflowId).toBeUndefined();

    const detail = await server.inject({
      url: `/api/v1/agents/detail?agentId=${agentId}`,
      headers: { cookie: session }
    });
    expect((detail.json() as { boundWorkflowId?: string }).boundWorkflowId).toBeUndefined();
  });

  it('serves the legacy imports endpoint for direct and unresolved sources', async () => {
    const { server, cookie } = await appWithWorkflows();
    const session = await cookie();
    const scaffold = {
      metadata: { key: 'imported-unit', name: 'Imported Unit', description: '', tags: [] },
      executionRequirements: { maxWallTimeSeconds: 300, maxNodeRuns: 0, networkPolicy: 'denied' },
      evaluationPolicy: { requiredSuites: [] },
      observabilityPolicy: { traceLevel: 'execution', logRetentionDays: 30, metrics: [] },
      dependencyRequirements: [],
      graph: { schemas: [], limits: { maxNodeRuns: 0, maxWallTimeSeconds: 300 } }
    };
    const directExport = JSON.stringify({
      nodes: [
        {
          id: 'entry-1',
          type: '1',
          version: 'v1',
          data: { outputs: [{ name: 'textOut', required: true, type: 'string' }] },
          blocks: []
        },
        {
          id: 'exit-1',
          type: '2',
          version: 'v1',
          data: {
            inputs: {
              inputParameters: [
                {
                  name: 'result',
                  input: {
                    type: 'string',
                    value: {
                      type: 'ref',
                      content: { blockID: 'entry-1', name: 'textOut', source: 'block-output' }
                    }
                  }
                }
              ]
            }
          },
          blocks: []
        }
      ],
      edges: [{ sourceNodeID: 'entry-1', targetNodeID: 'exit-1' }],
      versions: { loop: 'v2' }
    });
    const imported = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/imports',
      headers: { cookie: session },
      payload: {
        name: 'Imported Unit',
        source: {
          kind: 'coze',
          version: 'coze.canvas/v1',
          coze: { export: directExport, scaffold }
        }
      }
    });
    expect(imported.statusCode).toBe(201);
    const importedBody = imported.json() as {
      status: string;
      workflow?: { id: string; name: string };
      diagnosticCodes: string[];
      resolutionItems: unknown[];
    };
    expect(importedBody.status).toBe('imported');
    expect(importedBody.workflow?.name).toBe('Imported Unit');
    expect(importedBody.resolutionItems).toEqual([]);

    // needs_resolution: 200 with items, no persisted workflow.
    const unresolved = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/imports',
      headers: { cookie: session },
      payload: {
        name: 'Unresolved',
        source: {
          kind: 'bisheng',
          version: 'bisheng.flow/v1',
          bisheng: { export: JSON.stringify({ nodes: [], edges: [] }), scaffold }
        }
      }
    });
    expect(unresolved.statusCode).toBe(200);
    const unresolvedBody = unresolved.json() as {
      status: string;
      workflow?: unknown;
      resolutionItems: { code: string }[];
    };
    expect(unresolvedBody.status).toBe('needs_resolution');
    expect(unresolvedBody.workflow).toBeUndefined();
    expect(unresolvedBody.resolutionItems.map((item) => item.code)).toContain(
      'source_unit_contract_unsupported'
    );

    // Envelope violations map to 400.
    const malformed = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/imports',
      headers: { cookie: session },
      payload: {
        name: 'Bad',
        source: { kind: 'coze', version: 'coze.canvas/v9', coze: { export: '{}', scaffold } }
      }
    });
    expect(malformed.statusCode).toBe(400);
    expect((malformed.json() as { error: { code: string } }).error.code).toBe(
      'workflow_import_invalid'
    );

    // No session → the guard refuses before the route runs.
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/imports',
      payload: {
        name: 'Bad',
        source: {
          kind: 'coze',
          version: 'coze.canvas/v1',
          coze: { export: directExport, scaffold }
        }
      }
    });
    expect([401, 403]).toContain(anonymous.statusCode);
  });

  it('refuses debug execution without a composed runtime and creates no pending row', async () => {
    const { server, cookie, pool: check } = await appWithWorkflows();
    const session = await cookie();
    const workflowId = await createWorkflow(server, session);

    const snapshotted = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/debug-snapshots?workflowId=${workflowId}`,
      headers: { cookie: session }
    });
    expect(snapshotted.statusCode).toBe(201);
    const snapshot = snapshotted.json() as { id: string };

    const compiled = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/debug-snapshots/runtime-revisions?workflowId=${workflowId}&workflowAuthoringSnapshotId=${snapshot.id}`,
      headers: { cookie: session },
      payload: {}
    });
    expect(compiled.statusCode).toBe(201);
    const revision = compiled.json() as {
      id: string;
      revisionDigest: string;
      workflowPlanDigest: string;
      triggers: Array<{ triggerId: string; kind: string }>;
    };

    const admitted = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflowId}&workflowDebugRuntimeRevisionId=${revision.id}`,
      headers: { cookie: session },
      payload: { payload: { message: 'hello' } }
    });
    expect(admitted.statusCode).toBe(501);
    expect(admitted.json().error.code).toBe('host_capability_unavailable');
    expect(admitted.json().executionId).toBeUndefined();
    const rows = await check.query('SELECT id FROM workflow_executions WHERE workflow_id=$1', [
      workflowId
    ]);
    expect(rows.rows).toEqual([]);

    const missingPayload = await server.inject({
      method: 'POST',
      url: `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflowId}&workflowDebugRuntimeRevisionId=${revision.id}`,
      headers: { cookie: session },
      payload: {}
    });
    expect(missingPayload.statusCode).toBe(400);
  });

  it('serves the platform authorization-mode pair with an operator-only update', async () => {
    const { server, cookie, adminCookie } = await appWithWorkflows();
    const member = await cookie();
    const admin = await adminCookie();

    // Member read: default deployment posture.
    const initial = await server.inject({
      url: '/api/v1/workflows/authorization-mode',
      headers: { cookie: member }
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      mode: 'observe',
      scope: 'platform_runtime',
      persistent: false
    });

    // Member update is refused.
    const forbidden = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/authorization-mode',
      headers: { cookie: member },
      payload: { mode: 'enforce' }
    });
    expect(forbidden.statusCode).toBe(403);
    expect((forbidden.json() as { error: { code: string } }).error.code).toBe(
      'workflow_unauthorized'
    );

    // Operator update flips the process-level posture.
    const updated = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/authorization-mode',
      headers: { cookie: admin, 'x-keeco-credential-audience': 'management' },
      payload: { mode: 'enforce' }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({
      mode: 'enforce',
      scope: 'platform_runtime',
      persistent: false
    });
    const reread = await server.inject({
      url: '/api/v1/workflows/authorization-mode',
      headers: { cookie: member }
    });
    expect((reread.json() as { mode: string }).mode).toBe('enforce');

    // The development-only disabled mode stays unreachable from the API.
    const invalid = await server.inject({
      method: 'POST',
      url: '/api/v1/workflows/authorization-mode',
      headers: { cookie: admin, 'x-keeco-credential-audience': 'management' },
      payload: { mode: 'disabled' }
    });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { error: { code: string } }).error.code).toBe(
      'workflow_authorization_mode_invalid'
    );
  });
});
