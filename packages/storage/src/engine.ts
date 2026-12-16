import type { SqliteDriverPort, SqliteDriverTransaction } from './driver.js';

/**
 * The storage engine standard interface. A store is written once against it
 * and every host supplies an engine: PostgreSQL on the Web host, SQLite on the
 * desktop and mobile hosts. Nothing above an engine names a database product.
 *
 * SQL contract, which `storageEngineConformanceChecks` verifies on an engine:
 * - parameters are positional `?`;
 * - a timestamp is ISO-8601 UTC text, a boolean is 0 or 1, JSON is text, in
 *   both directions, so a store reads the same row from every engine;
 * - the statement forms are the ones PostgreSQL and SQLite share, including
 *   `RETURNING`, `ON CONFLICT … DO UPDATE` and window aggregates;
 * - `transaction` is one all-or-nothing batch with no code between statements.
 *   A write that must happen only when an earlier one took effect follows it
 *   in the batch, and the earlier one carries `expectRows`;
 * - `transact` is one interactive transaction, specified on the method;
 * - an optional filter is written `(CAST(? AS TEXT) IS NULL OR column = ?)`:
 *   a parameter compared only with NULL has no type of its own;
 * - a store filters and joins on columns, never on a field inside JSON text;
 * - a decimal is canonical text in both directions and is only ever compared
 *   for equality in SQL, as `ColumnType` explains;
 * - a date is `YYYY-MM-DD` text in both directions, compared and ordered in
 *   SQL and nothing else, as `ColumnType` explains;
 * - a row's `execution_scope` is written as `executionScope` and compared
 *   only through `ownsExecution`.
 */
