import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createPool, migrate } from '@keeco/storage';
import type { Pool, PoolClient, QueryConfig } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';

export const testDatabaseConfigPath = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);

export async function loadIndependentTestDatabase(): Promise<DatabaseConfig> {
  const { database } = await loadConfig(testDatabaseConfigPath);
  if (!database) throw new Error('Independent test database required');
  const endpoint = (value: string) => {
    const { hostname, port, pathname } = new URL(value);
    const host = ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? 'loopback' : hostname;
    return [host, port || '5432', decodeURIComponent(pathname)].join(':');
  };
  for (const path of ['config/local.yaml', '.local/dev.yaml']) {
    if (!existsSync(path)) continue;
    const daily = (await loadConfig(path)).database;
    if (daily && endpoint(daily.connectionString) === endpoint(database.connectionString))
      throw new Error('Test database must differ from daily database');
  }
  return database;
}

const SCHEMA_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const LEDGER = 'public.keeco_test_schemas';

export function queryText(query: string | QueryConfig): string {
  return typeof query === 'string' ? query : query.text;
}

/** Bound every connection in a private test schema, including pools opened by
 * API/worker composition. Matches the cloud sync transaction horizon contract. */
export function boundedTestDatabase(base: DatabaseConfig, schema: string): DatabaseConfig {
  if (!SCHEMA_NAME.test(schema)) throw new Error('Invalid private test schema');
  const connection = new URL(base.connectionString);
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  return { ...base, schema, connectionString: connection.toString() };
}

let digest: Promise<string> | undefined;

function migrationsDigest(): Promise<string> {
  return (digest ??= (async () => {
    const directory = resolve('migrations');
    const hash = createHash('sha256');
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith('.sql')).sort())
      hash.update(name).update(await readFile(join(directory, name)));
    return hash.digest('hex').slice(0, 16);
  })());
}

// Catalog lookups start from the namespace dependency index: a filter on the
// schema would scan the catalogs of every concurrent test schema.
const DEPENDENTS = `SELECT classid, objid FROM pg_depend
  WHERE refclassid = 'pg_namespace'::regclass AND refobjid = $1::text::regnamespace`;
const RELATIONS = `SELECT c.oid, c.relname, c.relkind, c.xmin FROM (${DEPENDENTS}) d
  JOIN pg_class c ON c.oid = d.objid WHERE d.classid = 'pg_class'::regclass`;

