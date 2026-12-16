import { AsyncLocalStorage } from 'node:async_hooks';
import pg, { type CustomTypesConfig, type Pool, type PoolClient, type QueryResult } from 'pg';
import {
  StorageEngineError,
  createTableSql,
  groupIndexes,
  holdUnavailable,
  resourceResultUnavailable,
  transactionScope,
  type ColumnType,
  type CommitCheck,
  type CommitFence,
  type CoordinateAttempt,
  type EngineResult,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction,
  type TransactionConnection
} from './engine.js';
import {
  pgCommitBody,
  pgCoordinatedTransaction,
  pgExecutor,
  pgHasOpenTransaction,
  pgResourceMutation,
  pgResourceResult,
  pgTransaction,
  pgTryCoordinatedTransaction,
  requirePgResourceResult,
  withPgCommitCheck
} from './pg-transaction.js';

const CREATED: Record<ColumnType, string> = {
  text: 'text',
  integer: 'bigint',
  real: 'double precision',
  boolean: 'boolean',
  timestamp: 'timestamptz',
  json: 'jsonb',
  blob: 'bytea',
  decimal: 'numeric',
  date: 'date'
};

/** Native types an existing column may have for each declared type. */
const STORED: Record<ColumnType, readonly string[]> = {
  text: ['text', 'character varying', 'uuid'],
  integer: ['bigint', 'integer', 'smallint'],
  real: ['double precision', 'real', 'numeric'],
  boolean: ['boolean'],
  timestamp: ['timestamp with time zone'],
  json: ['jsonb', 'json'],
  blob: ['bytea'],
  decimal: ['numeric'],
  date: ['date']
};

const INT8 = 20;
const NUMERIC = 1700;
const DATE = 1082;

// Preserve JSON scalars before pg can turn JSON null and SQL NULL into the same value.
const engineTypes: CustomTypesConfig = {
  getTypeParser(oid, format) {
    if (oid === pg.types.builtins.JSON || oid === pg.types.builtins.JSONB)
      return (value: string) => value;
    return pg.types.getTypeParser(oid, format);
  }
};

/** Rewrites the contract's `?` parameters to `$n`, leaving quoted text and comments alone. */
export function numberedParameters(sql: string): string {
  let out = '';
  let count = 0;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (char === "'" || char === '"') {
      let end = index + 1;
      while (end < sql.length && (sql[end] !== char || sql[end + 1] === char))
        end += sql[end] === char ? 2 : 1;
      out += sql.slice(index, end + 1);
      index = end;
    } else if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index);
      out += sql.slice(index, end < 0 ? sql.length : end);
      index = end < 0 ? sql.length : end - 1;
    } else out += char === '?' ? `$${++count}` : char;
  }
  return out;
}

function contractValue(value: unknown, type: number, sized: boolean): EngineValue {
  if (value === null || value === undefined) return null;
  // A numeric with a declared scale is a decimal column: its text is the value.
  if (type === NUMERIC && sized) return value as string;
  // node-postgres reads a date as local midnight of its calendar day.
  if (type === DATE && value instanceof Date)
    return [
      String(value.getFullYear()).padStart(4, '0'),
      String(value.getMonth() + 1).padStart(2, '0'),
      String(value.getDate()).padStart(2, '0')
    ].join('-');
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  // PostgreSQL returns counts and sums as text; SQLite returns numbers.
  if (typeof value === 'string' && (type === INT8 || type === NUMERIC)) {
    const number = Number(value);
    return Number.isSafeInteger(number) || String(number) === value ? number : value;
  }
  return value as string | number;
}

function contractResult(result: QueryResult): EngineResult {
  const fields = result.fields ?? [];
  const types = new Map(fields.map((field) => [field.name, field]));
  return {
    rows: result.rows.map((row: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(row).map(([name, value]) => [
          name,
          contractValue(
            value,
            types.get(name)?.dataTypeID ?? 0,
            (types.get(name)?.dataTypeModifier ?? -1) !== -1
          )
        ])
      )
    ),
    changes: fields.length > 0 || result.rows.length > 0 ? 0 : (result.rowCount ?? 0)
  };
}