export interface StorageEngine {
  /** SHA-256 of the current UTF-8 text, or SQL NULL for NULL. */
  textSha256?(column: string): string;
  /** Names the engine in diagnostics; never branch on it. */
  readonly name: string;
  /**
   * The logical service whose executions this engine's host runs, fixed when
   * the host builds the engine; null is the unscoped service. A row belongs
   * to this host exactly when its `execution_scope` is not distinct from this
   * value: a scoped host never owns an unscoped row, nor an unscoped host a
   * scoped one. A store writes this value into the column it claims for the
   * host and selects its own rows with `ownsExecution`.
   *
   * PostgreSQL takes the scope `createPool` gave every connection of the
   * engine's pool, null for a pool it did not make, so it is the value
   * `keeco_owns_execution` compares with there, and the schema's claim
   * triggers still refuse a row of another scope. SQLite is owned by the one
   * local service: null.
   */
  readonly executionScope: string | null;
  /**
   * The database's current instant as ISO-8601 UTC with milliseconds. A lease
   * or deadline that several hosts judge compares against this, passed as a
   * parameter, so one clock decides for all of them. SQLite's database is
   * the host's own: its clock.
   */
  now(): Promise<string>;
  /** An optional static diagnostic label never enters SQL or the bound values. */
  query(sql: string, params?: readonly EngineValue[], label?: string): Promise<EngineResult>;
  transaction(statements: readonly EngineStatement[]): Promise<EngineResult[]>;
  /**
   * Runs `work` as one interactive transaction: it reads, decides in code and
   * writes through `tx`, each statement sees the ones before it, and all of
   * them commit when `work` resolves or none do when it rejects. The
   * rejection reaches the caller unchanged.
   *
   * Isolation is the least every engine gives, and a store relies on no more:
   * - nothing outside the transaction sees one of its writes before it commits;
   * - from its first write to a row until it ends, nobody else writes that
   *   row: a competing write waits, then applies to what was committed;
   * - a read alone protects nothing. Another transaction may change what was
   *   read before this one writes, and two reads may see different committed
   *   states. A decision that depends on a read first takes `tx.lock`, or
   *   first writes the row it depends on;
   * - an engine may make every other command wait until the transaction ends,
   *   so `work` awaits nothing slow besides `tx`. An engine that holds
   *   others back rolls back a transaction that issues no command for its
   *   idle bound and rejects it `engine_transaction_stalled`.
   *
   * Failure inside the transaction:
   * - a `tx.transaction` batch, a `tx.guard` or a nested `tx.transact` is a
   *   savepoint. When it rejects, only its own statements are undone; `work`
   *   may catch the rejection and go on, and if it lets it escape everything
   *   rolls back;
   * - a `tx.query` or `tx.lock` that rejects leaves nothing to go on with:
   *   later commands reject `engine_transaction_aborted`, and the transaction
   *   rolls back and rejects with that first failure even when `work` caught it.
   *
   * `work` uses the innermost open `tx` and nothing else. The engine itself,
   * and the `tx` of an enclosing transaction, are not part of the open
   * transaction: a command on either rejects `engine_transaction_reentered`
   * where the engine can tell the caller. Where it cannot, the command waits
   * behind the transaction, which stalls and is rolled back as stated above.
   * Commands `work` started without awaiting finish before the transaction
   * ends; afterwards `tx` rejects `engine_transaction_ended`.
   *
   * Inside a host's own open transaction `transact` is a savepoint of it: it
   * commits with that transaction, and its rejection undoes only its own writes.
   */
  transact<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
  /** Reads through tx see one committed snapshot. As with transact, only use tx inside work. */
  readSnapshot?<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
  /**
   * Runs `work` alone among the callers that name `key` on this engine's
   * database, for a read that decides a later write. It is the lock to hold
   * across slow or re-entrant work, which `transact` refuses: `work` may wait
   * on the network and may use this engine, `transact` and a `coordinate` of
   * another key included. Where the engine can, the statements of `work` also
   * commit together; a store must stay correct where it cannot, and where a
   * transaction writes the same row without naming `key`.
   */
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  /**
   * `coordinate` for a caller that must never wait behind another holder of
   * `key`: while anyone holds or awaits it, this resolves `{ held: false }`
   * at once and `work` never runs. Otherwise it holds `key` exactly as
   * `coordinate` does, so each excludes the other, and resolves `work`'s
   * value; a rejection of `work` reaches the caller unchanged.
   *
   * Where `key` excludes more than one lock, as for the namespaces of
   * `tx.lock`, it takes all of them or none: finding any held, it releases
   * those it took before it resolves.
   */
  tryCoordinate<T>(key: string, work: () => Promise<T>): Promise<CoordinateAttempt<T>>;
  /**
   * Runs `work` with `check` in force for every transaction that `work`, or
   * anything it starts, commits on this engine's database through any engine
   * over the same connection pool or driver. It is how a host holds a unit of
   * work to a decision that must still be true at the moment it takes effect,
   * such as an authorization; a store never installs one.
   *
   * - `check` runs inside the committing transaction after everything else
   *   in it and immediately before COMMIT, and sees its uncommitted writes. A
   *   rejection rolls the whole transaction back and reaches the caller that
   *   committed it unchanged.
   * - An outermost `transact` and a `transaction` batch commit. A nested
   *   `tx.transact`, and a `transact` inside a host's own transaction, do
   *   not: the check runs once, where the enclosing transaction commits.
   *   A statement outside any transaction commits on its own and runs none.
   * - `check` uses its `tx` alone under the rules of `transact`; `tx.lock`
   *   and `tx.guard` hold what it decided on until the commit.
   * - Checks installed around one another all run, outermost first. One
   *   installed inside an open transaction also runs where it commits.
   * - An engine that commits nothing itself, or cannot run a check where its
   *   commits happen, rejects `engine_commit_check_unavailable` and never
   *   runs `work`.
   */
  withCommitCheck<T>(check: CommitCheck, work: () => Promise<T>): Promise<T>;
  /**
   * Holds the rows `guards` select, as `tx.guard` does, for as long as
   * `work` runs, which may be slow and may use this engine: nobody else
   * changes or deletes one of them until `work` settles, so a writer that
   * would revoke what they grant waits for it. A failed expectation rejects
   * `engine_expectation_failed` and `work` never runs.
   *
   * `work` never writes a held row, nor awaits anything that does: each would
   * wait for the other. If the hold is lost with its connection, the
   * statements `work` issues afterwards through this engine reject
   * `engine_coordination_lost`, and so does this call.
   *
   * An optional key excludes coordinate and tryCoordinate on that key before
   * taking the row locks. The key and rows are held on one connection.
   * Only an engine with its own connection for the hold gives it. Any other
   * rejects `engine_hold_unavailable` and never runs `work`; a store that
   * needs the hold says so and its host supplies such an engine.
   */
  holdRows<T>(guards: readonly GuardStatement[], work: () => Promise<T>, key?: string): Promise<T>;
  /**
   * Runs the result of one capability call as one transaction: the resource
   * writes the capability makes and the statements `work` issues through
   * `tx` to record its result commit together or not at all. `work` awaits
   * the call itself, which may be slow.
   *
   * - The capability's owner writes through `resourceMutation` with exactly
   *   this `capability` and `writer`, on any engine over the same database,
   *   and so joins this transaction. While it is open, a mutation that names
   *   another capability, run, call, attempt or writer fence rejects
   *   `resource_transaction_mismatch` and writes nothing.
   * - When `work` resolves and no mutation joined, everything rolls back and
   *   this rejects `resource_transaction_not_joined`: a result is never
   *   recorded for resource writes that did not happen in it.
   * - A rejection of `work` rolls everything back and reaches the caller
   *   unchanged.
   * - `tx` follows the rules of `transact`. Besides `tx` and the joined
   *   mutations, `work` uses nothing of this database: an engine that holds
   *   back every other command during a transaction refuses or stalls them
   *   as `transact` states, and applies its idle bound to `work`.
   *
   * An engine that cannot open such a transaction rejects
   * `engine_resource_result_unavailable` and never runs `work`.
   */
  resourceResult<T>(
    capability: string,
    writer: ResourceWriter,
    work: (tx: StorageTransaction) => Promise<T>
  ): Promise<T>;
  /**
   * A capability owner's resource write: inside an open `resourceResult` of
   * this database it is a savepoint of that transaction, and otherwise a
   * `transact` of its own. `atomic` tells `work` which, so an owner whose
   * dispatch requires the atomic result refuses when it is false. The result
   * counts as joined only once `work` resolves. A `writer` that does not
   * name the open result rejects `resource_transaction_mismatch` and `work`
   * never runs. An engine without `resourceResult` rejects
   * `engine_resource_result_unavailable`.
   */
  resourceMutation<T>(
    capability: string,
    writer: ResourceWriter | undefined,
    work: (tx: StorageTransaction, atomic: boolean) => Promise<T>
  ): Promise<T>;
  /** The columns of `table`, generated ones included; empty when the table does not exist. */
  describe(table: string): Promise<EngineColumn[]>;
  /** Named indexes, optionally including those that enforce primary and unique constraints. */
  indexes(table: string, options?: { includeConstraints?: boolean }): Promise<EngineIndex[]>;
  /** Whether this engine stores a declared column type as the native type `describe` reports. */
  stores(type: ColumnType, native: string): boolean;
  /** The statements that create `table` and its declared indexes on this engine. */
  createTable(table: TableDefinition): string[];
}

