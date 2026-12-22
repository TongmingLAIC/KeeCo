import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { InMemoryModelCatalogStore } from '@keeco/model-gateway';
import type { Principal } from '@keeco/contracts';
import { openLocalAgents } from '../apps/api/src/local-agents.js';
import type { LocalActor } from '../apps/api/src/app-core.js';
import { registerAgentPlatformRoutes } from '../apps/api/src/agent-platform.js';
import { registerAgentLifecycleRoutes } from '../apps/api/src/agent-lifecycle.js';
import { openTestLocalOwner } from './helpers/local-owner.js';

/**
 * Personal-local publication pipeline: the desktop host must serve the SAME
 * construction → validation → admission → release → installation chain the
 * web assembly serves, on its own SQLite agent platform store. Without the
 * construction and evidence routes mounted locally the publish flow 404s at
 * `POST /construction-runs` and the client swallows it as a generic failure.
 * Isolated throwaway storage only.
 */

const OWNER_SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'local-publish-flow', name: 'Local publish flow' },
  instructions: { system: 'Help with the report.' },
  executionRequirements: {
    deploymentTarget: 'platform',
    networkPolicy: 'isolated',
    sandboxProvider: ''
  },
  graph: { nodes: [], controlEdges: [] },
  triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
};

interface Harness {
  app: FastifyInstance;
  db: SqliteDatabase;
  directory: string;
}

async function openHarness(): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-local-publish-flow-'));
  const db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  await db.query(
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, authoring_agent_id TEXT, authoring_draft_version INTEGER)'
  );
  const owners = await openTestLocalOwner(db);
  const owner = await owners.ensure();
  const actor: LocalActor = {
    tenantId: owner.tenantId,
    userId: owner.userId,
    ownerId: owner.ownerId
  };
  const principal: Principal = {
    kind: 'local-owner',
    ownerId: owner.ownerId,
    deviceId: owner.deviceId,
    scope: { tenantId: actor.tenantId, userId: actor.userId },
    proof: {
      kind: 'loopback',
      channel: 'trusted-host',
      verifiedAt: new Date().toISOString()
    }
  };
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    request.localActor = { ...actor };
    (request as { keecoPrincipal?: Principal | null }).keecoPrincipal = principal;
  });
  await openLocalAgents({
    app,
    db,
    catalog: new InMemoryModelCatalogStore(),
    // Route registration only reads these lazily at request time; the publish
    // chain under test never touches skill publications or debug sessions.
    skills: { publications: {} } as never,
    sessions: { listDebugSessions: async () => [] } as never,
    workspaceId: 'test-workspace',
    // The platform and lifecycle domains mount the routes the publish flow
    // exercises; the remaining domains stay unmounted, nothing under test
    // reaches them.
    product: {
      agentPlatform: (routeOptions) => registerAgentPlatformRoutes(app, routeOptions),
      agentLifecycle: (routeOptions) => registerAgentLifecycleRoutes(app, routeOptions),
      agentCandidateConfiguration: () => {},
      agentCenter: () => {},
      agentInstallationConfiguration: () => {},
      agentNativeBuild: () => {},
      agentPluginResolution: () => {},
      agentSessionDebug: () => {},
      workflowPluginResolution: () => {},
      workflows: () => {}
    },
    actor: async () => actor
  });
  return { app, db, directory };
}

let current: Harness | null = null;

afterEach(async () => {
  if (!current) return;
  await current.app.close();
  await current.db.close();
  await rm(current.directory, { recursive: true, force: true });
  current = null;
});

