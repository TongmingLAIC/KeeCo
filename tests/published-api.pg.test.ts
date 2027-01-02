import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { webCompositionPatches } from '../apps/api/src/web-composition-patches.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { configSchema, loadConfig } from '@keeco/config';
import {
  apiBundle,
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  SqlCompositionPublicationStore,
  platformBundle,
  resolveProfile
} from '@keeco/plugins';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';
import { stageFirstPartyApiPublication } from '../apps/api/src/stage-publication.js';

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error('Published API process timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

it.skipIf(!existsSync(resolve('.local/test-database.yaml')))(
  'proves the mounted API profile, admits a published Run, and releases API while Worker keeps it',
  async () => {
    const loaded = await loadConfig(resolve('.local/test-database.yaml'));
    if (!loaded.database) throw new Error('Integration database is unavailable');
    const schema = `published_api_${randomUUID().replaceAll('-', '')}`;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-published-api-'));
    const config = configSchema.parse({
      ...loaded,
      logging: { level: 'silent' },
      database: boundedTestDatabase(loaded.database, schema),
      // The published composition is an exact contract over the api profile,
      // which promises the workflow graph lane — and that lane
      // composes only over the database-backed model catalog, which requires
      // a secrets box. A production deployment always carries one; the
      // fixture must too or the mounted composition diverges from the pin.
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
      artifacts: { directory: join(directory, 'blobs'), s3: null },
      composition: loaded.composition
    });
    const pool = createPool(config.database!, () => undefined);
    let built: Awaited<ReturnType<typeof buildApp>> | null = null;
    try {
      await migrateTestSchema(pool, schema);
      const artifacts = new ArtifactService(
        new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
        new FsBlobStore(config.artifacts!.directory!)
      );
      const publications = new SqlCompositionPublicationStore(
        postgresEngine(pool, { detached: true })
      );
      const profile = await stageFirstPartyApiPublication({
        config,
        artifacts,
        publications,
        createdBy: 'test'
      });
      expect(
        (
          await stageFirstPartyApiPublication({
            config,
            artifacts,
            publications,
            createdBy: 'test'
          })
        ).publicationId
      ).toBe(profile.publicationId);
      const deployment = profile.deployment!;
      const pins = profile.artifacts;
      const drifted = lockProfile(
        {
          ...resolveProfile([platformBundle, apiBundle], cordisHost, [
            ...webCompositionPatches(config),
            { id: 'keeco-monitor', config: { capacity: 99 } }
          ]),
          deployment
        },
        pins
      );
      await publications.save(drifted);
      await expect(
        buildApp(config, { publishedCompositionId: drifted.publicationId })
      ).rejects.toThrow('与已发布条目不匹配');
      const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND role = 'api'`,
            [scope, drifted.publicationId]
          )
        ).rowCount
      ).toBe(0);
      built = await buildApp(config, { publishedCompositionId: profile.publicationId });
      expect((await built.app.inject({ url: '/health/ready' })).statusCode).toBe(503);
      const apiOwner = await pool.query<{ owner_id: string; fence: number; state: string }>(
        `SELECT owner_id, fence, state FROM plugin_composition_owners
          WHERE scope = $1 AND publication_id = $2 AND role = 'api'`,
        [scope, profile.publicationId]
      );
      expect(apiOwner.rows).toHaveLength(1);
      expect(apiOwner.rows[0]!.state).toBe('active');
      const worker = await publications.claim(
        scope,
        profile.publicationId,
        randomUUID(),
        new Date(),
        60_000,
        'worker'
      );
      expect(await publications.ready(worker, new Date())).toBe(true);
      expect(
        (
          await publications.publish(
            scope,
            0,
            profile.publicationId,
            compositionArtifactVerifier(artifacts),
            {
              scope,
              publicationId: profile.publicationId,
              ownerId: apiOwner.rows[0]!.owner_id,
              role: 'api',
              fence: Number(apiOwner.rows[0]!.fence),
              leaseExpiresAt: new Date(Date.now() + 60_000)
            }
          )
        )?.generation
      ).toBe(1);
      expect((await built.app.inject({ url: '/health/ready' })).statusCode).toBe(200);
      const staticApi = await buildApp(config);
      try {
        expect((await staticApi.app.inject({ url: '/health/ready' })).statusCode).toBe(503);
      } finally {
        await staticApi.app.close();
      }
      const submitted = await built.runStore.submitRun({
        runId: randomUUID(),
        taskId: randomUUID(),
        tenantId: config.runtime.tenantId,
        workspaceId: config.runtime.workspaceId,
        authority: config.runtime.authority,
        idempotencyKey: randomUUID(),
        idempotencyDigest: 'published-api-run',
        prompt: 'published API admission',
        tools: [],
        budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 30_000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
      expect(submitted.outcome).toBe('created');
      expect(submitted.run.composition?.publicationId).toBe(profile.publicationId);
      await built.app.close();
      built = null;
      expect(
        (
          await pool.query<{ state: string }>(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND role = 'api'`,
            [scope, profile.publicationId]
          )
        ).rows[0]?.state
      ).toBe('released');
      expect(
        (
          await pool.query<{ state: string }>(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND role = 'worker'`,
            [scope, profile.publicationId]
          )
        ).rows[0]?.state
      ).toBe('active');
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
      const address = probe.address();
      if (!address || typeof address === 'string') throw new Error('API port unavailable');
      await new Promise<void>((done) => probe.close(() => done()));
      const processConfig = join(directory, 'api.yaml');
      await writeFile(
        processConfig,
        JSON.stringify({ ...config, server: { host: '127.0.0.1', port: address.port } }),
        { mode: 0o600 }
      );
      const child = spawn(
        process.execPath,
        [
          resolve('apps/api/dist/index.js'),
          '--publication',
          profile.publicationId,
          '--config',
          processConfig
        ],
        { cwd: resolve(), stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let output = '';
      let exited = false;
      let exitCode: number | null = null;
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.once('exit', (code) => {
        exited = true;
        exitCode = code;
      });
      try {
        // A loaded CI runner needs minutes to boot the API process, migrate
        // and compose plugins; the test budget is 420s.
        await until(async () => {
          if (exited) throw new Error(`Published API exited before readiness: ${output}`);
          try {
            return (
              (
                await fetch(`http://127.0.0.1:${address.port}/health/ready`, {
                  signal: AbortSignal.timeout(2_000)
                })
              ).status === 200
            );
          } catch {
            return false;
          }
        }, 180_000);
        child.kill('SIGTERM');
        await until(() => exited);
        expect(exitCode, output).toBe(0);
      } finally {
        if (!exited) {
          child.kill('SIGKILL');
          await until(() => exited);
        }
      }
    } finally {
      await built?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  420_000
);
