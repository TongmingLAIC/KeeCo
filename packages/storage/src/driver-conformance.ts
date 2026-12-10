import { SqliteOwnerError } from './sqlite-errors.js';
import type { SqliteDriverPort, SqliteDriverStatement } from './driver.js';

/**
 * Host-run conformance suite for the portable SQLite driver port (E 批 /
 * EC-07): the checks encode the OWNER INVARIANTS every domain adapter relies
 * on (batch atomicity, coordinate-is-a-mutex, migrate bookkeeping, close
 * drainage, taxonomy codes), so a mobile/restricted-device host proves its
 * native bridge equivalent to the Node transport by running these against
 * its own driver factory — on its own runtime, no Node required to import
 * this module (hosts map checks to their test runner; vitest usage below).
 *
 * Every check is independent: it uses its own table/domain name and leaves
 * no state another check reads. Open the driver with a short transaction idle
 * bound: the checks that prove a stalled transaction is ended wait for it.
 * One driver handle per check is the intended cadence:
 *
 * ```ts
 * import { sqliteDriverConformanceChecks } from '@keeco/storage';
 * const openDriver = async () => buildHandleOverHostSqlite();
 * for (const check of sqliteDriverConformanceChecks()) {
 *   it(check.name, async () => {
 *     const handle = await openDriver();
 *     try { await check.run(handle.driver); } finally { await handle.cleanup(); }
 *   });
 * }
 * ```
 */

export interface SqliteDriverHandle {
  driver: SqliteDriverPort;
  /** Removes the database file/environment; must tolerate an already-closed driver. */
  cleanup(): Promise<void>;
}

export type SqliteDriverFactory = () => Promise<SqliteDriverHandle>;

export interface SqliteDriverConformanceCheck {
  readonly group: string;
  readonly name: string;
  run(driver: SqliteDriverPort): Promise<void>;
}

function expectErrorCode(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== 'string') {
    throw new Error(
      `driver rejected without a taxonomy code (got: ${
        error instanceof Error ? error.message : String(error)
      })`
    );
  }
  return code;
}

async function rejects(work: () => Promise<unknown>, code?: string): Promise<string> {
  let caught: unknown;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  if (caught === undefined) throw new Error(`driver resolved where a typed rejection was required`);
  const actual = expectErrorCode(caught);
  if (code && actual !== code) {
    throw new Error(`expected code ${code}, driver rejected with ${actual}`);
  }
  return actual;
}

const table = (name: string): SqliteDriverStatement => ({
  sql: `CREATE TABLE ${name}(id TEXT PRIMARY KEY, n INTEGER, blob BLOB)`
});