/** The statements of one open transaction; `StorageEngine.transact` states what they guarantee. */
export interface StorageTransaction {
  /** `StorageEngine.now`, read at this point of the transaction, not at its start. */
  now(): Promise<string>;
  query(sql: string, params?: readonly EngineValue[], label?: string): Promise<EngineResult>;
  /** A guarded batch inside the transaction, all-or-nothing by itself. */
  transaction(statements: readonly EngineStatement[]): Promise<EngineResult[]>;
  /** A nested transaction: a savepoint of this one. */
  transact<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
  /**
   * Waits until no other open transaction holds `key`, then holds it until
   * the outermost transaction ends. It excludes only transactions that lock
   * the same key, and says nothing about `coordinate`.
   *
   * A key `<namespace>/<rest>` in a namespace the engine declares also
   * excludes the writers of that namespace that predate the engine.
   *
   * A lock taken inside a nested `transact` that is then rolled back may be
   * released with it. A lock that must outlive a nested failure the work
   * catches is taken by the outermost transaction, before the nested one.
   */
  lock(key: string): Promise<void>;
  /**
   * Holds the rows the statements select: once this resolves, nobody else
   * changes or deletes one of them until the outermost transaction ends.
   * Other transactions may guard the same rows at the same time. It is the
   * portable form of "this decision depends on that row still being so when
   * I commit".
   *
   * Each statement is `SELECT <columns> FROM <one table> [WHERE …]` and
   * nothing more: no join, subquery, expression in the select list, DISTINCT,
   * grouping, ORDER BY, LIMIT or comment. Anything else rejects
   * `engine_guard_refused` before a statement runs, and leaves the
   * transaction usable. Only the rows returned are held; nothing keeps a row
   * that does not exist from being inserted.
   *
   * A failed expectation rejects `engine_expectation_failed` under the
   * savepoint rule of `transaction`: this guard then holds nothing, and
   * `work` may catch the rejection and go on. A guard taken inside a nested
   * `transact` that is then rolled back is released with it.
   *
   * A guard waits for a transaction that has written one of the rows, and a
   * writer of a guarded row waits for every guard on it. So never hold a
   * guard while awaiting work that writes a guarded row from outside this
   * transaction: each would wait for the other. For the same reason guard
   * rows this transaction does not write: two transactions that guard a row
   * and then both write it cannot both go on, and the engine rolls one back.
   */
  guard(statements: readonly GuardStatement[]): Promise<EngineResult[]>;
}

export type GuardStatement = EngineStatement & { readonly expectRows: number };

export type CommitCheck = (tx: StorageTransaction) => Promise<void>;

/** The capability call whose result a resource write belongs to, as its dispatch recorded it. */
export interface ResourceWriter {
  readonly runId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly writerFence: string;
}

/** The `resourceResult` a SQLite driver's context holds open for its mutations. */
export interface ResourceResultScope {
  readonly capability: string;
  readonly writer: ResourceWriter;
  readonly tx: StorageTransaction;
  joined: boolean;
}

/** What a SQLite driver's `commitChecks` context holds for `sqliteEngine`. */
export interface CommitCheckScope {
  readonly checks: readonly CommitCheck[];
  /** Checks installed inside the open transaction, which its commit also runs. */
  readonly joined?: CommitCheck[];
  readonly resource?: ResourceResultScope;
}

function namesResult(
  scope: { readonly capability: string; readonly writer: ResourceWriter },
  capability: string,
  writer: ResourceWriter | undefined
): boolean {
  return (
    scope.capability === capability &&
    scope.writer.runId === writer?.runId &&
    scope.writer.callId === writer.callId &&
    scope.writer.attemptId === writer.attemptId &&
    scope.writer.writerFence === writer.writerFence
  );
}

/** For an engine that cannot hold a capability result open across the call. */
export const resourceResultUnavailable = <T>(): Promise<T> =>
  Promise.reject(
    new StorageEngineError(
      'engine_resource_result_unavailable',
      'This engine cannot hold a capability result open; the host supplies one that can'
    )
  );

/** A request-scoped async context, the shape of Node's `AsyncLocalStorage`. */
export interface EngineAsyncContext<T> {
  getStore(): T | undefined;
  run<R>(value: T, task: () => R): R;
}

export type CoordinateAttempt<T> =
  { readonly held: true; readonly value: T } | { readonly held: false };

const SCOPED_COLUMN = /^(?:[a-z][a-z0-9_]*\.)?[a-z][a-z0-9_]*$/;

/**
 * The condition that `column` holds the execution scope of `engine`, decided
 * as PostgreSQL's `keeco_owns_execution` decides it: equal, and NULL equal
 * to NULL alone. It is true or false and never NULL, so a store may select
 * it as well as filter on it.
 */
export function ownsExecution(
  engine: Pick<StorageEngine, 'executionScope'>,
  column: string
): { sql: string; params: EngineValue[] } {
  if (!SCOPED_COLUMN.test(column)) throw new Error(`Invalid storage identifier: ${column}`);
  return engine.executionScope === null
    ? { sql: `(${column} IS NULL)`, params: [] }
    : { sql: `(${column} IS NOT NULL AND ${column} = ?)`, params: [engine.executionScope] };
}

/**
 * A host's commit fence: whatever `task` commits takes effect only while every
 * guard still returns its expected rows. A guard is a SELECT of the guarded
 * rows themselves, without aggregates, whose result depends only on them.
 */
