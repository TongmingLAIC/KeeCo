import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { peerSessionComposerSchema, PEER_SESSION_DIRECTORY_MAX_BYTES } from '@keeco/contracts';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import type { ModelView } from '@keeco/model-gateway';
import type { PeerSessions } from '@keeco/connections';
import { localPeerSessions } from '../apps/api/src/local-peer-sessions.js';
import { peerSessionComposer } from '../apps/api/src/peer-session-composer.js';
import { createPeerSession } from '../apps/api/src/peer-session-creation.js';
import { registerSessionRoutes, type SessionRouteOptions } from '../apps/api/src/sessions.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { allowedSessionApplication } from './helpers/session-application.js';

it('only exposes the composer on an authorized first owner overview and fences an owner change', async () => {
  const owner = { ownerId: newEntityId(), userId: newEntityId(), tenantId: newEntityId() };
  let current = owner;
  let paired = true;
  let port!: PeerSessions;
  const listModelsForUser = vi.fn(async () => []);
  const close = await localPeerSessions({
    peer: {
      trust: {
        configured: async () => ({ device: owner }),
        proof: async () => ({ acknowledged: true, useOwnerSessions: paired })
      },
      attachSessions(sessions: PeerSessions) {
        port = sessions;
        return () => {};
      }
    },
    actor: async () => current,
    db: { migrate: async () => {}, query: async () => ({ rows: [] }) },
    routes: {
      application: allowedSessionApplication,
      store: { listSessions: async () => ({ sessions: [], nextCursor: null }) },
      projects: { list: async () => ({ available: true, projects: [] }) }
    },
    projectApplication: allowedSessionApplication,
    catalog: { service: { listModelsForUser, defaultPreferenceView: async () => null } }
  } as unknown as Parameters<typeof localPeerSessions>[0]);
  const device = newEntityId();
  const pairingId = newEntityId();
  const read = (path: string, cursor?: string) =>
    port.remote(
      device,
      {} as Parameters<PeerSessions['remote']>[1],
      '/v1/sessions/owner/' + path,
      {
        version: 1,
        pairingId,
        includeComposer: true,
        includeCreate: true,
        includeMetadata: true,
        cursor
      },
      null
    );
  try {
    expect(await read('overview')).toMatchObject({
      canCreateSession: true,
      composer: { projectCreation: true, models: [] }
    });
    expect(await read('directory')).not.toHaveProperty('composer');
    expect(await read('overview', 'next')).not.toHaveProperty('composer');
    paired = false;
    expect(await read('overview')).toBeNull();
    expect(listModelsForUser).toHaveBeenCalledTimes(1);
    paired = true;
    listModelsForUser.mockImplementationOnce(async () => {
      current = { ...owner, userId: newEntityId() };
      return [];
    });
    await expect(read('overview')).rejects.toMatchObject({ code: 'peer_not_authorized' });
  } finally {
    await close();
  }
});

it('projects only executable model fields, keeping the default and separate same-name providers', async () => {
  const principal = { tenantId: newEntityId(), userId: newEntityId() };
  const row = () =>
    ({
      id: newEntityId(),
      providerId: newEntityId(),
      modelId: 'model-a',
      name: '示例模型',
      providerName: '示例',
      modelTypes: ['text'],
      modelFeatures: ['tools'],
      contextLength: 8192,
      status: 'enabled',
      tenantId: principal.tenantId,
      protocolCapabilities: { baseUrl: 'https://example.invalid' }
    }) as unknown as ModelView;
  const entries = Array.from({ length: 66 }, row);
  const connected = { ...row(), modelId: 'connected/' + newEntityId() };
  const listModelsForUser = vi.fn(async () => [entries[0]!, ...entries]);
  const catalog = {
    service: { listModelsForUser, defaultPreferenceView: vi.fn() },
    connected: {
      list: vi.fn(async () => [connected]),
      defaultView: vi.fn(async () => ({ available: true, effectiveModelId: connected.modelId }))
    }
  };
  const features = { projectCreation: true, attachments: true };
  const read = (directory = {}) =>
    peerSessionComposer(directory, allowedSessionApplication, principal, catalog, features);
  const { composer } = await read();
  expect(listModelsForUser).toHaveBeenCalledWith(
    { ...principal, admin: false },
    'execution',
    'language'
  );
  expect(catalog.connected.list).toHaveBeenCalledWith(principal);
  expect(peerSessionComposerSchema.parse(composer).models).toHaveLength(64);
  expect(composer?.defaultModelId).toBe(connected.modelId);
  expect(composer?.models[0]).not.toHaveProperty('modelCatalogId');
  expect(composer?.models.slice(1, 3).map((entry) => entry.modelCatalogId)).toEqual(
    entries.slice(0, 2).map((entry) => entry.id)
  );
  expect(JSON.stringify(composer)).not.toContain('example.invalid');
  expect(JSON.stringify(composer)).not.toContain(principal.tenantId);
  const largePage = { sessions: ['x'.repeat(PEER_SESSION_DIRECTORY_MAX_BYTES - 1024)] };
  const partial = await read(largePage);
  expect(partial.composer?.defaultModelId).toBe(connected.modelId);
  expect(Buffer.byteLength(JSON.stringify({ ...largePage, ...partial }))).toBeLessThanOrEqual(
    PEER_SESSION_DIRECTORY_MAX_BYTES
  );
  const denied = await peerSessionComposer(
    {},
    {
      withPermissions: async () => {
        throw new Error('denied');
      }
    },
    principal,
    catalog,
    features
  );
  expect(denied.composer?.models).toEqual([]);
  expect(listModelsForUser).toHaveBeenCalledTimes(2);
});

it('creates in the authorized project and rechecks project access and the original target on retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-project-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.db'));
  const app = Fastify();
  try {
    const { tenantId, userId } = await ensureTestLocalOwner(db);
    const actor = { tenantId, userId };
    const store = await openSqliteSessionStore(db);
    await SqliteRunStore.open(db);
    const projects = await openSqliteProjects(db);
    const project = (name: string) =>
      projects.create(actor, { name, description: '', commandKey: newEntityId() });
    const first = await project('first');
    const second = await project('second');
    const routes = {
      store,
      projects,
      workspaceId: 'personal',
      application: allowedSessionApplication,
      resolveActor: () => actor
    } as unknown as SessionRouteOptions;
    registerSessionRoutes(app, routes);
    const input = {
      pairingId: newEntityId(),
      sourceDeviceId: newEntityId(),
      commandKey: newEntityId()
    };
    const create = (projectId: string, permitted = true) =>
      createPeerSession(
        app,
        routes,
        actor,
        { ...input, projectId },
        permitted ? (task) => task() : undefined
      );
    const result = await create(first.id);
    expect(await projects.sessionProjects(actor, [result.sessionId])).toEqual({
      [result.sessionId]: first.id
    });
    await expect(create(first.id)).resolves.toEqual(result);
    await expect(create(first.id, false)).rejects.toMatchObject({
      code: 'peer_operation_unavailable'
    });
    await expect(create(second.id)).rejects.toMatchObject({ code: 'session_creation_conflict' });
    await projects.assign(actor, result.sessionId, null, 0);
    await expect(create(first.id)).rejects.toMatchObject({ code: 'peer_resource_denied' });
    await expect(create(newEntityId())).rejects.toMatchObject({ code: 'peer_resource_denied' });
    expect((await db.query('SELECT id FROM sessions')).rows).toEqual([{ id: result.sessionId }]);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
