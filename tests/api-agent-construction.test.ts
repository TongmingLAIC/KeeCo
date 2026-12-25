import { accountWorld, managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P12c batch 6 b-1 wiring: the construction-runs REST surface over HTTP —
 * legacy paths, 202 start with idempotent replay, author-scoped native writes,
 * detail assembly (source + resolution items + inspection) and the bounded
 * 503 on the output stream until batch b-2 ships a reader. Domain semantics
 * live in tests/agent-platform-construction.test.ts; this file proves wiring.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

describe('agent construction wiring without a database', () => {
  it('leaves routes unregistered', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    expect(
      (await built.app.inject({ url: '/api/v1/agents/construction-runs/detail?agentId=x&runId=y' }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await built.app.inject({
          method: 'POST',
          url: '/api/v1/agents/construction-runs/list?agentId=x'
        })
      ).statusCode
    ).toBe(404);
  });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent construction wiring (PostgreSQL)', () => {
  async function appWithConstruction(): Promise<{
    server: FastifyInstance;
    cookie: () => Promise<string>;
    adminCookie: () => Promise<string>;
  }> {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'agent_api');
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
      server: built.app,
      cookie: () => loginCookie('author@example.com', 'author-password-1'),
      adminCookie: () => loginCookie('admin@example.com', 'admin-password-1')
    };
  }

  async function createAgent(
    server: FastifyInstance,
    session: string,
    name = 'Support Bot'
  ): Promise<string> {
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: {
        name,
        spec: { ...SPEC, metadata: { ...SPEC.metadata, name } }
      }
    });
    expect(created.statusCode).toBe(201);
    return (created.json() as { id: string }).id;
  }

  it('starts a native construction (202), lists and details it', async () => {
    const { server, adminCookie } = await appWithConstruction();
    const admin = await adminCookie();
    const agentId = await createAgent(server, admin);

    const started = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${encodeURIComponent(agentId)}`,
      headers: { cookie: admin },
      payload: {
        expectedDraftVersion: 1,
        idempotencyKey: 'wire-1',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(started.statusCode).toBe(202);
    const run = started.json() as {
      id: string;
      agentId: string;
      status: string;
      diagnosticCodes: string[];
      resolutionItems: unknown[];
      version: number;
    };
    expect(run.agentId).toBe(agentId);
    expect(run.diagnosticCodes).toEqual([]);

    // Idempotent replay returns the same run.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${encodeURIComponent(agentId)}`,
      headers: { cookie: admin },
      payload: {
        expectedDraftVersion: 1,
        idempotencyKey: 'wire-1',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { id: string }).id).toBe(run.id);

    const listed = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs/list?limit=10&agentId=${encodeURIComponent(agentId)}`,
      headers: { cookie: admin }
    });
    expect(listed.statusCode).toBe(200);
    const summaries = listed.json() as Array<{ id: string; sourceKind: string }>;
    expect(summaries.map((summary) => summary.id)).toContain(run.id);
    expect(summaries[0]?.sourceKind).toBe('native');

    const detail = await server.inject({
      url: `/api/v1/agents/construction-runs/detail?agentId=${encodeURIComponent(agentId)}&runId=${run.id}`,
      headers: { cookie: admin }
    });
    expect(detail.statusCode).toBe(200);
    const assembled = detail.json() as {
      id: string;
      status: string;
      source?: { kind: string; version: string };
      resolutionItems: unknown[];
    };
    expect(assembled.id).toBe(run.id);
    expect(assembled.source?.kind).toBe('native');
    expect(assembled.status).toBe('succeeded');
    expect(detail.json().artifactInspection).toMatchObject({
      builderIdentity: 'keeco-native-declaration/v1'
    });
    expect(detail.json().artifactInspection.checks.length).toBeGreaterThan(0);

    const output = await server.inject({
      url: `/api/v1/agents/construction-runs/output?agentId=${encodeURIComponent(agentId)}&runId=${run.id}&after=0`,
      headers: { cookie: admin }
    });
    expect(output.statusCode).toBe(503);
    expect((output.json() as { error: { code: string } }).error.code).toBe(
      'construction_output_unavailable'
    );
  });

  it('removes every OCI agent endpoint and rejects raw OCI construction requests', async () => {
    const { server, adminCookie } = await appWithConstruction();
    const session = await managementCookie(
      server,
      await adminCookie(),
      'admin-password-1',
      'local'
    );
    const agentId = await createAgent(server, session);
    const retired = [
      ['POST', '/api/v1/agents/oci-studio-snapshot'],
      ['GET', '/api/v1/agents/runtime-package-draft'],
      ...[
        'upsert',
        'validation',
        'compilation',
        'image-inspection',
        'image-files',
        'image-file-inventory'
      ].map((suffix) => ['POST', '/api/v1/agents/runtime-package-draft/' + suffix]),
      ...['inspection', 'local-inspection', 'archive-inspection'].map((suffix) => [
        'POST',
        '/api/v1/runtime-package-images/' + suffix
      ]),
      ['GET', '/api/v1/runtime-package-images/local-catalog'],
      ['POST', '/api/v1/agent-center/sandbox-packages/install']
    ] as const;
    for (const [method, url] of retired) {
      expect(server.hasRoute({ method: method as 'GET' | 'POST', url }), url).toBe(false);
      const response = await server.inject({
        method: method as 'GET' | 'POST',
        url: url + '?agentId=' + agentId,
        headers: { cookie: session, 'x-keeco-credential-audience': 'management' }
      });
      if (url.startsWith('/api/v1/agent-center/')) {
        // A retired route has no session principal for the enterprise management scope.
        expect(response.statusCode, response.body).toBe(403);
        expect(response.json().error.code).toBe('management_scope_mismatch');
      } else {
        expect(response.statusCode, url + ': ' + response.body).toBe(404);
      }
    }
    for (const acquisition of ['registry', 'local-daemon', 'docker-archive']) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/agents/construction-runs?agentId=' + agentId,
        headers: { cookie: session, 'x-keeco-credential-audience': 'management' },
        payload: {
          expectedDraftVersion: 1,
          idempotencyKey: 'retired-' + acquisition,
          source: {
            kind: 'oci',
            version: 'oci/v1',
            oci: {
              reference: 'registry.example.com/team/agent@sha256:' + 'a'.repeat(64),
              acquisition,
              inputReference: '',
              registryAuthenticationRequired: false,
              manifestDraftDigest: ''
            }
          }
        }
      });
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json().error.code).toBe('construction_source_invalid');
    }
    const runs = await server.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs/list?agentId=' + agentId,
      headers: { cookie: session, 'x-keeco-credential-audience': 'management' }
    });
    expect(runs.json()).toEqual([]);
  });

  it('keeps generic builder diagnostics available', async () => {
    const { server, cookie } = await appWithConstruction();
    const member = await cookie();
    const diagnostics = await server.inject({
      method: 'POST',
      url: '/api/v1/build-environment/diagnostics',
      headers: { cookie: member },
      payload: {}
    });
    expect(diagnostics.statusCode).toBe(503);
    expect((diagnostics.json() as { error: { code: string } }).error.code).toBe(
      'build_environment_diagnostics_unavailable'
    );
  });

  it('allows ordinary authors and refuses another member’s agent', async () => {
    const { server, cookie, adminCookie } = await appWithConstruction();
    const member = await cookie();
    const ownAgent = await createAgent(server, member);
    const payload = {
      expectedDraftVersion: 1,
      idempotencyKey: 'own-build',
      source: { kind: 'native', version: 'native/v1', native: {} }
    };
    const own = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${ownAgent}`,
      headers: { cookie: member },
      payload
    });
    expect(own.statusCode, own.body).toBe(202);
    expect(own.json().status).toBe('succeeded');
    const agentId = await createAgent(server, await adminCookie(), 'Admin Support Bot');
    const denied = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${encodeURIComponent(agentId)}`,
      headers: { cookie: member },
      payload: {
        expectedDraftVersion: 1,
        idempotencyKey: 'wire-2',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as { error: { code: string } }).error.code).toBe(
      'native_build_forbidden'
    );
  });

  it('maps a stale draft version to 409', async () => {
    const { server, adminCookie } = await appWithConstruction();
    const admin = await adminCookie();
    const agentId = await createAgent(server, admin);
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${encodeURIComponent(agentId)}`,
      headers: { cookie: admin },
      payload: {
        expectedDraftVersion: 42,
        idempotencyKey: 'wire-3',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'construction_draft_version_conflict'
    );
  });
});
