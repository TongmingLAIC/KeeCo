import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { numberedParameters } from './helpers/pg-sql.js';

// Storage adapter check; full authenticated handoff/coordinator behavior is covered by the SQLite two-end test.
it('persists verified staged personal provenance through the original PostgreSQL activation statements', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('isolated PostgreSQL required');
  const root = await mkdtemp(join(tmpdir(), 'keeco-provenance-pg-'));
  const schemas = ['source', 'target'].map(
    (name) => `files_provenance_${name}_${randomBytes(6).toString('hex')}`
  );
  const pools = schemas.map((schema) =>
    createPool(boundedTestDatabase({ ...config.database!, maxConnections: 2 }, schema), () => {})
  );
  try {
    const domains = [];
    for (const [index, pool] of pools.entries()) {
      await pool.query(`CREATE SCHEMA "${schemas[index]}"`);
      for (const migration of [
        '0014_artifacts.sql',
        '0371_artifact_guarded_import_recovery.sql',
        '0372_artifact_personal_provenance.sql'
      ])
        await pool.query(await readFile('migrations/' + migration, 'utf8'));
      const migration = await readFile('migrations/0320_resource_handoff_owners.sql', 'utf8');
      const staging = migration.match(/CREATE TABLE artifact_handoff_staging \([\s\S]*?\n\);/)?.[0];
      if (!staging) throw new Error('original staging migration missing');
      await pool.query(staging);
      const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
      domains.push({
        meta,
        service: new ArtifactService(meta, new FsBlobStore(join(root, String(index)))),
        actor: { tenantId: newEntityId(), userId: newEntityId() }
      });
    }
    const [source, target] = domains;
    if (!source || !target) throw new Error('two domains required');
    const original = (
      await source.service.put({
        tenantId: source.actor.tenantId,
        createdBy: source.actor.userId,
        name: 'original.txt',
        mediaType: 'text/plain',
        personalSource: 'personal-file-v1',
        recoveryPolicy: 'retire-on-interruption',
        content: (async function* () {
          yield Buffer.from('original shared bytes');
        })()
      })
    ).record;
    const snapshot = await source.service.authorityHandoff!.snapshot(source.actor, original.id);
    const transferId = newEntityId();
    const digest = await target.service.authorityHandoff!.stage(
      target.actor,
      original.id,
      transferId,
      snapshot
    );
    await expect(target.service.get(target.actor.tenantId, original.id)).rejects.toThrow();
    const statements = await target.service.authorityHandoff!.activation(
      target.actor,
      original.id,
      transferId,
      digest
    );
    const connection = await pools[1]!.connect();
    try {
      await connection.query('BEGIN');
      for (const statement of statements) {
        const result = await connection.query(numberedParameters(statement.sql), [
          ...(statement.params ?? [])
        ]);
        if (statement.expectRows !== undefined) expect(result.rowCount).toBe(statement.expectRows);
      }
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
    const after = await target.service.get(target.actor.tenantId, original.id);
    expect(after).toMatchObject({
      id: original.id,
      createdBy: target.actor.userId,
      personalSource: 'personal-file-v1'
    });
    expect(after.recoveryPolicy).toBeUndefined();
    expect(
      JSON.parse(await target.service.authorityHandoff!.snapshot(target.actor, original.id))
        .personalSource
    ).toBe('personal-file-v1');
  } finally {
    for (const [index, pool] of pools.entries()) {
      try {
        await dropTestSchema(pool, schemas[index]!);
        expect(
          (await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schemas[index]]))
            .rowCount
        ).toBe(0);
      } finally {
        await pool.end();
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
