import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { loadConfig } from '@keeco/config';
import { Context } from '@keeco/cordis';
import {
  compositionArtifactVerifier,
  executionCompositionScope,
  SqlCompositionPublicationStore,
  prepareOwnedPublishedComposition,
  type CompositionOwnerClaim
} from '@keeco/plugins';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { registerPluginCompositionPublicationRoutes } from '../apps/api/src/plugin-composition-publications.js';
import { trustedWorkerModules } from '../apps/cli/src/trusted-worker-modules.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/** B01 test seam: minimal config for the module table; no runtime reads. */
function configOfWorkerTest() {
  return {
    runtime: { context: {}, tenantId: 't-test', workspaceId: 'w-test', workerId: 'worker-test' },
    artifacts: { directory: null, s3: null }
  } as never;
}

const dummyCapabilityRegistrations = {
  rows: [],
  bindBudget: () => {},
  bindNativeRefs: () => {},
  provided: () => ({})
};

const configPath = resolve('.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'saves exact market releases, requires a ready owner, and reselects a historical publication with CAS',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `market_publication_${randomUUID().replaceAll('-', '')}`;
    const pool = createPool({ ...config.database, schema }, () => undefined);
    await migrateTestSchema(pool, schema);
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new InMemoryBlobStore()
    );
    const store = new SqlCompositionPublicationStore(postgresEngine(pool, { detached: true }));
    const module = (
      await trustedWorkerModules({
        config: configOfWorkerTest(),
        capabilityRegistrations: dummyCapabilityRegistrations
      })
    ).find((row) => row.name === '@keeco/monitor');
    if (!module) throw new Error('Deployed Monitor module is unavailable');
    const uploaded = await artifacts.put({
      tenantId: config.runtime.tenantId,
      name: 'market-monitor',
      mediaType: 'application/octet-stream',
      content: await module.openCode(),
      createdBy: 'test',
      expectedDigest: module.digest
    });
    const pin = {
      name: module.name,
      version: module.version,
      digest: module.digest,
      artifactId: uploaded.record.id
    };
    const app = Fastify();
    let apiAdmissionEnabled = false;
    const readyClaims = new Map<string, CompositionOwnerClaim>();
    registerPluginCompositionPublicationRoutes(app, {
      pool,
      artifacts,
      authorize: async (actor, permission) =>
        actor.userId === 'operator' && permission === 'tenant.manage',
      resolveActor: (request) =>
        request.headers['x-test-user']
          ? {
              tenantId: config.runtime.tenantId,
              userId: String(request.headers['x-test-user'])
            }
          : null,
      admissionOwnerFor: async (candidateScope, publicationId) =>
        apiAdmissionEnabled &&
        candidateScope ===
          executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId)
          ? (readyClaims.get(publicationId) ?? null)
          : null
    });
    const headers = { 'x-test-user': 'operator' };
    const workspaceId = config.runtime.workspaceId;
    const scope = executionCompositionScope(config.runtime.tenantId, workspaceId);
    const verifyArtifact = compositionArtifactVerifier(artifacts);
    const owners: Array<Awaited<ReturnType<typeof prepareOwnedPublishedComposition>>> = [];
    try {
      await app.ready();
      const unauthenticated = await app.inject({
        method: 'GET',
        url: `/api/v1/runtime-compositions/publications/head?workspaceId=${workspaceId}`
      });
      expect(unauthenticated.statusCode).toBe(401);
      const forbidden = await app.inject({
        method: 'GET',
        url: `/api/v1/runtime-compositions/publications/head?workspaceId=${workspaceId}`,
        headers: { 'x-test-user': 'viewer' }
      });
      expect(forbidden.statusCode).toBe(403);
      const wrongTenant = await app.inject({
        method: 'GET',
        url: `/api/v1/runtime-compositions/publications/head?workspaceId=${workspaceId}&tenantId=other`,
        headers
      });
      expect(wrongTenant.statusCode).toBe(403);
      const initial = await app.inject({
        method: 'GET',
        url: `/api/v1/runtime-compositions/publications/head?workspaceId=${workspaceId}`,
        headers
      });
      expect(initial.json()).toEqual({ scope, generation: 0, publicationId: null });

      const save = async (capacity: number) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/runtime-compositions/publications',
          headers,
          payload: {
            entries: [{ id: 'published-monitor', name: module.name, config: { capacity } }],
            deployment: {
              apiEntryIds: ['published-monitor'],
              workerEntryIds: ['published-monitor']
            },
            artifacts: [pin]
          }
        });
      const injected = await app.inject({
        method: 'POST',
        url: '/api/v1/runtime-compositions/publications',
        headers,
        payload: {
          entries: [
            {
              id: 'published-monitor',
              name: module.name,
              config: { nested: [{ __jsExpr: 'process.exit(1)' }] }
            }
          ],
          deployment: { apiEntryIds: ['published-monitor'], workerEntryIds: ['published-monitor'] },
          artifacts: [pin]
        }
      });
      expect(injected.statusCode).toBe(400);
      const first = await save(32);
      expect(first.statusCode).toBe(201);
      const firstId = first.json().publicationId as string;
      expect(firstId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/runtime-compositions/publications',
            headers,
            payload: {
              entries: [{ id: 'published-monitor', name: module.name, config: { capacity: 32 } }],
              artifacts: [pin]
            }
          })
        ).statusCode
      ).toBe(400);
      const invalidBytes = await app.inject({
        method: 'POST',
        url: '/api/v1/runtime-compositions/publications',
        headers,
        payload: {
          entries: [{ id: 'published-monitor', name: module.name, config: { capacity: 32 } }],
          deployment: {
            apiEntryIds: ['published-monitor'],
            workerEntryIds: ['published-monitor']
          },
          artifacts: [{ ...pin, digest: `sha256:${'0'.repeat(64)}` }]
        }
      });
      expect(invalidBytes.statusCode).toBe(409);
      const publish = async (publicationId: string, expectedGeneration: number) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/runtime-compositions/publications/publish',
          headers,
          payload: { workspaceId, publicationId, expectedGeneration }
        });
      const noOwner = await publish(firstId, 0);
      expect(noOwner.statusCode).toBe(409);
      expect(noOwner.json().code).toBe('plugin_management_conflict');
      expect((await store.head(scope)).generation).toBe(0);

      const prepare = async (publicationId: string, role: 'api' | 'worker') => {
        const owner = await prepareOwnedPublishedComposition({
          store,
          context: new Context(),
          scope,
          publicationId,
          ownerId: randomUUID(),
          role,
          leaseTtlMs: 60_000,
          modules: [module],
          verifyArtifact
        });
        owners.push(owner);
        expect(await owner.acknowledgeReady()).toBe(true);
        return owner;
      };
      const firstWorker = await prepare(firstId, 'worker');
      expect(await store.isReady({ ...firstWorker.claim, role: 'api' }, new Date())).toBe(false);
      await expect(
        store.publish(scope, 0, firstId, verifyArtifact, {
          ...firstWorker.claim,
          role: 'api'
        })
      ).rejects.toThrow('no ready API admission owner');
      readyClaims.set(firstId, firstWorker.claim);
      apiAdmissionEnabled = true;
      expect((await publish(firstId, 0)).statusCode).toBe(409);
      apiAdmissionEnabled = false;
      const firstApi = await prepare(firstId, 'api');
      readyClaims.set(firstId, firstApi.claim);
      expect((await publish(firstId, 0)).statusCode).toBe(409);
      await expect(
        store.publish(scope, 0, firstId, verifyArtifact, {
          ...firstApi.claim,
          fence: firstApi.claim.fence + 1
        })
      ).rejects.toThrow('no ready API admission owner');
      expect((await store.head(scope)).generation).toBe(0);
      apiAdmissionEnabled = true;
      const firstPublished = await publish(firstId, 0);
      expect(firstPublished.statusCode).toBe(200);
      expect(firstPublished.json()).toEqual({ scope, generation: 1, publicationId: firstId });

      const second = await save(64);
      expect(second.statusCode).toBe(201);
      const secondId = second.json().publicationId as string;
      expect(secondId).not.toBe(firstId);
      const secondApi = await prepare(secondId, 'api');
      readyClaims.set(secondId, secondApi.claim);
      expect((await publish(secondId, 1)).statusCode).toBe(409);
      await prepare(secondId, 'worker');
      expect((await publish(secondId, 1)).json()).toEqual({
        scope,
        generation: 2,
        publicationId: secondId
      });
      expect((await publish(firstId, 1)).statusCode).toBe(409);
      expect((await publish(firstId, 2)).json()).toEqual({
        scope,
        generation: 3,
        publicationId: firstId
      });
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/runtime-compositions/publications/head?workspaceId=${workspaceId}`,
            headers
          })
        ).json()
      ).toEqual({ scope, generation: 3, publicationId: firstId });
    } finally {
      for (const owner of owners.reverse()) expect(await owner.dispose()).toBe(true);
      await app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
