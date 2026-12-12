import {
  defineTable,
  ownsExecution,
  schemaMismatches,
  type CommitCheck,
  type EngineValue,
  type StorageEngine
} from './engine.js';

/**
 * What every storage engine must do for a store written once to behave the
 * same on it. A host runs each check against its own engine, on a database it
 * may discard; the checks import no test runner. An engine with a transaction
 * idle bound is opened with a short one: one check waits for it.
 */
export interface StorageEngineConformanceCheck {
  readonly name: string;
  run(engine: StorageEngine): Promise<void>;
}

function same(actual: unknown, expected: unknown, what: string): void {
  const text = (value: unknown) =>
    value instanceof Uint8Array ? `bytes:${[...value].join(',')}` : JSON.stringify(value);
  if (text(actual) !== text(expected))
    throw new Error(`${what}: expected ${text(expected)}, got ${text(actual)}`);
}

const values = defineTable({
  name: 'engine_conformance_values',
  columns: {
    id: { type: 'text', primaryKey: true },
    label: { type: 'text' },
    amount: { type: 'integer' },
    ratio: { type: 'real' },
    enabled: { type: 'boolean' },
    seen_at: { type: 'timestamp', nullable: true },
    detail: { type: 'json' },
    payload: { type: 'blob', nullable: true }
  },
  unique: [['label']]
});

const ledger = defineTable({
  name: 'engine_conformance_ledger',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner: { type: 'text' },
    counter: { type: 'integer' },
    balance: { type: 'decimal', precision: 38, scale: 12, nullable: true }
  },
  indexes: [
    { name: 'engine_conformance_ledger_owner', columns: ['owner', 'counter'] },
    { name: 'engine_conformance_ledger_once', columns: ['owner', 'id'], unique: true }
  ]
});

const days = defineTable({
  name: 'engine_conformance_days',
  columns: {
    id: { type: 'text', primaryKey: true },
    day: { type: 'date', nullable: true }
  }
});

const generated = defineTable({
  name: 'engine_conformance_generated',
  columns: {
    id: { type: 'text', primaryKey: true },
    amount: { type: 'integer' },
    doubled: { type: 'integer', nullable: true, generated: true }
  }
});

async function create(engine: StorageEngine): Promise<void> {
  await engine.transaction(engine.createTable(values).map((sql) => ({ sql })));
}

/** Creates the ledger with one row `a` whose counter is 0. */
async function open(engine: StorageEngine): Promise<void> {
  await engine.transaction([
    ...engine.createTable(ledger).map((sql) => ({ sql })),
    { sql: "INSERT INTO engine_conformance_ledger (id, owner, counter) VALUES ('a', 'a', 0)" }
  ]);
}

const add = 'INSERT INTO engine_conformance_ledger (id, owner, counter) VALUES (?, ?, 0)';
const setCounter = "UPDATE engine_conformance_ledger SET counter = ? WHERE id = 'a'";
const guardA = {
  sql: 'SELECT counter FROM engine_conformance_ledger WHERE id = ?',
  params: ['a'],
  expectRows: 1
};

async function counter(source: Pick<StorageEngine, 'query'>): Promise<EngineValue | undefined> {
  const { rows } = await source.query(
    "SELECT counter FROM engine_conformance_ledger WHERE id = 'a'"
  );
  return rows[0]?.['counter'];
}

async function ids(source: Pick<StorageEngine, 'query'>): Promise<string> {
  const { rows } = await source.query('SELECT id FROM engine_conformance_ledger ORDER BY id');
  return rows.map((row) => row['id']).join();
}

async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('resolved where a rejection was required');
}

const codeOf = async (work: () => Promise<unknown>) =>
  ((await failure(work)) as { code?: unknown }).code;

/** Whether `engine` runs commit checks; one that cannot refuses before its work runs. */
async function runsCommitChecks(engine: StorageEngine): Promise<boolean> {
  let ran = false;
  const work = async () => {
    ran = true;
  };
  try {
    await engine.withCommitCheck(async () => {}, work);
    return true;
  } catch (error) {
    same(
      [(error as { code?: unknown }).code, ran],
      ['engine_commit_check_unavailable', false],
      'a refused commit check'
    );
    return false;
  }
}

