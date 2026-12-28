import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, databaseStatus } from '@keeco/storage';
import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath as filename
} from './helpers/bounded-test-database.js';

it('sets the migration statement timeout inside the transaction before waiting for the schema lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-migration-timeout-'));
  try {
    await writeFile(join(directory, '0001_probe.sql'), 'SELECT 1;');
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { connect: async () => ({ query, release() {} }) } as unknown as Pool;
    await migrate(pool, directory);
    expect(query.mock.calls.slice(0, 3).map(([sql]) => sql)).toEqual([
      'BEGIN',
      "SET LOCAL statement_timeout = '5min'",
      expect.stringContaining('pg_advisory_xact_lock')
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(!existsSync(filename))(
  'real PostgreSQL: a blocked migration does not block another installation schema',
  async () => {
    const config = await loadConfig(filename);
    if (!config.database) throw new Error('Integration database is not configured');
    const suffix = randomBytes(5).toString('hex');
    const schemas = [`migration_blocked_${suffix}`, `migration_other_${suffix}`];
    const pools = schemas.map((schema) => createPool({ ...config.database!, schema }, () => {}));
    const directory = await mkdtemp(join(tmpdir(), 'keeco-migration-isolation-'));
    const control = await pools[1]!.connect();
    const gate = randomBytes(4).readUInt32BE() & 0x7fffffff;
    let pending: Promise<string[]> | undefined;
    let settled = false;
    try {
      await writeFile(
        join(directory, '0001_probe.sql'),
        `SELECT CASE WHEN current_schema() = '${schemas[0]}' THEN pg_advisory_xact_lock(7312, ${gate}) END;
         CREATE TABLE migration_probe (id integer PRIMARY KEY);`
      );
      await control.query('SELECT pg_advisory_lock(7312, $1)', [gate]);
      pending = migrate(pools[0]!, directory, schemas[0]!);
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await expect
        .poll(
          async () =>
            (
              await control.query(
                "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=7312 AND objid=$1 AND NOT granted",
                [gate]
              )
            ).rowCount
        )
        .toBe(1);
      expect(await migrate(pools[1]!, directory, schemas[1]!)).toEqual(['0001_probe.sql']);
      expect(settled).toBe(false);
      await control.query('SELECT pg_advisory_unlock(7312, $1)', [gate]);
      expect(await pending).toEqual(['0001_probe.sql']);
    } finally {
      await control.query('SELECT pg_advisory_unlock(7312, $1)', [gate]);
      control.release();
      await pending?.catch(() => {});
      for (const [index, pool] of pools.entries()) {
        try {
          await pool.query(`DROP SCHEMA IF EXISTS "${schemas[index]}" CASCADE`);
        } finally {
          await pool.end();
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.skipIf(!existsSync(filename))(
  'real PostgreSQL: readiness requires the complete release manifest and Session authority',
  async () => {
    const config = await loadConfig(filename);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `status_${randomBytes(5).toString('hex')}`;
    const admin = createPool(config.database, () => {});
    const scoped = createPool({ ...config.database, schema }, () => {});
    let created = false;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      expect(await databaseStatus(scoped, schema)).toBe('migration-required');
      await migrate(scoped, resolve('migrations'), schema, { throughVersion: '0202' });
      expect(await databaseStatus(scoped, schema)).toBe('migration-required');
      await migrateTestSchema(scoped, schema);
      expect(await databaseStatus(scoped, schema)).toBe('ready');
      await scoped.query('ALTER TABLE session_memory RENAME COLUMN revision TO hidden_revision');
      expect(await databaseStatus(scoped, schema)).toBe('migration-required');
      await scoped.query('ALTER TABLE session_memory RENAME COLUMN hidden_revision TO revision');
      expect(await databaseStatus(scoped, schema)).toBe('ready');
      await scoped.query('ALTER TABLE sessions RENAME TO missing_sessions');
      expect(await databaseStatus(scoped, schema)).toBe('migration-required');
    } finally {
      await scoped.end();
      try {
        if (created) await dropTestSchema(admin, schema);
      } finally {
        await admin.end();
      }
    }
  }
);

it.skipIf(!existsSync(filename))(
  'real PostgreSQL: concurrent migrations, checksum integrity and transactional rollback',
  async () => {
    const config = await loadConfig(filename);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `migration_race_${randomBytes(5).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-migrations-'));
    try {
      const files = (await readdir('migrations')).filter((file) => file.endsWith('.sql')).sort();
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) await copyFile(join('migrations', file), join(directory, file));
      const results = await Promise.all([
        migrate(pool, directory, schema),
        migrate(pool, directory, schema)
      ]);
      expect(results.flat().filter((name) => name === files[0]).length).toBe(1);
      expect(await databaseStatus(pool, schema)).toBe('ready');
      expect(await migrate(pool, directory, schema)).toEqual([]);
      const alias = '1128_approval_argument_json.sql';
      await pool.query(
        "INSERT INTO keeco_schema_migrations(name,checksum) SELECT $1,checksum FROM keeco_schema_migrations WHERE name='1146_approval_argument_json.sql'",
        [alias]
      );
      expect(await databaseStatus(pool, schema)).toBe('ready');
      expect(await migrate(pool, directory, schema)).toEqual([]);
      await pool.query("UPDATE keeco_schema_migrations SET checksum=repeat('0',64) WHERE name=$1", [
        alias
      ]);
      expect(await databaseStatus(pool, schema)).toBe('migration-required');
      await expect(migrate(pool, directory, schema)).rejects.toThrow('已应用的迁移不一致或缺失');
      await pool.query('DELETE FROM keeco_schema_migrations WHERE name=$1', [alias]);
      const companion = '0383_personal_todo_details.sql';
      await pool.query(
        'ALTER TABLE personal_todos DROP COLUMN details, DROP COLUMN initial_payload, DROP COLUMN activity, DROP COLUMN comment_receipts, DROP COLUMN series, DROP COLUMN deleted'
      );
      await pool.query('DELETE FROM keeco_schema_migrations WHERE name=$1', [companion]);
      expect(await migrate(pool, directory, schema)).toEqual([companion]);
      expect(await databaseStatus(pool, schema)).toBe('ready');
      const unexpected = join(directory, '0383_unrecognized.sql');
      await writeFile(unexpected, 'SELECT 1;');
      await expect(migrate(pool, directory, schema)).rejects.toThrow('迁移版本重复');
      await rm(unexpected);
      const nextVersion = Number(files.at(-1)!.slice(0, 4)) + 1;
      const failureName = `${String(nextVersion).padStart(4, '0')}_failure.sql`;
      await writeFile(
        join(directory, failureName),
        'CREATE TABLE keeco_should_rollback (id integer); SELECT missing_failure_column;'
      );
      await expect(migrate(pool, directory, schema)).rejects.toThrow('missing_failure_column');
      expect(
        (
          await pool.query('SELECT to_regclass($1) AS table_name', [
            `${schema}.keeco_should_rollback`
          ])
        ).rows[0].table_name
      ).toBeNull();
      await rm(join(directory, failureName));
      await writeFile(join(directory, files[0]!), 'SELECT 1;');
      await expect(migrate(pool, directory, schema)).rejects.toThrow('不一致');
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true });
      }
    }
  }
);

it.skipIf(!existsSync(filename))(
  'real PostgreSQL: migrating a primary schema preserves tables on the archive search path',
  async () => {
    const config = await loadConfig(filename);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `migration_primary_${randomBytes(5).toString('hex')}`;
    const archive = `${schema}_archive`;
    const connection = new URL(config.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema},${archive}`);
    const pool = createPool(
      { ...config.database, connectionString: connection.toString(), schema, maxConnections: 1 },
      () => {}
    );
    try {
      await pool.query(`CREATE SCHEMA "${archive}"`);
      await pool.query(`CREATE TABLE "${archive}".memory_document_views (id integer PRIMARY KEY)`);
      await pool.query(`INSERT INTO "${archive}".memory_document_views VALUES (42)`);

      // The shipped 0216 cleanup drops this legacy table only if the target has it.
      const throughVersion = '0216';
      expect(await migrate(pool, resolve('migrations'), schema, { throughVersion })).toContain(
        '0216_core_memory.sql'
      );
      expect(
        (
          await pool.query('SELECT to_regclass($1) IS NOT NULL AS present', [
            `${archive}.memory_document_views`
          ])
        ).rows[0].present
      ).toBe(true);
      expect((await pool.query('SELECT id FROM memory_document_views')).rows).toEqual([{ id: 42 }]);
      expect(await migrate(pool, resolve('migrations'), schema, { throughVersion })).toEqual([]);
      await expect(
        migrate(pool, resolve('migrations'), schema, { throughVersion: '0215' })
      ).rejects.toThrow('新于请求的 throughVersion');
      expect((await pool.query('SHOW search_path')).rows[0].search_path).toBe(
        `${schema},${archive}`
      );
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}", "${archive}" CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }
);

it.skipIf(!existsSync(filename))(
  'real PostgreSQL: shared database isolation — existing public tables stay untouched',
  async () => {
    const config = await loadConfig(filename);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = config.database.schema;
    const pool = createPool(config.database, () => {});
    try {
      // Simulate a co-tenant system already using the generic name in public,
      // exactly the reuse-an-existing-database scenario (old project has 357
      // tables there, including a plain "collaborations"). The test database
      // itself may already carry stale pre-schema artifacts in public, so the
      // contract asserted is "public is untouched", not "public is pristine".
      await pool.query('CREATE TABLE IF NOT EXISTS public.collaborations (legacy_id integer)');
      const publicTables = async () =>
        (
          await pool.query<{ table_name: string }>(
            'SELECT table_name FROM information_schema.tables ' +
              "WHERE table_schema = 'public' ORDER BY table_name"
          )
        ).rows.map((row) => row.table_name);
      const before = await publicTables();
      await migrateTestSchema(pool, schema);
      // to_regclass omits the schema prefix for search_path members, so assert
      // existence rather than the formatted name.
      const ours = await pool.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        [`${schema}.sessions`]
      );
      expect(ours.rows[0]?.exists).toBe(true);
      // No public table is created, altered or dropped by migrating.
      expect(await publicTables()).toEqual(before);
      // The legacy table is untouched: still exactly its original column.
      const legacy = await pool.query<{ columns: number }>(
        'SELECT count(*)::int AS columns FROM information_schema.columns ' +
          "WHERE table_schema = 'public' AND table_name = 'collaborations'"
      );
      expect(legacy.rows[0]?.columns).toBe(1);
      expect(await databaseStatus(pool, schema)).toBe('ready');
    } finally {
      // CASCADE only reaches the dummy's dependants; in a reused test database
      // those are stale pre-schema artifacts from earlier runs.
      await pool.query('DROP TABLE IF EXISTS public.collaborations CASCADE');
      await pool.end();
    }
  }
);