export type CommitFence = <T>(
  guards: readonly EngineStatement[],
  task: () => Promise<T>
) => Promise<T>;

/** The stored lease a `LeaseFence` holds commits to. */
export interface CommitLease {
  /** Selects the lease row; its `deadline` column is an ISO-8601 UTC instant. */
  readonly sql: string;
  readonly params?: readonly EngineValue[];
  /** Milliseconds the lease holder's clock runs ahead of the host's. */
  readonly clockOffsetMs: number;
}

/**
 * A commit fence over a lease: a commit at or after the stored deadline is
 * refused by the host's clock at that commit, the guards are verified once
 * `task` has returned even when it committed nothing, and nothing `task`
 * started can commit afterwards.
 */
export type LeaseFence = <T>(
  guards: readonly EngineStatement[],
  lease: CommitLease,
  task: () => Promise<T>
) => Promise<T>;

export type EngineValue = string | number | null | Uint8Array;

// Date loses sub-millisecond ordering. CAST(timestamp AS TEXT) retains the stored fraction.
export function utcTimestampCursor(instant: string, stored = instant): string {
  const iso = new Date(instant).toISOString();
  const fraction = stored.match(/:\d{2}(\.\d{4,6})/)?.[1];
  return fraction ? iso.replace(/\.\d+Z$/, fraction + 'Z') : iso;
}

export interface EngineStatement {
  sql: string;
  params?: readonly EngineValue[];
  /** Guard: the exact count of returned rows, or of changed rows when the statement returns none. */
  expectRows?: number;
}

export interface EngineResult {
  rows: Record<string, EngineValue>[];
  /** Rows a write changed; 0 for any statement that returns rows, `RETURNING` included. */
  changes: number;
}

export interface EngineColumn {
  name: string;
  /** The engine's own type name, lower case. */
  native: string;
  nullable: boolean;
  primaryKey?: true;
  /** Stored precision and scale of a decimal, where the engine keeps them. */
  precision?: number;
  scale?: number;
  /** Present when the database computes the column from the rest of its row. */
  generated?: true;
}

export interface EngineIndex {
  name: string;
  /** Key columns in order; an expression key is reported as an empty name. */
  columns: string[];
  unique: boolean;
  partial: boolean;
}

export function isStorageResultLimit(error: unknown): boolean {
  return error instanceof Error && error.message === 'sqlite_result_limit';
}

export class StorageEngineError extends Error {
  constructor(
    readonly code:
      | 'engine_commit_check_unavailable'
      | 'engine_coordination_lost'
      | 'engine_expectation_failed'
      | 'engine_guard_refused'
      | 'engine_hold_unavailable'
      | 'engine_resource_result_unavailable'
      | 'engine_schema_mismatch'
      | 'engine_transaction_reentered'
      | 'engine_transaction_stalled'
      | 'engine_transaction_aborted'
      | 'engine_transaction_ended',
    message: string
  ) {
    super(message);
    this.name = 'StorageEngineError';
  }
}

/**
 * `decimal` is a fixed-point number of `precision` digits, `scale` of them
 * after the point, for money and anything else that must never pass through a
 * float. Its value is canonical decimal text in both directions: an optional
 * `-`, no leading zero besides a lone `0`, exactly `scale` fraction digits,
 * no negative zero. PostgreSQL stores `numeric(precision, scale)`; SQLite
 * stores the text and refuses any other form. SQL may therefore compare a
 * decimal for equality only: ordering and arithmetic differ between engines,
 * so a store does them in code or keeps an integer minor-unit column for them.
 *
 * `date` is a calendar day with no time or zone, from 0001-01-01 to
 * 9999-12-31. Its value is `YYYY-MM-DD` text in both directions, and a store
 * writes no other spelling: PostgreSQL stores `date` and would rewrite one,
 * SQLite stores the text and refuses one. That text sorts as the days do, so
 * SQL may compare and order dates, and take their MIN and MAX, on every
 * engine. Date arithmetic and text functions differ between engines; a store
 * does them in code.
 */
export type ColumnType =
  'text' | 'integer' | 'real' | 'boolean' | 'timestamp' | 'json' | 'blob' | 'decimal' | 'date';

export interface ColumnDefinition {
  readonly type: ColumnType;
  readonly nullable?: boolean;
  readonly primaryKey?: boolean;
  /** Required for `decimal`, and only there: 1 ≤ scale + 1 ≤ precision ≤ 1000. */
  readonly precision?: number;
  readonly scale?: number;
  /**
   * The database computes the column from the rest of its row and a store
   * never writes it. The expression is SQL the engines do not share, so each
   * host's schema code creates the column and `createTable` refuses it.
   */
  readonly generated?: boolean;
}

/**
 * An index over whole columns. A partial or expression index cannot be
 * declared: its predicate would be SQL text that the engines neither share
 * nor report alike.
 */
export interface IndexDefinition {
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique?: boolean;
}

/** One table, declared once for every engine. */
export interface TableDefinition {
  readonly name: string;
  readonly columns: Readonly<Record<string, ColumnDefinition>>;
  readonly unique?: readonly (readonly string[])[];
  readonly indexes?: readonly IndexDefinition[];
}

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

