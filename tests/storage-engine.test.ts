import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import {
  SqliteDatabase,
  checkPgCommit,
  createPool,
  defineTable,
  isoTimestampText,
  numberedParameters,
  ownsExecution,
  pgTransaction,
  postgresEngine,
  postgresIsolatedEngine,
  postgresTransactionEngine,
  sqliteEngine,
  storageSnapshot,
  storageEngineConformanceChecks,
  timestampText,
  withPgCommitCheck,
  type StorageEngine
} from '@keeco/storage';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function sqlite(): Promise<StorageEngine> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-engine-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  cleanup.push(async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return sqliteEngine(db);
}

const databaseConfig = resolve('.local/test-database.yaml');

async function postgresPool(executionScope?: string): Promise<Pool> {
  const config = await loadConfig(databaseConfig);
  if (!config.database) throw new Error('Integration database is not configured');
  const schema = `engine_${randomBytes(8).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {}, executionScope);
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  return pool;
}

async function postgres(inTransaction = false): Promise<StorageEngine> {
  const pool = await postgresPool();
  if (!inTransaction) return postgresEngine(pool);
  return transactionEngine(pool);
}

async function transactionEngine(pool: Pool): Promise<StorageEngine> {
  const client = await pool.connect();
  cleanup.push(async () => {
    await client.query('ROLLBACK');
    client.release();
  });
  await client.query('BEGIN');
  return postgresTransactionEngine(client);
}

describe('storage engine contract (sqlite)', () => {
  for (const check of storageEngineConformanceChecks())
    it(check.name, async () => check.run(await sqlite()));

  it('fails explicitly when an engine has no stable snapshot capability', async () => {
    const { snapshot: _snapshot, ...engine } = await sqlite();
    const work = vi.fn(async () => 'ran');
    await expect(storageSnapshot(engine, work)).rejects.toMatchObject({
      code: 'engine_snapshot_unavailable'
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses to hold rows across work, which would hold back every writer', async () => {
    const work = vi.fn(async () => 'ran');
    await expect((await sqlite()).holdRows([], work)).rejects.toMatchObject({
      code: 'engine_hold_unavailable'
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses both resourceResult and resourceMutation when the sqlite driver has no commitChecks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-engine-no-checks-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    cleanup.push(async () => {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    const engine = sqliteEngine({
      query: (sql, params) => db.query(sql, params ? [...params] : undefined),
      transaction: (statements) =>
        db.transaction(
          statements.map(({ params, ...rest }) =>
            params ? { ...rest, params: [...params] } : rest
          )
        ),
      transact: (work) => db.transact(work),
      coordinate: (key, work) => db.coordinate(key, work)
    });
    const writer = { runId: 'run', callId: 'call', attemptId: 'attempt', writerFence: 'fence' };
    const work = vi.fn(async () => 'ran');
    await expect(engine.resourceResult('capability', writer, work)).rejects.toMatchObject({
      code: 'engine_resource_result_unavailable'
    });
    await expect(engine.resourceMutation('capability', writer, work)).rejects.toMatchObject({
      code: 'engine_resource_result_unavailable'
    });
    expect(work).not.toHaveBeenCalled();
  });
});

(existsSync(databaseConfig) ? describe : describe.skip)(
  'storage engine contract (postgres)',
  () => {
    for (const check of storageEngineConformanceChecks())
      it(check.name, async () => check.run(await postgres()));
    for (const check of storageEngineConformanceChecks())
      it(`${check.name} inside a caller's transaction`, async () =>
        check.run(await postgres(true)));
    for (const check of storageEngineConformanceChecks())
      it(`${check.name} on an isolated engine`, async () =>
        check.run(postgresIsolatedEngine(await postgresPool())));

    it('lets more isolated holders work than the pool has connections to spare', async () => {
      const pool = await postgresPool();
      const isolated = postgresIsolatedEngine(pool);
      await isolated.query('CREATE TABLE held (id TEXT PRIMARY KEY)');
      const keys = Array.from({ length: 12 }, (_, index) => `held-${index}`);
      let entered = 0;
      let all!: () => void;
      const together = new Promise<void>((resolve) => (all = resolve));
      const results = await Promise.allSettled(
        keys.map((key) =>
          isolated.coordinate(key, async () => {
            if (++entered === keys.length) all();
            await together;
            await isolated.query('INSERT INTO held VALUES (?)', [key]);
            if (key === 'held-0') throw new Error('refused');
          })
        )
      );
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect((await isolated.query('SELECT id FROM held')).rows).toHaveLength(keys.length);
    });

    it('holds rows across slow work so a writer of them waits until it settles', async () => {
      const pool = await postgresPool();
      const isolated = postgresIsolatedEngine(pool);
      await isolated.query('CREATE TABLE grants (id TEXT PRIMARY KEY, revoked INTEGER)');
      await isolated.query('INSERT INTO grants VALUES (?, 0)', ['g']);
      const order: string[] = [];
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => (entered = resolve));
      const held = isolated.holdRows(
        [
          {
            sql: 'SELECT id FROM grants WHERE id = ? AND revoked = 0',
            params: ['g'],
            expectRows: 1
          }
        ],
        async () => {
          entered();
          await new Promise((resolve) => setTimeout(resolve, 300));
          await isolated.query('SELECT 1');
          order.push('work');
          return 'done';
        }
      );
      await holding;
      await postgresEngine(pool).query('UPDATE grants SET revoked = 1 WHERE id = ?', ['g']);
      order.push('revoke');
      await expect(held).resolves.toBe('done');
      expect(order).toEqual(['work', 'revoke']);
      const work = vi.fn(async () => 'ran');
      await expect(
        isolated.holdRows(
          [
            {
              sql: 'SELECT id FROM grants WHERE id = ? AND revoked = 0',
              params: ['g'],
              expectRows: 1
            }
          ],
          work
        )
      ).rejects.toMatchObject({ code: 'engine_expectation_failed' });
      await expect(postgresEngine(pool).holdRows([], work)).rejects.toMatchObject({
        code: 'engine_hold_unavailable'
      });
      expect(work).not.toHaveBeenCalled();
    });

    it('refuses the work of an isolated holder whose lock connection ended', async () => {
      const pool = await postgresPool();
      const isolated = postgresIsolatedEngine(pool);
      const key = `lost-${randomBytes(8).toString('hex')}`;
      const outcome = isolated.coordinate(key, async () => {
        const { rows } = await postgresEngine(pool).query(
          `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
           AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(?, 0)`,
          [key]
        );
        await postgresEngine(pool).query('SELECT pg_terminate_backend(?)', [rows[0]?.pid ?? null]);
        for (let attempt = 0; attempt < 50; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await isolated.query('SELECT 1');
        }
      });
      await expect(outcome).rejects.toMatchObject({ code: 'engine_coordination_lost' });
      expect(await isolated.tryCoordinate(key, async () => 'again')).toEqual({
        held: true,
        value: 'again'
      });
    });

    it('excludes a transaction that locks the key an isolated engine holds', async () => {
      const pool = await postgresPool();
      const isolated = postgresIsolatedEngine(pool);
      const order: string[] = [];
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => (entered = resolve));
      const held = isolated.coordinate('held', async () => {
        entered();
        await new Promise((resolve) => setTimeout(resolve, 300));
        order.push('coordinate');
      });
      await holding;
      await postgresEngine(pool).transact(async (tx) => {
        await tx.lock('held');
        order.push('lock');
      });
      await held;
      expect(order).toEqual(['coordinate', 'lock']);
    });

    it('makes a namespaced lock wait for a holder of the legacy lock alone', async () => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      const tenant = randomBytes(8).toString('hex');
      const legacy = await pool.connect();
      const entered: string[] = [];
      try {
        await legacy.query('BEGIN');
        await legacy.query(
          "SELECT pg_advisory_xact_lock(hashtext('monthly-budget'), hashtext($1))",
          [tenant]
        );
        const waiting = Promise.all([
          engine.transact(async (tx) => {
            await tx.lock(`monthly-budget/${tenant}`);
            entered.push('lock');
          }),
          engine.coordinate(`monthly-budget/${tenant}`, async () => {
            entered.push('coordinate');
          }),
          engine.transact(async (tx) => {
            await tx.lock(`other-namespace/${tenant}`);
            entered.push('other');
          })
        ]);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(entered).toEqual(['other']);
        await legacy.query('COMMIT');
        await waiting;
        expect(entered.toSorted()).toEqual(['coordinate', 'lock', 'other']);
      } finally {
        await legacy.query('ROLLBACK').catch(() => undefined);
        legacy.release();
      }
    });

    it.each([
      ['resource-budget', 'hashtextextended(current_schema() || $1,0)'],
      ['credential', "hashtextextended(current_schema() || ':credential:' || $1,0)"],
      ['artifact', "hashtextextended(current_schema() || ':artifact:' || $1,0)"],
      ['artifact-deployment', "hashtextextended(current_schema() || ':deployment:' || $1,0)"],
      ['usage-nonmodel', "hashtextextended(current_schema() || ':usage:nonmodel:' || $1,0)"],
      ['org-sync', "hashtext('org-sync:' || $1)"],
      ['personal-register', "hashtext('personal-register:' || $1)"],
      ['peer-grant', 'hashtextextended($1,0)']
    ])('makes a %s lock wait for a holder of its schema-scoped legacy lock', async (name, of) => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      const rest = randomBytes(8).toString('hex');
      const legacy = await pool.connect();
      let entered = false;
      try {
        await legacy.query('BEGIN');
        await legacy.query(`SELECT pg_advisory_xact_lock(${of})`, [rest]);
        const waiting = engine.transact(async (tx) => {
          await tx.lock(`${name}/${rest}`);
          entered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(entered).toBe(false);
        await legacy.query('COMMIT');
        await waiting;
        expect(entered).toBe(true);
      } finally {
        await legacy.query('ROLLBACK').catch(() => undefined);
        legacy.release();
      }
    });

    it.each(
      ((id: string) => [
        [`session-fork/${id}`, 'hashtext($1), hashtext($2)', ['session-fork', id]],
        [`session-import/${id}`, 'hashtext($1), hashtext($2)', ['session-import', id]],
        [`session-goal/${id}`, 'hashtext($1), hashtext($2)', ['session-goal', id]],
        [
          `session-management/${JSON.stringify([id, 'owner', 'command'])}`,
          'hashtextextended($1,0)',
          [JSON.stringify([id, 'owner', 'command'])]
        ],
        [
          `session-alias/${id}:channel/source/with/slashes`,
          'hashtext($1), hashtext($2)',
          [`${id}:channel`, 'source/with/slashes']
        ],
        [
          `plugin-lifecycle/${id}`,
          "hashtextextended(jsonb_build_array('plugin-lifecycle', $1::text)::text, 0)",
          [id]
        ],
        [
          `plugin-install/${JSON.stringify([id, 'bundle', '@keeco/plugins/todos'])}`,
          'hashtextextended(jsonb_build_array($1::text, $2::text, $3::text)::text, 0)',
          [id, 'bundle', '@keeco/plugins/todos']
        ],
        [
          `file-catalog/${JSON.stringify({ tenantId: id, userId: 'owner' })}`,
          'hashtextextended($1,0)',
          [JSON.stringify({ tenantId: id, userId: 'owner' })]
        ],
        [
          `standard-release/${JSON.stringify([id, 'installation'])}`,
          "hashtextextended(jsonb_build_array('standard-release', $1::text, $2::text)::text, 0)",
          [id, 'installation']
        ],
        [
          `project-command/${JSON.stringify([{ tenantId: id, userId: 'owner' }, 'command'])}`,
          'hashtextextended($1,0)',
          [JSON.stringify([{ tenantId: id, userId: 'owner' }, 'command'])]
        ],
        [
          'run-dispatch-fair/claim',
          "hashtextextended(current_schema()||':run-dispatch-fair',0)",
          []
        ],
        ['input-admission/all', "hashtextextended(current_schema()||':input-admission',0)", []],
        [
          JSON.stringify(['debug-quota', id, 'workspace', 'actor']),
          'hashtextextended($1, 0)',
          [JSON.stringify(['debug-quota', id, 'workspace', 'actor'])]
        ]
      ])(randomBytes(8).toString('hex'))
    )('makes the session lock %s wait for a holder of its legacy lock', async (key, of, params) => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      const legacy = await pool.connect();
      let entered = false;
      try {
        await legacy.query('BEGIN');
        await legacy.query(`SELECT pg_advisory_xact_lock(${of})`, params);
        const waiting = engine.transact(async (tx) => {
          await tx.lock(key);
          entered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(entered).toBe(false);
        await legacy.query('COMMIT');
        await waiting;
        expect(entered).toBe(true);
      } finally {
        await legacy.query('ROLLBACK').catch(() => undefined);
        legacy.release();
      }
    });

    it('makes a document lock wait for a holder of its legacy sha256 lock', async () => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      const rest = `${randomBytes(4).toString('hex')} owner ${randomBytes(4).toString('hex')}`;
      const legacy = await pool.connect();
      let entered = false;
      try {
        await legacy.query('BEGIN');
        await legacy.query('SELECT pg_advisory_xact_lock($1)', [
          createHash('sha256').update(rest, 'utf8').digest().readBigInt64BE(0)
        ]);
        const waiting = engine.coordinate(`document/${rest}`, async () => {
          entered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(entered).toBe(false);
        await legacy.query('COMMIT');
        await waiting;
        expect(entered).toBe(true);
      } finally {
        await legacy.query('ROLLBACK').catch(() => undefined);
        legacy.release();
      }
    });

    it('makes the local default account lock wait for a holder of its legacy lock', async () => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      const legacy = await pool.connect();
      let entered = false;
      try {
        await legacy.query('BEGIN');
        await legacy.query("SELECT pg_advisory_xact_lock(hashtext('identity-local-default'))");
        const waiting = engine.transact(async (tx) => {
          await tx.lock('identity-local-default/singleton');
          entered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(entered).toBe(false);
        await legacy.query('COMMIT');
        await waiting;
        expect(entered).toBe(true);
      } finally {
        await legacy.query('ROLLBACK').catch(() => undefined);
        legacy.release();
      }
    });

    it.each([
      ['a pooled engine', (pool: Pool) => postgresEngine(pool)],
      ['an isolated engine', (pool: Pool) => postgresIsolatedEngine(pool)],
      ["a caller's transaction", transactionEngine]
    ])('tries both locks of a namespaced key or neither on %s', async (_name, open) => {
      const pool = await postgresPool();
      const engine = await open(pool);
      const tenant = randomBytes(8).toString('hex');
      const key = `monthly-budget/${tenant}`;
      const legacy = { of: "hashtext('monthly-budget'), hashtext($1)", params: [tenant] };
      const current = { of: 'hashtextextended($1,0)', params: [key] };
      const other = await pool.connect();
      const free = async (lock: typeof legacy) => {
        const { rows } = await other.query(
          `SELECT pg_try_advisory_lock(${lock.of}) AS held`,
          lock.params
        );
        if (rows[0].held) await other.query(`SELECT pg_advisory_unlock(${lock.of})`, lock.params);
        return rows[0].held as boolean;
      };
      try {
        for (const [held, spared] of [
          [legacy, current],
          [current, legacy]
        ] as const) {
          await other.query(`SELECT pg_advisory_lock(${held.of})`, held.params);
          let ran = false;
          expect(
            await engine.tryCoordinate(key, async () => {
              ran = true;
            })
          ).toEqual({ held: false });
          expect(ran).toBe(false);
          await other.query(`SELECT pg_advisory_unlock(${held.of})`, held.params);
          expect(await free(spared)).toBe(true);
        }
        expect(await engine.tryCoordinate(key, async () => 'held')).toEqual({
          held: true,
          value: 'held'
        });
      } finally {
        await other.query('SELECT pg_advisory_unlock_all()');
        other.release();
      }
    });

    it.each([[undefined], ['engine-scope']])(
      'decides execution ownership as keeco_owns_execution does, for scope %s',
      async (scope) => {
        const pool = await postgresPool(scope);
        const migration = await readFile(
          resolve('migrations/0200_independent_execution.sql'),
          'utf8'
        );
        await pool.query(
          migration.match(
            /CREATE FUNCTION keeco_execution_scope\(\)[^]*?\$\$;\s*CREATE FUNCTION keeco_owns_execution[^]*?\$\$;/
          )![0]
        );
        const engines = [
          postgresEngine(pool),
          postgresIsolatedEngine(pool),
          await transactionEngine(pool)
        ];
        for (const engine of engines) expect(engine.executionScope).toBe(scope ?? null);
        const engine = engines[0]!;
        await engine.query('CREATE TABLE scoped (id TEXT PRIMARY KEY, execution_scope TEXT)');
        await engine.query(
          "INSERT INTO scoped VALUES ('unscoped', NULL), ('engine', 'engine-scope'), ('other', 'other-scope')"
        );
        const owns = ownsExecution(engine, 'execution_scope');
        const { rows } = await engine.query(
          `SELECT id, ${owns.sql} AS portable, keeco_owns_execution(execution_scope) AS native
             FROM scoped ORDER BY id`,
          owns.params
        );
        expect(rows.map((row) => row['portable'])).toEqual(rows.map((row) => row['native']));
        expect(rows.filter((row) => row['native'] === 1)).toEqual([
          { id: scope ? 'engine' : 'unscoped', portable: 1, native: 1 }
        ]);
        await storageEngineConformanceChecks()
          .find((check) => check.name === 'owns exactly the rows of its execution scope')!
          .run(engine);
      }
    );

    it('lets two open transactions hold a guard on one row at once', async () => {
      const engine = await postgres();
      const table = defineTable({ name: 'guarded', columns: { id: { type: 'text' } } });
      await engine.transaction([
        ...engine.createTable(table).map((sql) => ({ sql })),
        { sql: "INSERT INTO guarded (id) VALUES ('a')" }
      ]);
      const guard = [{ sql: "SELECT id FROM guarded WHERE id = 'a'", expectRows: 1 }];
      let held!: () => void;
      const first = new Promise<void>((resolve) => (held = resolve));
      let release!: () => void;
      const second = new Promise<void>((resolve) => (release = resolve));
      const open = engine.transact(async (tx) => {
        await tx.guard(guard);
        held();
        await second;
      });
      await first;
      await engine.transact((tx) => tx.guard(guard));
      release();
      await open;
    });

    it('runs the commit checks of a pool once wherever a transaction on it commits', async () => {
      const pool = await postgresPool();
      const engine = postgresEngine(pool);
      await engine.query('CREATE TABLE checked (id TEXT PRIMARY KEY)');
      const count = 'SELECT COUNT(*) AS n FROM checked';
      const seen: string[] = [];
      await withPgCommitCheck(
        pool,
        async (client) => {
          seen.push(`client:${(await client.query(count)).rows[0].n}`);
        },
        () =>
          engine.withCommitCheck(
            async (tx) => {
              seen.push(`tx:${(await tx.query(count)).rows[0]!['n']}`);
            },
            async () => {
              await pgTransaction(pool, async (client) => {
                await client.query("INSERT INTO checked VALUES ('a')");
                await engine.transact((tx) => tx.query("INSERT INTO checked VALUES ('b')"));
              });
              await postgresEngine(pool, { detached: true }).transact((tx) =>
                tx.query("INSERT INTO checked VALUES ('c')")
              );
              const client = await pool.connect();
              try {
                await client.query('BEGIN');
                await client.query("INSERT INTO checked VALUES ('d')");
                await checkPgCommit(pool, client);
                await client.query('COMMIT');
              } finally {
                client.release();
              }
            }
          )
      );
      expect(seen).toEqual(['client:2', 'tx:2', 'client:3', 'tx:3', 'client:4', 'tx:4']);
      await expect(
        engine.withCommitCheck(
          async () => {
            throw new Error('revoked');
          },
          () => pgTransaction(pool, (client) => client.query("INSERT INTO checked VALUES ('e')"))
        )
      ).rejects.toThrow('revoked');
      expect((await engine.query(count)).rows).toEqual([{ n: 4 }]);
    });
  }
);

it('refuses decimal text on sqlite that postgres would not return unchanged', async () => {
  const engine = await sqlite();
  const table = defineTable({
    name: 'decimal_forms',
    columns: {
      amount: { type: 'decimal', precision: 6, scale: 2, nullable: true },
      units: { type: 'decimal', precision: 3, scale: 0, nullable: true }
    }
  });
  await engine.transaction(engine.createTable(table).map((sql) => ({ sql })));
  const amount = 'INSERT INTO decimal_forms (amount) VALUES (?)';
  for (const value of ['0.00', '-0.50', '9999.99', '-1234.00', null])
    await engine.query(amount, [value]);
  for (const value of [
    '1.5',
    '1',
    '01.00',
    '.50',
    '-0.00',
    '10000.00',
    '1.000',
    '--1.00',
    '1e2',
    1.5
  ])
    await expect(engine.query(amount, [value]), String(value)).rejects.toThrow();
  const units = 'INSERT INTO decimal_forms (units) VALUES (?)';
  for (const value of ['0', '-12', '999']) await engine.query(units, [value]);
  for (const value of ['1.0', '1000', '007', '-0'])
    await expect(engine.query(units, [value]), value).rejects.toThrow();
});

it('refuses date text on sqlite that postgres would not return unchanged', async () => {
  const engine = await sqlite();
  const table = defineTable({
    name: 'date_forms',
    columns: { day: { type: 'date', nullable: true } }
  });
  await engine.transaction(engine.createTable(table).map((sql) => ({ sql })));
  const day = 'INSERT INTO date_forms (day) VALUES (?)';
  for (const value of ['0001-01-01', '2024-02-29', '9999-12-31', null])
    await engine.query(day, [value]);
  for (const value of [
    '2026-1-2',
    '20260102',
    '2026-01-02 00:00:00',
    '2026-01-02T00:00:00.000Z',
    ' 2026-01-02',
    '2026-02-30',
    '2026-00-10',
    '0000-01-01',
    '10000-01-01',
    'now',
    20260102
  ])
    await expect(engine.query(day, [value]), String(value)).rejects.toThrow();
});

it('numbers contract parameters outside quoted text and comments', () => {
  expect(
    numberedParameters(`SELECT '?', 'it''s ?', "a?" FROM t -- why ?\n WHERE a = ? AND b = ?`)
  ).toBe(`SELECT '?', 'it''s ?', "a?" FROM t -- why ?\n WHERE a = $1 AND b = $2`);
});

it('presents a postgresql timestamptz text as UTC ISO-8601 with every fraction digit', () => {
  expect(isoTimestampText('2026-01-01 00:00:00.123456+00')).toBe('2026-01-01T00:00:00.123456Z');
  expect(isoTimestampText('2026-12-15 20:50:03.1+08')).toBe('2026-12-15T12:50:03.100Z');
  expect(isoTimestampText('2026-01-01 00:00:00+00')).toBe('2026-01-01T00:00:00.000Z');
  expect(isoTimestampText('2026-01-01T00:00:00.123Z')).toBe('2026-01-01T00:00:00.123Z');
  expect(isoTimestampText('infinity')).toBe('infinity');
  expect(timestampText('s.updated_at')).toBe('CAST(s.updated_at AS TEXT)');
  expect(() => timestampText('s.updated_at; DROP TABLE sessions')).toThrow();
});
