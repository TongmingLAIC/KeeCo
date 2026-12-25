import { SqliteReadCache, type ReadKey, type TableEffects } from './sqlite-read-cache.js';
import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, open, rm, rmdir, statfs } from 'node:fs/promises';
import { setupRevision } from './sqlite-statements.js';
import {
  recordMigrationBackup,
  pruneMigrationBackups,
  type MigrationBackupRecord
} from './migration-backups.js';
import { dirname, basename, resolve } from 'node:path';
import {
  SqliteOwnerError,
  isSqliteOwnerErrorCode,
  type SqliteOwnerErrorCode
} from './sqlite-errors.js';
import type { CommitCheckScope, CoordinateAttempt } from './engine.js';
import type { SqliteMigrationOptions } from './driver.js';

export type SqliteValue = string | number | null | Uint8Array;
export interface SqliteStatement {
  sql: string;
  params?: SqliteValue[];
  expectRows?: number;
  script?: boolean;
  /** Trusted predicate author asserts a deterministic, side-effect-free SELECT.
   * Identical guards may share one check within an uninterrupted read-only prefix
   * of ONE worker transaction. Never use for time/random/connection-state reads. */
  repeatableRead?: true;
  /** For a trusted SELECT supplied to withCommitGuard: repeat immediately
   * before COMMIT as well. Required for time-dependent conditions; ordinary
   * row predicates stay protected by the original SQLite transaction lock. */
  beforeCommit?: true;
}
export interface SqliteResult {
  rows: Record<string, SqliteValue>[];
  changes: number;
}

/** Caller payloads, excluding SQL, column names and internal guards. Write
 * parameters count when submitted, including statements later rolled back. */
export interface StorageOperationMetric {
  readonly source: 'host' | 'items' | 'reconcile' | 'activity' | 'hydrate';
  readonly operation: 'query' | 'transaction' | 'begin' | 'run' | 'commit' | 'rollback';
  readonly label: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly gateMs?: number;
  readonly prepareMs?: number;
  readonly workerMs?: number;
  readonly statements: number;
  readonly readBytes: number;
  readonly writeBytes: number;
  readonly failed: boolean;
}

interface DispatchTiming {
  gateMs: number;
  prepareMs: number;
  workerMs?: number;
  statements: number;
}

// Document history and idempotency receipts are persisted together as one
// indexed state value. Keep worker IPC bounded, while allowing that value to
// grow to the document host's existing 32 MiB transfer limit.
const MAX_SQLITE_REQUEST_BYTES = 32 * 1024 * 1024;
const SUSPENSION_LATENESS_MS = 500;
const DEFAULT_REQUEST_DEADLINE_MS = 15_000;
const DEFAULT_MIGRATION_DEADLINE_MS = 120_000;
const DEFAULT_TRANSACTION_IDLE_MS = 5_000;

export interface SqliteOpenOptions {
  /** Overrides the 15s worker request deadline for bounded deadline tests. */
  requestDeadlineMs?: number;
  /** Overrides the 120s deadline for verified pre-migration backups and DDL batches. */
  migrationDeadlineMs?: number;
  /** Overrides the 5s an open `transact` transaction may go without a command. */
  transactionIdleMs?: number;
}

/** The handle of one open `transact` transaction. */
export interface SqliteTransaction {
  run(statements: SqliteStatement[], label?: string): Promise<SqliteResult[]>;
  runInSavepoint?(statements: SqliteStatement[]): Promise<SqliteResult[]>;
}
const WRITE_VERBS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'VACUUM',
  'REINDEX',
  'ANALYZE'
]);
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y;

/** Skip whitespace/comments, and optionally empty statements before a command.
 * Between PRAGMA tokens a semicolon still ends the real statement. */
function statementStart(sql: string, skipEmptyStatements = false): string {
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (/\s/u.test(char) || (skipEmptyStatements && char === ';')) {
      index += 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index + 2);
      index = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end < 0 ? sql.length : end + 2;
      continue;
    }
    break;
  }
  return sql.slice(index);
}

/** Command words at parenthesis depth zero; quoted text, identifiers and
 * comments are skipped, so a literal keyword never reads as a statement verb. */
function* topLevelWords(sql: string): Generator<string> {
  let depth = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index + 2);
      index = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      let cursor = index + 1;
      while (cursor < sql.length) {
        if (sql[cursor] !== char) {
          cursor += 1;
          continue;
        }
        // A doubled quote is an escaped quote inside the same literal.
        if (sql[cursor + 1] === char) {
          cursor += 2;
          continue;
        }
        break;
      }
      index = cursor + 1;
      continue;
    }
    if (char === '[') {
      const end = sql.indexOf(']', index + 1);
      index = end < 0 ? sql.length : end + 1;
      continue;
    }
    // The worker prepares one statement per entry; text after the first
    // top-level terminator is never executed with it.
    if (char === ';' && depth === 0) break;
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) yield ')';
    } else if (char === ',' && depth === 0) yield ',';
    else {
      WORD.lastIndex = index;
      const word = WORD.exec(sql);
      if (word) {
        if (depth === 0) yield word[0].toUpperCase();
        index += word[0].length;
        continue;
      }
    }
    index += 1;
  }
}

// These pragmas take a table name in the parenthesized form and only inspect
// schema or health; unlike `user_version(5)` the argument is not an assignment.
const READ_ONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_info',
  'index_xinfo',
  'index_list',
  'foreign_key_list',
  'foreign_key_check',
  'integrity_check',
  'quick_check',
  'collation_list',
  'database_list',
  'function_list',
  'module_list',
  'pragma_list',
  'compile_options'
]);

/** An assignment after the pragma name writes; a bare read does not.
 * Trailing comments never supply the assignment operator. */