export function defineTable<const T extends TableDefinition>(table: T): T {
  const indexes = table.indexes ?? [];
  const referenced = [...(table.unique ?? []).flat(), ...indexes.flatMap((index) => index.columns)];
  for (const name of [
    table.name,
    ...Object.keys(table.columns),
    ...indexes.map((index) => index.name),
    ...referenced
  ])
    if (!IDENTIFIER.test(name)) throw new Error(`Invalid storage identifier: ${name}`);
  for (const column of referenced)
    if (!Object.hasOwn(table.columns, column))
      throw new Error(`${table.name} constrains or indexes an undeclared column: ${column}`);
  for (const index of indexes)
    if (index.columns.length === 0) throw new Error(`Index ${index.name} names no column`);
  if (new Set(indexes.map((index) => index.name)).size !== indexes.length)
    throw new Error(`${table.name} declares two indexes with one name`);
  for (const [name, column] of Object.entries(table.columns)) {
    const { precision, scale } = column;
    const sized = precision !== undefined || scale !== undefined;
    if (column.type !== 'decimal' ? sized : !validDecimal(precision, scale))
      throw new Error(`Invalid precision and scale on ${table.name}.${name}`);
    if (column.generated && column.primaryKey)
      throw new Error(`${table.name}.${name} cannot be both generated and a primary key`);
  }
  return table;
}

function validDecimal(precision: number | undefined, scale: number | undefined): boolean {
  return (
    Number.isInteger(precision) &&
    Number.isInteger(scale) &&
    scale! >= 0 &&
    scale! < precision! &&
    precision! <= 1000
  );
}

