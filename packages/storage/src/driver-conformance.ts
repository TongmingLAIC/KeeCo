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
  if (caught === undefined) throw new Error(`本应类型化拒绝，驱动却返回了结果`);
  const actual = expectErrorCode(caught);
  if (code && actual !== code) {
    throw new Error(`期望错误码 ${code}，驱动却以 ${actual} 拒绝`);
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
          throw new Error(`标量往返结果损坏：${JSON.stringify(row)}`);
        }
        const blob = row?.['blob'];
        if (
          !(blob instanceof Uint8Array) ||
          blob.length !== payload.length ||
          blob.some((byte, index) => byte !== payload[index])
        ) {
          throw new Error('blob 往返结果损坏');
        }
        await driver.transaction([
          { sql: "INSERT INTO conf_values(id,n,blob) VALUES ('nullrow',NULL,NULL)" }
        ]);
        const nullRow = (await driver.query("SELECT n,blob FROM conf_values WHERE id='nullrow'"))
          .rows[0];
        if (nullRow?.['n'] !== null || nullRow?.['blob'] !== null) {
          throw new Error('null 往返结果损坏');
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
        if (rows[0]?.['n'] !== 1) throw new Error('重复占位符绑定损坏');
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
        if (count !== 2) throw new Error(`期望 2 行已提交，实际看到 ${count}`);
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
        if (code === 'sqlite_owner_closed') throw new Error('将失败错误归类为已关闭的所有者');
        const after = (
          await driver.query("SELECT count(*) AS n FROM sqlite_master WHERE name='conf_rollback'")
        ).rows[0]?.['n'];
        if (after !== 0) throw new Error('失败批次留下了已提交的语句');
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
        if (after !== 0) throw new Error('守卫失败未回滚整个批次');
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
        if (seen !== 1) throw new Error('事务未读到自身的写入');
        const stored = (await driver.query("SELECT n FROM conf_tx_commit WHERE id='a'")).rows[0];
        if (stored?.['n'] !== 2) throw new Error('事务未提交');
      }
    },
    {
      group: 'interactive',
      name: 'rolls back when the work rejects and passes the rejection on unchanged',
      async run(driver) {
        await driver.transaction([table('conf_tx_rollback')]);
        const failure = new Error('工作失败');
        let caught: unknown;
        try {
          await driver.transact(async (tx) => {
            await tx.run([{ sql: "INSERT INTO conf_tx_rollback(id,n) VALUES ('a',1)" }]);
            throw failure;
          });
        } catch (error) {
          caught = error;
        }
        if (caught !== failure) throw new Error('工作的拒绝错误被替换');
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_rollback')).rows[0];
        if (count?.['n'] !== 0) throw new Error('被拒绝的事务留下了写入');
      }
    },
    {
      group: 'interactive',
      name: '语句或守卫失败后事务仍保持打开',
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
        if (count?.['n'] !== 2) throw new Error('失败前的语句未被保留');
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
        if ((await read) !== 2) throw new Error('外部读取在事务内执行');
        if (order.join() !== 'transaction,read,write')
          throw new Error(`外部命令未按顺序等待：${order.join()}`);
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
        if (stored?.['n'] !== 8) throw new Error(`更新丢失：仅计数到 ${stored?.['n']} / 8`);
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
          throw new Error(`期望事务误用错误码，驱动却以 ${code} 拒绝`);
        const count = (await driver.query('SELECT count(*) AS n FROM conf_tx_reentry')).rows[0];
        if (count?.['n'] !== 0) throw new Error('已结束的事务留下了写入');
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
        if (count?.['n'] !== 0) throw new Error('空闲事务留下了写入');
        resume();
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!late) throw new Error('停滞的工作从未恢复');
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
        if ((await transaction) !== 1) throw new Error('事务丢失了写入');
        await closed;
        if (order.join() !== 'committed,closed') throw new Error(`关闭未等待事务：${order.join()}`);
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
        if (overlapped) throw new Error('coordinate 键允许了重叠工作');
        const count = (await driver.query('SELECT count(*) AS n FROM conf_coord')).rows[0]?.['n'];
        if (count !== 3) throw new Error(`期望 3 行已协调，实际看到 ${count}`);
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
            throw new SqliteOwnerError('sqlite_query_failed', '提交后工作失败');
          })
        );
        const kept = (await driver.query("SELECT count(*) AS n FROM conf_mutex WHERE id='kept'"))
          .rows[0]?.['n'];
        if (kept !== 1) {
          throw new Error('coordinate 回滚了已提交的工作——它不能是事务');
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
        if (attempt === 'waited') throw new Error('tryCoordinate 等待了持有者');
        if ((attempt as { held?: unknown }).held !== false || ran)
          throw new Error('tryCoordinate 在已持有的键下执行了工作');
        const free = await driver.tryCoordinate('conf-try', async () => 'value');
        if (!free.held || free.value !== 'value')
          throw new Error('tryCoordinate 拒绝了无人持有的键');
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
        if (version !== 1) throw new Error(`期望记录版本 1，实际看到 ${version}`);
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
          throw new Error(`重建改变了子行：${JSON.stringify(children)}`);
        await driver.transaction([{ sql: "INSERT INTO conf_rb_events(id) VALUES ('e')" }]);
        const fired = (await driver.query("SELECT label FROM conf_rb_parent WHERE id='e'")).rows[0];
        if (fired?.['label'] !== '') throw new Error('触发器丢失了重建后的表');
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
          throw new Error('子行不再跟随重建后的父行');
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
          throw new Error(`失败的重建改变了数据库：${JSON.stringify(state)}`);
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
        if (recorded !== 0) throw new Error('违规步骤被记录');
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
        if (!drained) throw new Error('关闭在排空屏障前就完成');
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
          throw new Error('依赖项未排空');
        });
        await rejects(() => driver.close(), 'sqlite_dependents_not_drained');
        const alive = (await driver.query('SELECT 41+1 AS n')).rows[0]?.['n'];
        if (alive !== 42) throw new Error('关闭失败后驱动不可用');
        remove(); // the remover must drop the barrier so close converges
        await driver.close();
      }
    }
  ];
}