// Any DDL inside the schema changes a row count or writes a newer catalog row.
const FINGERPRINT = `
  WITH relations AS MATERIALIZED (${RELATIONS})
  SELECT concat_ws('|',
    (SELECT concat(count(*), ':', max(objid)) FROM (${DEPENDENTS}) d),
    (SELECT concat(count(*), ':', max(xmin::text::bigint)) FROM relations),
    (SELECT concat(count(*), ':', max(p.xmin::text::bigint)) FROM (${DEPENDENTS}) d JOIN pg_proc p ON p.oid = d.objid WHERE d.classid = 'pg_proc'::regclass),
    (SELECT concat(count(*), ':', max(a.xmin::text::bigint)) FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid),
    (SELECT concat(count(*), ':', max(a.xmin::text::bigint)) FROM relations r JOIN pg_attrdef a ON a.adrelid = r.oid),
    (SELECT concat(count(*), ':', max(i.xmin::text::bigint)) FROM relations r JOIN pg_index i ON i.indrelid = r.oid),
    (SELECT concat(count(*), ':', max(t.xmin::text::bigint)) FROM relations r JOIN pg_trigger t ON t.tgrelid = r.oid),
    (SELECT concat(count(*), ':', max(w.xmin::text::bigint)) FROM relations r JOIN pg_rewrite w ON w.ev_class = r.oid),
    (SELECT concat(count(*), ':', max(y.xmin::text::bigint)) FROM relations r JOIN pg_policy y ON y.polrelid = r.oid),
    (SELECT concat(count(*), ':', max(k.xmin::text::bigint)) FROM relations r JOIN pg_constraint k ON k.conrelid = r.oid)
  ) AS fingerprint`;

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Hand a recycled, fully migrated schema to the caller under its own name. */
async function leaseSpare(pool: Pool, schema: string): Promise<boolean> {
  try {
    return await transaction(pool, async (client) => {
      const spare = await client.query<{ name: string }>(
        `SELECT name FROM ${LEDGER} WHERE spare AND digest = $1 LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [await migrationsDigest()]
      );
      const name = spare.rows[0]?.name;
      if (!name) return false;
      await client.query(`ALTER SCHEMA "${name}" RENAME TO "${schema}"`);
      await client.query(`UPDATE ${LEDGER} SET name = $2, spare = false WHERE name = $1`, [
        name,
        schema
      ]);
      return true;
    });
  } catch {
    return false;
  }
}

/** Shelved schemas of other migration sets can never be leased again; neither can a dropped one. */
async function dropOutdated(pool: Pool): Promise<void> {
  const current = await migrationsDigest();
  const outdated = await pool.query<{ name: string }>(
    `DELETE FROM ${LEDGER} WHERE name IN (
       SELECT name FROM ${LEDGER} WHERE spare AND digest <> $1 LIMIT 4 FOR UPDATE SKIP LOCKED
     ) RETURNING name`,
    [current]
  );
  await pool.query(`DELETE FROM ${LEDGER} WHERE NOT spare AND to_regnamespace(name) IS NULL`);
  const seeds = await pool.query<{ name: string }>(
    `SELECT nspname AS name FROM pg_namespace
     WHERE nspname LIKE 'keeco\\_test\\_seed\\_%' AND nspname <> $1`,
    [`keeco_test_seed_${current}`]
  );
  for (const { name } of [...outdated.rows, ...seeds.rows])
    await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
}

/** Only a superuser can later clear the schema past its triggers. */
async function recordLease(pool: Pool, schema: string): Promise<void> {
  try {
    await transaction(pool, async (client) => {
      const role = await client.query<{ rolsuper: boolean }>(
        'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
      );
      if (!role.rows[0]?.rolsuper) return;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('keeco:test-schemas'))");
      await client.query(`CREATE TABLE IF NOT EXISTS ${LEDGER} (
        name text PRIMARY KEY, digest text NOT NULL, fingerprint text NOT NULL, spare boolean NOT NULL
      )`);
      await client.query(
        `INSERT INTO ${LEDGER} (name, digest, fingerprint, spare)
         VALUES ($1::text, $2, (${FINGERPRINT}), false) ON CONFLICT (name) DO NOTHING`,
        [schema, await migrationsDigest()]
      );
    });
    await dropOutdated(pool);
  } catch {
    // The schema stays usable; it is dropped instead of recycled.
  }
}

/** Empty an unaltered schema back to its migrated state and shelve it for the next test. */
async function recycle(pool: Pool, schema: string): Promise<boolean> {
  const spare = `keeco_test_spare_${randomBytes(8).toString('hex')}`;
  try {
    // The name goes first: nothing the test left behind can reach the schema afterwards.
    const digest = await transaction(pool, async (client) => {
      const lease = await client.query<{ digest: string; unchanged: boolean }>(
        `SELECT digest, fingerprint = (${FINGERPRINT}) AS unchanged
         FROM ${LEDGER} WHERE name = $1::text AND NOT spare FOR UPDATE`,
        [schema]
      );
      const row = lease.rows[0];
      if (!row) return null;
      if (!row.unchanged || row.digest !== (await migrationsDigest())) {
        await client.query(`DELETE FROM ${LEDGER} WHERE name = $1`, [schema]);
        return null;
      }
      await client.query(`ALTER SCHEMA "${schema}" RENAME TO "${spare}"`);
      await client.query(`UPDATE ${LEDGER} SET name = $2 WHERE name = $1`, [schema, spare]);
      return row.digest;
    });
    if (!digest) return false;
    await transaction(pool, async (client) => {
      await client.query("SET LOCAL lock_timeout = '2s'");
      const busy = await client.query(
        `SELECT 1 FROM pg_locks l JOIN (${RELATIONS}) c ON c.oid = l.relation
         WHERE l.locktype = 'relation' AND l.pid <> pg_backend_pid() LIMIT 1`,
        [spare]
      );
      if (busy.rows.length) throw new Error('A statement of the test still runs in the schema');
      const seed = `keeco_test_seed_${digest}`;
      const seedState = await client.query<{ present: boolean }>(
        'SELECT to_regnamespace($1) IS NOT NULL AS present',
        [seed]
      );
      if (!seedState.rows[0]?.present) throw new Error('The migration seed no longer exists');
      const tables = await client.query<{
        name: string;
        columns: string | null;
        populated: boolean;
      }>(
        `SELECT c.relname AS name, pg_relation_size(c.oid) > 0 AS populated,
           (SELECT string_agg(quote_ident(a.attname), ',' ORDER BY a.attnum)
            FROM pg_class s JOIN pg_attribute a ON a.attrelid = s.oid
            WHERE s.relnamespace = to_regnamespace($2) AND s.relname = c.relname
              AND pg_relation_size(s.oid) > 0
              AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '') AS columns
         FROM (${RELATIONS}) c
         WHERE c.relkind = 'r'`,
        [spare, seed]
      );
      await client.query('SET LOCAL session_replication_role = replica');
      const statements = tables.rows.flatMap(({ name, columns, populated }) => {
        const table = `"${name.replaceAll('"', '""')}"`;
        return [
          ...(populated ? [`DELETE FROM "${spare}".${table}`] : []),
          ...(columns
            ? [
                `INSERT INTO "${spare}".${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM "${seed}".${table}`
              ]
            : [])
        ];
      });
      if (statements.length) await client.query(statements.join(';'));
      await client.query(
        `SELECT setval(c.oid, s.seqstart, false) FROM (${RELATIONS}) c
         JOIN pg_sequence s ON s.seqrelid = c.oid`,
        [spare]
      );
      await client.query(`UPDATE ${LEDGER} SET spare = true WHERE name = $1`, [spare]);
    });
    return true;
  } catch {
    await pool
      .query(`DELETE FROM ${LEDGER} WHERE name IN ($1, $2)`, [schema, spare])
      .catch(() => {});
    await pool.query(`DROP SCHEMA IF EXISTS "${spare}" CASCADE`).catch(() => {});
    return false;
  }
}

