import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  firstPartyClosure,
  lockProfile,
  SqlCompositionPublicationStore,
  resolveProfile,
  workerCapabilityBundle
} from '@keeco/plugins';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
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

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 20_000) {
  const started = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - started > timeoutMs) throw new Error('Published CLI Worker timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it.skipIf(!existsSync(configPath))(
  'starts only Worker modules from a split publication and releases its owner on SIGTERM',
  async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Test database is not configured');
    const schema = `published_cli_${randomUUID().replaceAll('-', '')}`;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-published-cli-'));
    const config = {
      ...loaded,
      database: { ...loaded.database, schema },
      artifacts: { directory: join(directory, 'blobs'), s3: null },
      runtime: { ...loaded.runtime, workerId: `published-cli-${randomUUID()}`, leaseTtlMs: 1_000 }
    };
    const pool = createPool(config.database, () => undefined);
    await migrateTestSchema(pool, schema);
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new FsBlobStore(config.artifacts.directory)
    );
    const publications = new SqlCompositionPublicationStore(
      postgresEngine(pool, { detached: true })
    );
    const module = (
      await trustedWorkerModules({
        config: configOfWorkerTest(),
        capabilityRegistrations: dummyCapabilityRegistrations
      })
    ).find((entry) => entry.name === '@keeco/monitor');
    if (!module) throw new Error('First-party Monitor registration is missing');
    // The publication pins the FULL first-party closure of every name the
    // Worker mounts — the same discipline the API stager publishes under
    // (stageFirstPartyApiPublication → trustedApiClosureFor →
    // firstPartyClosure). The recovery stager refuses a publication whose
    // first-party edges are incompletely pinned, so a Monitor-only pin set
    // can never reach readiness: the Worker always composes the five
    // owner-mountable capability rows plus Monitor, each pinned with its
    // transitive @keeco/* dependencies.
    const workerMountedNames = [
      module.name,
      '@keeco/execution-plane/budget',
      '@keeco/document',
      '@keeco/agent-context',
      '@keeco/websearch',
      '@keeco/execution-plane/native-tools'
    ];
    const workerEntries = [
      { id: 'published-monitor', name: module.name },
      ...workerCapabilityBundle.entries.filter((entry) =>
        workerMountedNames.slice(1).includes(entry.name)
      )
    ];
    expect(workerEntries.map((entry) => entry.name).sort()).toEqual([...workerMountedNames].sort());
    const closurePins: {
      name: string;
      version: string;
      digest: string;
      tenantId: string;
      artifactId: string;
    }[] = [];
    for (const code of await firstPartyClosure(resolve(), workerMountedNames)) {
      const { record } = await artifacts.put({
        tenantId: config.runtime.tenantId,
        name: `published-cli-${code.name.replace('@keeco/', '').replaceAll('/', '-')}`,
        mediaType: 'application/octet-stream',
        content: (async function* () {
          yield code.bytes;
        })(),
        createdBy: 'test',
        expectedDigest: code.digest
      });
      closurePins.push({
        name: code.name,
        version: code.version,
        digest: code.digest,
        tenantId: config.runtime.tenantId,
        artifactId: record.id
      });
    }
    const apiOnlyCode = Buffer.from('api-only compiled package');
    const apiOnlyDigest = `sha256:${createHash('sha256').update(apiOnlyCode).digest('hex')}`;
    const apiOnlyArtifact = await artifacts.put({
      tenantId: config.runtime.tenantId,
      name: 'published-cli-api-only',
      mediaType: 'application/octet-stream',
      content: (async function* () {
        yield apiOnlyCode;
      })(),
      createdBy: 'test',
      expectedDigest: apiOnlyDigest
    });
    const profile = lockProfile(
      {
        ...resolveProfile(
          [
            {
              id: 'published-cli-monitor',
              version: '1.0.0',
              peers: cordisHost,
              entries: [...workerEntries, { id: 'api-only', name: '@test/api-only' }]
            }
          ],
          cordisHost
        ),
        deployment: {
          apiEntryIds: ['api-only'],
          workerEntryIds: workerEntries.map((entry) => entry.id)
        }
      },
      [
        ...closurePins,
        {
          name: '@test/api-only',
          version: '1.0.0',
          digest: apiOnlyDigest,
          tenantId: config.runtime.tenantId,
          artifactId: apiOnlyArtifact.record.id
        }
      ]
    );
    await publications.save(profile);
    const childConfig = join(directory, 'worker.yaml');
    await writeFile(childConfig, JSON.stringify(config), { mode: 0o600 });
    expect((await loadConfig(childConfig)).database?.schema).toBe(schema);
    const wrong = Buffer.from('not the deployed Monitor module');
    const wrongArtifact = await artifacts.put({
      tenantId: config.runtime.tenantId,
      name: 'wrong-published-cli-monitor',
      mediaType: 'application/octet-stream',
      content: (async function* () {
        yield wrong;
      })(),
      createdBy: 'test'
    });
    const mismatched = lockProfile(
      profile,
      profile.artifacts.map((pin) =>
        pin.name === module.name
          ? {
              ...pin,
              digest: wrongArtifact.record.digest!,
              artifactId: wrongArtifact.record.id
            }
          : pin
      )
    );
    await publications.save(mismatched);
    const rejected = spawn(
      process.execPath,
      [
        resolve('apps/cli/dist/index.js'),
        'worker',
        '--publication',
        mismatched.publicationId,
        '--trusted-local',
        '--config',
        childConfig
      ],
      { cwd: resolve(), stdio: 'ignore' }
    );
    let rejectedExit = false;
    rejected.once('exit', () => {
      rejectedExit = true;
    });
    await waitFor(() => rejectedExit);
    expect(rejected.exitCode).toBe(1);
    expect(
      (
        await pool.query('SELECT 1 FROM plugin_composition_owners WHERE publication_id = $1', [
          mismatched.publicationId
        ])
      ).rowCount
    ).toBe(0);
    const child = spawn(
      process.execPath,
      [
        resolve('apps/cli/dist/index.js'),
        'worker',
        '--publication',
        profile.publicationId,
        '--trusted-local',
        '--config',
        childConfig
      ],
      { cwd: resolve(), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let output = '';
    let exited = false;
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once('exit', () => {
      exited = true;
    });
    let apiOwner: Awaited<ReturnType<typeof publications.claim>> | null = null;
    try {
      await waitFor(
        () =>
          exited ||
          output.includes(`published Worker ready (publication=${profile.publicationId})`),
        60_000
      );
      if (exited) throw new Error(`Published CLI Worker exited before readiness: ${output}`);
      const scope = executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
      const owner = await pool.query<{ owner_id: string; fence: number }>(
        `SELECT owner_id, fence FROM plugin_composition_owners
          WHERE scope = $1 AND publication_id = $2 AND state = 'active'`,
        [scope, profile.publicationId]
      );
      expect(owner.rowCount).toBe(1);
      apiOwner = await publications.claim(
        scope,
        profile.publicationId,
        `api-${randomUUID()}`,
        new Date(),
        60_000,
        'api'
      );
      expect(await publications.ready(apiOwner, new Date())).toBe(true);
      expect(
        (
          await publications.publish(
            scope,
            0,
            profile.publicationId,
            compositionArtifactVerifier(artifacts),
            apiOwner
          )
        )?.generation
      ).toBe(1);
      const runs = new PgRunStore(pool, {
        scope,
        localPublicationId: profile.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: owner.rows[0]!.owner_id, fence: Number(owner.rows[0]!.fence) }
      });
      const submitted = await runs.submitRun({
        runId: randomUUID(),
        taskId: randomUUID(),
        tenantId: config.runtime.tenantId,
        workspaceId: config.runtime.workspaceId,
        authority: config.runtime.authority,
        idempotencyKey: randomUUID(),
        idempotencyDigest: 'published-cli-dispatch',
        prompt: 'published CLI dispatch',
        tools: ['test.echo'],
        budget: { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 30_000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
      const run = submitted.run;
      const advanced = await runs.advanceDriver(
        run.id,
        run.driverVersion,
        { status: 'running', driverState: { queued: 'published-cli' } },
        new Date()
      );
      expect(advanced?.status).toBe('running');
      const callId = randomUUID();
      expect(
        (
          await runs.createCall({
            callId,
            runId: run.id,
            kind: 'tool',
            capabilityId: 'test.echo',
            capabilityVersion: '1.0.0',
            input: { text: 'pinned' },
            idempotencyKey: randomUUID(),
            sideEffect: 'none',
            deadlineAt: null,
            now: new Date()
          })
        ).outcome
      ).toBe('created');
      // The split publication has no test.echo executor. Observe another
      // worker heartbeat before checking that the unbound call stayed queued.
      const workerLease = async () =>
        (
          await pool.query<{ lease: Date }>(
            'SELECT lease_expires_at AS lease FROM plugin_composition_owners WHERE scope=$1 AND owner_id=$2 AND fence=$3',
            [scope, owner.rows[0]!.owner_id, owner.rows[0]!.fence]
          )
        ).rows[0]!.lease.getTime();
      const lease = await workerLease();
      await waitFor(async () => (await workerLease()) > lease);
      expect((await runs.listCalls(run.id)).find((call) => call.id === callId)).toMatchObject({
        status: 'intended',
        result: null
      });
      child.kill('SIGTERM');
      await waitFor(async () =>
        (
          await pool.query<{ state: string }>(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2`,
            [scope, profile.publicationId]
          )
        ).rows.some((row) => row.state === 'draining')
      );
      expect(exited).toBe(false);
      const current = await runs.getRun(run.id);
      if (!current) throw new Error('Published Run disappeared');
      expect(
        (
          await runs.advanceDriver(
            run.id,
            current.driverVersion,
            { status: 'succeeded' },
            new Date()
          )
        )?.status
      ).toBe('succeeded');
      await waitFor(() => exited);
      expect(child.exitCode).toBe(0);
      expect(await publications.beginRelease(apiOwner, new Date())).toBe(true);
      expect(await publications.released(apiOwner, new Date())).toBe(true);
      apiOwner = null;
      expect(
        (
          await pool.query(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND role = 'worker'`,
            [scope, profile.publicationId]
          )
        ).rows
      ).toEqual([{ state: 'released' }]);
    } finally {
      if (!exited) {
        child.kill('SIGTERM');
        await waitFor(() => exited, 10_000).catch(() => {
          child.kill('SIGKILL');
        });
      }
      if (apiOwner && (await publications.beginRelease(apiOwner, new Date())))
        await publications.released(apiOwner, new Date());
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000
);
