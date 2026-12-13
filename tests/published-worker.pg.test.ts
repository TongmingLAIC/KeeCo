import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Context } from '@keeco/cordis';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { PgRunStore, type ExecutionTarget } from '@keeco/agent-runtime';
import { composeExecutionWorker } from '@keeco/execution-plane';
import {
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  SqlCompositionPublicationStore,
  resolveProfile
} from '@keeco/plugins';
import { composePublishedExecutionWorker } from '../apps/cli/src/published-worker.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'dispatches a Run through the exact prepared published target and fences release',
  async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Test database is not configured');
    const schema = `published_worker_${randomUUID().replaceAll('-', '')}`;
    const database = { ...loaded.database, schema };
    const config = { ...loaded, database };
    const pool = createPool(database, () => undefined);
    await migrateTestSchema(pool, schema);
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new InMemoryBlobStore()
    );
    const code = Buffer.from('published-worker-target-v1');
    const digest = `sha256:${createHash('sha256').update(code).digest('hex')}`;
    const { record } = await artifacts.put({
      tenantId: config.runtime.tenantId,
      name: 'published-worker-target',
      mediaType: 'application/octet-stream',
      content: (async function* () {
        yield code;
      })(),
      createdBy: 'test',
      expectedDigest: digest
    });
    const locked = lockProfile(
      {
        ...resolveProfile(
          [
            {
              id: 'published-worker-target',
              version: '1.0.0',
              peers: cordisHost,
              entries: [{ id: 'versioned-target', name: '@test/versioned-target' }]
            }
          ],
          cordisHost
        ),
        deployment: {
          apiEntryIds: ['versioned-target'],
          workerEntryIds: ['versioned-target']
        }
      },
      [
        {
          name: '@test/versioned-target',
          version: '1.0.0',
          digest,
          tenantId: config.runtime.tenantId,
          artifactId: record.id
        }
      ]
    );
    const publications = new SqlCompositionPublicationStore(
      postgresEngine(pool, { detached: true })
    );
    const verifyArtifact = compositionArtifactVerifier(artifacts);
    const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
    let activeFibers = 0;
    let targetCalls = 0;
    const target: ExecutionTarget = {
      id: 'published-target-v1',
      kind: 'local-trusted',
      trusted: true,
      canExecute: (capabilityId) => capabilityId === 'test.published',
      describeCapability: (capabilityId) =>
        capabilityId === 'test.published'
          ? {
              id: 'test.published',
              version: '1.0.0',
              sideEffect: 'none',
              run: async () => ({ version: '1.0.0' })
            }
          : null,
      execute: async (command) => {
        targetCalls += 1;
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'succeeded',
          output: { version: '1.0.0' }
        };
      }
    };
    let candidate: Awaited<ReturnType<typeof composePublishedExecutionWorker>> | null = null;
    let apiOwner: Awaited<ReturnType<typeof publications.claim>> | null = null;
    try {
      await expect(
        composeExecutionWorker({
          context: new Context(),
          config,
          pool,
          publishedTargets: [target],
          trustedLocal: true
        })
      ).rejects.toThrow('require an exact fenced composition owner');
      await publications.save(locked);
      apiOwner = await publications.claim(
        scope,
        locked.publicationId,
        `api-${randomUUID()}`,
        new Date(),
        60_000,
        'api'
      );
      expect(await publications.ready(apiOwner, new Date())).toBe(true);
      await expect(
        publications.publish(scope, 0, locked.publicationId, verifyArtifact, apiOwner)
      ).rejects.toThrow('no ready execution owner');
      candidate = await composePublishedExecutionWorker({
        workerOptions: {
          mountOffice: cordisOfficeMount(),
          context: new Context(),
          config,
          trustedLocal: true
        },
        pool,
        store: publications,
        publicationId: locked.publicationId,
        ownerId: `worker-${randomUUID()}`,
        ownerLeaseTtlMs: 60_000,
        modules: [
          {
            name: '@test/versioned-target',
            version: '1.0.0',
            digest,
            plugin: {
              apply(ctx: Context) {
                ctx.effect(() => {
                  activeFibers += 1;
                  return () => {
                    activeFibers -= 1;
                  };
                });
              }
            },
            openCode: async function* () {
              yield code;
            },
            targets: [target]
          }
        ],
        verifyArtifact
      });
      expect(activeFibers).toBe(1);
      expect(await publications.isReady(candidate.owner.claim, new Date())).toBe(true);
      expect(
        (await publications.publish(scope, 0, locked.publicationId, verifyArtifact, apiOwner))
          ?.generation
      ).toBe(1);
      const runs = new PgRunStore(pool, {
        scope,
        localPublicationId: locked.publicationId,
        scopeFor: executionCompositionScope,
        owner: {
          ownerId: candidate.owner.claim.ownerId,
          fence: candidate.owner.claim.fence
        }
      });
      const submitted = await runs.submitRun({
        runId: randomUUID(),
        taskId: randomUUID(),
        tenantId: config.runtime.tenantId,
        workspaceId: config.runtime.workspaceId,
        authority: config.runtime.authority,
        idempotencyKey: randomUUID(),
        idempotencyDigest: 'published-target-test',
        prompt: 'published target',
        tools: ['test.published'],
        budget: { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
      const run = submitted.run;
      const advanced = await runs.advanceDriver(
        run.id,
        run.driverVersion,
        { status: 'running', driverState: { queued: 'published-target' } },
        new Date()
      );
      expect(advanced).toMatchObject({ status: 'running' });
      const callId = randomUUID();
      await runs.createCall({
        callId,
        runId: run.id,
        kind: 'tool',
        capabilityId: 'test.published',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: randomUUID(),
        sideEffect: 'none',
        deadlineAt: null,
        now: new Date()
      });
      expect(await candidate.worker.runOnce()).toBeGreaterThan(0);
      const dispatchedCall = (await runs.listCalls(run.id)).find((call) => call.id === callId);
      expect(dispatchedCall).toMatchObject({
        status: 'succeeded',
        result: { version: '1.0.0' }
      });
      expect(targetCalls).toBe(1);
      await candidate.drain();
      expect(await candidate.close()).toBe(false);
      await candidate.worker.service.cancel(run.id);
      await candidate.worker.runOnce();
      expect(await candidate.close()).toBe(true);
      expect(activeFibers).toBe(0);
      candidate = null;
      expect(await publications.beginRelease(apiOwner, new Date())).toBe(true);
      expect(await publications.released(apiOwner, new Date())).toBe(true);
      apiOwner = null;
    } finally {
      if (candidate) {
        await candidate.worker.close();
        await candidate.owner.dispose();
      }
      if (apiOwner && (await publications.beginRelease(apiOwner, new Date())))
        await publications.released(apiOwner, new Date());
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
