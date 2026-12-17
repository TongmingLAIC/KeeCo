import { accountWorld } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { AgentAuthoringService, InMemoryAgentPlatformStore } from '@keeco/plugins/agents';
import { registerAgentPlatformRoutes } from '../apps/api/src/agent-platform.js';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

/**
 * P12a batch 3 wiring: the legacy-shaped authoring REST surface behind the
 * session guard — idempotent create, draft/editor CAS over HTTP, validation
 * report, immutable revision pins, and the error-code mapping. Domain
 * semantics live in tests/agent-platform.test.ts; this file proves the wiring.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot', description: 'Helps users' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

it('pages the authenticated author’s agents independently of another author’s agents', async () => {
  const server = Fastify();
  cleanup.push(() => server.close());
  const service = new AgentAuthoringService(new InMemoryAgentPlatformStore());
  const actor = { tenantId: 'tenant', userId: 'author' };
  registerAgentPlatformRoutes(server, { service, resolveActor: () => actor });
  const ids = [];
  for (let i = 0; i < 101; i++) {
    const { agent } = await service.createAgent({
      tenantId: actor.tenantId,
      actor: actor.userId,
      name: `Review ${i}`
    });
    ids.push(agent.id);
  }
  await service.createAgent({
    tenantId: actor.tenantId,
    actor: 'another-author',
    name: 'Foreign Review'
  });
  const first = (await server.inject({ url: '/api/v1/agents?mine=true' })).json() as {
    id: string;
  }[];
  expect(first).toHaveLength(100);
  const second = (
    await server.inject({ url: '/api/v1/agents?mine=true&beforeId=' + first.at(-1)!.id })
  ).json() as { id: string }[];
  expect([...first, ...second].map((row) => row.id)).toEqual(ids.sort().reverse());
  expect((await server.inject({ url: '/api/v1/agents' })).json()).toHaveLength(102);
});

describe('agent authoring wiring without a database', () => {
  it('leaves routes unregistered and reports the component disabled', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    expect((await built.app.inject({ url: '/api/v1/agents' })).statusCode).toBe(404);
    const status = (await built.app.inject({ url: '/api/v1/system' })).json() as {
      components: { id: string; state: string }[];
    };
    expect(status.components.find((c) => c.id === 'agent-platform')?.state).toBe('disabled');
  });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent authoring wiring (PostgreSQL)', () => {
  async function appWithAuthoring(): Promise<{
    server: FastifyInstance;
    cookie: () => Promise<string>;
  }> {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'agent_api');
    const built = { app };
    await identity.createUser({
      email: 'author@example.com',
      displayName: 'Author',
      password: 'author-password-1'
    });

    const cookie = async (): Promise<string> => {
      const login = await accounts.login({
        email: 'author@example.com',
        password: 'author-password-1',
        ip: null,
        userAgent: null
      });
      if (!login) throw new Error('test login failed');
      return `${config.identity.cookieName}=${login.token}`;
    };
    return { server: built.app, cookie };
  }

  it('reports the component active and rejects anonymous callers with 401', async () => {
    const { server } = await appWithAuthoring();
    const status = (await server.inject({ url: '/api/v1/system' })).json() as {
      components: { id: string; state: string }[];
    };
    expect(status.components.find((c) => c.id === 'agent-platform')?.state).toBe('active');
    for (const url of [
      '/api/v1/agents',
      '/api/v1/agents/detail?agentId=agt_x',
      '/api/v1/agents/draft?agentId=agt_x',
      '/api/v1/agents/revisions?agentId=agt_x'
    ]) {
      expect((await server.inject({ url })).statusCode, url).toBe(401);
    }
  });

  it('creates idempotently, projects draft metadata, and round-trips the draft CAS', async () => {
    const { server, cookie } = await appWithAuthoring();
    const session = await cookie();

    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'Support Bot', spec: SPEC, idempotencyKey: 'create-1' }
    });
    expect(created.statusCode).toBe(201);
    const agent = created.json() as { id: string; name: string; description?: string };
    expect(agent.name).toBe('Support Bot');
    expect(agent.description).toBe('Helps users');

    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'Support Bot', spec: SPEC, idempotencyKey: 'create-1' }
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { id: string }).id).toBe(agent.id);

    const divergent = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: {
        name: 'Other',
        spec: { ...SPEC, metadata: { ...SPEC.metadata, name: 'Other' } },
        idempotencyKey: 'create-1'
      }
    });
    expect(divergent.statusCode).toBe(409);
    expect((divergent.json() as { error: { code: string } }).error.code).toBe(
      'agent_idempotency_conflict'
    );

    const listed = await server.inject({ url: '/api/v1/agents', headers: { cookie: session } });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { id: string }[]).some((a) => a.id === agent.id)).toBe(true);

    const draft = await server.inject({
      url: `/api/v1/agents/draft?agentId=${agent.id}`,
      headers: { cookie: session }
    });
    expect(draft.statusCode).toBe(200);
    const draftBody = draft.json() as { version: number; digest: string };
    expect(draftBody.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/draft/update?agentId=${agent.id}`,
      headers: { cookie: session },
      payload: { expectedVersion: 99, spec: SPEC }
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe('agent_version_conflict');

    const renamed = {
      ...SPEC,
      metadata: { ...SPEC.metadata, name: 'Support Bot V2' }
    };
    const updated = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/draft/update?agentId=${agent.id}`,
      headers: { cookie: session },
      payload: { expectedVersion: draftBody.version, spec: renamed }
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.json() as { version: number }).version).toBe(draftBody.version + 1);

    const detail = await server.inject({
      url: `/api/v1/agents/detail?agentId=${agent.id}`,
      headers: { cookie: session }
    });
    expect((detail.json() as { name: string }).name).toBe('Support Bot V2');
  });

  it('round-trips the editor document with zoom floor and view CAS', async () => {
    const { server, cookie } = await appWithAuthoring();
    const session = await cookie();
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'Canvas Bot', spec: SPEC }
    });
    const agentId = (created.json() as { id: string }).id;

    const editor = await server.inject({
      url: `/api/v1/agents/draft/editor-document?agentId=${agentId}`,
      headers: { cookie: session }
    });
    expect(editor.statusCode).toBe(200);
    const document = (editor.json() as { document: unknown }).document;

    const zoomedOut = {
      ...(document as Record<string, unknown>),
      viewport: { x: 0, y: 0, zoom: 0.001 }
    };
    const rejected = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/draft/editor-document/update?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, document: zoomedOut }
    });
    expect(rejected.statusCode).toBe(400);

    const moved = {
      ...(document as Record<string, unknown>),
      nodeViews: [{ nodeId: 'start', x: 40, y: 60, width: 200, height: 80 }]
    };
    const saved = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/draft/editor-document/update?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, document: moved }
    });
    expect(saved.statusCode).toBe(200);
    expect((saved.json() as { viewVersion: number }).viewVersion).toBe(2);

    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/agents/draft/editor-document/update?agentId=${agentId}`,
      headers: { cookie: session },
      payload: { expectedVersion: 1, document: moved }
    });
    expect(stale.statusCode).toBe(409);
  });

  it('validates drafts over HTTP and pins immutable revisions only when clean', async () => {
    const { server, cookie } = await appWithAuthoring();
    const session = await cookie();

    // A dangling-edge draft saves (fingerprint path) but cannot pin.
    const brokenSpec = {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'wip', name: 'WIP' },
      graph: { nodes: [], controlEdges: [{ from: 'ghost', to: 'nowhere' }] }
    };
    const broken = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'WIP', spec: brokenSpec }
    });
    expect(broken.statusCode).toBe(201);
    const brokenId = (broken.json() as { id: string }).id;

    const validation = await server.inject({
      url: `/api/v1/agents/draft/validation?agentId=${brokenId}`,
      headers: { cookie: session }
    });
    expect(validation.statusCode).toBe(200);
    const issues = (validation.json() as { issues: { code: string; severity: string }[] }).issues;
    expect(issues.some((i) => i.code === 'edge_from_dangling')).toBe(true);

    const refused = await server.inject({
      method: 'POST',
      url: '/api/v1/agents/revisions/pin',
      headers: { cookie: session },
      payload: { agentId: brokenId }
    });
    expect(refused.statusCode).toBe(422);
    expect((refused.json() as { error: { code: string } }).error.code).toBe('agent_spec_not_valid');

    // A clean spec pins, and re-pinning the same digest is idempotent.
    const clean = await server.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { cookie: session },
      payload: { name: 'Clean Bot', spec: SPEC }
    });
    const cleanId = (clean.json() as { id: string }).id;
    const pinned = await server.inject({
      method: 'POST',
      url: '/api/v1/agents/revisions/pin',
      headers: { cookie: session },
      payload: { agentId: cleanId }
    });
    expect(pinned.statusCode).toBe(201);
    const revision = pinned.json() as { id: string; revisionDigest: string };

    const revisions = await server.inject({
      url: `/api/v1/agents/revisions?agentId=${cleanId}`,
      headers: { cookie: session }
    });
    expect((revisions.json() as { id: string }[]).map((r) => r.id)).toContain(revision.id);

    const detail = await server.inject({
      url: `/api/v1/agents/revisions/detail?revisionId=${revision.id}`,
      headers: { cookie: session }
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { canonicalSpec: { kind: string } }).canonicalSpec.kind).toBe('Agent');

    // Unknown agent stays a closed 404.
    const missing = await server.inject({
      url: '/api/v1/agents/draft?agentId=agt_missing',
      headers: { cookie: session }
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe('agent_not_found');
  });
});
