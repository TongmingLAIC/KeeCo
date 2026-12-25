import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { exerciseRetiredRetryGc, retiredGcSchedules } from './helpers/artifact-retired-retry-gc.js';

it.each(['artifact', 'deployment'] as const)(
  '%s coordination serializes one authority without blocking an independent key',
  async (namespace) => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('isolated PostgreSQL required');
    const schema = `artifact_lock_${randomBytes(6).toString('hex')}`;
    const database = boundedTestDatabase({ ...config.database, maxConnections: 1 }, schema);
    const owner = createPool(database, () => {});
    const peer = createPool(database, () => {});
    const other = createPool(boundedTestDatabase(database, `${schema}_other`), () => {});
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
    try {
      await owner.query(`CREATE SCHEMA "${schema}"`);
      await other.query(`CREATE SCHEMA "${schema}_other"`);
      const pid = (await peer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      first = new SqlArtifactMetaStore(
        postgresEngine(owner),
        postgresIsolatedEngine(owner)
      ).coordinate(
        'shared-key',
        async () => {
          entered();
          await held;
        },
        namespace
      );
      await ready;
      let peerEntered = false;
      second = new SqlArtifactMetaStore(
        postgresEngine(peer),
        postgresIsolatedEngine(peer)
      ).coordinate(
        'shared-key',
        async () => {
          peerEntered = true;
        },
        namespace
      );
      void second.catch(() => {});
      // The isolated engine polls the key instead of waiting inside one
      // statement: its session is idle between tries, whose text names the key.
      await vi.waitFor(async () => {
        const wait = await other.query(
          "SELECT query FROM pg_stat_activity WHERE pid=$1 AND query LIKE 'SELECT pg_try_advisory_lock(%'",
          [pid]
        );
        expect(wait.rowCount).toBe(1);
      });
      await expect(
        new SqlArtifactMetaStore(postgresEngine(other), postgresIsolatedEngine(other)).coordinate(
          'shared-key',
          async () => 'independent',
          namespace
        )
      ).resolves.toBe('independent');
      expect(peerEntered).toBe(false);
      release();
      await Promise.all([first, second]);
      expect(peerEntered).toBe(true);
    } finally {
      release();
      await Promise.allSettled([first, second]);
      await dropTestSchema(owner, schema);
      await other.query(`DROP SCHEMA IF EXISTS "${schema}_other" CASCADE`);
      await Promise.all([owner.end(), peer.end(), other.end()]);
    }
  }
);

it('persists guarded recovery policy through real PostgreSQL reopen and retains live shared bytes', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('isolated PostgreSQL required');
  const schema = `files_import_${randomBytes(6).toString('hex')}`,
    database = boundedTestDatabase({ ...config.database, maxConnections: 2 }, schema);
  const pool = createPool(database, () => {}),
    peer = createPool(database, () => {}),
    directory = await mkdtemp(join(tmpdir(), 'keeco-files-pg-'));
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(await readFile('migrations/0014_artifacts.sql', 'utf8'));
    await pool.query(
      await readFile('migrations/0371_artifact_guarded_import_recovery.sql', 'utf8')
    );
    const historicalId = newEntityId(),
      historicalTenant = newEntityId(),
      historicalOwner = newEntityId();
    await pool.query(
      `INSERT INTO artifacts(id,tenant_id,created_by,name,media_type,status,recovery_policy)
      VALUES($1,$2,$3,'historical.txt','text/plain','verifying','retire-on-interruption')`,
      [historicalId, historicalTenant, historicalOwner]
    );
    await pool.query(await readFile('migrations/0372_artifact_personal_provenance.sql', 'utf8'));
    const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      blobs = new FsBlobStore(directory),
      service = new ArtifactService(meta, blobs);
    const tenantId = newEntityId(),
      createdBy = newEntityId();
    const first = await service.put({
      tenantId,
      createdBy,
      name: 'kept.txt',
      mediaType: 'text/plain',
      content: (async function* () {
        yield Buffer.from('shared bytes');
      })()
    });
    const guarded = {
      ...first.record,
      id: newEntityId(),
      status: 'verifying' as const,
      recoveryPolicy: 'retire-on-interruption' as const
    };
    await meta.insert(guarded, 'guarded');
    const reopened = new SqlArtifactMetaStore(postgresEngine(peer), postgresIsolatedEngine(peer));
    expect((await reopened.get(tenantId, guarded.id))?.recoveryPolicy).toBe(
      'retire-on-interruption'
    );
    expect((await reopened.get(tenantId, first.record.id))?.recoveryPolicy).toBeUndefined();
    expect((await reopened.get(historicalTenant, historicalId))?.personalSource).toBe(
      'personal-file-v1'
    );
    expect((await reopened.get(tenantId, guarded.id))?.personalSource).toBeUndefined();
    const recovery = new ArtifactService(
      reopened,
      blobs,
      () => new Date(Date.now() + 60 * 60 * 1000)
    );
    expect((await recovery.reconcile()).promoted).toBe(0);
    expect(await reopened.get(tenantId, guarded.id)).toMatchObject({
      status: 'failed',
      failureReason: 'guarded_import_interrupted',
      recoveryPolicy: 'retire-on-interruption'
    });
    if (!guarded.digest) throw new Error('Missing original stored digest');
    const retried = await recovery.retryRetiredPublication({
      tenantId,
      createdBy,
      name: guarded.name,
      mediaType: guarded.mediaType,
      expectedDigest: guarded.digest,
      idempotencyKey: 'guarded',
      recoveryPolicy: 'retire-on-interruption',
      content: (async function* () {
        yield Buffer.from('shared bytes');
      })()
    });
    expect(retried.record).toMatchObject({
      id: guarded.id,
      status: 'available',
      digest: guarded.digest,
      recoveryPolicy: 'retire-on-interruption'
    });
    await recovery.collectGarbage();
    const opened = await recovery.open(tenantId, first.record.id);
    let content = '';
    for await (const chunk of opened.stream) content += Buffer.from(chunk).toString();
    expect(content).toBe('shared bytes');
    // Separate pools exercise advisory coordination across actual acquired clients.
    for (const schedule of retiredGcSchedules) {
      await exerciseRetiredRetryGc(
        meta,
        reopened,
        blobs,
        { tenantId, userId: createdBy },
        schedule
      );
    }
  } finally {
    await peer.end();
    try {
      await dropTestSchema(pool, schema);
      expect(
        (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount
      ).toBe(0);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 30000);