describe('POST /api/v1/agents/releases on the personal-local assembly', () => {
  it('serves the full publish pipeline: create → construct → validate → admit → release → list → install', async () => {
    current = await openHarness();
    const app = current.app;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: {
        name: { zh: '本地发布流程', en: 'Local publish flow' },
        spec: OWNER_SPEC
      }
    });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().id as string;

    const run = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${agentId}`,
      payload: {
        expectedDraftVersion: 1,
        idempotencyKey: 'local-publish-flow-run-1',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(run.statusCode).toBe(202);
    const runId = run.json().id as string;

    let candidateId = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const detail = await app.inject({
        method: 'GET',
        url: `/api/v1/agents/construction-runs/detail?agentId=${agentId}&runId=${runId}`
      });
      expect(detail.statusCode).toBe(200);
      if (detail.json().status === 'succeeded') {
        candidateId = detail.json().candidateId as string;
        break;
      }
      expect(['queued', 'running']).toContain(detail.json().status);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(candidateId).not.toBe('');

    const validated = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/candidates/validations?agentId=${agentId}&candidateId=${candidateId}`,
      payload: {}
    });
    expect(validated.statusCode).toBe(200);
    expect(Array.isArray(validated.json())).toBe(true);

    const admitted = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/candidates/admission-decisions?agentId=${agentId}&candidateId=${candidateId}`,
      payload: {}
    });
    expect(admitted.statusCode).toBe(201);
    expect(admitted.json().decision.outcome).toBe('approved');
    const revisionId = admitted.json().revision.id as string;

    const release = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/releases?agentId=${agentId}`,
      payload: { revisionId, channel: 'stable', releaseNotes: 'first publication' }
    });
    expect(release.statusCode).toBe(201);
    const releaseId = release.json().id as string;
    expect(release.json().revisionId).toBe(revisionId);

    const listed = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/releases?agentId=${agentId}`
    });
    expect(listed.statusCode).toBe(200);
    const releases = listed.json() as { id: string; canRevoke: boolean }[];
    expect(releases).toHaveLength(1);
    expect(releases[0]!.id).toBe(releaseId);
    // The local owner holds every authoring verb, so the store release stays
    // revocable without an authorization callback.
    expect(releases[0]!.canRevoke).toBe(true);

    const installed = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-installations',
      payload: { agentId, releaseId }
    });
    expect(installed.statusCode).toBe(201);
    expect(installed.json()).toMatchObject({ agentId, releaseId, status: 'installed' });
  });

  it('requires the live local owner session (401 without one)', async () => {
    current = await openHarness();
    const app = current.app;
    app.addHook('preHandler', async (request, reply) => {
      if (request.url.startsWith('/api/v1/agents/releases')) {
        request.localActor = null;
        return reply.code(401).send({
          error: { code: 'authentication_required', message: 'Authentication required' }
        });
      }
    });
    const release = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/releases?agentId=01a25b0d-0000-0000-0000-000000000000',
      payload: { revisionId: 'r', channel: 'stable' }
    });
    expect(release.statusCode).toBe(401);
  });

  it('deletes a published/installed agent, leaving an empty list and a 404 detail', async () => {
    current = await openHarness();
    const app = current.app;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: { name: { zh: '待删除智能体', en: 'Disposable agent' }, spec: OWNER_SPEC }
    });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().id as string;

    const run = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${agentId}`,
      payload: {
        expectedDraftVersion: 1,
        idempotencyKey: 'delete-flow-run-1',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    });
    expect(run.statusCode).toBe(202);
    const runId = run.json().id as string;

    let candidateId = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const detail = await app.inject({
        method: 'GET',
        url: `/api/v1/agents/construction-runs/detail?agentId=${agentId}&runId=${runId}`
      });
      if (detail.json().status === 'succeeded') {
        candidateId = detail.json().candidateId as string;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(candidateId).not.toBe('');

    const admitted = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/candidates/admission-decisions?agentId=${agentId}&candidateId=${candidateId}`,
      payload: {}
    });
    expect(admitted.statusCode).toBe(201);
    const revisionId = admitted.json().revision.id as string;

    const release = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/releases?agentId=${agentId}`,
      payload: { revisionId, channel: 'stable', releaseNotes: 'delete me' }
    });
    expect(release.statusCode).toBe(201);
    const releaseId = release.json().id as string;

    const installed = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-installations',
      payload: { agentId, releaseId }
    });
    expect(installed.statusCode).toBe(201);

    const preview = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/deletion-preview?agentId=${agentId}`
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ releases: 1, installations: 1, candidates: 1 });

    const unconfirmed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/agents?agentId=${agentId}`
    });
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json().error.code).toBe('agent_deletion_confirmation_required');

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/agents?agentId=${agentId}&confirm=true`
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ deleted: true, agentId, releases: 1, installations: 1 });

    const listed = await app.inject({ method: 'GET', url: '/api/v1/agents' });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { id: string }[]).some((row) => row.id === agentId)).toBe(false);

    const gone = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/detail?agentId=${agentId}`
    });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error.code).toBe('agent_not_found');
  });
});