export function sqliteDriverConformanceChecks(): SqliteDriverConformanceCheck[] {
  return [
    {
      group: 'basics',
      name: 'round-trips every value kind (string/number/null/blob)',
      async run(driver) {
        const payload = new Uint8Array([1, 2, 3, 250, 0, 128]);
        await driver.transaction([
          table('conf_values'),
          {
            sql: "INSERT INTO conf_values(id,n,blob) VALUES ('ünïcode',9007199254740991,?)",
            params: [payload]
          }
        ]);
        const row = (
          await driver.query('SELECT id,n,blob FROM conf_values WHERE id=?', ['ünïcode'])
        ).rows[0];
        if (row?.['id'] !== 'ünïcode' || row?.['n'] !== 9007199254740991) {
          throw new Error(`scalar round-trip damaged: ${JSON.stringify(row)}`);
        }
        const blob = row?.['blob'];
        if (
          !(blob instanceof Uint8Array) ||
          blob.length !== payload.length ||
          blob.some((byte, index) => byte !== payload[index])
        ) {
          throw new Error('blob round-trip damaged');
        }
        await driver.transaction([
          { sql: "INSERT INTO conf_values(id,n,blob) VALUES ('nullrow',NULL,NULL)" }
        ]);
        const nullRow = (await driver.query("SELECT n,blob FROM conf_values WHERE id='nullrow'"))
          .rows[0];
        if (nullRow?.['n'] !== null || nullRow?.['blob'] !== null) {
          throw new Error('null round-trip damaged');
        }
      }
    },
    {
      group: 'basics',
      name: 'binds repeated placeholders positionally',
      async run(driver) {
        await driver.transaction([table('conf_bind')]);
        await driver.query('INSERT INTO conf_bind(id,n) VALUES (?,?)', ['same', 7]);
        const rows = (
          await driver.query('SELECT count(*) AS n FROM conf_bind WHERE id=? OR id=?', [
            'same',
            'missing'
          ])
        ).rows;
        if (rows[0]?.['n'] !== 1) throw new Error('repeated placeholder binding damaged');
      }
    },
    {
      group: 'transactions',
      name: 'commits a multi-statement batch atomically visible',
      async run(driver) {
        await driver.transaction([
          table('conf_commit'),
          { sql: "INSERT INTO conf_commit(id,n) VALUES ('a',1)" },
          { sql: "INSERT INTO conf_commit(id,n) VALUES ('b',2)" }
        ]);
        const count = (await driver.query('SELECT count(*) AS n FROM conf_commit')).rows[0]?.['n'];
        if (count !== 2) throw new Error(`expected 2 committed rows, saw ${count}`);
      }
    },
    {
      group: 'transactions',
      name: 'rolls back the whole batch on mid-batch failure and stays typed',
      async run(driver) {
        const code = await rejects(() =>
          driver.transaction([
            table('conf_rollback'),
            { sql: "INSERT INTO conf_rollback(id,n) VALUES ('a',1)" },
            { sql: 'INSERT INTO conf_rollback(id,n) VALUES (this is not sql' }
          ])
        );
        if (code === 'sqlite_owner_closed')
          throw new Error('misclassified failure as closed owner');
        const after = (
          await driver.query("SELECT count(*) AS n FROM sqlite_master WHERE name='conf_rollback'")
        ).rows[0]?.['n'];
        if (after !== 0) throw new Error('failed batch left committed statements behind');
      }
    },
    {
      group: 'transactions',
      name: 'enforces expectRows guards as typed batch failures',
      async run(driver) {
        await rejects(
          () =>
            driver.transaction([
              table('conf_guard'),
              { sql: "INSERT INTO conf_guard(id,n) VALUES ('a',1)", expectRows: 2 }
            ]),
          'sqlite_compare_and_swap_failed'
        );
        const after = (
          await driver.query("SELECT count(*) AS n FROM sqlite_master WHERE name='conf_guard'")
        ).rows[0]?.['n'];
        if (after !== 0) throw new Error('guard failure did not roll the batch back');
      }
    },
    {
      group: 'interactive',
      name: 'reads its own writes and commits when the work resolves',
      async run(driver) {
        await driver.transaction([table('conf_tx_commit')]);
        const seen = await driver.transact(async (tx) => {
          await tx.run([{ sql: "INSERT INTO conf_tx_commit(id,n) VALUES ('a',1)" }]);
          const [read] = await tx.run([{ sql: "SELECT n FROM conf_tx_commit WHERE id='a'" }]);
          await tx.run([
            {
              sql: 'UPDATE conf_tx_commit SET n=? WHERE id=?',
              params: [Number(read!.rows[0]?.['n']) + 1, 'a']
            }
          ]);
          return read!.rows[0]?.['n'];
        });
        if (seen !== 1) throw new Error('the transaction did not read its own write');
        const stored = (await driver.query("SELECT n FROM conf_tx_commit WHERE id='a'")).rows[0];
        if (stored?.['n'] !== 2) throw new Error('the transaction did not commit');
      }
    },
    {
      group: 'interactive',
      name: 'rolls back when the work rejects and passes the rejection on unchanged',
      async run(driver) {
        await driver.transaction([table('conf_tx_rollback')]);
        const failure = new Error('work failed');
        let caught: unknown;
        try {
          await driver.transact(async (tx) => {
            await tx.run([{ sql: "INSERT INTO conf_tx_rollback(id,n) VALUES ('a',1)" }]);
            throw failure;
          });
        } catch (error) {
          caught = error;
        }
        if (caught !== failure) throw new Error('the rejection of the work was replaced');
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_rollback')).rows[0];
        if (count?.['n'] !== 0) throw new Error('a rejected transaction left a write behind');
      }
    },
    {
      group: 'interactive',
      name: 'leaves the transaction open after a failed statement or guard',
      async run(driver) {
        await driver.transaction([table('conf_tx_guard')]);
        await driver.transact(async (tx) => {
          await rejects(
            () =>
              tx.run([
                { sql: "INSERT INTO conf_tx_guard(id,n) VALUES ('a',1)" },
                { sql: "UPDATE conf_tx_guard SET n=2 WHERE id='missing'", expectRows: 1 }
              ]),
            'sqlite_compare_and_swap_failed'
          );
          await rejects(() => tx.run([{ sql: 'INSERT INTO conf_tx_guard(id,n) VALUES (not sql' }]));
          await tx.run([{ sql: "INSERT INTO conf_tx_guard(id,n) VALUES ('b',2)" }]);
        });
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_guard')).rows[0];
        if (count?.['n'] !== 2) throw new Error('statements before a failure were not kept');
      }
    },
    {
      group: 'interactive',
      name: 'holds the connection: outside commands run after the transaction, in order',
      async run(driver) {
        await driver.transaction([table('conf_tx_hold')]);
        const order: string[] = [];
        let started!: () => void;
        const begun = new Promise<void>((resolve) => (started = resolve));
        const transaction = driver.transact(async (tx) => {
          await tx.run([{ sql: "INSERT INTO conf_tx_hold(id,n) VALUES ('a',1)" }]);
          started();
          for (let step = 0; step < 5; step += 1) await tx.run([{ sql: 'SELECT 1 AS n' }]);
          await tx.run([{ sql: "INSERT INTO conf_tx_hold(id,n) VALUES ('b',2)" }]);
          order.push('transaction');
        });
        await begun;
        const read = driver.query('SELECT count(*) AS n FROM conf_tx_hold').then((result) => {
          order.push('read');
          return result.rows[0]?.['n'];
        });
        const write = driver
          .transaction([{ sql: "INSERT INTO conf_tx_hold(id,n) VALUES ('c',3)" }])
          .then(() => order.push('write'));
        await Promise.all([transaction, write]);
        if ((await read) !== 2) throw new Error('an outside read ran inside the transaction');
        if (order.join() !== 'transaction,read,write')
          throw new Error(`outside commands did not wait in order: ${order.join()}`);
      }
    },
    {
      group: 'interactive',
      name: 'serializes concurrent transactions without a lost update',
      async run(driver) {
        await driver.transaction([
          table('conf_tx_counter'),
          { sql: "INSERT INTO conf_tx_counter(id,n) VALUES ('a',0)" }
        ]);
        const increment = () =>
          driver.transact(async (tx) => {
            const [read] = await tx.run([{ sql: "SELECT n FROM conf_tx_counter WHERE id='a'" }]);
            await tx.run([
              {
                sql: "UPDATE conf_tx_counter SET n=? WHERE id='a'",
                params: [Number(read!.rows[0]?.['n']) + 1]
              }
            ]);
          });
        await Promise.all(Array.from({ length: 8 }, increment));
        const stored = (await driver.query("SELECT n FROM conf_tx_counter WHERE id='a'")).rows[0];
        if (stored?.['n'] !== 8) throw new Error(`lost updates: counted ${stored?.['n']} of 8`);
      }
    },
    {
      group: 'interactive',
      name: 'ends a transaction whose work awaits the driver itself, typed and rolled back',
      async run(driver) {
        await driver.transaction([table('conf_tx_reentry')]);
        const code = await rejects(() =>
          driver.transact(async (tx) => {
            await tx.run([{ sql: "INSERT INTO conf_tx_reentry(id,n) VALUES ('a',1)" }]);
            await driver.query('SELECT 1 AS n');
          })
        );
        if (code !== 'sqlite_transaction_reentered' && code !== 'sqlite_transaction_idle')
          throw new Error(`expected a transaction misuse code, driver rejected with ${code}`);
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_reentry')).rows[0];
        if (count?.['n'] !== 0) throw new Error('the ended transaction left a write behind');
      }
    },
    {
      group: 'interactive',
      name: 'rolls back a transaction that issues no command for the idle bound',
      async run(driver) {
        await driver.transaction([table('conf_tx_idle')]);
        let resume!: () => void;
        const stalled = new Promise<void>((resolve) => (resume = resolve));
        let late: Promise<string> | undefined;
        await rejects(
          () =>
            driver.transact(async (tx) => {
              await tx.run([{ sql: "INSERT INTO conf_tx_idle(id,n) VALUES ('a',1)" }]);
              await stalled;
              late = rejects(() => tx.run([{ sql: 'SELECT 1 AS n' }]), 'sqlite_transaction_ended');
            }),
          'sqlite_transaction_idle'
        );
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_idle')).rows[0];
        if (count?.['n'] !== 0) throw new Error('the idle transaction left a write behind');
        resume();
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!late) throw new Error('the stalled work never resumed');
        await late;
      }
    },
    {
      group: 'interactive',
      name: 'a close requested during a transaction waits for it to commit',
      async run(driver) {
        await driver.transaction([table('conf_tx_close')]);
        const order: string[] = [];
        let started!: () => void;
        const begun = new Promise<void>((resolve) => (started = resolve));
        const transaction = driver
          .transact(async (tx) => {
            await tx.run([{ sql: "INSERT INTO conf_tx_close(id,n) VALUES ('a',1)" }]);
            started();
            for (let step = 0; step < 5; step += 1) await tx.run([{ sql: 'SELECT 1 AS n' }]);
            return (await tx.run([{ sql: 'SELECT count(*) AS n FROM conf_tx_close' }]))[0]!
              .rows[0]?.['n'];
          })
          .then((count) => {
            order.push('committed');
            return count;
          });
        await begun;
        const closed = driver.close().then(() => order.push('closed'));
        if ((await transaction) !== 1) throw new Error('the transaction lost its write');
        await closed;
        if (order.join() !== 'committed,closed')
          throw new Error(`close did not wait for the transaction: ${order.join()}`);
        await rejects(() => driver.transact(async () => undefined), 'sqlite_owner_closed');
      }
    },
    {
      group: 'coordination',
      name: 'serializes work under one coordinate key with no overlap',
      async run(driver) {
        await driver.transaction([table('conf_coord')]);
        let inside = 0;
        let overlapped = false;
        const worker = async (id: string): Promise<void> => {
          await driver.coordinate('conf-coordination', async () => {
            inside += 1;
            if (inside !== 1) overlapped = true;
            await driver.transaction([
              { sql: 'INSERT INTO conf_coord(id,n) VALUES (?,?)', params: [id, inside] }
            ]);
            inside -= 1;
          });
        };
        await Promise.all([worker('w1'), worker('w2'), worker('w3')]);
        if (overlapped) throw new Error('coordinate key allowed overlapping work');
        const count = (await driver.query('SELECT count(*) AS n FROM conf_coord')).rows[0]?.['n'];
        if (count !== 3) throw new Error(`expected 3 coordinated rows, saw ${count}`);
      }
    },
    {
      group: 'coordination',
      name: 'coordinate is a mutex, not a transaction',
      async run(driver) {
        await driver.transaction([table('conf_mutex')]);
        await rejects(() =>
          driver.coordinate('conf-mutex', async () => {
            await driver.transaction([{ sql: "INSERT INTO conf_mutex(id,n) VALUES ('kept',1)" }]);
            throw new SqliteOwnerError('sqlite_query_failed', 'post-commit work failed');
          })
        );
        const kept = (await driver.query("SELECT count(*) AS n FROM conf_mutex WHERE id='kept'"))
          .rows[0]?.['n'];
        if (kept !== 1) {
          throw new Error('coordinate rolled back committed work — it must not be a transaction');
        }
      }
    },
    {
      group: 'coordination',
      name: 'tryCoordinate takes a key only while nobody holds it, and never waits',
      async run(driver) {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => (enter = resolve));
        const holder = driver.coordinate('conf-try', async () => {
          enter();
          await released;
        });
        let ran = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let attempt: unknown;
        try {
          await entered;
          attempt = await Promise.race([
            driver.tryCoordinate('conf-try', async () => {
              ran = true;
            }),
            new Promise((resolve) => (timer = setTimeout(() => resolve('waited'), 1000)))
          ]);
        } finally {
          clearTimeout(timer);
          release();
        }
        await holder;
        if (attempt === 'waited') throw new Error('tryCoordinate waited for the holder');
        if ((attempt as { held?: unknown }).held !== false || ran)
          throw new Error('tryCoordinate ran work under a held key');
        const free = await driver.tryCoordinate('conf-try', async () => 'value');
        if (!free.held || free.value !== 'value')
          throw new Error('tryCoordinate refused a key nobody holds');
      }
    },
    {
      group: 'migrations',
      name: 'applies a domain version and is idempotent on re-run',
      async run(driver) {
        const statements = [table('conf_mig_v1')];
        await driver.migrate('conf_migrations', 1, statements);
        await driver.migrate('conf_migrations', 1, statements);
        const version = (
          await driver.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='conf_migrations'"
          )
        ).rows[0]?.['version'];
        if (version !== 1) throw new Error(`expected recorded version 1, saw ${version}`);
      }
    },
    {
      group: 'migrations',
      name: 'refuses same version with different statements (checksum)',
      async run(driver) {
        await driver.migrate('conf_checksum', 1, [table('conf_checksum_t')]);
        await rejects(
          () =>
            driver.migrate('conf_checksum', 1, [
              table('conf_checksum_t'),
              { sql: 'CREATE INDEX conf_checksum_i ON conf_checksum_t(n)' }
            ]),
          'sqlite_migration_checksum_mismatch'
        );
      }
    },
    {
      group: 'migrations',
      name: 'refuses version gaps',
      async run(driver) {
        await rejects(
          () => driver.migrate('conf_gap', 2, [table('conf_gap_t')]),
          'sqlite_domain_migration_gap'
        );
      }
    },
    {
      group: 'migrations',
      name: 'refuses migrating a newer domain back down',
      async run(driver) {
        await driver.migrate('conf_newer', 1, [table('conf_newer_t')]);
        await driver.migrate('conf_newer', 2, [
          { sql: 'CREATE INDEX conf_newer_i ON conf_newer_t(n)' }
        ]);
        await rejects(
          () => driver.migrate('conf_newer', 1, [table('conf_newer_t')]),
          'sqlite_domain_schema_newer_than_runtime'
        );
      }
    },
    {
      group: 'migrations',
      name: 'a rebuild step keeps cascading children and other tables’ triggers working',
      async run(driver) {
        await driver.migrate('conf_rebuild', 1, [
          { sql: 'CREATE TABLE conf_rb_parent(id TEXT PRIMARY KEY, n INTEGER)' },
          {
            sql: 'CREATE TABLE conf_rb_cascade(id TEXT PRIMARY KEY, parent TEXT REFERENCES conf_rb_parent(id) ON DELETE CASCADE)'
          },
          {
            sql: 'CREATE TABLE conf_rb_nullable(id TEXT PRIMARY KEY, parent TEXT REFERENCES conf_rb_parent(id) ON DELETE SET NULL)'
          },
          { sql: 'CREATE TABLE conf_rb_events(id TEXT PRIMARY KEY)' },
          {
            sql: `CREATE TRIGGER conf_rb_event AFTER INSERT ON conf_rb_events BEGIN
              INSERT INTO conf_rb_parent(id, n) VALUES (NEW.id, 0); END`
          },
          { sql: "INSERT INTO conf_rb_parent(id, n) VALUES ('p', 1)" },
          { sql: "INSERT INTO conf_rb_cascade(id, parent) VALUES ('c', 'p')" },
          { sql: "INSERT INTO conf_rb_nullable(id, parent) VALUES ('s', 'p')" }
        ]);
        await driver.migrate(
          'conf_rebuild',
          2,
          [
            {
              sql: "CREATE TABLE conf_rb_parent_next(id TEXT PRIMARY KEY, n INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '')"
            },
            { sql: 'INSERT INTO conf_rb_parent_next(id, n) SELECT id, n FROM conf_rb_parent' },
            { sql: 'DROP TABLE conf_rb_parent' },
            { sql: 'ALTER TABLE conf_rb_parent_next RENAME TO conf_rb_parent' }
          ],
          { rebuild: true }
        );
        const children = (
          await driver.query(
            "SELECT (SELECT count(*) FROM conf_rb_cascade WHERE parent='p') AS cascade, (SELECT parent FROM conf_rb_nullable WHERE id='s') AS nullable"
          )
        ).rows[0];
        if (children?.['cascade'] !== 1 || children?.['nullable'] !== 'p')
          throw new Error(`the rebuild changed child rows: ${JSON.stringify(children)}`);
        await driver.transaction([{ sql: "INSERT INTO conf_rb_events(id) VALUES ('e')" }]);
        const fired = (await driver.query("SELECT label FROM conf_rb_parent WHERE id='e'")).rows[0];
        if (fired?.['label'] !== '') throw new Error('a trigger lost the rebuilt table');
        await rejects(() =>
          driver.transaction([
            { sql: "INSERT INTO conf_rb_cascade(id, parent) VALUES ('orphan', 'missing')" }
          ])
        );
        await driver.transaction([{ sql: "DELETE FROM conf_rb_parent WHERE id='p'" }]);
        const after = (
          await driver.query(
            "SELECT (SELECT count(*) FROM conf_rb_cascade) AS cascade, (SELECT parent FROM conf_rb_nullable WHERE id='s') AS nullable"
          )
        ).rows[0];
        if (after?.['cascade'] !== 0 || after?.['nullable'] !== null)
          throw new Error('children no longer follow the rebuilt parent');
      }
    },
    {
      group: 'migrations',
      name: 'a rebuild step that leaves a foreign key violation rolls back',
      async run(driver) {
        await driver.migrate('conf_rebuild_violation', 1, [
          { sql: 'CREATE TABLE conf_rbv_parent(id TEXT PRIMARY KEY)' },
          {
            sql: 'CREATE TABLE conf_rbv_child(id TEXT PRIMARY KEY, parent TEXT REFERENCES conf_rbv_parent(id))'
          },
          { sql: "INSERT INTO conf_rbv_parent(id) VALUES ('kept'), ('lost')" },
          { sql: "INSERT INTO conf_rbv_child(id, parent) VALUES ('c', 'lost')" }
        ]);
        await rejects(
          () =>
            driver.migrate(
              'conf_rebuild_violation',
              2,
              [
                { sql: 'CREATE TABLE conf_rbv_parent_next(id TEXT PRIMARY KEY, n INTEGER)' },
                {
                  sql: "INSERT INTO conf_rbv_parent_next(id) SELECT id FROM conf_rbv_parent WHERE id='kept'"
                },
                { sql: 'DROP TABLE conf_rbv_parent' },
                { sql: 'ALTER TABLE conf_rbv_parent_next RENAME TO conf_rbv_parent' }
              ],
              { rebuild: true }
            ),
          'sqlite_migration_foreign_key_violation'
        );
        const state = (
          await driver.query(
            `SELECT (SELECT version FROM keeco_schema_versions WHERE domain='conf_rebuild_violation') AS version,
              (SELECT count(*) FROM conf_rbv_parent) AS parents,
              (SELECT count(*) FROM pragma_table_info('conf_rbv_parent')) AS columns,
              (SELECT count(*) FROM sqlite_master WHERE name='conf_rbv_parent_next') AS leftovers`
          )
        ).rows[0];
        if (
          state?.['version'] !== 1 ||
          state?.['parents'] !== 2 ||
          state?.['columns'] !== 1 ||
          state?.['leftovers'] !== 0
        )
          throw new Error(`the failed rebuild changed the database: ${JSON.stringify(state)}`);
        await rejects(() =>
          driver.transaction([{ sql: "DELETE FROM conf_rbv_parent WHERE id='lost'" }])
        );
      }
    },
    {
      group: 'migrations',
      name: 'a step without the rebuild option runs with foreign keys enforced',
      async run(driver) {
        await rejects(() =>
          driver.migrate('conf_enforced', 1, [
            { sql: 'CREATE TABLE conf_enf_parent(id TEXT PRIMARY KEY)' },
            {
              sql: 'CREATE TABLE conf_enf_child(id TEXT PRIMARY KEY, parent TEXT REFERENCES conf_enf_parent(id))'
            },
            { sql: "INSERT INTO conf_enf_child(id, parent) VALUES ('c', 'missing')" }
          ])
        );
        const recorded = (
          await driver.query(
            "SELECT count(*) AS n FROM keeco_schema_versions WHERE domain='conf_enforced'"
          )
        ).rows[0]?.['n'];
        if (recorded !== 0) throw new Error('a violating step was recorded');
      }
    },
    {
      group: 'lifecycle',
      name: 'close drains barriers, then every method refuses typed',
      async run(driver) {
        let drained = false;
        driver.beforeClose(async () => {
          await Promise.resolve();
          drained = true;
        });
        await driver.close();
        if (!drained) throw new Error('close resolved without draining the barrier');
        await driver.close(); // idempotent
        await rejects(() => driver.query('SELECT 1 AS n'), 'sqlite_owner_closed');
        await rejects(() => driver.transaction([{ sql: 'SELECT 1 AS n' }]), 'sqlite_owner_closed');
      }
    },
    {
      group: 'lifecycle',
      name: 'a failing barrier rejects close and leaves the driver usable',
      async run(driver) {
        const remove = driver.beforeClose(async () => {
          throw new Error('dependent not drained');
        });
        await rejects(() => driver.close(), 'sqlite_dependents_not_drained');
        const alive = (await driver.query('SELECT 41+1 AS n')).rows[0]?.['n'];
        if (alive !== 42) throw new Error('driver unusable after a failed close');
        remove(); // the remover must drop the barrier so close converges
        await driver.close();
      }
    }
  ];
}