function pragmaWrites(statement: string): boolean {
  // SQLite accepts quoted pragma/schema names and comments between tokens.
  const identifier =
    /^(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_]*)/u;
  let rest = statementStart(statement.slice('PRAGMA'.length));
  const readName = () => {
    const token = identifier.exec(rest)?.[0];
    if (!token) return undefined;
    rest = statementStart(rest.slice(token.length));
    return token.replace(/^["'`[]|["'`\]]$/gu, '').toLowerCase();
  };
  let name = readName();
  if (rest.startsWith('.')) {
    rest = statementStart(rest.slice(1));
    name = readName();
  }
  if (!name) return true;
  if (READ_ONLY_PRAGMAS.has(name)) return false;
  return rest.startsWith('=') || rest.startsWith('(');
}

/** Only inspect the command, stopping before the query body. A CTE's command
 * follows its closing body parenthesis; identifiers/functions are not verbs. */
function isMutatingSql(sql: string): boolean {
  const statement = statementStart(sql, true);
  const words = topLevelWords(statement);
  const verb = words.next().value;
  if (!verb || verb === 'EXPLAIN') return false;
  if (verb === 'PRAGMA') return pragmaWrites(statement);
  if (verb === 'WITH') {
    let afterBody = false;
    for (const word of words) {
      if (afterBody && (word === 'SELECT' || WRITE_VERBS.has(word))) return WRITE_VERBS.has(word);
      afterBody = word === ')';
    }
    return false;
  }
  return WRITE_VERBS.has(verb);
}

const mutatesDatabase = (statement: SqliteStatement) =>
  statement.script === true || isMutatingSql(statement.sql);

function valueBytes(value: SqliteValue): number {
  if (value === null) return 0;
  if (typeof value === 'number') return 8;
  return typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
}

// Only emit fixed categories. Neither SQL fragments nor arbitrary identifiers
// from a query belong in an acceptance report.
const measuredTables =
  /\b(?:FROM|INTO|UPDATE)\s+(agent_runs|agent_call_correlations|agent_run_inputs|agent_run_events|agent_session_events|agent_session_mappings|agent_session_logs|session_events|session_items|session_inputs|session_memberships|sessions|usage_events|request_traces|host_owners|host_owner_migration_receipts|keeco_schema_versions|keeco_domain_migrations|projects|project_sessions|memory_records|memory_entries|identity_accounts|identity_users|identity_tenants|plugin_installations)\b/i;

function statementLabel(sql: string, write: boolean): string {
  if (/^\s*SELECT\s+\*\s+FROM\s+agent_runs\s+WHERE\s+id\s*=\s*\?\s*$/i.test(sql)) return 'run.get';
  if (/^\s*SELECT\s+1\s*$/i.test(sql)) return 'storage.probe';
  const table = measuredTables.exec(sql)?.[1]?.toLowerCase() ?? 'other';
  return table + (write ? '.write' : '.read');
}

/** Worker messages use structured clone. Count BLOBs and string parameters as
 * their payload bytes, without JSON-expanding binary arrays or re-escaping an
 * already serialized model intent. Metadata and all guards still share the cap. */
function requestBytes(statements: readonly SqliteStatement[]): number {
  let payloadBytes = 0;
  const metadata = statements.map((statement) => ({
    ...statement,
    ...(statement.params
      ? {
          params: statement.params.map((value) => {
            if (value instanceof Uint8Array) payloadBytes += value.byteLength;
            else if (typeof value === 'string') payloadBytes += Buffer.byteLength(value);
            else return value;
            return null;
          })
        }
      : {})
  }));
  return payloadBytes + Buffer.byteLength(JSON.stringify(metadata));
}

function compactCommitGuards(guards: readonly SqliteStatement[]): SqliteStatement[] {
  const seen = new Set<string>();
  const result: SqliteStatement[] = [];
  for (const guard of guards) {
    if (
      guard.repeatableRead !== true ||
      guard.script ||
      guard.expectRows === undefined ||
      !/^\s*SELECT\b/i.test(guard.sql)
    ) {
      // Unknown statements can mutate state, including a SELECT backed by a
      // volatile function. They retain their order and break equivalence.
      seen.clear();
      result.push(guard);
      continue;
    }
    // Key and dispatch must describe the same values even if write headroom
    // checking yields before postMessage and a caller mutates its input array.
    const snapshot = {
      ...guard,
      ...(guard.params
        ? {
            params: guard.params.map((value) =>
              value instanceof Uint8Array ? new Uint8Array(value) : value
            )
          }
        : {})
    };
    const key = JSON.stringify([
      snapshot.sql,
      snapshot.beforeCommit ?? false,
      snapshot.params?.map((value) =>
        value instanceof Uint8Array
          ? ['bytes', ...value]
          : typeof value === 'number'
            ? ['number', String(value)]
            : value
      ),
      snapshot.expectRows
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(snapshot);
  }
  return result;
}

/**
 * Durability configuration the producing runtime actually ran with (EC-08
 * evidence: "SQLite 的落盘保障需记录 journaling/synchronous 配置、磁盘类型
 * 和备份方式"). Read back from the live connection inside the owner worker —
 * recorded settings, never intentions — plus the produced file's own persisted
 * journal mode and the API that produced it. A hand copy of the live database
 * file is not the online backup API and cannot claim this method.
 */
export interface SqliteDurabilityFacts {
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  busyTimeoutMs: number;
  walAutocheckpoint: number;
  /** Persisted header fact of the produced backup file itself (restore side). */
  backupFileJournalMode: string;
  backupMethod: 'sqlite-online-backup';
}

/** Host-known hardware facts storage records verbatim and never invents. */
export interface SqliteBackupHostFacts {
  diskType?: string;
}

/** Verified backup manifest produced inside the owner worker. */
export interface SqliteBackupManifest {
  path: string;
  createdAt: string;
  integrity: 'ok';
  userVersion: number;
  schemaVersions: Record<string, number>;
  bytes: number;
  durability: SqliteDurabilityFacts;
  hostFacts?: SqliteBackupHostFacts;
}

class SnapshotChanged extends SqliteOwnerError {}
interface MigrationPoint {
  directory: string;
  record: MigrationBackupRecord;
}

async function snapshotIdentity(point: MigrationPoint): Promise<string> {
  const file = await lstat(resolve(point.directory, 'before.sqlite'), { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || file.size !== BigInt(point.record.bytes))
    throw new SqliteOwnerError('sqlite_corrupt');
  return `${file.dev}:${file.ino}:${file.ctimeNs}`;
}

/** Desktop-lite authority: one OS-locked owner, bounded IPC, real transactions.
 * Mobile implementations implement domain ports, not this Node transport. */
export class SqliteDatabase {
  readonly supportsTextSha256 = true;
  private readonly commitListeners = new Set<(statements: readonly SqliteStatement[]) => void>();

  private readonly operationListeners = new Set<(metric: StorageOperationMetric) => void>();
  private readonly operationSource = new AsyncLocalStorage<StorageOperationMetric['source']>();

  observeOperations(listener: (metric: StorageOperationMetric) => void): () => void {
    this.operationListeners.add(listener);
    return () => this.operationListeners.delete(listener);
  }

  withOperationLabel<T>(source: StorageOperationMetric['source'], work: () => T): T {
    return this.operationListeners.size ? this.operationSource.run(source, work) : work();
  }

  private measure(
    operation: StorageOperationMetric['operation'],
    statements: SqliteStatement[],
    send: (timing?: DispatchTiming) => Promise<{ results: SqliteResult[] }>,
    label?: string,
    queuedAt?: number
  ) {
    if (!this.operationListeners.size) return send();
    const source = this.operationSource.getStore() ?? 'host';
    const listeners = [...this.operationListeners];
    let writeBytes = 0;
    let category: string | undefined;
    for (const statement of statements) {
      const write = mutatesDatabase(statement);
      if (write) for (const value of statement.params ?? []) writeBytes += valueBytes(value);
      const current = statementLabel(statement.sql, write);
      category = category && category !== current ? 'mixed' : current;
    }
    const startedAt = queuedAt ?? performance.now();
    const timing: DispatchTiming = {
      gateMs: queuedAt === undefined ? 0 : performance.now() - queuedAt,
      prepareMs: 0,
      statements: statements.length
    };
    const publish = (results?: SqliteResult[]) => {
      const elapsedMs = performance.now() - startedAt;
      let readBytes = 0;
      for (const result of results ?? [])
        for (const row of result.rows)
          for (const value of Object.values(row)) readBytes += valueBytes(value);
      const metric = {
        source,
        operation,
        label: label && /^[a-z][a-zA-Z.]{0,63}$/.test(label) ? label : (category ?? operation),
        startedAt,
        elapsedMs,
        ...timing,
        readBytes,
        writeBytes,
        failed: !results
      };
      for (const listener of listeners) {
        if (!this.operationListeners.has(listener)) continue;
        try {
          const pending: unknown = listener(metric);
          if (pending && typeof (pending as PromiseLike<unknown>).then === 'function')
            void Promise.resolve(pending).catch(() => {});
        } catch {
          // A broken collector cannot change a dispatch or a durable write.
        }
      }
    };
    const pending = send(timing);
    void pending.then(
      ({ results }) => publish(results),
      () => publish()
    );
    return pending;
  }

  private readonly commitGuards = new AsyncLocalStorage<
    readonly { active: boolean; guards: readonly SqliteStatement[] }[]
  >();

  readonly commitChecks = new AsyncLocalStorage<CommitCheckScope>();

  private readonly lifecycleFences = new AsyncLocalStorage<readonly Int32Array[]>();

  /** Opt-in host lifetime fence, separate from durable owner/application SQL predicates.
   * Revocation is monotonic; detached descendants retain the revoked word after closure. */
  async withLifecycleCommitGuard<T>(
    lifecycle: { readonly active: boolean; onDispose(callback: () => void): () => void },
    task: () => Promise<T>
  ): Promise<T> {
    const fence = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const revoke = () => {
      Atomics.store(fence, 0, 1);
    };
    let unsubscribe = () => {};
    try {
      unsubscribe = lifecycle.onDispose(revoke);
      if (!lifecycle.active) revoke();
      if (Atomics.load(fence, 0)) throw new SqliteOwnerError('sqlite_lifecycle_revoked');
      return await this.lifecycleFences.run(
        [...(this.lifecycleFences.getStore() ?? []), fence],
        async () => {
          const result = await task();
          if (Atomics.load(fence, 0)) throw new SqliteOwnerError('sqlite_lifecycle_revoked');
          return result;
        }
      );
    } finally {
      revoke();
      unsubscribe();
    }
  }

  private readonly readConsumers = new AsyncLocalStorage<
    readonly {
      active: boolean;
      guards: Map<string, SqliteStatement>;
      failed: boolean;
      error?: unknown;
    }[]
  >();

  /** Explicit local model-input read interval; default commit-guard lifetimes are unchanged. */
  async withReadConsumerGuard<T>(task: () => Promise<T>): Promise<T> {
    return this.consumeGuardedReads(task, async (result) => {
      await this.query('SELECT 1');
      return result;
    });
  }

  /** Apply the original read predicates to the transaction publishing a derived result. */
  async consumeGuardedReads<T, R>(
    task: () => Promise<T>,
    consume: (result: T) => Promise<R>
  ): Promise<R> {
    const scope = {
      active: true,
      guards: new Map<string, SqliteStatement>(),
      failed: false,
      error: undefined as unknown
    };
    try {
      return await this.readConsumers.run(
        [...(this.readConsumers.getStore() ?? []), scope],
        async () => {
          const result = await task();
          // Freeze collection before the final awaited fence. Detached children cannot
          // append after closure or inherit these retained predicates as active rights.
          scope.active = false;
          if (scope.failed) throw scope.error;
          return this.withCommitGuard([...scope.guards.values()], () => consume(result));
        }
      );
    } finally {
      scope.active = false;
    }
  }

  /** Trusted owner predicates run inside the same worker transaction as writes. */
  async withCommitGuard<T>(guards: readonly SqliteStatement[], task: () => Promise<T>): Promise<T> {
    const scope = { active: true, guards };
    const consumers = (this.readConsumers.getStore() ?? []).filter((scope) => scope.active);
    const snapshots = consumers.length
      ? guards.map((guard) => ({
          ...guard,
          ...(guard.params
            ? {
                params: guard.params.map((value) =>
                  value instanceof Uint8Array ? new Uint8Array(value) : value
                )
              }
            : {})
        }))
      : [];
    try {
      const result = await this.commitGuards.run(
        [...(this.commitGuards.getStore() ?? []), scope],
        task
      );
      for (const consumer of consumers)
        if (consumer.active) {
          for (const guard of snapshots) {
            const key = JSON.stringify([
              guard.sql,
              guard.beforeCommit ?? false,
              guard.params?.map((value) =>
                value instanceof Uint8Array ? { bytes: [...value] } : value
              ),
              guard.expectRows,
              guard.script
            ]);
            consumer.guards.set(key, guard);
          }
        }
      return result;
    } catch (error) {
      for (const consumer of consumers)
        if (consumer.active) {
          consumer.failed = true;
          consumer.error = error;
        }
      throw error;
    } finally {
      scope.active = false;
    }
  }
  private sequence = 0;
  // An observation epoch, not a data entity ID. A restart conservatively dirties the backup.
  private observationEpoch = randomBytes(16).toString('hex');
  private hasMigrationBaseline = false;
  private freshSetup: 'eligible' | 'active' | undefined;
  private setupPoint:
    { point: MigrationPoint; epoch: string; revision: string; identity: string } | undefined;
  private lastTotalChanges = 0;
  private writeGeneration = 0;
  private readonly reads = new SqliteReadCache();
  /** Host-set write headroom in bytes; 0 = admission off (default). */
  private writeReservationBytes = 0;
  private closed = false;
  private closing: Promise<void> | undefined;
  private closeRequested: Promise<void> | undefined;
  private readonly closeBarriers = new Set<() => Promise<void>>();
  private coordinationCount = 0;
  private readonly pending = new Map<
    number,
    {
      resolve(
        value: { results: SqliteResult[]; manifest?: SqliteBackupManifest },
        workerMs?: number
      ): void;
      reject(error: Error, savepointStatements?: number): void;
      readonly deadlineMs: number;
      timer?: ReturnType<typeof setTimeout> | undefined;
      writes: boolean;
      describe?: (effects: TableEffects) => void;
    }
  >();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Settles when the transaction that holds or last queued for the connection ends. */
  private gate: Promise<void> | undefined;
  private waiting = 0;
  private transactions = 0;
  private readonly transacting = new AsyncLocalStorage<{ open: boolean }>();
  /** Absent while the connection is being replaced. */
  private worker: Worker | undefined;
  /** Settles when work may proceed again, either served or refused as {@link unavailable}. */
  private recovering: Promise<void> | undefined;
  /** Why work is refused at once while the driver keeps trying to reopen. */
  private unavailable: SqliteOwnerError | undefined;
  private constructor(
    readonly path: string,
    private readonly requestDeadlineMs = DEFAULT_REQUEST_DEADLINE_MS,
    private readonly migrationDeadlineMs = DEFAULT_MIGRATION_DEADLINE_MS,
    private readonly transactionIdleMs = DEFAULT_TRANSACTION_IDLE_MS
  ) {}

  /** Subscribe to committed SQL batches without making listeners part of the write path. */
  onCommit(listener: (statements: readonly SqliteStatement[]) => void | Promise<void>): () => void {
    this.commitListeners.add(listener);
    return () => this.commitListeners.delete(listener);
  }

  private notifyCommit(statements: readonly SqliteStatement[]) {
    // Observers are post-commit background work. Running them in the writer's
    // context would hand them its revoked lifecycle fence (they would fail
    // closed for their own queries) or enlist their reads in the writer's
    // commit guards, commit checks or consumer guards.
    this.readConsumers.exit(() =>
      this.commitGuards.exit(() =>
        this.commitChecks.exit(() =>
          this.lifecycleFences.exit(() => this.dispatchCommit(statements))
        )
      )
    );
  }

  private dispatchCommit(statements: readonly SqliteStatement[]) {
    for (const listener of this.commitListeners) {
      try {
        const outcome: unknown = listener(statements);
        // A listener that returns a promise owns its rejection; never let it
        // become an unhandled rejection after the write already committed.
        if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function')
          void Promise.resolve(outcome).catch(() => {});
      } catch {
        // Observers must never turn a committed write into a failed request.
      }
    }
  }

  static async open(filename: string, options: SqliteOpenOptions = {}): Promise<SqliteDatabase> {
    const requestDeadlineMs = options.requestDeadlineMs ?? DEFAULT_REQUEST_DEADLINE_MS;
    const migrationDeadlineMs = options.migrationDeadlineMs ?? DEFAULT_MIGRATION_DEADLINE_MS;
    const full = resolve(filename);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const path = await realpath(full).catch(() =>
      realpath(dirname(full)).then((dir) => resolve(dir, basename(full)))
    );
    const database = new SqliteDatabase(
      path,
      requestDeadlineMs,
      migrationDeadlineMs,
      options.transactionIdleMs
    );
    if (await database.startWorker()) database.freshSetup = 'eligible';
    return database;
  }

  private openDeadlineMs(): number {
    return Math.max(DEFAULT_REQUEST_DEADLINE_MS, this.requestDeadlineMs);
  }

  /** Resolves once the worker owns the database; true when it created the file. */
  private async startWorker(): Promise<boolean> {
    const worker = new Worker(new URL('./sqlite-worker.js', import.meta.url), {
      workerData: { path: this.path },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
      execArgv: process.execArgv.filter((argument) => !argument.startsWith('--input-type'))
    });
    let readyTimer: ReturnType<typeof setTimeout>;
    const ready = new Promise<boolean>((resolveReady, reject) => {
      readyTimer = setTimeout(
        () => reject(new SqliteOwnerError('sqlite_open_deadline')),
        this.openDeadlineMs()
      );
      worker.once('message', (message) => {
        return message.ready
          ? resolveReady(message.fresh === true)
          : reject(workerError(message.error, message.code ?? message.error, 'sqlite_open_failed'));
      });
      worker.once('error', reject);
      worker.once('exit', (code) =>
        reject(
          new SqliteOwnerError('sqlite_open_failed', `SQLite worker exited before ready: ${code}`)
        )
      );
    });
    worker.on('message', (message) => {
      if (message.id === undefined || this.worker !== worker) return;
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      clearTimeout(waiting.timer);
      this.pending.delete(message.id);
      this.startDeadline();
      if (
        typeof message.totalChanges === 'number' &&
        message.totalChanges !== this.lastTotalChanges
      ) {
        this.lastTotalChanges = message.totalChanges;
        this.writeGeneration++;
        // Rows changed by a request that did not look like a write.
        if (!waiting.writes) this.reads.invalidate();
      }
      if (message.effects) waiting.describe?.(message.effects);
      if (message.snapshotChanged)
        waiting.reject(new SnapshotChanged('sqlite_compare_and_swap_failed'));
      else if (message.error)
        waiting.reject(
          workerError(message.error, message.code, 'sqlite_query_failed'),
          message.savepointStatements
        );
      else
        waiting.resolve({ results: message.result, manifest: message.manifest }, message.workerMs);
    });
    worker.on('error', (error) => {
      if (this.worker === worker) this.fail(error);
    });
    worker.on('exit', () => {
      if (this.worker === worker) this.fail(new SqliteOwnerError('sqlite_owner_closed'));
    });
    try {
      const fresh = await ready;
      this.worker = worker;
      return fresh;
    } catch (error) {
      await worker.terminate();
      throw error;
    } finally {
      clearTimeout(readyTimer!);
    }
  }

  /** The worker answers in order: only the request it is serving uses up its deadline. */
  private startDeadline(): void {
    const [serving] = this.pending.values();
    if (!serving || serving.timer) return;
    const due = performance.now() + serving.deadlineMs;
    serving.timer = setTimeout(() => {
      serving.timer = undefined;
      // A timer this late means the host itself was suspended, not that the request ran long.
      if (performance.now() - due > SUSPENSION_LATENESS_MS) this.startDeadline();
      else this.recover(new SqliteOwnerError('sqlite_request_deadline'));
    }, serving.deadlineMs);
  }

  /**
   * A request that outlived its deadline has an unknown outcome and may still
   * occupy the worker, so the connection is replaced rather than reused. The
   * gate holds later work for one open deadline; after that work is refused
   * while reopening continues, so the driver serves again without a restart.
   */
  private recover(error: SqliteOwnerError): void {
    const worker = this.worker!;
    if (this.closing) {
      this.fail(error);
      void worker.terminate();
      return;
    }
    this.worker = undefined;
    this.rejectPending(error);
    let release!: () => void;
    const recovering = new Promise<void>((resolveHeld) => (release = resolveHeld));
    const proceed = () => {
      clearTimeout(timer);
      if (this.recovering === recovering) this.recovering = undefined;
      release();
    };
    let failure = new SqliteOwnerError('sqlite_open_deadline');
    const timer = setTimeout(() => {
      this.unavailable = failure;
      proceed();
    }, this.openDeadlineMs());
    void this.reopen(worker, (cause) => {
      failure = cause;
      if (this.unavailable) this.unavailable = cause;
    }).then(proceed);
    this.recovering = recovering;
    if (this.gate) return;
    this.gate = recovering;
    void recovering.then(() => {
      if (this.gate === recovering) this.gate = undefined;
    });
  }

  /** The old worker holds the owner lock, so nothing can reopen before it has stopped. */
  private async reopen(old: Worker, failed: (cause: SqliteOwnerError) => void): Promise<void> {
    await old.terminate().catch(() => undefined);
    this.observationEpoch = randomBytes(16).toString('hex');
    this.lastTotalChanges = 0;
    this.writeGeneration++;
    this.reads.invalidate();
    for (let delayMs = 1_000; !this.closed; delayMs = Math.min(delayMs * 2, 30_000)) {
      try {
        await this.startWorker();
        this.unavailable = undefined;
        // Closing did not wait for a connection that was still opening.
        if (this.closed) await this.worker!.terminate();
        return;
      } catch (error) {
        failed(
          error instanceof SqliteOwnerError
            ? error
            : new SqliteOwnerError('sqlite_open_failed', String(error))
        );
      }
      await new Promise((next) => setTimeout(next, delayMs).unref());
    }
  }

  private fail(error: Error) {
    this.closed = true;
    // After a worker crash the owner is unusable: normalize so every rejection
    // from this transport carries a taxonomy code, preserving native detail.
    const failure =
      error instanceof SqliteOwnerError
        ? error
        : new SqliteOwnerError('sqlite_owner_closed', error.message);
    this.rejectPending(failure);
  }

  private rejectPending(failure: SqliteOwnerError) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(failure);
    }
    this.pending.clear();
  }

  /**
   * EC-08 capacity admission (delivery doc: "写入预留由宿主设置…准入预检"):
   * the host reserves headroom; a MUTATING batch (transaction or backup) that
   * would dip below it is denied with 'sqlite_write_reservation_exhausted'
   * BEFORE any SQLite work — cleanup and retry stay possible. Reads and close
   * are never blocked by the reservation (local data stays readable under
   * pressure and draining always proceeds); an actual mid-write ENOSPC still
   * surfaces as 'sqlite_disk_full' from the worker. 0 disables admission.
   */
  setWriteReservation(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new TypeError('write reservation must be a non-negative safe integer');
    this.writeReservationBytes = bytes;
  }

  private async send(
    statements: SqliteStatement[],
    {
      transaction = false,
      close = false,
      backupPath,
      hostFacts,
      deadlineMs = this.requestDeadlineMs,
      tx,
      rebuild = false,
      expectedRevision,
      timing
    }: {
      transaction?: boolean;
      close?: boolean;
      backupPath?: string;
      hostFacts?: SqliteBackupHostFacts | undefined;
      deadlineMs?: number;
      tx?: { id: number; phase: 'begin' | 'run' | 'commit' | 'rollback'; savepoint?: boolean };
      rebuild?: boolean;
      expectedRevision?: string | undefined;
      timing?: DispatchTiming | undefined;
    } = {}
  ): Promise<{ results: SqliteResult[]; manifest?: SqliteBackupManifest }> {
    const preparingAt = timing ? performance.now() : 0;
    const scoped =
      !close && !backupPath && tx?.phase !== 'rollback' && tx?.phase !== 'run'
        ? compactCommitGuards(
            (this.commitGuards.getStore() ?? [])
              .filter((scope) => scope.active)
              .flatMap((scope) => scope.guards)
          )
        : [];
    // An interactive transaction verifies the guards once it holds the write
    // lock and repeats the final ones in the request that commits.
    const guards = !tx || tx.phase === 'begin' ? scoped : [];
    const finalGuards =
      !tx || tx.phase === 'commit' ? scoped.filter((guard) => guard.beforeCommit === true) : [];
    const guarded = guards.length + finalGuards.length > 0;
    if (guarded) {
      statements = [...guards, ...statements, ...finalGuards];
      if (!tx) transaction = true;
    }
    // Closed scopes remain enlisted in detached descendants and fail closed.
    // Backup/close retain their existing separate lifecycle contracts.
    const lifecycleFences = !close && !backupPath ? this.lifecycleFences.getStore() : undefined;
    if (lifecycleFences?.length && !tx) transaction = true;
    if (this.closed || (this.closing && !close && !tx))
      return Promise.reject(new SqliteOwnerError('sqlite_owner_closed'));
    if (!tx && this.transacting.getStore()?.open)
      return Promise.reject(new SqliteOwnerError('sqlite_transaction_reentered'));
    if (this.pending.size + this.waiting >= 128)
      return Promise.reject(new SqliteOwnerError('sqlite_queue_full'));
    const bytes = statements.length <= 1000 ? requestBytes(statements) : 0;
    if (
      statements.length > 1000 ||
      (lifecycleFences?.length ?? 0) > 1000 ||
      bytes > MAX_SQLITE_REQUEST_BYTES
    )
      return Promise.reject(
        new SqliteOwnerError('sqlite_request_limit', undefined, {
          cause: {
            statements: statements.length,
            guards: guards.length,
            lifecycleFences: lifecycleFences?.length ?? 0,
            bytes
          }
        })
      );
    if (this.writeReservationBytes > 0 && (transaction || backupPath || tx?.phase === 'begin')) {
      // statfs failures propagate: a missing volume is never admission.
      const stats = await statfs(dirname(this.path));
      if (Number(stats.bsize) * Number(stats.bavail) < this.writeReservationBytes)
        throw new SqliteOwnerError('sqlite_write_reservation_exhausted');
    }
    if (timing) timing.prepareMs = performance.now() - preparingAt;
    // Nothing may be awaited between this wait and postMessage: a command that
    // yielded there could reach the worker inside a later transaction.
    if (!tx && this.gate) {
      const waitingAt = timing ? performance.now() : 0;
      this.waiting++;
      try {
        await this.gate;
      } finally {
        if (timing) timing.gateMs += performance.now() - waitingAt;
        this.waiting--;
      }
      if (this.closed) throw new SqliteOwnerError('sqlite_owner_closed');
    }
    const worker = this.worker;
    // Otherwise only a transaction open when its connection was replaced gets here without one.
    if (!worker) throw this.unavailable ?? new SqliteOwnerError('sqlite_transaction_ended');
    const id = ++this.sequence;
    // Dropped when a write is posted and again when it settles, so no read that
    // overlaps it can leave an answer behind.
    const written = statements.filter(mutatesDatabase);
    const writes = written.length > 0;
    if (writes) this.reads.written(written);
    // Inside a transaction the schema may still be rolled back.
    const describe = writes && !tx ? this.reads.describe(written) : undefined;
    return new Promise((resolveRequest, rejectRequest) => {
      const reject = (error: Error) => {
        if (writes) this.reads.written(written);
        rejectRequest(error);
      };
      this.pending.set(id, {
        resolve: (answer, workerMs) => {
          if (timing && workerMs !== undefined) timing.workerMs = workerMs;
          // Moving SAVEPOINT and RELEASE to the worker saves messages, not SQL.
          if (timing && tx?.savepoint) timing.statements += 2;
          if (writes) this.reads.written(written);
          resolveRequest(
            guarded
              ? {
                  ...answer,
                  results: answer.results.slice(
                    guards.length,
                    answer.results.length - finalGuards.length
                  )
                }
              : answer
          );
        },
        reject:
          timing && tx?.savepoint
            ? (error, extra = 0) => {
                timing.statements += extra;
                reject(error);
              }
            : reject,
        deadlineMs,
        writes,
        ...(describe && { describe })
      });
      this.startDeadline();
      worker.postMessage({
        id,
        ...(describe && { describe: true }),
        ...(timing && { measure: true }),
        statements,
        transaction,
        rebuild,
        expectedRevision,
        close,
        backupPath,
        hostFacts,
        lifecycleFences,
        tx
      });
    });
  }
  async query(sql: string, params: SqliteValue[] = [], label?: string): Promise<SqliteResult> {
    const statements = [{ sql, params }];
    const key = this.readKey(statements);
    const known = key === undefined ? undefined : this.reads.get(key);
    if (known) return known[0]!;
    const keep = key === undefined ? undefined : this.reads.begin(key);
    const result = (
      await this.measure('query', statements, (timing) => this.send(statements, { timing }), label)
    ).results[0]!;
    keep?.([result]);
    if (mutatesDatabase(statements[0]!)) this.notifyCommit(statements);
    return result;
  }

  /** Undefined unless a repeated answer would pass every check `send` applies to these reads. */
  private readKey(statements: readonly SqliteStatement[]): ReadKey | undefined {
    if (
      this.gate ||
      !this.worker ||
      this.closed ||
      this.closing ||
      this.transacting.getStore()?.open ||
      this.lifecycleRevoked()
    )
      return undefined;
    const guards = (this.commitGuards.getStore() ?? [])
      .filter((scope) => scope.active)
      .flatMap((scope) => scope.guards);
    return this.reads.key(statements, guards.length ? compactCommitGuards(guards) : guards);
  }

  private lifecycleRevoked(): boolean {
    return !!this.lifecycleFences.getStore()?.some((fence) => Atomics.load(fence, 0) !== 0);
  }

  transaction(statements: SqliteStatement[]): Promise<SqliteResult[]> {
    return this.executeTransaction(statements, this.requestDeadlineMs);
  }

  /**
   * One interactive transaction. It holds the worker connection from BEGIN
   * IMMEDIATE until `work` settles: every other command waits at the gate and
   * is posted afterwards in call order, so nothing interleaves with it.
   */
  async transact<T>(work: (tx: SqliteTransaction) => Promise<T>): Promise<T> {
    if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
    if (this.transacting.getStore()?.open)
      throw new SqliteOwnerError('sqlite_transaction_reentered');
    if (this.pending.size + this.waiting >= 128) throw new SqliteOwnerError('sqlite_queue_full');
    const previous = this.gate;
    const queuedAt = previous && this.operationListeners.size ? performance.now() : undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => (release = resolveGate));
    this.gate = gate;
    const id = ++this.transactions;
    const scope = { open: false };
    const mutations: SqliteStatement[] = [];
    const phase = (
      name: 'begin' | 'run' | 'commit' | 'rollback',
      statements: SqliteStatement[],
      label?: string,
      savepoint = false
    ) =>
      this.measure(
        name,
        statements,
        (timing) =>
          this.send(statements, {
            tx: { id, phase: name, ...(savepoint && { savepoint }) },
            timing
          }),
        label,
        name === 'begin' ? queuedAt : undefined
      );
    let inFlight = 0;
    let written = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire!: (error: SqliteOwnerError) => void;
    const expired = new Promise<never>((_, reject) => (expire = reject));
    expired.catch(() => undefined);
    const idle = () => {
      timer = setTimeout(() => {
        scope.open = false;
        void phase('rollback', [])
          .catch(() => undefined)
          .then(() => expire(new SqliteOwnerError('sqlite_transaction_idle')));
      }, this.transactionIdleMs);
    };
    try {
      if (previous) {
        this.waiting++;
        try {
          await previous;
        } finally {
          this.waiting--;
        }
      }
      await phase('begin', []);
      scope.open = true;
      idle();
      const run = async (statements: SqliteStatement[], label?: string, savepoint = false) => {
        if (!scope.open) throw new SqliteOwnerError('sqlite_transaction_ended');
        // Until it writes, the transaction holding the connection reads the committed rows.
        if (statements.some(mutatesDatabase)) written = true;
        const key =
          written || savepoint || this.lifecycleRevoked()
            ? undefined
            : this.reads.key(statements, []);
        const known = key === undefined ? undefined : this.reads.get(key);
        if (known) {
          clearTimeout(timer);
          if (inFlight === 0) idle();
          return known;
        }
        const keep = key === undefined ? undefined : this.reads.begin(key);
        clearTimeout(timer);
        inFlight++;
        try {
          const answer = await phase('run', statements, label, savepoint);
          keep?.(answer.results);
          mutations.push(...statements.filter(mutatesDatabase));
          return answer.results;
        } finally {
          if (--inFlight === 0 && scope.open) idle();
        }
      };
      const result = await Promise.race([
        this.transacting.run(scope, () =>
          work({
            run,
            runInSavepoint: (statements) => run(statements, undefined, true)
          })
        ),
        expired
      ]);
      clearTimeout(timer);
      // The idle bound may have expired in the turn `work` resolved in.
      if (!scope.open) await expired;
      scope.open = false;
      await phase('commit', []);
      if (mutations.length) this.notifyCommit(mutations);
      return result;
    } catch (error) {
      clearTimeout(timer);
      if (scope.open) {
        scope.open = false;
        await phase('rollback', []).catch(() => undefined);
      }
      throw error;
    } finally {
      const leave = () => {
        if (this.gate === gate) this.gate = undefined;
        release();
      };
      if (this.recovering) void this.recovering.then(leave);
      else leave();
    }
  }

  private executeTransaction(
    statements: SqliteStatement[],
    deadlineMs: number,
    rebuild = false,
    expectedRevision?: string
  ): Promise<SqliteResult[]> {
    const key =
      rebuild || expectedRevision !== undefined || !statements.length
        ? undefined
        : this.readKey(statements);
    const known = key === undefined ? undefined : this.reads.get(key);
    if (known) return Promise.resolve(known);
    const keep = key === undefined ? undefined : this.reads.begin(key);
    return this.measure('transaction', statements, (timing) =>
      this.send(statements, { transaction: true, deadlineMs, rebuild, expectedRevision, timing })
    ).then((answer) => {
      keep?.(answer.results);
      if (statements.some(mutatesDatabase)) this.notifyCommit(statements);
      return answer.results;
    });
  }

  /** Conservative in-process counter for changes reported by the worker,
   * including writes in failed requests and rolled-back row writes. */
  writeRevision(): number {
    return this.writeGeneration;
  }

  async changeToken(): Promise<string> {
    const row = (
      await this.query(
        'SELECT total_changes() AS changes, (SELECT schema_version FROM pragma_schema_version) AS schemaVersion'
      )
    ).rows[0]!;
    return `${this.observationEpoch}:${row['changes']}:${row['schemaVersion']}`;
  }

  /** A consistent online backup; an existing destination is never overwritten. */
  async backup(filename: string): Promise<void> {
    const target = resolve(filename);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, 'wx', 0o600);
    await file.close();
    try {
      await this.send([], { backupPath: target });
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  }

  /**
   * T13 data foundation: a consistent snapshot whose usability is PROVEN, not
   * assumed. The worker copies the live database (WAL content included) via
   * the online backup API, then opens the produced file read-only and fails
   * unless it passes integrity_check; the manifest reports the schema state
   * the restore side will actually see. Copying a live db file by hand is not
   * an equivalent operation and must not bypass this boundary.
   */
  async verifiedBackup(
    filename: string,
    hostFacts?: SqliteBackupHostFacts,
    deadlineMs = this.requestDeadlineMs
  ): Promise<SqliteBackupManifest> {
    const target = resolve(filename);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, 'wx', 0o600);
    await file.close();
    try {
      const answer = await this.send([], { backupPath: target, hostFacts, deadlineMs });
      if (!answer.manifest || answer.manifest.integrity !== 'ok')
        throw new SqliteOwnerError('sqlite_corrupt', 'backup verification failed');
      return answer.manifest;
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  }

  beginInitialSchema(): void {
    if (this.freshSetup === 'eligible' && !this.hasMigrationBaseline) this.freshSetup = 'active';
  }

  async finishInitialSchema(): Promise<void> {
    await this.coordinate('schema:migrations', async () => {
      this.freshSetup = undefined;
      const previous = this.setupPoint;
      this.setupPoint = undefined;
      if (previous) {
        if ((await snapshotIdentity(previous.point)) !== previous.identity)
          throw new SqliteOwnerError('sqlite_corrupt');
        await this.commitMigrationPoint(previous.point);
      }
    });
  }

  private async createMigrationPoint(): Promise<MigrationPoint> {
    const directory = await mkdtemp(this.path + '.migration-');
    const backup = await this.verifiedBackup(
      resolve(directory, 'before.sqlite'),
      undefined,
      this.migrationDeadlineMs
    );
    const point: MigrationPoint = {
      directory,
      record: {
        version: 1,
        database: this.path,
        integrity: 'ok',
        state: 'pending',
        kind: this.hasMigrationBaseline ? 'step' : 'baseline',
        ...(this.freshSetup === 'active' && { scope: 'initial-schema' as const }),
        createdAt: Date.now(),
        bytes: backup.bytes
      }
    };
    await recordMigrationBackup(point.directory, point.record);
    this.hasMigrationBaseline = true;
    return point;
  }

  private async commitMigrationPoint(point: MigrationPoint): Promise<void> {
    point.record.state = 'committed';
    await recordMigrationBackup(point.directory, point.record);
    // Retention failure must not change the truth of the committed migration.
    await pruneMigrationBackups(this.path, point.directory).catch(() => undefined);
  }

  async migrate(
    domain: string,
    version: number,
    statements: SqliteStatement[],
    options: SqliteMigrationOptions = {}
  ): Promise<void> {
    await this.coordinate('schema:migrations', async () => {
      const deadline = performance.now() + this.migrationDeadlineMs;
      const setup = this.freshSetup === 'active';
      const checksum = createHash('sha256').update(JSON.stringify(statements)).digest('hex');
      for (let attempt = 0; ; attempt++) {
        const state = (
          await this.query(
            `SELECT (SELECT version FROM keeco_schema_versions WHERE domain=?) AS version,
                  (SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=?) AS checksum${setup ? `, ${setupRevision} AS revision` : ''}`,
            [domain, domain, version],
            'schema.migrationState'
          )
        ).rows[0]!;
        const previous = Number(state['version'] ?? 0);
        if (previous === version && state['checksum'] !== checksum)
          throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');
        if (previous > version)
          throw new SqliteOwnerError('sqlite_domain_schema_newer_than_runtime');
        if (previous === version) return;
        if (version !== previous + 1) throw new SqliteOwnerError('sqlite_domain_migration_gap');
        const revision = String(state['revision']);
        const previousPoint = this.setupPoint;
        this.setupPoint = undefined;
        if (
          previousPoint &&
          (await snapshotIdentity(previousPoint.point)) !== previousPoint.identity
        )
          throw new SqliteOwnerError('sqlite_corrupt');
        // A revision counts changes of one connection, so it only compares within its epoch.
        const reuse =
          previousPoint &&
          previousPoint.epoch === this.observationEpoch &&
          previousPoint.revision === revision;
        if (previousPoint && !reuse) await this.commitMigrationPoint(previousPoint.point);
        const point = reuse ? previousPoint.point : await this.createMigrationPoint();
        const identity = setup
          ? previousPoint && reuse
            ? previousPoint.identity
            : await snapshotIdentity(point)
          : '';
        const results = await this.executeTransaction(
          [
            ...statements,
            {
              sql: 'INSERT INTO keeco_domain_migrations(domain,version,checksum) VALUES(?,?,?)',
              params: [domain, version, checksum]
            },
            {
              sql: 'INSERT INTO keeco_schema_versions(domain,version) VALUES (?,?) ON CONFLICT(domain) DO UPDATE SET version=excluded.version',
              params: [domain, version]
            },
            ...(setup ? [{ sql: `SELECT ${setupRevision} AS revision` }] : [])
          ],
          this.migrationDeadlineMs,
          options.rebuild === true,
          setup ? revision : undefined
        ).catch(async (error: unknown) => {
          if (!(error instanceof SnapshotChanged)) throw error;
          if ((await snapshotIdentity(point)) !== identity)
            throw new SqliteOwnerError('sqlite_corrupt');
          if (reuse) await this.commitMigrationPoint(point);
          else {
            // This point was never used. Leave every other pending recovery point intact.
            for (const file of [
              'before.sqlite-shm',
              'before.sqlite-wal',
              'before.sqlite',
              'migration.json'
            ])
              await rm(resolve(point.directory, file), { force: true });
            await rmdir(point.directory);
            if (point.record.kind === 'baseline') this.hasMigrationBaseline = false;
          }
          if (attempt >= 15 || performance.now() >= deadline) throw error;
          return undefined;
        });
        if (!results) continue;
        if (setup) {
          this.setupPoint = {
            point,
            epoch: this.observationEpoch,
            revision: String(results.at(-1)!.rows[0]!['revision']),
            identity
          };
        } else await this.commitMigrationPoint(point);
        return;
      }
    });
  }

  /** All adapters sharing this owner also share the same logical resource locks. */
  async coordinate<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
    if (this.coordinationCount >= 128) throw new SqliteOwnerError('sqlite_queue_full');
    this.coordinationCount++;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => {})
      .then(() => {
        if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
        return work();
      });
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      this.coordinationCount--;
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }
  async tryCoordinate<T>(key: string, work: () => Promise<T>): Promise<CoordinateAttempt<T>> {
    if (this.locks.has(key)) return { held: false };
    return { held: true, value: await this.coordinate(key, work) };
  }
  beforeClose(drain: () => Promise<void>): () => void {
    if (this.closed || this.closeRequested) throw new SqliteOwnerError('sqlite_owner_closed');
    this.closeBarriers.add(drain);
    return () => {
      this.closeBarriers.delete(drain);
    };
  }
  async close(): Promise<void> {
    if (this.closed) return;
    return (this.closeRequested ??= (async () => {
      const results = await Promise.allSettled([...this.closeBarriers].map((drain) => drain()));
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length)
        // Taxonomy error first (every driver failure carries a code — the
        // conformance port invariant), with the per-dependent reasons kept
        // structurally on `cause` so the drain trail survives the rejection.
        throw new SqliteOwnerError('sqlite_dependents_not_drained', undefined, {
          cause: new AggregateError(
            failed.map((result) => (result as PromiseRejectedResult).reason),
            'sqlite_dependents_not_drained'
          )
        });
      // New work is refused from here on; a transaction already open, and what
      // was queued behind it, finishes before the worker is asked to close.
      this.closing = (async () => {
        while (this.gate) await this.gate;
        if (!this.closed && !this.unavailable) await this.send([], { close: true });
      })();
      try {
        await this.closing;
      } finally {
        this.closed = true;
        await this.worker?.terminate();
      }
    })().catch((error) => {
      this.closeRequested = undefined;
      throw error;
    }));
  }
}

/** Normalize a worker rejection into the typed taxonomy without losing detail. */
function workerError(
  message: string,
  code: unknown,
  fallback: SqliteOwnerErrorCode
): SqliteOwnerError {
  if (typeof code === 'string' && isSqliteOwnerErrorCode(code))
    return new SqliteOwnerError(code, message);
  if (isSqliteOwnerErrorCode(message)) return new SqliteOwnerError(message);
  return new SqliteOwnerError(fallback, message);
}