function run(
  executor: Pool | PoolClient,
  sql: string,
  params: readonly EngineValue[] = []
): Promise<QueryResult> {
  return executor.query(
    { text: numberedParameters(sql), types: engineTypes },
    params.map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value))
  );
}

async function detachedTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  isolation: 'default' | 'snapshot' = 'default'
): Promise<T> {
  const client = await pool.connect();
  try {
    // A snapshot may still need FOR SHARE to guard live authorization.
    await client.query(
      isolation === 'snapshot' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN'
    );
    const result = await pgCommitBody(pool, client, () => work(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function batch(
  client: PoolClient,
  statements: readonly EngineStatement[]
): Promise<EngineResult[]> {
  const results: EngineResult[] = [];
  for (const statement of statements) {
    const result = await run(client, statement.sql, statement.params);
    if (statement.expectRows !== undefined && result.rowCount !== statement.expectRows)
      throw new StorageEngineError(
        'engine_expectation_failed',
        `Expected ${statement.expectRows} rows, got ${result.rowCount}`
      );
    results.push(contractResult(result));
  }
  return results;
}

/**
 * A share lock on every returned row, held until the transaction ends or a
 * savepoint that encloses the statement is rolled back.
 */
function shareGuards(
  client: PoolClient,
  guards: readonly EngineStatement[]
): Promise<EngineResult[]> {
  return batch(
    client,
    guards.map((guard) => ({ ...guard, sql: `${guard.sql} FOR SHARE` }))
  );
}

/**
 * Namespaces whose earlier writers exclude each other with an advisory key
 * the engine lock does not share. Processes of the previous release and the
 * maintenance scripts still take only that lock, so the engine takes it as
 * well for a key `<namespace>/<rest>`, in `tx.lock` and in `coordinate`
 * alike. This list belongs to the module, not to an engine instance: an
 * engine built without it would stop excluding those writers.
 */
const LEGACY_LOCK_NAMESPACES: readonly {
  readonly name: string;
  readonly of: string;
  readonly params: (namespace: string, rest: string) => string[];
}[] = [
  {
    name: 'monthly-budget',
    of: 'hashtext($1), hashtext($2)',
    params: (namespace, rest) => [namespace, rest]
  },
  {
    name: 'org-sync',
    of: "hashtext('org-sync:' || $1)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'personal-register',
    of: "hashtext('personal-register:' || $1)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'identity-local-default',
    of: "hashtext('identity-local-default')",
    params: () => []
  },
  {
    name: 'resource-budget',
    of: 'hashtextextended(current_schema() || $1,0)',
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'credential',
    of: "hashtextextended(current_schema() || ':credential:' || $1,0)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'artifact',
    of: "hashtextextended(current_schema() || ':artifact:' || $1,0)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'artifact-deployment',
    of: "hashtextextended(current_schema() || ':deployment:' || $1,0)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'usage-nonmodel',
    of: "hashtextextended(current_schema() || ':usage:nonmodel:' || $1,0)",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'peer-grant',
    of: 'hashtextextended($1,0)',
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'session-fork',
    of: 'hashtext($1), hashtext($2)',
    params: (namespace, rest) => [namespace, rest]
  },
  {
    name: 'session-import',
    of: 'hashtext($1), hashtext($2)',
    params: (namespace, rest) => [namespace, rest]
  },
  {
    name: 'session-goal',
    of: 'hashtext($1), hashtext($2)',
    params: (namespace, rest) => [namespace, rest]
  },
  {
    name: 'resident-agent',
    of: 'hashtext($1), hashtext($2)',
    params: (_namespace, rest) => {
      const [tenant, ...key] = JSON.parse(rest) as string[];
      return ['resident-agent:' + tenant, JSON.stringify(key)];
    }
  },
  {
    name: 'session-management',
    of: 'hashtextextended($1,0)',
    params: (_namespace, rest) => [rest]
  },
  {
    // `<tenant>:<source kind>/<source id>`; the source id may contain `/`.
    name: 'session-alias',
    of: 'hashtext($1), hashtext($2)',
    params: (_namespace, rest) => {
      const split = rest.indexOf('/');
      return [rest.slice(0, split), rest.slice(split + 1)];
    }
  },
  {
    // `<tenant> <owner> <document>`: the first 8 bytes of its sha256, signed.
    name: 'document',
    of: "('x' || substr(encode(sha256(convert_to($1,'UTF8')),'hex'),1,16))::bit(64)::bigint",
    params: (_namespace, rest) => [rest]
  },
  {
    name: 'plugin-lifecycle',
    of: "hashtextextended(jsonb_build_array('plugin-lifecycle', $1::text)::text, 0)",
    params: (_namespace, rest) => [rest]
  },
  {
    // A JSON array of the tenant, source namespace and package key.
    name: 'plugin-install',
    of: 'hashtextextended(jsonb_build_array($1::text, $2::text, $3::text)::text, 0)',
    params: (_namespace, rest) => JSON.parse(rest) as string[]
  },
  {
    // A JSON object of the tenant and owner.
    name: 'file-catalog',
    of: 'hashtextextended($1,0)',
    params: (_namespace, rest) => [rest]
  },
  {
    // A JSON array of the tenant and installation.
    name: 'standard-release',
    of: "hashtextextended(jsonb_build_array('standard-release', $1::text, $2::text)::text, 0)",
    params: (_namespace, rest) => JSON.parse(rest) as string[]
  },
  {
    // A JSON array of the actor and command key.
    name: 'project-command',
    of: 'hashtextextended($1,0)',
    params: (_namespace, rest) => [rest]
  },
  {
    // One lock for every dispatch claim, whatever the rest of the key.
    name: 'run-dispatch-fair',
    of: "hashtextextended(current_schema() || ':run-dispatch-fair',0)",
    params: () => []
  },
  {
    // One lock for every input admission, whatever the rest of the key.
    name: 'input-admission',
    of: "hashtextextended(current_schema() || ':input-admission',0)",
    params: () => []
  }
];

function legacyLock(key: string): { of: string; params: string[] } | undefined {
  const legacy = LEGACY_LOCK_NAMESPACES.find(({ name }) => key.startsWith(`${name}/`));
  return (
    legacy && {
      of: legacy.of,
      params: legacy.params(legacy.name, key.slice(legacy.name.length + 1))
    }
  );
}

/** Always the legacy lock first, so two holders never wait for each other. */
async function advisoryLock(client: PoolClient, key: string): Promise<void> {
  for (const lock of sessionLocks(key))
    await client.query(`SELECT pg_advisory_xact_lock(${lock.of})`, lock.params);
}

/**
 * Takes every advisory lock of `key` for the transaction when none is held
 * elsewhere, and otherwise none: rolling back to the savepoint releases the
 * ones it took.
 */
async function tryAdvisoryLock(client: PoolClient, key: string): Promise<boolean> {
  await client.query('SAVEPOINT keeco_engine_try');
  let taken = true;
  try {
    for (const lock of sessionLocks(key)) {
      const { rows } = await client.query(
        `SELECT pg_try_advisory_xact_lock(${lock.of}) AS held`,
        lock.params
      );
      if (rows[0]?.held !== true) {
        taken = false;
        break;
      }
    }
    if (!taken) await client.query('ROLLBACK TO SAVEPOINT keeco_engine_try');
    await client.query('RELEASE SAVEPOINT keeco_engine_try');
    return taken;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT keeco_engine_try').catch(() => undefined);
    await client.query('RELEASE SAVEPOINT keeco_engine_try').catch(() => undefined);
    throw error;
  }
}

const executionScopes = new WeakMap<object, string | null>();

/** Records the execution scope `createPool` gives every connection of a pool. */
export function bindExecutionScope(target: Pool | PoolClient, scope: string | null): void {
  executionScopes.set(target, scope);
}

function executionScopeOf(target: Pool | PoolClient): string | null {
  return executionScopes.get(target) ?? null;
}

const NOW = `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`;

function connection(client: PoolClient): TransactionConnection {
  return {
    now: async () => String((await client.query(NOW)).rows[0].now),
    query: async (sql, params) => contractResult(await run(client, sql, params)),
    batch: (statements) => batch(client, statements),
    lock: (key) => advisoryLock(client, key),
    guard: (statements) => shareGuards(client, statements)
  };
}

async function savepointBatch(
  client: PoolClient,
  statements: readonly EngineStatement[]
): Promise<EngineResult[]> {
  await client.query('SAVEPOINT keeco_engine_batch');
  try {
    const results = await batch(client, statements);
    await client.query('RELEASE SAVEPOINT keeco_engine_batch');
    return results;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT keeco_engine_batch').catch(() => undefined);
    throw error;
  }
}

const turns = new WeakMap<PoolClient, Promise<unknown>>();

/** One connection runs one engine command or savepoint at a time, in call order. */
function inTurn<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  const result = (turns.get(client) ?? Promise.resolve()).then(work);
  turns.set(
    client,
    result.catch(() => undefined)
  );
  return result;
}

/** The engines whose open transaction encloses the caller. */
const enclosing = new AsyncLocalStorage<readonly { holder: object; open: boolean }[]>();

function refuseInside(holder: object): void {
  if (enclosing.getStore()?.some((scope) => scope.open && scope.holder === holder))
    throw new StorageEngineError(
      'engine_transaction_reentered',
      'Inside a transaction, use its tx instead of the engine'
    );
}

async function enclosed<T>(holders: readonly object[], work: () => Promise<T>): Promise<T> {
  const scopes = holders.map((holder) => ({ holder, open: true }));
  try {
    return await enclosing.run([...(enclosing.getStore() ?? []), ...scopes], work);
  } finally {
    for (const scope of scopes) scope.open = false;
  }
}

/** A transaction on a connection that is already inside one: a savepoint of it. */
function savepoint<T>(
  client: PoolClient,
  holders: readonly object[],
  work: (tx: StorageTransaction) => Promise<T>
): Promise<T> {
  return inTurn(client, () =>
    enclosed(holders, () => transactionScope(connection(client), (tx) => tx.transact(work)))
  );
}

/** Installs `check` for every commit on `pool`, which `pgCommitBody` runs before COMMIT. */
function poolCommitCheck<T>(pool: Pool, check: CommitCheck, work: () => Promise<T>): Promise<T> {
  return withPgCommitCheck(pool, (client) => transactionScope(connection(client), check), work);
}

function engineOver(
  commands: Pick<
    StorageEngine,
    | 'query'
    | 'transaction'
    | 'transact'
    | 'coordinate'
    | 'tryCoordinate'
    | 'withCommitCheck'
    | 'executionScope'
  > &
    Partial<
      Pick<StorageEngine, 'holdRows' | 'resourceResult' | 'resourceMutation' | 'readSnapshot'>
    >
): StorageEngine {
  return {
    name: 'postgres',
    holdRows: holdUnavailable,
    resourceResult: resourceResultUnavailable,
    resourceMutation: resourceResultUnavailable,
    ...commands,
    now: async () => String((await commands.query(NOW)).rows[0]!['now']),
    async describe(table) {
      const { rows } = await commands.query(
        `SELECT column_name, data_type, is_nullable, numeric_precision, numeric_scale, is_generated,
                EXISTS (
                  SELECT 1 FROM pg_constraint p
                   WHERE p.contype = 'p' AND p.conrelid = to_regclass(format('%I.%I', c.table_schema, c.table_name))
                     AND c.ordinal_position = ANY(p.conkey)
                ) AS is_primary
           FROM information_schema.columns c
          WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`,
        [table]
      );
      return rows.map((row) => ({
        name: String(row['column_name']),
        native: String(row['data_type']),
        nullable: row['is_nullable'] === 'YES',
        ...(row['is_primary'] ? { primaryKey: true as const } : {}),
        ...(row['data_type'] === 'numeric' && row['numeric_scale'] !== null
          ? { precision: Number(row['numeric_precision']), scale: Number(row['numeric_scale']) }
          : {}),
        ...(row['is_generated'] === 'ALWAYS' ? { generated: true as const } : {})
      }));
    },
    async indexes(table, options) {
      const { rows } = await commands.query(
        `SELECT i.relname AS name, x.indisunique AS is_unique,
                x.indpred IS NOT NULL AS partial, a.attname AS column_name
           FROM pg_index x
           JOIN pg_class t ON t.oid = x.indrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
           JOIN pg_class i ON i.oid = x.indexrelid
          CROSS JOIN LATERAL unnest(x.indkey::smallint[]) WITH ORDINALITY AS k(attnum, position)
           LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
          WHERE n.nspname = current_schema() AND t.relname = ?
            AND k.position <= x.indnkeyatts
            AND x.indisvalid
            AND (? = 1 OR NOT EXISTS (
              SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.contype IN ('p', 'u', 'x')
            ))
          ORDER BY i.relname, k.position`,
        [table, options?.includeConstraints ? 1 : 0]
      );
      return groupIndexes(rows);
    },
    stores: (type, native) => STORED[type].includes(native),
    createTable: (table) =>
      createTableSql(table, (column) =>
        column.type === 'decimal'
          ? `numeric(${column.precision}, ${column.scale})`
          : CREATED[column.type]
      )
  };
}

/**
 * PostgreSQL behind the engine contract. Statements join the pool's ambient
 * transaction; a `detached` engine never does, so what it writes survives the
 * rollback of the request that caused it. A joined `transact` is a savepoint,
 * and the commit checks run where `pgTransaction` commits the ambient one.
 */
export function postgresEngine(pool: Pool, options: { detached?: boolean } = {}): StorageEngine {
  const holder: object = options.detached ? {} : pool;
  const ambient = (): PoolClient | undefined => {
    refuseInside(holder);
    const executor = options.detached ? pool : pgExecutor(pool);
    return executor === pool ? undefined : (executor as PoolClient);
  };
  return engineOver({
    executionScope: executionScopeOf(pool),
    async query(sql, params) {
      const client = ambient();
      return contractResult(
        await (client ? inTurn(client, () => run(client, sql, params)) : run(pool, sql, params))
      );
    },
    async transaction(statements) {
      const client = ambient();
      if (options.detached) return detachedTransaction(pool, (owned) => batch(owned, statements));
      const joined = () => pgTransaction(pool, (owned) => batch(owned, statements));
      return client ? inTurn(client, joined) : joined();
    },
    async transact(work) {
      const client = ambient();
      if (client) return savepoint(client, [holder, client], work);
      const begin = options.detached ? detachedTransaction : pgTransaction;
      return begin(pool, (owned) =>
        enclosed([holder], () => transactionScope(connection(owned), work))
      );
    },
    async readSnapshot(work) {
      refuseInside(holder);
      refuseInside(pool);
      if (pgExecutor(pool) !== pool || pgHasOpenTransaction(pool))
        throw new StorageEngineError(
          'engine_transaction_reentered',
          'A snapshot requires a new transaction'
        );
      return detachedTransaction(
        pool,
        (owned) => enclosed([holder, pool, owned], () => transactionScope(connection(owned), work)),
        'snapshot'
      );
    },
    withCommitCheck: (check, work) => poolCommitCheck(pool, check, work),
    // Atop the pool's own result protocol, which resource owners not yet on an engine also join.
    ...(options.detached
      ? {}
      : ({
          async resourceResult(capability, writer, work) {
            refuseInside(holder);
            return pgResourceResult(pool, capability, writer, () =>
              transactionScope(connection(pgExecutor(pool) as PoolClient), work)
            );
          },
          async resourceMutation(capability, writer, work) {
            refuseInside(holder);
            return pgResourceMutation(pool, capability, writer, (client) => {
              let atomic = true;
              try {
                requirePgResourceResult();
              } catch {
                atomic = false;
              }
              return savepoint(client, [holder, client], (tx) => work(tx, atomic));
            });
          }
        } satisfies Pick<StorageEngine, 'resourceResult' | 'resourceMutation'>)),
    async coordinate(key, work) {
      refuseInside(holder);
      return pgCoordinatedTransaction(pool, key, work, (client) => advisoryLock(client, key));
    },
    async tryCoordinate(key, work) {
      refuseInside(holder);
      return pgTryCoordinatedTransaction(
        pool,
        key,
        () => work(),
        (client) => inTurn(client, () => tryAdvisoryLock(client, key))
      );
    }
  });
}

/** The advisory locks of `key`, the legacy one first as `advisoryLock` takes them. */
function sessionLocks(key: string): readonly { of: string; params: string[] }[] {
  const legacy = legacyLock(key);
  // Artifact owners are schema-local, including when importing identical built-in content.
  const of =
    key.startsWith('artifact/') || key.startsWith('artifact-deployment/')
      ? 'hashtextextended(jsonb_build_array(current_schema(), $1::text)::text,0)'
      : 'hashtextextended($1,0)';
  return [...(legacy ? [legacy] : []), { of, params: [key] }];
}

const keyedRowHolds = new WeakMap<Pool, number>();

interface LockSession {
  readonly client: Promise<PoolClient>;
  users: number;
  /** A lock command failed or the connection ended. Its locks can no longer be trusted. */
  lost: boolean;
  released?: boolean;
  readonly ended: () => void;
}

/**
 * A detached engine whose `coordinate` holds the key without a transaction:
 * every statement `work` issues commits on its own, on this engine and on any
 * other, and none of them waits on the holder for a connection. All the keys
 * this engine holds are session locks on one connection, borrowed while any
 * is held, so holders never exhaust the pool between them.
 *
 * A key is lost with that connection while `work` goes on. From then on this
 * engine refuses `work`'s statements with `engine_coordination_lost` and rolls
 * back its open transactions; a store still guards what it finally writes, as
 * `coordinate` requires, because a dead connection can go unnoticed for a while.
 */
export function postgresIsolatedEngine(pool: Pool): StorageEngine {
  const holder = {};
  const fenced = new AsyncLocalStorage<readonly LockSession[]>();
  const lostKey = () =>
    new StorageEngineError(
      'engine_coordination_lost',
      'The coordinated key was lost with its connection'
    );
  const refuseLost = () => {
    if (fenced.getStore()?.some((used) => used.lost)) throw lostKey();
  };
  const holding = <T>(used: LockSession, work: () => Promise<T>) =>
    fenced.run([...(fenced.getStore() ?? []), used], async () => {
      refuseLost();
      const result = await work();
      refuseLost();
      return result;
    });
  const queue = new Map<string, Promise<unknown>>();
  let session: LockSession | undefined;
  const enter = (): LockSession => {
    if (!session || session.lost) {
      const opened: LockSession = {
        users: 0,
        lost: false,
        ended: () => {
          opened.lost = true;
        },
        client: pool.connect().then(
          (client) => client.on('error', opened.ended).on('end', opened.ended),
          (error: unknown) => {
            opened.lost = true;
            throw error;
          }
        )
      };
      session = opened;
    }
    session.users++;
    return session;
  };
  const leave = async (used: LockSession): Promise<void> => {
    if ((--used.users > 0 && !used.lost) || used.released) return;
    used.released = true;
    if (session === used) session = undefined;
    const client = await used.client.catch(() => undefined);
    if (!client) return;
    client.off('error', used.ended).off('end', used.ended);
    client.release(used.lost);
  };
  const command = async <T>(used: LockSession, work: (client: PoolClient) => Promise<T>) => {
    const client = await used.client;
    return inTurn(client, async () => {
      if (used.lost) throw lostKey();
      try {
        return await work(client);
      } catch (error) {
        // A failed statement can leave earlier session locks held even on a healthy connection.
        used.ended();
        throw error;
      }
    });
  };
  const attempt = async (
    used: LockSession,
    key: string
  ): Promise<(() => Promise<void>) | undefined> => {
    const locks = sessionLocks(key);
    let taken = 0;
    const unlock = async (client: PoolClient) => {
      for (const lock of locks.slice(0, taken).reverse()) {
        const { rows } = await client.query(
          `SELECT pg_advisory_unlock(${lock.of}) AS released`,
          lock.params
        );
        if (rows[0]?.released !== true) throw lostKey();
      }
    };
    return command(used, async (client) => {
      for (const lock of locks) {
        const { rows } = await client.query(
          `SELECT pg_try_advisory_lock(${lock.of}) AS held`,
          lock.params
        );
        if (rows[0]?.held !== true) {
          await unlock(client);
          return undefined;
        }
        taken++;
      }
      return () => command(used, unlock);
    });
  };
  const hold = async (used: LockSession, key: string) => {
    // Polling leaves the shared connection available to release and acquire other keys.
    for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
      refuseLost();
      const release = await attempt(used, key);
      if (release) return release;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  };
  const underLock = async <T>(
    used: LockSession,
    release: () => Promise<void>,
    work: () => Promise<T>
  ) => {
    let result: T;
    try {
      result = await holding(used, work);
    } catch (error) {
      await release().catch(() => undefined);
      throw error;
    }
    await release();
    return result;
  };
  const queued = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const current = (queue.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    queue.set(key, current);
    void current
      .finally(() => {
        if (queue.get(key) === current) queue.delete(key);
      })
      .catch(() => undefined);
    return current;
  };
  const holdRows = async <T>(
    guards: readonly GuardStatement[],
    work: () => Promise<T>,
    key?: string
  ) => {
    const client = await pool.connect();
    const used: LockSession = {
      client: Promise.resolve(client),
      users: 1,
      lost: false,
      ended: () => {
        used.lost = true;
      }
    };
    client.on('error', used.ended).on('end', used.ended);
    let open = false;
    try {
      await client.query('BEGIN');
      open = true;
      if (key !== undefined) await advisoryLock(client, key);
      await enclosed([client], () =>
        transactionScope(connection(client), (tx) => tx.guard(guards))
      );
      const value = await holding(used, work);
      await client.query('COMMIT');
      open = false;
      return value;
    } finally {
      if (open) await client.query('ROLLBACK').catch(used.ended);
      client.off('error', used.ended).off('end', used.ended);
      client.release(used.lost);
    }
  };
  return engineOver({
    executionScope: executionScopeOf(pool),
    async query(sql, params) {
      refuseInside(holder);
      refuseLost();
      return contractResult(await run(pool, sql, params));
    },
    async transaction(statements) {
      refuseInside(holder);
      refuseLost();
      return detachedTransaction(pool, async (owned) => {
        const result = await batch(owned, statements);
        refuseLost();
        return result;
      });
    },
    async transact(work) {
      refuseInside(holder);
      refuseLost();
      return detachedTransaction(pool, async (owned) => {
        const value = await enclosed([holder], () => transactionScope(connection(owned), work));
        refuseLost();
        return value;
      });
    },
    withCommitCheck: (check, work) => poolCommitCheck(pool, check, work),
    async holdRows(guards, work, key) {
      refuseInside(holder);
      refuseLost();
      if (key === undefined) return holdRows(guards, work);
      return queued(key, async () => {
        // Only active holds count. Nested coordination and the owner transaction
        // must still be able to borrow a connection each.
        const active = keyedRowHolds.get(pool) ?? 0;
        if (active + 2 >= (pool.options.max ?? 10))
          throw new StorageEngineError('engine_hold_unavailable', 'No capacity for a row hold');
        keyedRowHolds.set(pool, active + 1);
        try {
          return await holdRows(guards, work, key);
        } finally {
          keyedRowHolds.set(pool, keyedRowHolds.get(pool)! - 1);
        }
      });
    },
    coordinate(key, work) {
      refuseInside(holder);
      refuseLost();
      return queued(key, async () => {
        const used = enter();
        try {
          const release = await hold(used, key);
          return await underLock(used, release, work);
        } finally {
          await leave(used);
        }
      });
    },
    async tryCoordinate<T>(key: string, work: () => Promise<T>) {
      refuseInside(holder);
      refuseLost();
      if (queue.has(key)) return { held: false } as const;
      const current = (async (): Promise<CoordinateAttempt<T>> => {
        const used = enter();
        try {
          const release = await attempt(used, key);
          if (!release) return { held: false };
          return { held: true, value: await underLock(used, release, work) };
        } finally {
          await leave(used);
        }
      })();
      queue.set(key, current);
      void current
        .finally(() => {
          if (queue.get(key) === current) queue.delete(key);
        })
        .catch(() => undefined);
      return current;
    }
  });
}

/**
 * The engine of one open transaction: every statement runs on `client`, so a
 * store's writes commit or roll back with the caller's own. A batch or a
 * `transact` is a savepoint inside that transaction. The caller's commit
 * runs the commit checks of its pool where it is `pgTransaction` or calls
 * `checkPgCommit`; this engine commits nothing and refuses `withCommitCheck`.
 */
export function postgresTransactionEngine(client: PoolClient): StorageEngine {
  const turn = async <T>(work: () => Promise<T>): Promise<T> => {
    refuseInside(client);
    return inTurn(client, work);
  };
  const coordinated = new Map<string, Promise<unknown>>();
  // The last caller to hold or await each key, until it settles.
  const busy = new Map<string, Promise<unknown>>();
  const occupy = (key: string, current: Promise<unknown>) => {
    busy.set(key, current);
    void current
      .finally(() => {
        if (busy.get(key) === current) busy.delete(key);
      })
      .catch(() => undefined);
  };
  return engineOver({
    executionScope: executionScopeOf(client),
    query: (sql, params) => turn(async () => contractResult(await run(client, sql, params))),
    transaction: (statements) => turn(() => savepointBatch(client, statements)),
    async transact(work) {
      refuseInside(client);
      return savepoint(client, [client], work);
    },
    withCommitCheck: () =>
      Promise.reject(
        new StorageEngineError(
          'engine_commit_check_unavailable',
          'The caller commits this transaction; install the check where it commits'
        )
      ),
    coordinate(key, work) {
      // One session holds its advisory locks re-entrantly, so callers on this
      // connection also queue here.
      const current = (coordinated.get(key) ?? Promise.resolve()).then(async () => {
        await turn(() => advisoryLock(client, key));
        return work();
      });
      const settled = current.catch(() => undefined);
      coordinated.set(key, settled);
      void settled.then(() => {
        if (coordinated.get(key) === settled) coordinated.delete(key);
      });
      occupy(key, current);
      return current;
    },
    async tryCoordinate<T>(key: string, work: () => Promise<T>) {
      // This session would take its own advisory lock again, so a local holder is checked here.
      if (busy.has(key)) return { held: false } as const;
      const current = turn(() => tryAdvisoryLock(client, key)).then(
        async (taken): Promise<CoordinateAttempt<T>> =>
          taken ? { held: true, value: await work() } : { held: false }
      );
      const settled = current.catch(() => undefined);
      coordinated.set(key, settled);
      void settled.then(() => {
        if (coordinated.get(key) === settled) coordinated.delete(key);
      });
      occupy(key, current);
      return current;
    }
  });
}

/**
 * PostgreSQL holds a share lock on every guarded row until the ambient
 * transaction that `task` writes in ends, so no guarded row changes before it.
 */
export function postgresCommitFence(pool: Pool): CommitFence {
  return (guards, task) =>
    pgTransaction(pool, async (client) => {
      await shareGuards(client, guards);
      return task();
    });
}
