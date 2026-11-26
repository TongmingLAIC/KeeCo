import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';

describe('SQLite commit observers', () => {
  let root: string | undefined;
  let db: SqliteDatabase | undefined;

  afterEach(async () => {
    await db?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const open = async () => {
    root = await mkdtemp(join(tmpdir(), 'keeco-sqlite-commit-observer-'));
    db = await SqliteDatabase.open(join(root, 'state.sqlite'));
    return db;
  };

  it('reports committed writes, including CTE writes, without reporting reads', async () => {
    const database = await open();
    const batches: string[][] = [];
    const stop = database.onCommit((statements) => {
      batches.push(statements.map(({ sql }) => sql));
    });

    await database.transaction([
      { sql: 'CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT)' }
    ]);
    await database.query('SELECT count(*) AS count FROM records');
    await database.query('INSERT INTO records(value) VALUES(?)', ['one']);
    await database.transaction([
      {
        sql: 'WITH next(value) AS (SELECT ?1) INSERT INTO records(value) SELECT value FROM next',
        params: ['two']
      }
    ]);
    await database.query(
      'WITH replace(value) AS (SELECT ?1), next(value) AS (SELECT value FROM replace) INSERT INTO records(value) SELECT value FROM next',
      ['three']
    );
    expect(batches).toHaveLength(4);

    stop();
    await database.query('UPDATE records SET value=? WHERE id=1', ['updated']);
    expect(batches).toHaveLength(4);
  });

  it('classifies commented writes and PRAGMA writes, but not reads', async () => {
    const database = await open();
    const batches: string[] = [];
    const stop = database.onCommit((statements) => {
      batches.push(...statements.map(({ sql }) => sql));
    });

    await database.query('CREATE TABLE judged(id INTEGER PRIMARY KEY, value TEXT)');
    batches.length = 0;

    await database.query("WITH t(x) AS (SELECT 'update') SELECT x FROM t");
    await database.query('PRAGMA user_version');
    // A function name, an identifier suffix and EXPLAIN are not statement verbs.
    await database.query("SELECT replace(value, 'a', 'b') FROM judged");
    await database.query('SELECT 1 AS result$update');
    await database.query('EXPLAIN INSERT INTO judged(id) VALUES(10)');
    // Comments never supply the PRAGMA assignment operator.
    await database.query('PRAGMA user_version -- =');
    await database.query('PRAGMA user_version /* = */');
    await database.query('PRAGMA journal_mode');
    // The parenthesized form of an inspecting pragma is a table argument.
    await database.query('PRAGMA table_info(judged)');
    await database.query('PRAGMA foreign_key_list(judged)');
    await database.query('PRAGMA integrity_check');
    // The worker executes only the first statement of a non-script batch.
    await database.query('SELECT 1; DELETE FROM judged');
    expect(batches).toEqual([]);

    await database.query('-- a leading comment\nUPDATE judged SET value=? WHERE id=?', ['x', 0]);
    await database.query('/* stored */ PRAGMA user_version = 3');
    expect(batches).toEqual([
      '-- a leading comment\nUPDATE judged SET value=? WHERE id=?',
      '/* stored */ PRAGMA user_version = 3'
    ]);

    // Schema-qualified and function-call pragma forms still write; ANALYZE is a write.
    await database.query('PRAGMA main.user_version = 4');
    await database.query('PRAGMA user_version(5)');
    await database.query('ANALYZE');
    expect(batches).toEqual([
      '-- a leading comment\nUPDATE judged SET value=? WHERE id=?',
      '/* stored */ PRAGMA user_version = 3',
      'PRAGMA main.user_version = 4',
      'PRAGMA user_version(5)',
      'ANALYZE'
    ]);
    stop();
  });

  it('ignores CTE functions and inspecting pragma arguments, including assignments', async () => {
    const database = await open();
    const batches: string[] = [];
    database.onCommit((statements) => {
      batches.push(...statements.map(({ sql }) => sql));
    });
    await database.query("WITH t(x) AS (SELECT 'a') SELECT replace(x, 'a', 'b') FROM t");
    await database.query('WITH replace(x) AS (SELECT 1), t(y) AS (SELECT 2) SELECT x FROM replace');
    await database.query('PRAGMA integrity_check = 1');
    await database.query('PRAGMA main."quick_check"(1)');
    expect(batches).toEqual([]);
  });

  it('reports pragma assignments after comments and quoted schema/name tokens', async () => {
    const database = await open();
    const batches: string[] = [];
    database.onCommit((statements) => {
      batches.push(...statements.map(({ sql }) => sql));
    });
    const writes = [
      'PRAGMA user_version /* comment */ = 7',
      'PRAGMA main."user_version" = 9',
      'PRAGMA "main" /* schema */ . [user_version] -- assignment\n = 11',
      'PRAGMA `user_version` /* argument */ (13)'
    ];
    for (const sql of writes) await database.query(sql);
    expect((await database.query('PRAGMA user_version')).rows[0]!.user_version).toBe(13);
    expect(batches).toEqual(writes);
  });

  it('does not report a rolled-back transaction', async () => {
    const database = await open();
    const batches: string[][] = [];
    const stop = database.onCommit((statements) => {
      batches.push(statements.map(({ sql }) => sql));
    });

    await database.query('CREATE TABLE unique_rows(id INTEGER PRIMARY KEY)');
    batches.length = 0;

    await expect(
      database.transaction([
        { sql: 'INSERT INTO unique_rows(id) VALUES(1)' },
        { sql: 'INSERT INTO unique_rows(id) VALUES(1)' }
      ])
    ).rejects.toThrow();
    expect(batches).toEqual([]);
    stop();
  });

  it('isolates throwing observers and swallows async rejections', async () => {
    const database = await open();
    const seen: string[] = [];
    database.onCommit(() => {
      throw new Error('sync observer failure');
    });
    database.onCommit(async () => {
      throw new Error('async observer failure');
    });
    database.onCommit(() => {
      seen.push('after');
    });

    await expect(
      database.query('CREATE TABLE observed(id INTEGER PRIMARY KEY)')
    ).resolves.toBeDefined();
    expect(seen).toEqual(['after']);
    // Let the rejected observer settle; an unhandled rejection fails this run.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('runs observers outside the committing lifecycle fence', async () => {
    const database = await open();
    let settle!: (error?: unknown) => void;
    const observed = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const stop = database.onCommit(() => {
      void (async () => {
        // Wait past the writer's scope so its fence is already revoked.
        await new Promise((resolve) => setTimeout(resolve, 0));
        try {
          await database!.query('SELECT 1');
          settle(undefined);
        } catch (error) {
          settle(error);
        }
      })();
    });
    const lifecycle = {
      active: true,
      onDispose: () => () => {}
    };

    await database.withLifecycleCommitGuard(lifecycle, () =>
      database!.transaction([
        { sql: 'CREATE TABLE fenced(id INTEGER PRIMARY KEY)' },
        { sql: 'INSERT INTO fenced(id) VALUES(1)' }
      ])
    );
    await expect(observed).resolves.toBeUndefined();
    stop();
  });

  it('runs observer reads outside the committing call commit guard', async () => {
    const database = await open();
    await database.query('CREATE TABLE guard_probe(n INTEGER)');
    await database.query('INSERT INTO guard_probe(n) VALUES(0)');
    let settle!: (error?: unknown) => void;
    const observed = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const stop = database.onCommit(() => {
      void (async () => {
        try {
          await database!.query('SELECT 1');
          settle(undefined);
        } catch (error) {
          settle(error);
        }
      })();
    });

    // The predicate only holds before the write. An observer query that
    // inherited this guard would fail once the writer has applied it.
    await database.withCommitGuard(
      [{ sql: 'SELECT 1 FROM guard_probe WHERE n=0', expectRows: 1 }],
      async () => {
        await database!.query('UPDATE guard_probe SET n=1');
        await observed;
      }
    );
    await expect(observed).resolves.toBeUndefined();
    stop();
  });

  it('does not enlist observer guards in the committing call read-consumer scope', async () => {
    const database = await open();
    await database.query('CREATE TABLE consumer_count(n INTEGER)');
    await database.query('INSERT INTO consumer_count(n) VALUES(0)');
    let release!: () => void;
    const observerDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = database.onCommit((statements) => {
      if (!statements.some(({ sql }) => /UPDATE consumer_count/iu.test(sql))) return;
      void (async () => {
        try {
          await database!.withCommitGuard(
            [{ sql: 'UPDATE consumer_count SET n=n+1', expectRows: 1 }],
            () => database!.query('SELECT 1')
          );
        } finally {
          release();
        }
      })();
    });

    // The observer's guard belongs to the observer's own transaction. If it
    // were enlisted here it would run a second time in the final fence.
    await database.withReadConsumerGuard(async () => {
      await database!.query('UPDATE consumer_count SET n=n+1');
      await observerDone;
    });
    expect((await database.query('SELECT n FROM consumer_count')).rows[0]!.n).toBe(2);
    stop();
  });
});