/** Rejects instead of waiting more than `ms` for `work`. */
async function promptly<T>(work: Promise<T>, what: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}: waited`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const scoped = defineTable({
  name: 'engine_conformance_scoped',
  columns: {
    id: { type: 'text', primaryKey: true },
    execution_scope: { type: 'text', nullable: true }
  }
});

const insert = `INSERT INTO engine_conformance_values
  (id, label, amount, ratio, enabled, seen_at, detail, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const row = (id: string, label: string, enabled = 1): EngineValue[] => [
  id,
  label,
  7,
  1.5,
  enabled,
  '2026-01-02T03:04:05.678Z',
  '{"a":[1,"?"]}',
  Uint8Array.of(0, 255, 16)
];

export function storageEngineConformanceChecks(): StorageEngineConformanceCheck[] {
  return [
    {
      name: 'runs coordinated work one caller at a time',
      async run(engine) {
        await create(engine);
        const claim = (id: string) =>
          engine.coordinate('engine-conformance', async () => {
            const { rows } = await engine.query('SELECT id FROM engine_conformance_values');
            if (rows.length > 0) return false;
            await engine.query(insert, row(id, id));
            return true;
          });
        const claimed = await Promise.all(['a', 'b', 'c'].map(claim));
        same(claimed.filter(Boolean).length, 1, 'one caller wins');
        same(await engine.coordinate('engine-conformance', async () => 'value'), 'value', 'result');
      }
    },
    {
      name: 'holds a coordinated key while its work uses the engine',
      async run(engine) {
        await create(engine);
        const order: string[] = [];
        const first = engine.coordinate('engine-conformance', async () => {
          await engine.query(insert, row('a', 'a'));
          await engine.transact((tx) => tx.query(insert, row('b', 'b')));
          await engine.coordinate('engine-conformance-other', () =>
            engine.transaction([{ sql: insert, params: row('c', 'c') }])
          );
          order.push('first');
        });
        const second = engine.coordinate('engine-conformance', async () => {
          order.push('second');
          return (await engine.query('SELECT id FROM engine_conformance_values ORDER BY id')).rows;
        });
        await first;
        same(await second, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'the next holder reads them');
        same(order, ['first', 'second'], 'the next holder waits');
      }
    },
    {
      name: 'tries a coordinated key without ever waiting for its holder',
      async run(engine) {
        await create(engine);
        const key = 'engine-conformance-try';
        const gate = () => {
          let open!: () => void;
          const opened = new Promise<void>((resolve) => (open = resolve));
          return { open, opened };
        };
        const entered = gate();
        const released = gate();
        const holder = engine.coordinate(key, async () => {
          entered.open();
          await released.opened;
          return 'released';
        });
        let ran = false;
        try {
          await entered.opened;
          same(
            await promptly(
              engine.tryCoordinate(key, async () => {
                ran = true;
              }),
              'a key coordinate holds'
            ),
            { held: false },
            'a key coordinate holds'
          );
        } finally {
          released.open();
        }
        same([await holder, ran], ['released', false], 'the work under a held key never runs');

        const tried = gate();
        const finish = gate();
        const order: string[] = [];
        const attempt = engine.tryCoordinate(key, async () => {
          tried.open();
          await finish.opened;
          await engine.query(insert, row('a', 'a'));
          order.push('attempt');
          return 'value';
        });
        let waiting: Promise<unknown> | undefined;
        try {
          await promptly(tried.opened, 'a free key');
          same(
            await promptly(
              engine.tryCoordinate(key, async () => 'second'),
              'a key an attempt holds'
            ),
            { held: false },
            'a key an attempt holds'
          );
          waiting = engine.coordinate(key, async () => {
            order.push('coordinate');
          });
        } finally {
          finish.open();
        }
        same(await attempt, { held: true, value: 'value' }, 'an attempt on a free key');
        await waiting;
        same(order, ['attempt', 'coordinate'], 'coordinate waits for the attempt');

        const reason = new Error('work failed');
        if (
          (await failure(() => engine.tryCoordinate(key, () => Promise.reject(reason)))) !== reason
        )
          throw new Error('the rejection of the work was replaced');
        same(
          await promptly(
            engine.tryCoordinate(
              key,
              async () => (await engine.query('SELECT id FROM engine_conformance_values')).rows
            ),
            'a key a failed attempt left'
          ),
          { held: true, value: [{ id: 'a' }] },
          'a failed attempt releases the key'
        );
      }
    },
    {
      name: 'stores the table it creates as the declaration describes it',
      async run(engine) {
        same(await engine.describe(values.name), [], 'a missing table has no columns');
        await create(engine);
        same(await schemaMismatches(engine, values), [], 'created table');
      }
    },
    {
      name: 'tells the columns the database generates from those a store writes',
      async run(engine) {
        let refused = false;
        try {
          engine.createTable(generated);
        } catch {
          refused = true;
        }
        same(refused, true, 'a generated column has no portable definition');
        await engine.query(
          `CREATE TABLE engine_conformance_generated (id TEXT PRIMARY KEY, amount INTEGER NOT NULL,
            doubled INTEGER GENERATED ALWAYS AS (amount * 2) STORED)`
        );
        same(await schemaMismatches(engine, generated), [], 'declared generated');
        const { doubled: _doubled, ...written } = generated.columns;
        same(
          await schemaMismatches(engine, {
            ...generated,
            columns: { ...written, doubled: { type: 'integer', nullable: true } }
          }),
          [
            `engine_conformance_generated.doubled is generated on ${engine.name} but declared otherwise`
          ],
          'declared written'
        );
        same(
          await schemaMismatches(engine, {
            ...generated,
            columns: { ...generated.columns, amount: { type: 'integer', generated: true } }
          }),
          [
            `engine_conformance_generated.amount is written on ${engine.name} but declared otherwise`
          ],
          'declared generated but written'
        );
        await engine.query('INSERT INTO engine_conformance_generated (id, amount) VALUES (?, ?)', [
          'a',
          3
        ]);
        same(
          (await engine.query('SELECT doubled FROM engine_conformance_generated')).rows,
          [{ doubled: 6 }],
          'generated value'
        );
      }
    },
    {
      name: 'returns every column type in the contract form',
      async run(engine) {
        await create(engine);
        await engine.query(insert, row('a', 'first'));
        const { rows } = await engine.query(
          'SELECT * FROM engine_conformance_values WHERE id = ?',
          ['a']
        );
        const stored = rows[0]!;
        same(stored['label'], 'first', 'text');
        same(stored['amount'], 7, 'integer');
        same(stored['ratio'], 1.5, 'real');
        same(stored['enabled'], 1, 'boolean');
        same(stored['seen_at'], '2026-01-02T03:04:05.678Z', 'timestamp');
        same(JSON.parse(String(stored['detail'])), { a: [1, '?'] }, 'json');
        same(stored['payload'], Uint8Array.of(0, 255, 16), 'blob');
      }
    },
    {
      name: 'runs the shared statement forms',
      async run(engine) {
        await create(engine);
        const inserted = await engine.query(`${insert} RETURNING id, label`, row('a', 'first'));
        same(inserted.rows, [{ id: 'a', label: 'first' }], 'RETURNING');
        same(inserted.changes, 0, 'changes of a statement that returns rows');
        const upserted = await engine.query(
          `${insert} ON CONFLICT (label) DO UPDATE SET amount = engine_conformance_values.amount + 1
           RETURNING id, amount`,
          row('b', 'first')
        );
        same(upserted.rows, [{ id: 'a', amount: 8 }], 'ON CONFLICT DO UPDATE');
        same((await engine.query(insert, row('c', 'second', 0))).changes, 1, 'changes of a write');
        const listed = await engine.query(
          `SELECT id, SUM(CASE WHEN enabled = ? THEN 1 ELSE 0 END) OVER () AS enabled_count,
                  'is it ?' AS quoted
             FROM engine_conformance_values ORDER BY id DESC LIMIT ?`,
          [1, 1]
        );
        same(listed.rows, [{ id: 'c', enabled_count: 1, quoted: 'is it ?' }], 'window aggregate');
        same(listed.changes, 0, 'changes of a read');
        const optional = (label: string | null) =>
          engine.query(
            'SELECT id FROM engine_conformance_values WHERE (CAST(? AS TEXT) IS NULL OR label = ?) ORDER BY id',
            [label, label]
          );
        same((await optional(null)).rows, [{ id: 'a' }, { id: 'c' }], 'an absent optional filter');
        same((await optional('second')).rows, [{ id: 'c' }], 'a present optional filter');
        const cleared = await engine.query(
          'UPDATE engine_conformance_values SET seen_at = COALESCE(?, seen_at), payload = NULL WHERE id = ? RETURNING seen_at, payload',
          [null, 'c']
        );
        same(
          cleared.rows,
          [{ seen_at: '2026-01-02T03:04:05.678Z', payload: null }],
          'COALESCE and NULL'
        );
      }
    },
    {
      name: 'commits a transaction whole or not at all',
      async run(engine) {
        await create(engine);
        const results = await engine.transaction([
          { sql: insert, params: row('a', 'first'), expectRows: 1 },
          { sql: 'SELECT id FROM engine_conformance_values', expectRows: 1 }
        ]);
        same(results[1]!.rows, [{ id: 'a' }], 'a batch sees its own writes');
        let code: unknown;
        try {
          await engine.transaction([
            { sql: insert, params: row('b', 'second') },
            {
              sql: 'UPDATE engine_conformance_values SET amount = 0 WHERE id = ?',
              params: ['missing'],
              expectRows: 1
            }
          ]);
        } catch (error) {
          code = (error as { code?: unknown }).code;
        }
        same(code, 'engine_expectation_failed', 'a failed guard');
        const { rows } = await engine.query('SELECT id FROM engine_conformance_values ORDER BY id');
        same(rows, [{ id: 'a' }], 'a failed batch leaves nothing behind');
      }
    },
    {
      name: 'stores decimals as canonical text and the declared indexes',
      async run(engine) {
        await open(engine);
        same(await schemaMismatches(engine, ledger), [], 'created table');
        same(
          await engine.indexes(ledger.name),
          [
            {
              name: 'engine_conformance_ledger_once',
              columns: ['owner', 'id'],
              unique: true,
              partial: false
            },
            {
              name: 'engine_conformance_ledger_owner',
              columns: ['owner', 'counter'],
              unique: false,
              partial: false
            }
          ],
          'indexes'
        );
        same(
          await schemaMismatches(engine, {
            ...ledger,
            indexes: [
              { name: 'engine_conformance_ledger_owner', columns: ['owner'] },
              { name: 'engine_conformance_ledger_absent', columns: ['owner'] }
            ]
          }),
          [
            'Index engine_conformance_ledger_owner is stored differently from its declaration',
            'Index engine_conformance_ledger_absent is declared but not stored'
          ],
          'index differences'
        );
        const balance = '-12345678901234567890123456.000000000010';
        const written = await engine.query(
          "UPDATE engine_conformance_ledger SET balance = ? WHERE id = 'a' RETURNING balance",
          [balance]
        );
        same(written.rows, [{ balance }], 'a decimal beyond float precision');
        const found = await engine.query(
          'SELECT id FROM engine_conformance_ledger WHERE balance = ?',
          [balance]
        );
        same(found.rows, [{ id: 'a' }], 'decimal equality');
        const zero = await engine.query(
          "UPDATE engine_conformance_ledger SET balance = ? WHERE id = 'a' RETURNING balance",
          ['0.000000000000']
        );
        same(zero.rows, [{ balance: '0.000000000000' }], 'a decimal keeps its scale');
      }
    },
    {
      name: 'gives an interactive transaction its own writes and commits them together',
      async run(engine) {
        await open(engine);
        const result = await engine.transact(async (tx) => {
          const before = Number(await counter(tx));
          await tx.query(setCounter, [before + 1]);
          const [inserted, listed] = await tx.transaction([
            { sql: add, params: ['b', 'b'], expectRows: 1 },
            { sql: 'SELECT id FROM engine_conformance_ledger ORDER BY id', expectRows: 2 }
          ]);
          same(inserted!.changes, 1, 'changes of a batched write');
          same(listed!.rows, [{ id: 'a' }, { id: 'b' }], 'a batch sees the transaction');
          return counter(tx);
        });
        same(result, 1, 'a read after a write in one transaction');
        same([await counter(engine), await ids(engine)], [1, 'a,b'], 'committed');
      }
    },
    {
      name: 'rolls an interactive transaction back when its work rejects',
      async run(engine) {
        await open(engine);
        const reason = new Error('work failed');
        const caught = await failure(() =>
          engine.transact(async (tx) => {
            await tx.query(setCounter, [5]);
            await tx.transaction([{ sql: add, params: ['b', 'b'] }]);
            throw reason;
          })
        );
        if (caught !== reason) throw new Error('the rejection of the work was replaced');
        same([await counter(engine), await ids(engine)], [0, 'a'], 'nothing is left');
      }
    },
    {
      name: 'serializes locked interactive transactions without a lost update',
      async run(engine) {
        await open(engine);
        const increment = () =>
          engine.transact(async (tx) => {
            await tx.lock('engine-conformance-counter');
            await tx.query(setCounter, [Number(await counter(tx)) + 1]);
          });
        await Promise.all(Array.from({ length: 8 }, increment));
        same(await counter(engine), 8, 'every increment counted');
      }
    },
    {
      name: 'undoes a failed batch alone when the work catches it, and everything when it does not',
      async run(engine) {
        await open(engine);
        const failing = [
          { sql: add, params: ['c', 'c'] },
          { sql: setCounter.replace("'a'", "'missing'"), params: [1], expectRows: 1 }
        ];
        await engine.transact(async (tx) => {
          await tx.query(add, ['b', 'b']);
          same(await codeOf(() => tx.transaction(failing)), 'engine_expectation_failed', 'guard');
          same(await ids(tx), 'a,b', 'the failed batch is undone inside the transaction');
          await tx.query(setCounter, [1]);
        });
        same([await counter(engine), await ids(engine)], [1, 'a,b'], 'the rest commits');
        same(
          await codeOf(() =>
            engine.transact(async (tx) => {
              await tx.query(add, ['d', 'd']);
              await tx.transaction(failing);
            })
          ),
          'engine_expectation_failed',
          'an uncaught guard'
        );
        same(await ids(engine), 'a,b', 'an uncaught failed batch rolls everything back');
      }
    },
    {
      name: 'rolls back a transaction whose statement failed even when the work catches it',
      async run(engine) {
        await open(engine);
        let first: unknown;
        const caught = await failure(() =>
          engine.transact(async (tx) => {
            await tx.query(setCounter, [1]);
            first = await failure(() => tx.query(add, ['a', 'a']));
            same(await codeOf(() => counter(tx)), 'engine_transaction_aborted', 'a later command');
          })
        );
        if (caught !== first) throw new Error('the transaction did not reject with the failure');
        same(await counter(engine), 0, 'nothing is left');
      }
    },
    {
      name: 'nests an interactive transaction as a savepoint',
      async run(engine) {
        await open(engine);
        const reason = new Error('inner failed');
        let outer: Parameters<Parameters<StorageEngine['transact']>[0]>[0] | undefined;
        await engine.transact(async (tx) => {
          outer = tx;
          await tx.query(add, ['b', 'b']);
          const caught = await failure(() =>
            tx.transact(async (inner) => {
              await inner.query(add, ['c', 'c']);
              same(await ids(inner), 'a,b,c', 'the inner transaction sees the outer one');
              same(await codeOf(() => ids(tx)), 'engine_transaction_reentered', 'the outer tx');
              throw reason;
            })
          );
          if (caught !== reason) throw new Error('the inner rejection was replaced');
          same(await ids(tx), 'a,b', 'only the inner transaction is undone');
          await tx.transact((inner) => inner.query(add, ['d', 'd']));
        });
        same(await ids(engine), 'a,b,d', 'the inner transaction commits with the outer one');
        same(await codeOf(() => ids(outer!)), 'engine_transaction_ended', 'a tx after its end');
        await failure(() =>
          engine.transact(async (tx) => {
            await tx.transact((inner) => inner.query(add, ['e', 'e']));
            throw reason;
          })
        );
        same(await ids(engine), 'a,b,d', 'the outer rollback discards the inner transaction');
      }
    },
    {
      name: 'keeps uncommitted writes from outside commands, which end after the transaction',
      async run(engine) {
        await open(engine);
        const order: string[] = [];
        let started!: () => void;
        const begun = new Promise<void>((resolve) => (started = resolve));
        const transaction = engine.transact(async (tx) => {
          await tx.query(setCounter, [1]);
          started();
          for (let step = 0; step < 5; step += 1) await counter(tx);
          await tx.query(setCounter, [2]);
          order.push('transaction');
        });
        await begun;
        const read = counter(engine);
        const write = engine
          .query("UPDATE engine_conformance_ledger SET counter = counter + 10 WHERE id = 'a'")
          .then(() => order.push('write'));
        await Promise.all([transaction, write]);
        const seen = await read;
        if (seen !== 0 && seen !== 2) throw new Error(`an outside read saw ${String(seen)}`);
        same(order, ['transaction', 'write'], 'the outside write waits');
        same(await counter(engine), 12, 'the outside write applies to the committed row');
      }
    },
    {
      name: 'ends a transaction whose work uses the engine instead of its tx',
      async run(engine) {
        await open(engine);
        const misuse = (inside: () => Promise<unknown>) =>
          codeOf(() =>
            engine.transact(async (tx) => {
              await tx.query(setCounter, [1]);
              await inside();
            })
          );
        const refused = ['engine_transaction_reentered', 'engine_transaction_stalled'];
        for (const inside of [
          () => counter(engine),
          () => engine.transact(async (tx) => counter(tx))
        ]) {
          const ended = await misuse(inside);
          if (!refused.includes(String(ended))) throw new Error(`rejected with ${String(ended)}`);
          same(await counter(engine), 0, 'nothing is left');
        }
      }
    },
    {
      name: 'holds a guarded row against another writer until the transaction ends',
      async run(engine) {
        await open(engine);
        const order: string[] = [];
        let started!: () => void;
        const begun = new Promise<void>((resolve) => (started = resolve));
        const transaction = engine.transact(async (tx) => {
          const [held] = await tx.guard([guardA]);
          same(held!.rows, [{ counter: 0 }], 'a guard returns its rows');
          started();
          for (let step = 0; step < 5; step += 1) await ids(tx);
          await tx.query(add, ['b', 'b']);
          order.push('transaction');
        });
        await begun;
        const write = engine
          .query("UPDATE engine_conformance_ledger SET counter = counter + 10 WHERE id = 'a'")
          .then(() => order.push('write'));
        await Promise.all([transaction, write]);
        same(order, ['transaction', 'write'], 'the writer waits');
        same([await counter(engine), await ids(engine)], [10, 'a,b'], 'both commit');
      }
    },
    {
      name: 'lets several transactions guard one row',
      async run(engine) {
        await open(engine);
        await Promise.all(
          ['b', 'c', 'd'].map((id) =>
            engine.transact(async (tx) => {
              await tx.guard([guardA]);
              await tx.query(add, [id, id]);
            })
          )
        );
        same(await ids(engine), 'a,b,c,d', 'every guarding transaction commits');
      }
    },
    {
      name: 'undoes a failed guard alone when the work catches it',
      async run(engine) {
        await open(engine);
        const absent = { ...guardA, params: ['missing'] };
        await engine.transact(async (tx) => {
          await tx.query(add, ['b', 'b']);
          same(
            await codeOf(() => tx.guard([guardA, absent])),
            'engine_expectation_failed',
            'a failed guard'
          );
          await tx.query(setCounter, [1]);
        });
        same([await counter(engine), await ids(engine)], [1, 'a,b'], 'the rest commits');
        same(
          await codeOf(() =>
            engine.transact(async (tx) => {
              await tx.query(add, ['c', 'c']);
              await tx.guard([absent]);
            })
          ),
          'engine_expectation_failed',
          'an uncaught failed guard'
        );
        same(await ids(engine), 'a,b', 'an uncaught failed guard rolls everything back');
      }
    },
    {
      name: 'refuses a guard that is not a plain select of one table',
      async run(engine) {
        await open(engine);
        const table = 'engine_conformance_ledger';
        await engine.transact(async (tx) => {
          for (const sql of [
            `SELECT COUNT(*) FROM ${table}`,
            `SELECT DISTINCT owner FROM ${table}`,
            `SELECT l.id FROM ${table} l JOIN ${table} r ON r.id = l.id`,
            `SELECT l.id FROM ${table} l, ${table} r`,
            `SELECT id FROM ${table} WHERE id IN (SELECT id FROM ${table})`,
            `SELECT id FROM ${table} ORDER BY id LIMIT 1`,
            `SELECT id FROM ${table} WHERE id = 'a' FOR UPDATE`,
            `SELECT id FROM ${table} -- WHERE id = 'a'`,
            `UPDATE ${table} SET counter = 9 WHERE id = 'a' RETURNING id`
          ])
            same(
              await codeOf(() => tx.guard([{ sql, expectRows: 1 }])),
              'engine_guard_refused',
              sql
            );
          await tx.guard([
            {
              sql: `SELECT * FROM ${table} AS l WHERE l.owner = 'a' AND l.id <> ';'`,
              expectRows: 1
            }
          ]);
          await tx.query(add, ['b', 'b']);
        });
        same([await counter(engine), await ids(engine)], [0, 'a,b'], 'the transaction goes on');
      }
    },
    {
      name: 'keeps a namespaced lock of the outermost transaction through a nested failure',
      async run(engine) {
        await open(engine);
        const increment = () =>
          engine.transact(async (tx) => {
            await tx.lock('monthly-budget/engine-conformance');
            await failure(() =>
              tx.transact(async (inner) => {
                await inner.query(setCounter, [-1]);
                throw new Error('inner failed');
              })
            );
            await tx.query(setCounter, [Number(await counter(tx)) + 1]);
          });
        await Promise.all(Array.from({ length: 8 }, increment));
        same(await counter(engine), 8, 'every increment counted');
      }
    },
    {
      name: 'runs a commit check last inside every outermost commit of its work',
      async run(engine) {
        await open(engine);
        if (!(await runsCommitChecks(engine))) return;
        const seen: string[] = [];
        const outer: CommitCheck = async (tx) => {
          await tx.guard([guardA]);
          seen.push(`outer:${await ids(tx)}`);
        };
        const inner: CommitCheck = async (tx) => {
          await tx.lock('engine-conformance-check');
          seen.push(`inner:${await ids(tx)}`);
        };
        await engine.withCommitCheck(outer, () =>
          engine.withCommitCheck(inner, async () => {
            await engine.transact(async (tx) => {
              await tx.query(add, ['b', 'b']);
              await tx.transact((nested) => nested.query(add, ['c', 'c']));
              seen.push('work');
            });
            await engine.transaction([{ sql: add, params: ['d', 'd'] }]);
            await engine.query(add, ['e', 'e']);
          })
        );
        same(
          seen,
          ['work', 'outer:a,b,c', 'inner:a,b,c', 'outer:a,b,c,d', 'inner:a,b,c,d'],
          'each check once per outermost commit, after its work, outermost first'
        );
        await engine.transact((tx) => tx.query(add, ['f', 'f']));
        same([seen.length, await ids(engine)], [5, 'a,b,c,d,e,f'], 'work outside runs none');
        await engine.transact((tx) =>
          engine.withCommitCheck(inner, () => tx.query(add, ['g', 'g']))
        );
        same(seen.slice(5), ['inner:a,b,c,d,e,f,g'], 'a check installed inside a transaction');
      }
    },
    {
      name: 'rolls back the whole transaction when its commit check rejects',
      async run(engine) {
        await open(engine);
        if (!(await runsCommitChecks(engine))) return;
        const reason = new Error('check refused');
        let checked = 0;
        const refuse: CommitCheck = async (tx) => {
          checked += 1;
          await tx.query(setCounter, [9]);
          throw reason;
        };
        const caught = await failure(() =>
          engine.withCommitCheck(refuse, () =>
            engine.transact(async (tx) => {
              await tx.query(add, ['b', 'b']);
              await tx.transact((nested) => nested.query(setCounter, [1]));
            })
          )
        );
        const batch = await failure(() =>
          engine.withCommitCheck(refuse, () =>
            engine.transaction([{ sql: add, params: ['c', 'c'] }])
          )
        );
        if (caught !== reason || batch !== reason)
          throw new Error('the rejection of the check was replaced');
        const work = new Error('work failed');
        await failure(() =>
          engine.withCommitCheck(refuse, () =>
            engine.transact(async () => {
              throw work;
            })
          )
        );
        same([checked, await counter(engine), await ids(engine)], [2, 0, 'a'], 'nothing commits');
      }
    },
    {
      name: 'stores dates as calendar-day text that orders as the days do',
      async run(engine) {
        await engine.transaction(engine.createTable(days).map((sql) => ({ sql })));
        same(await schemaMismatches(engine, days), [], 'created table');
        const put = 'INSERT INTO engine_conformance_days (id, day) VALUES (?, ?)';
        const first = await engine.query(`${put} RETURNING day`, ['a', '2026-03-01']);
        same(first.rows, [{ day: '2026-03-01' }], 'a date');
        await engine.query(put, ['b', '2025-12-31']);
        await engine.query(put, ['c', '2024-02-29']);
        await engine.query(put, ['d', null]);
        const ordered = await engine.query(
          'SELECT id, day FROM engine_conformance_days WHERE day IS NOT NULL ORDER BY day DESC'
        );
        same(
          ordered.rows,
          [
            { id: 'a', day: '2026-03-01' },
            { id: 'b', day: '2025-12-31' },
            { id: 'c', day: '2024-02-29' }
          ],
          'date order'
        );
        const within = await engine.query(
          'SELECT id FROM engine_conformance_days WHERE day >= ? AND day < ? ORDER BY day',
          ['2024-02-29', '2026-03-01']
        );
        same(within.rows, [{ id: 'c' }, { id: 'b' }], 'a date range');
        const latest = await engine.query(
          'SELECT MAX(day) AS latest FROM engine_conformance_days WHERE day <> ?',
          ['2026-03-01']
        );
        same(latest.rows, [{ latest: '2025-12-31' }], 'the latest date');
        for (const day of ['2025-02-29', '2026-13-01', 'not a date'])
          await failure(() => engine.transaction([{ sql: put, params: ['e', day] }]));
        same(
          (await engine.query('SELECT id FROM engine_conformance_days WHERE id = ?', ['e'])).rows,
          [],
          'a day that does not exist is refused'
        );
      }
    },
    {
      name: 'reads one clock as ISO-8601 UTC, inside a transaction too',
      async run(engine) {
        const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
        const before = await engine.now();
        const inside = await engine.transact((tx) => tx.now());
        const after = await engine.now();
        for (const value of [before, inside, after])
          if (!iso.test(value) || new Date(value).toISOString() !== value)
            throw new Error(`Not an ISO-8601 UTC instant: ${JSON.stringify(value)}`);
        if (!(before <= inside && inside <= after))
          throw new Error(`The clock went back: ${before}, ${inside}, ${after}`);
      }
    },
    {
      name: 'owns exactly the rows of its execution scope',
      async run(engine) {
        const scope = engine.executionScope;
        if (scope !== null && (typeof scope !== 'string' || scope === ''))
          throw new Error(`An execution scope is null or a name, not ${JSON.stringify(scope)}`);
        await engine.transaction(engine.createTable(scoped).map((sql) => ({ sql })));
        const put = 'INSERT INTO engine_conformance_scoped (id, execution_scope) VALUES (?, ?)';
        await engine.query(put, ['mine', scope]);
        await engine.query(put, ['other', `${scope ?? ''}-other`]);
        if (scope !== null) await engine.query(put, ['unscoped', null]);
        same(
          (
            await engine.query(
              'SELECT execution_scope FROM engine_conformance_scoped WHERE id = ?',
              ['mine']
            )
          ).rows,
          [{ execution_scope: scope }],
          'the scope it writes'
        );
        const owns = ownsExecution(engine, 'execution_scope');
        same(
          (
            await engine.query(
              `SELECT id FROM engine_conformance_scoped WHERE ${owns.sql} ORDER BY id`,
              owns.params
            )
          ).rows,
          [{ id: 'mine' }],
          'the rows it owns'
        );
        const selected = ownsExecution(engine, 's.execution_scope');
        same(
          (
            await engine.query(
              `SELECT s.id, ${selected.sql} AS owned FROM engine_conformance_scoped s ORDER BY s.id`,
              selected.params
            )
          ).rows,
          [
            { id: 'mine', owned: 1 },
            { id: 'other', owned: 0 },
            ...(scope === null ? [] : [{ id: 'unscoped', owned: 0 }])
          ],
          'ownership is true or false, never NULL'
        );
      }
    },
    {
      name: 'commits a capability result together with the resource writes that joined it',
      async run(engine) {
        await open(engine);
        const writer = { runId: 'run', callId: 'call', attemptId: 'attempt', writerFence: 'fence' };
        let ran = false;
        const first = await failure(() =>
          engine.resourceResult('capability', writer, async (tx) => {
            ran = true;
            const atomic = await engine.resourceMutation(
              'capability',
              writer,
              async (inner, joined) => {
                await inner.query(add, ['b', 'b']);
                return joined;
              }
            );
            same(atomic, true, 'a mutation inside the result joins it');
            await tx.query(setCounter, [1]);
            throw new Error('recorded');
          })
        );
        if ((first as { code?: unknown }).code === 'engine_resource_result_unavailable') {
          same(ran, false, 'an engine without the result never runs its work');
          let mutated = false;
          const mutation = await failure(() =>
            engine.resourceMutation('capability', writer, async () => {
              mutated = true;
            })
          );
          same(
            (mutation as { code?: unknown }).code,
            'engine_resource_result_unavailable',
            'an engine without resourceResult also refuses resourceMutation'
          );
          same(mutated, false, 'a refused resourceMutation never runs its work');
          return;
        }
        same((first as Error).message, 'recorded', 'the rejection of the work');
        same(
          [await counter(engine), await ids(engine)],
          [0, 'a'],
          'a rejected result keeps nothing'
        );
        same(
          await engine.resourceResult('capability', writer, async (tx) => {
            await engine.resourceMutation('capability', { ...writer }, async (inner) => {
              await inner.query(add, ['b', 'b']);
            });
            await tx.query(setCounter, [1]);
            return 'committed';
          }),
          'committed',
          'the value of the work'
        );
        same([await counter(engine), await ids(engine)], [1, 'a,b'], 'committed together');
        const unjoined = await failure(() =>
          engine.resourceResult('capability', writer, async (tx) => {
            await tx.query(setCounter, [2]);
          })
        );
        same((unjoined as Error).message, 'resource_transaction_not_joined', 'an unjoined result');
        same(await counter(engine), 1, 'an unjoined result records nothing');
        const refused: string[] = [];
        const mismatched = await failure(() =>
          engine.resourceResult('capability', writer, async (tx) => {
            for (const [capability, other] of [
              ['other', writer],
              ['capability', { ...writer, writerFence: 'stale' }],
              ['capability', { ...writer, attemptId: 'other' }],
              ['capability', undefined]
            ] as const)
              refused.push(
                (
                  (await failure(() =>
                    engine.resourceMutation(capability, other, async (inner) => {
                      await inner.query(add, ['c', 'c']);
                    })
                  )) as Error
                ).message
              );
            await tx.query(setCounter, [3]);
          })
        );
        same(refused, Array(4).fill('resource_transaction_mismatch'), 'another writer is refused');
        same((mismatched as Error).message, 'resource_transaction_not_joined', 'and joins nothing');
        same(
          [await counter(engine), await ids(engine)],
          [1, 'a,b'],
          'a refused writer writes nothing'
        );
        same(
          await engine.resourceMutation('capability', writer, async (inner, atomic) => {
            await inner.query(add, ['d', 'd']);
            return atomic;
          }),
          false,
          'a mutation outside any result is not atomic'
        );
        same(await ids(engine), 'a,b,d', 'and commits on its own');
        const seen: [EngineValue | undefined, string][] = [];
        await engine.resourceResult('capability', writer, async (tx) => {
          const atomic = await engine.withCommitCheck(
            async (checkTx) => {
              seen.push([await counter(checkTx), await ids(checkTx)]);
            },
            () =>
              engine.resourceMutation('capability', writer, async (inner, joined) => {
                await inner.query(add, ['e', 'e']);
                return joined;
              })
          );
          same(atomic, true, 'withCommitCheck inside resourceResult preserves the resource scope');
          await tx.query(setCounter, [2]);
        });
        same(
          seen,
          [[2, 'a,b,d,e']],
          'the commit check sees both resourceMutation and result writes'
        );
        same([await counter(engine), await ids(engine)], [2, 'a,b,d,e'], 'committed with check');
        const denied = await failure(() =>
          engine.resourceResult('capability', writer, async (tx) => {
            await engine.withCommitCheck(
              async () => {
                throw new Error('denied');
              },
              () =>
                engine.resourceMutation('capability', writer, async (inner, joined) => {
                  same(joined, true, 'a rejecting commit check still preserves the resource scope');
                  await inner.query(add, ['f', 'f']);
                })
            );
            await tx.query(setCounter, [3]);
          })
        );
        same((denied as Error).message, 'denied', 'a rejecting commit check aborts the result');
        same(
          [await counter(engine), await ids(engine)],
          [2, 'a,b,d,e'],
          'a rejecting commit check rolls back both resourceMutation and result writes'
        );
      }
    }
  ];
}