/** Renders `table` with the native column types of one engine. */
export function createTableSql(
  table: TableDefinition,
  native: (column: ColumnDefinition, name: string) => string
): string[] {
  for (const [name, column] of Object.entries(table.columns))
    if (column.generated)
      throw new Error(
        `${table.name}.${name} is generated; its host's schema code creates the table`
      );
  const columns = Object.entries(table.columns).map(
    ([name, column]) =>
      `${name} ${native(column, name)}${column.primaryKey ? ' PRIMARY KEY' : column.nullable ? '' : ' NOT NULL'}`
  );
  const unique = (table.unique ?? []).map((names) => `UNIQUE (${names.join(', ')})`);
  return [
    `CREATE TABLE ${table.name} (${[...columns, ...unique].join(', ')})`,
    ...(table.indexes ?? []).map(
      (index) =>
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${index.name} ON ${table.name} (${index.columns.join(', ')})`
    )
  ];
}

/**
 * How an engine's stored `table` differs from its declaration; empty when it
 * agrees. Columns must agree exactly, in whether the database generates them
 * too. A declared index must be stored under its name with the same columns
 * and uniqueness; a stored index that is not declared is not a difference.
 */
export async function schemaMismatches(
  engine: StorageEngine,
  table: TableDefinition
): Promise<string[]> {
  const stored = new Map(
    (await engine.describe(table.name)).map((column) => [column.name, column])
  );
  if (stored.size === 0) return [`${table.name} does not exist on ${engine.name}`];
  const problems: string[] = [];
  const primary = [...stored.values()]
    .filter((column) => column.primaryKey)
    .map((column) => column.name);
  for (const [name, declared] of Object.entries(table.columns)) {
    const column = stored.get(name);
    if (!column) problems.push(`${table.name}.${name} is declared but not stored`);
    else {
      if (declared.primaryKey && (primary.length !== 1 || primary[0] !== name))
        problems.push(`${table.name} does not have the declared primary key (${name})`);
      if (!engine.stores(declared.type, column.native))
        problems.push(
          `${table.name}.${name} is declared ${declared.type} but stored as ${column.native}`
        );
      else if (
        declared.type === 'decimal' &&
        column.precision !== undefined &&
        (column.precision !== declared.precision || column.scale !== declared.scale)
      )
        problems.push(
          `${table.name}.${name} is declared decimal(${declared.precision},${declared.scale}) but stored as (${column.precision},${column.scale})`
        );
      if (column.nullable !== (declared.nullable === true && !declared.primaryKey))
        problems.push(
          `${table.name}.${name} is ${column.nullable ? 'nullable' : 'required'} on ${engine.name} but declared otherwise`
        );
      if ((column.generated === true) !== (declared.generated === true))
        problems.push(
          `${table.name}.${name} is ${column.generated ? 'generated' : 'written'} on ${engine.name} but declared otherwise`
        );
    }
  }
  for (const name of stored.keys())
    if (!Object.hasOwn(table.columns, name))
      problems.push(`${table.name}.${name} is stored but not declared`);
  if (table.indexes?.length || table.unique?.length) {
    const storedIndexes = await engine.indexes(table.name, {
      includeConstraints: Boolean(table.unique?.length)
    });
    const key = (columns: readonly string[]) => [...columns].sort().join();
    const unique = new Set([key(primary)]);
    for (const index of storedIndexes)
      if (index.unique && !index.partial) unique.add(key(index.columns));
    for (const columns of table.unique ?? [])
      if (!unique.has(key(columns)))
        problems.push(`${table.name} does not enforce uniqueness on (${columns.join(', ')})`);
    const indexes = new Map(storedIndexes.map((index) => [index.name, index]));
    for (const declared of table.indexes ?? []) {
      const index = indexes.get(declared.name);
      if (!index) problems.push(`Index ${declared.name} is declared but not stored`);
      else if (
        index.partial ||
        index.unique !== (declared.unique === true) ||
        index.columns.join() !== declared.columns.join()
      )
        problems.push(`Index ${declared.name} is stored differently from its declaration`);
    }
  }
  return problems;
}

/** The statements of one open transaction as an engine runs them on its connection. */
export interface TransactionConnection {
  now(): Promise<string>;
  query(sql: string, params?: readonly EngineValue[], label?: string): Promise<EngineResult>;
  /** Runs in order and rejects `engine_expectation_failed` at a failed guard; undoes nothing. */
  batch(statements: readonly EngineStatement[]): Promise<EngineResult[]>;
  lock(key: string): Promise<void>;
  /** `batch` over SELECTs whose returned rows nobody else changes or deletes until the transaction ends. */
  guard(statements: readonly EngineStatement[]): Promise<EngineResult[]>;
  /** Same row protection, including the savepoint and its error recovery, in one request. */
  guardInSavepoint?(statements: readonly GuardStatement[]): Promise<EngineResult[]>;
}

const GUARD_SELECT =
  /^\s*select\s+(?:\*|[\w.]+)(?:\s*,\s*(?:\*|[\w.]+))*\s+from\s+\w+(?:\s+(?:as\s+)?\w+)?(?:\s+where\s[^]*)?\s*$/i;
const GUARD_EXCLUDED =
  /--|\/\*|;|\b(?:distinct|join|union|intersect|except|group|having|order|limit|offset|fetch|for|with|over|window|into|returning)\b/i;

/**
 * Whether `sql` is the one statement form `StorageTransaction.guard` holds
 * rows for alike on every engine: its result depends on rows of one table
 * only, and each returned row is one stored row.
 */
function guardable(sql: string): boolean {
  const bare = sql.replace(/'(?:[^']|'')*'/g, '0').replace(/"(?:[^"]|"")*"/g, 'quoted');
  return (
    GUARD_SELECT.test(bare) &&
    !GUARD_EXCLUDED.test(bare) &&
    bare.match(/\bselect\b/gi)!.length === 1
  );
}

const SAVEPOINT = 'keeco_engine_scope';

/**
 * Runs `work` over a transaction the engine has opened on `connection`, and
 * gives it the failure rules of `StorageEngine.transact`. The engine commits
 * when this resolves and rolls back when it rejects.
 */
export async function transactionScope<T>(
  connection: TransactionConnection,
  work: (tx: StorageTransaction) => Promise<T>
): Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  let state: 'open' | 'nested' | 'ended' = 'open';
  let failed: { error: unknown } | undefined;
  const turn = <R>(run: () => Promise<R>, fatal: boolean): Promise<R> => {
    // A command issued while a nested transaction runs would wait for a turn
    // that the nested work itself is holding.
    if (state === 'nested')
      return Promise.reject(
        new StorageEngineError(
          'engine_transaction_reentered',
          'A nested transaction is open; use its own tx'
        )
      );
    const result = tail.then(async () => {
      if (state === 'ended')
        throw new StorageEngineError('engine_transaction_ended', 'The transaction has ended');
      if (failed)
        throw new StorageEngineError(
          'engine_transaction_aborted',
          'An earlier statement failed; the transaction rolls back'
        );
      try {
        return await run();
      } catch (error) {
        if (fatal) failed = { error };
        throw error;
      }
    });
    tail = result.catch(() => undefined);
    return result;
  };
  const savepoint = <R>(run: () => Promise<R>): Promise<R> =>
    turn(async () => {
      try {
        await connection.query(`SAVEPOINT ${SAVEPOINT}`);
        const value = await run();
        await connection.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
        return value;
      } catch (error) {
        try {
          await connection.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
          await connection.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
        } catch {
          failed = { error };
        }
        throw error;
      }
    }, false);
  const tx: StorageTransaction = {
    now: () => turn(() => connection.now(), true),
    query: (sql, params, label) => turn(() => connection.query(sql, params, label), true),
    transaction: (statements) => savepoint(() => connection.batch(statements)),
    transact: (inner) =>
      savepoint(async () => {
        state = 'nested';
        try {
          return await transactionScope(connection, inner);
        } finally {
          state = 'open';
        }
      }),
    lock: (key) => turn(() => connection.lock(key), true),
    guard: (statements) => {
      // Validate the exact predicates that will run after earlier turns settle.
      const guards = statements.map(({ sql, params, expectRows }) => ({
        sql,
        expectRows,
        ...(params && {
          params: params.map((value) =>
            value instanceof Uint8Array ? new Uint8Array(value) : value
          )
        })
      }));
      if (!guards.every(({ sql }) => guardable(sql)))
        return Promise.reject(
          new StorageEngineError(
            'engine_guard_refused',
            'A guard is SELECT <columns> FROM <one table> [WHERE …] and nothing more'
          )
        );
      return connection.guardInSavepoint
        ? turn(() => connection.guardInSavepoint!(guards), false)
        : savepoint(() => connection.guard(guards));
    }
  };
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await work(tx) };
  } catch (error) {
    outcome = { error };
  }
  for (let settled: unknown; settled !== tail;) {
    settled = tail;
    await settled;
  }
  state = 'ended';
  if ('error' in outcome) throw outcome.error;
  if (failed) throw failed.error;
  return outcome.value;
}

const SQLITE_TYPES: Record<ColumnType, string> = {
  text: 'TEXT',
  integer: 'INTEGER',
  real: 'REAL',
  boolean: 'INTEGER',
  timestamp: 'TEXT',
  json: 'TEXT',
  blob: 'BLOB',
  decimal: 'TEXT',
  date: 'TEXT'
};

/** SQLite has no date type, so the column accepts a real day spelled `YYYY-MM-DD` and nothing else. */
function sqliteDateCheck(name: string): string {
  return ` CHECK (typeof(${name}) IN ('text', 'null') AND ${name} >= '0001-01-01' AND date(${name}) IS ${name})`;
}

/** SQLite has no fixed-point type, so the column accepts canonical decimal text and nothing else. */
function sqliteDecimalCheck(name: string, column: ColumnDefinition): string {
  const scale = column.scale!;
  const whole = scale === 0 ? name : `substr(${name}, 1, length(${name}) - ${scale + 1})`;
  const digits = `replace(${whole}, '-', '')`;
  return ` CHECK (typeof(${name}) IN ('text', 'null') AND ${[
    ...(scale === 0 ? [] : [`${name} GLOB '*.${'[0-9]'.repeat(scale)}'`]),
    `length(${digits}) BETWEEN 1 AND ${column.precision! - scale}`,
    `${digits} NOT GLOB '*[^0-9]*'`,
    `${digits} NOT GLOB '0?*'`,
    `${whole} IN (${digits}, '-' || ${digits})`,
    `${name} <> '-0${scale === 0 ? '' : `.${'0'.repeat(scale)}`}'`
  ].join(' AND ')})`;
}

const SQLITE_FAILURES = {
  sqlite_compare_and_swap_failed: 'engine_expectation_failed',
  sqlite_transaction_reentered: 'engine_transaction_reentered',
  sqlite_transaction_idle: 'engine_transaction_stalled',
  sqlite_transaction_ended: 'engine_transaction_ended'
} as const;

async function sqliteFailures<T>(
  codes: readonly (keyof typeof SQLITE_FAILURES)[],
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = codes.find((known) => known === (error as { code?: unknown }).code);
    if (code) throw new StorageEngineError(SQLITE_FAILURES[code], (error as Error).message);
    throw error;
  }
}

type SqliteEngineDriver = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks' | 'supportsTextSha256'>>;

/** For an engine that cannot hold rows without holding back every writer. */
export const holdUnavailable: StorageEngine['holdRows'] = () =>
  Promise.reject(
    new StorageEngineError(
      'engine_hold_unavailable',
      'This engine cannot hold rows across work; the host supplies one that can'
    )
  );

/** SQLite already speaks the contract; the desktop and mobile drivers both fit. */
export function sqliteEngine(driver: SqliteEngineDriver): StorageEngine {
  const reentered = ['sqlite_transaction_reentered'] as const;
  const guarded = ['sqlite_compare_and_swap_failed', ...reentered] as const;
  const inside = ['sqlite_compare_and_swap_failed', 'sqlite_transaction_ended'] as const;
  const query: StorageEngine['query'] = (sql, params, label) =>
    sqliteFailures(reentered, () => driver.query(sql, params, label));
  const connection = (tx: SqliteDriverTransaction): TransactionConnection => ({
    now: async () => new Date().toISOString(),
    query: async (sql, params, label) =>
      (await sqliteFailures(inside, () => tx.run([{ sql, ...(params && { params }) }], label)))[0]!,
    batch: (statements) => sqliteFailures(inside, () => tx.run(statements)),
    // The transaction already holds the whole database.
    lock: async () => {},
    // Nobody else writes from BEGIN IMMEDIATE until the transaction ends.
    guard: (statements) => sqliteFailures(inside, () => tx.run(statements)),
    ...(tx.runInSavepoint && {
      guardInSavepoint: (statements) => sqliteFailures(inside, () => tx.runInSavepoint!(statements))
    })
  });
  const committing = <T>(work: (tx: SqliteDriverTransaction) => Promise<T>): Promise<T> => {
    const context = driver.commitChecks;
    // Read before the driver queues the transaction, which may run it in another context.
    const inherited = context?.getStore()?.checks ?? [];
    const joined: CommitCheck[] = [];
    return sqliteFailures([...reentered, 'sqlite_transaction_idle'], () =>
      driver.transact(async (tx) => {
        const value = context
          ? await context.run({ checks: inherited, joined }, () => work(tx))
          : await work(tx);
        const checks = [...new Set([...inherited, ...joined])];
        if (checks.length)
          await transactionScope(connection(tx), async (scope) => {
            for (const check of checks) await check(scope);
          });
        return value;
      })
    );
  };
  const transact: StorageEngine['transact'] = (work) =>
    committing((tx) => transactionScope(connection(tx), work));
  return {
    name: 'sqlite',
    ...(driver.supportsTextSha256 && {
      textSha256: (column: string) => {
        if (!/^[a-z_][a-z0-9_]*$/.test(column)) throw new Error('invalid_column');
        return `keeco_text_sha256(${column})`;
      }
    }),
    executionScope: null,
    holdRows: holdUnavailable,
    now: async () => new Date().toISOString(),
    query,
    transaction: (statements) =>
      driver.commitChecks?.getStore()?.checks.length
        ? committing((tx) => sqliteFailures(inside, () => tx.run(statements)))
        : sqliteFailures(guarded, () => driver.transaction(statements)),
    transact,
    readSnapshot: transact,
    // The driver's context is how a mutation of any engine over this database finds the open result.
    resourceResult: (capability, writer, work) => {
      const context = driver.commitChecks;
      if (!context) return resourceResultUnavailable();
      return committing((open) =>
        transactionScope(connection(open), async (tx) => {
          const scope: ResourceResultScope = {
            capability,
            writer: {
              runId: writer.runId,
              callId: writer.callId,
              attemptId: writer.attemptId,
              writerFence: writer.writerFence
            },
            tx,
            joined: false
          };
          const value = await context.run(
            { checks: [], ...context.getStore(), resource: scope },
            () => work(tx)
          );
          if (!scope.joined) throw new Error('resource_transaction_not_joined');
          return value;
        })
      );
    },
    resourceMutation: (capability, writer, work) => {
      const scope = driver.commitChecks?.getStore()?.resource;
      if (!scope) return transact((tx) => work(tx, false));
      if (!namesResult(scope, capability, writer))
        return Promise.reject(new Error('resource_transaction_mismatch'));
      return scope.tx.transact(async (tx) => {
        const value = await work(tx, true);
        scope.joined = true;
        return value;
      });
    },
    withCommitCheck: (check, work) => {
      const context = driver.commitChecks;
      const scope = context?.getStore();
      scope?.joined?.push(check);
      return context
        ? context.run(
            {
              checks: [...(scope?.checks ?? []), check],
              ...(scope?.joined && { joined: scope.joined })
            },
            () => work()
          )
        : Promise.reject(
            new StorageEngineError(
              'engine_commit_check_unavailable',
              'This SQLite driver carries no commit checks'
            )
          );
    },
    coordinate: (key, work) => driver.coordinate(key, work),
    // Only the driver sees every holder of its keys, those outside any engine included.
    tryCoordinate: (key, work) =>
      driver.tryCoordinate
        ? driver.tryCoordinate(key, work)
        : Promise.reject(new Error('This SQLite driver cannot try a key without waiting')),
    async describe(table) {
      if (!IDENTIFIER.test(table)) throw new Error(`Invalid storage identifier: ${table}`);
      // Hidden 2 and 3 are virtual and stored generated columns; 1 is a virtual table's hidden column.
      const { rows } = await query(
        `SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1`,
        [table]
      );
      return rows.map((row) => ({
        name: String(row['name']),
        native: String(row['type']).toLowerCase(),
        nullable: row['notnull'] === 0 && row['pk'] === 0,
        ...(row['pk'] ? { primaryKey: true as const } : {}),
        ...(row['hidden'] === 0 ? {} : { generated: true as const })
      }));
    },
    async indexes(table, options) {
      if (!IDENTIFIER.test(table)) throw new Error(`Invalid storage identifier: ${table}`);
      const { rows } = await query(
        `SELECT l.name, l."unique" AS is_unique, l.partial, i.name AS column_name
           FROM pragma_index_list(?) AS l, pragma_index_info(l.name) AS i
          WHERE l.origin = 'c' OR ? = 1 ORDER BY l.name, i.seqno`,
        [table, options?.includeConstraints ? 1 : 0]
      );
      return groupIndexes(rows);
    },
    stores: (type, native) => SQLITE_TYPES[type].toLowerCase() === native,
    createTable: (table) =>
      createTableSql(
        table,
        (column, name) =>
          SQLITE_TYPES[column.type] +
          (column.type === 'decimal'
            ? sqliteDecimalCheck(name, column)
            : column.type === 'date'
              ? sqliteDateCheck(name)
              : '')
      )
  };
}

/** Folds rows of (name, is_unique, partial, column_name), ordered by index and key position. */
export function groupIndexes(rows: readonly Record<string, EngineValue>[]): EngineIndex[] {
  const indexes = new Map<string, EngineIndex>();
  for (const row of rows) {
    const name = String(row['name']);
    let index = indexes.get(name);
    if (!index)
      indexes.set(
        name,
        (index = {
          name,
          columns: [],
          unique: row['is_unique'] === 1,
          partial: row['partial'] === 1
        })
      );
    index.columns.push(row['column_name'] === null ? '' : String(row['column_name']));
  }
  return [...indexes.values()];
}

interface SqliteFenceGuard {
  sql: string;
  params?: EngineValue[];
  expectRows?: number;
  repeatableRead?: true;
  beforeCommit?: true;
}

interface SqliteFenceDriver {
  withCommitGuard<T>(guards: readonly SqliteFenceGuard[], task: () => Promise<T>): Promise<T>;
}

interface SqliteConsumptionDriver extends SqliteFenceDriver {
  withLifecycleCommitGuard<T>(
    lifecycle: { readonly active: boolean; onDispose(callback: () => void): () => void },
    task: () => Promise<T>
  ): Promise<T>;
  withReadConsumerGuard<T>(task: () => Promise<T>): Promise<T>;
}

/** SQLite re-runs the guards inside every transaction `task` commits. */
export function sqliteCommitFence(driver: SqliteFenceDriver): CommitFence {
  return (guards, task) =>
    driver.withCommitGuard(
      guards.map((guard) => ({
        sql: guard.sql,
        ...(guard.params ? { params: [...guard.params] } : {}),
        ...(guard.expectRows === undefined ? {} : { expectRows: guard.expectRows }),
        repeatableRead: true as const,
        beforeCommit: true as const
      })),
      task
    );
}

/** SQLite compares the lease with its own clock inside every commit, as the last thing before it. */
export function sqliteLeaseFence(driver: SqliteConsumptionDriver): LeaseFence {
  return (guards, lease, task) =>
    driver.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
      driver.withReadConsumerGuard(() =>
        driver.withCommitGuard(
          [
            ...guards.map((guard) => ({
              sql: guard.sql,
              ...(guard.params ? { params: [...guard.params] } : {}),
              ...(guard.expectRows === undefined ? {} : { expectRows: guard.expectRows }),
              repeatableRead: true as const
            })),
            {
              sql: `SELECT 1 FROM (${lease.sql}) AS lease
                WHERE julianday(lease.deadline) > julianday('now') + (? / 86400000.0)`,
              params: [...(lease.params ?? []), lease.clockOffsetMs],
              expectRows: 1,
              beforeCommit: true as const
            }
          ],
          task
        )
      )
    );
}