/**
 * The current migrations in a private schema. Creating its tables and indexes
 * costs about as much as the test around it, so `dropTestSchema` shelves an
 * unaltered schema and this hands it to the next caller.
 * KEECO_TEST_FRESH_SCHEMA=1 migrates every schema from nothing.
 */
export async function migrateTestSchema(pool: Pool, schema: string): Promise<void> {
  if (!SCHEMA_NAME.test(schema)) throw new Error('Invalid private test schema');
  const directory = resolve('migrations');
  if (process.env.KEECO_TEST_FRESH_SCHEMA === '1')
    return void (await migrate(pool, directory, schema));
  if (await leaseSpare(pool, schema)) return;
  await migrate(pool, directory, schema);
  // Seed rows are restored from this untouched copy.
  await migrate(pool, directory, `keeco_test_seed_${await migrationsDigest()}`);
  await recordLease(pool, schema);
}

/** Release only this test's schema in bounded batches to limit PostgreSQL locks. */
export async function dropTestSchema(pool: Pool, schema: string): Promise<void> {
  if (!SCHEMA_NAME.test(schema)) throw new Error('Invalid private test schema');
  if (process.env.KEECO_TEST_FRESH_SCHEMA !== '1' && (await recycle(pool, schema))) return;
  const tables = await pool.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname=$1',
    [schema]
  );
  for (let offset = 0; offset < tables.rows.length; offset += 16) {
    const names = tables.rows
      .slice(offset, offset + 16)
      .map((row) => `"${schema}"."${row.tablename.replaceAll('"', '""')}"`);
    await pool.query(`DROP TABLE IF EXISTS ${names.join(',')} CASCADE`);
  }
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
}

/** Each contract fixture owns its migrated schema, including when suites run concurrently. */
export async function openMigratedTestPool(
  base: DatabaseConfig,
  cleanup: (() => Promise<unknown>)[],
  throughVersion?: string
) {
  const schema = `fixture_${randomBytes(8).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(base, schema), () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  if (throughVersion) await migrate(pool, resolve('migrations'), schema, { throughVersion });
  else await migrateTestSchema(pool, schema);
  return pool;
}
