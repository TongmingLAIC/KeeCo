/**
 * Portable SQLite driver bridge for mobile / restricted-device hosts
 * (E 批 / EC-07, A05 host side).
 *
 * `@keeco/storage` freezes `SqliteDriverPort` (A02, eleventh slice) and a
 * conformance suite. This class implements that port over a host's
 * native synchronous binding (`sqlite-binding.ts`) and mirrors the desktop
 * Node transport's semantics statement for statement, so the same identity /
 * session / delegation adapters run unchanged on a phone:
 *
 * - one command queue: query/transaction calls execute strictly in call order
 *   (the desktop worker thread supplies the same serialization);
 * - `transaction` is ONE `BEGIN IMMEDIATE` … `COMMIT` batch; any failure rolls
 *   the whole batch back and rejects with a taxonomy code;
 * - `transact` is one queue turn that lasts from `BEGIN IMMEDIATE` until its
 *   work settles, so every other command runs after it. Nothing here can
 *   tell which caller issued a command: work that awaits the driver itself
 *   is ended by the idle bound, like any work that stops issuing commands;
 * - `expectRows` guards compare read row counts and write change counts;
 * - integer reads above ±(2^53 − 1) are refused, never rounded — the
 *   binding must reject them with `sqlite_integer_out_of_range`;
 * - `migrate` keeps the same per-domain version + statement-checksum
 *   bookkeeping as the desktop transport (portable SHA-256, same digests);
 * - `coordinate` is an in-process mutex per key, never a transaction;
 * - `close` drains `beforeClose` barriers first; a failed barrier rejects the
 *   close with `sqlite_dependents_not_drained` and leaves the driver usable.
 *   Once the native release BEGINS, honesty inverts: a native close failure
 *   rejects typed, keeps the driver closed to new work and retains the
 *   binding so an explicit `close()` retries the release; concurrent callers
 *   join one attempt, and `closed` is only ever set after the native binding
 *   confirmed its own close.
 *
 * Deliberate differences from the desktop transport, stated rather than
 * simulated:
 *
 * - Execution is synchronous inside the host's binding; long queries block
 *   the calling thread. Hosts that cannot accept that must run the bridge on
 *   a dedicated thread and keep this object on it.
 * - There is no worker-side pre-migration snapshot. `beforeMigrate` lets the
 *   host take its own (platform backup, verified copy) before a migration
 *   applies; without it, migration durability is whatever the host provides.
 * - Cross-process exclusion is the host's `exclusive` claim; the bridge
 *   enforces in-process single ownership only.
 */

import { utf8ByteLength as utf8Length } from '@keeco/contracts/utf8';
import {
  SqliteOwnerError,
  classifySqliteFailure,
  isSqliteOwnerErrorCode,
  type SqliteOwnerErrorCode,
  type CommitCheckScope,
  type CoordinateAttempt,
  type SqliteDriverPort,
  type SqliteDriverResult,
  type SqliteDriverStatement,
  type SqliteDriverTransaction,
  type SqliteDriverValue,
  type SqliteMigrationOptions
} from '@keeco/storage/driver';
import type { MobileSqliteBinding, MobileSqliteRow, MobileSqliteValue } from './sqlite-binding.js';
import { sha256Hex } from './sqlite-sha256.js';

const MAX_RESULT_ROWS = 10_000;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_STATEMENTS = 1000;
// One maximum memory revision writes the current document and history atomically.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_QUEUE_DEPTH = 128;
const DEFAULT_TRANSACTION_IDLE_MS = 5_000;

// These are wake hints only. A reader always checks live access and its durable cursor.
const sessionWrite =
  /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"|\[|\x60)?(?:session_events|session_memberships|sessions|session_inputs|agent_runs|agent_run_events|plugin_component_admissions|host_owners|host_access_sessions|host_device_keys|identity_users|identity_tenants|identity_account_connections)\b/i;
// Row locks used by admission and authorization must not wake another read.
const lockOnly = /^\s*UPDATE\s+\w+\s+SET\s+(\w+)\s*=\s*\1\s+WHERE\b/i;

interface CommitContext<T> {
  getStore(): T | undefined;
  run<R>(value: T, task: () => R): R;
}
interface CommitScope {
  active: boolean;
  guards: readonly SqliteDriverStatement[];
}
export interface MobileSqliteDriverOptions {
  sha256Hex?: (text: string) => string;
  /** The trusted realm supplies its verified async context implementation. */
  createAsyncContext?<T>(): CommitContext<T>;
  /**
   * Host copy of the database taken before a domain migration applies
   * (desktop parity would take an online backup; platforms differ). Called
   * inside the migration's coordination key, so it cannot interleave with a
   * second migration of the same domain.
   */
  beforeMigrate?: (facts: { domain: string; version: number; path: string }) => Promise<void>;
  /** Overrides the 5s an open `transact` transaction may go without a command. */
  transactionIdleMs?: number;
}

/**
 * Open failure carrying the native release disposition: when
 * `bindingRetained` is true the driver could NOT release the host binding
 * either, so the caller still owns the raw handle and must retry its
 * release — the failed open never silently swallows a failed cleanup.
 */
export class MobileSqliteOpenError extends SqliteOwnerError {
  constructor(
    code: SqliteOwnerErrorCode,
    message: string,
    readonly bindingRetained: boolean
  ) {
    super(code, message);
    this.name = 'MobileSqliteOpenError';
  }
}

export class MobileSqliteDriver implements SqliteDriverPort {
  onSessionCommit: (() => void) | undefined;
  private sessionWritePending = false;
  readonly path: string;
  private readonly commitContext: CommitContext<readonly CommitScope[]> | undefined;
  readonly commitChecks: CommitContext<CommitCheckScope> | undefined;
  private closed = false;
  private closing = false;
  private closeRequested: Promise<void> | undefined;
  private readonly barriers = new Set<() => Promise<void>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly options: MobileSqliteDriverOptions;
  private pending = 0;
  private coordinationCount = 0;
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly binding: MobileSqliteBinding,
    options: MobileSqliteDriverOptions
  ) {
    this.path = binding.path;
    this.options = options;
    this.commitContext = options.createAsyncContext?.<readonly CommitScope[]>();
    this.commitChecks = options.createAsyncContext?.<CommitCheckScope>();
  }

  /**
   * Opens the host binding as the domain owner. Fails closed with a taxonomy
   * code when the host cannot claim exclusive ownership or the file carries a
   * future schema; the binding is released on any failed open.
   */
  static open(
    binding: MobileSqliteBinding,
    options: MobileSqliteDriverOptions = {}
  ): MobileSqliteDriver {
    if (typeof binding.path !== 'string' || binding.path.length === 0) {
      throw new SqliteOwnerError(
        'sqlite_open_failed',
        'mobile binding must report the database path'
      );
    }
    if (binding.exclusive !== true) {
      throw new SqliteOwnerError(
        'sqlite_owner_locked',
        `${binding.path} is not claimed as exclusively owned by this host`
      );
    }
    const driver = new MobileSqliteDriver(binding, options);
    try {
      driver.bootstrap();
    } catch (error) {
      const failure = driver.typedFailure(error, 'open');
      // Fail-closed AND honest about cleanup: a failed release keeps the
      // caller in charge of the raw binding (it must retry the native
      // close) instead of reporting a takeover that never completed.
      const release = driver.tryReleaseBinding();
      throw new MobileSqliteOpenError(failure.code, failure.message, !release.released);
    }
    return driver;
  }

  private bootstrap(): void {
    const version = Number(
      this.binding.execute('PRAGMA user_version', []).rows[0]?.['user_version'] ?? 0
    );
    if (version > 1) throw new SqliteOwnerError('sqlite_schema_newer_than_runtime');
    this.binding.executeScript(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=1000'
    );
    if (version === 0) this.binding.executeScript('PRAGMA user_version=1');
    this.binding.executeScript(
      'CREATE TABLE IF NOT EXISTS keeco_schema_versions (domain TEXT PRIMARY KEY, version INTEGER NOT NULL)'
    );
    this.binding.executeScript(
      'CREATE TABLE IF NOT EXISTS keeco_domain_migrations (domain TEXT NOT NULL, version INTEGER NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY(domain,version))'
    );
  }

  async withCommitGuard<T>(
    guards: readonly SqliteDriverStatement[],
    task: () => Promise<T>
  ): Promise<T> {
    if (!this.commitContext) throw new Error('mobile_sqlite_commit_context_required');
    const scope: CommitScope = { active: true, guards: structuredClone(guards) };
    try {
      return await this.commitContext.run([...(this.commitContext.getStore() ?? []), scope], task);
    } finally {
      scope.active = false;
    }
  }

  /** Trusted background owners re-admit durable work using its own sealed Run.
   * A scheduler wake must not inherit the transient HTTP/bridge caller's scope. */
  independentWork<T>(task: () => T): T {
    const unchecked = () =>
      this.commitChecks ? this.commitChecks.run({ checks: [] }, task) : task();
    return this.commitContext ? this.commitContext.run([], unchecked) : unchecked();
  }

  private guardedBatch(
    statements: readonly SqliteDriverStatement[],
    transaction: boolean,
    rebuild = false
  ): Promise<SqliteDriverResult[]> {
    const scopes = this.commitContext?.getStore() ?? [];
    const guards = scopes.flatMap((scope) => [...scope.guards]);
    const copy = structuredClone([...guards, ...statements, ...guards]);
    return this.enqueue(() => {
      if (scopes.some((scope) => !scope.active))
        throw new SqliteOwnerError('sqlite_compare_and_swap_failed');
      this.assertRequestLimits(copy);
      const result = rebuild
        ? this.executeRebuild(copy)
        : this.executeStatements(copy, transaction || guards.length > 0);
      return result.slice(guards.length, guards.length + statements.length);
    });
  }

  async query(sql: string, params: readonly SqliteDriverValue[] = []): Promise<SqliteDriverResult> {
    return (await this.guardedBatch([{ sql, params }], false))[0]!;
  }

  transaction(statements: readonly SqliteDriverStatement[]): Promise<SqliteDriverResult[]> {
    return this.guardedBatch(statements, true);
  }

  transact<T>(work: (tx: SqliteDriverTransaction) => Promise<T>): Promise<T> {
    const scopes = this.commitContext?.getStore() ?? [];
    const guards = structuredClone(scopes.flatMap((scope) => [...scope.guards]));
    return this.enqueue(() => this.runTransaction(work, scopes, guards));
  }

  private async runTransaction<T>(
    work: (tx: SqliteDriverTransaction) => Promise<T>,
    scopes: readonly CommitScope[],
    guards: readonly SqliteDriverStatement[]
  ): Promise<T> {
    const native = <R>(run: () => R): R => {
      try {
        return run();
      } catch (error) {
        throw this.typedFailure(error, 'query');
      }
    };
    const verify = () => {
      if (scopes.some((scope) => !scope.active))
        throw new SqliteOwnerError('sqlite_compare_and_swap_failed');
      for (const guard of guards) this.executeStatement(guard);
    };
    let open = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire!: (error: SqliteOwnerError) => void;
    const expired = new Promise<never>((_, reject) => (expire = reject));
    expired.catch(() => undefined);
    const rollback = () => {
      open = false;
      try {
        this.binding.executeScript('ROLLBACK');
      } catch {
        // The failure that ended the transaction is the one reported.
      }
    };
    const idle = () => {
      timer = setTimeout(() => {
        rollback();
        expire(new SqliteOwnerError('sqlite_transaction_idle'));
      }, this.options.transactionIdleMs ?? DEFAULT_TRANSACTION_IDLE_MS);
    };
    try {
      this.sessionWritePending = false;
      native(() => this.binding.executeScript('BEGIN IMMEDIATE'));
      open = true;
      native(verify);
      idle();
      const result = await Promise.race([
        work({
          // A close requested meanwhile waits for this transaction, so its
          // commands run while the driver is already closing.
          run: async (statements) => {
            if (!open) throw new SqliteOwnerError('sqlite_transaction_ended');
            clearTimeout(timer);
            try {
              return native(() => {
                const copy = structuredClone([...statements]);
                this.assertRequestLimits(copy);
                return copy.map((statement) => this.executeStatement(statement));
              });
            } finally {
              idle();
            }
          }
        }),
        expired
      ]);
      clearTimeout(timer);
      native(() => {
        verify();
        this.binding.executeScript('COMMIT');
      });
      open = false;
      this.notifySessionCommit();
      return result;
    } catch (error) {
      clearTimeout(timer);
      if (open) rollback();
      throw error;
    }
  }

  async migrate(
    domain: string,
    version: number,
    statements: readonly SqliteDriverStatement[],
    options: SqliteMigrationOptions = {}
  ): Promise<void> {
    await this.coordinate(`schema:${domain}`, async () => {
      const state = (
        await this.query(
          `SELECT (SELECT version FROM keeco_schema_versions WHERE domain=?) AS version,
                  (SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=?) AS checksum`,
          [domain, domain, version]
        )
      ).rows[0]!;
      const previous = Number(state['version'] ?? 0);
      const checksum = (this.options.sha256Hex ?? sha256Hex)(JSON.stringify(statements));
      if (previous === version && state['checksum'] !== checksum) {
        throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');
      }
      if (previous > version) {
        throw new SqliteOwnerError('sqlite_domain_schema_newer_than_runtime');
      }
      if (previous === version) return;
      if (version !== previous + 1) {
        throw new SqliteOwnerError('sqlite_domain_migration_gap');
      }
      await this.options.beforeMigrate?.({ domain, version, path: this.path });
      await this.guardedBatch(
        [
          ...statements,
          {
            sql: 'INSERT INTO keeco_domain_migrations(domain,version,checksum) VALUES(?,?,?)',
            params: [domain, version, checksum]
          },
          {
            sql: 'INSERT INTO keeco_schema_versions(domain,version) VALUES (?,?) ON CONFLICT(domain) DO UPDATE SET version=excluded.version',
            params: [domain, version]
          }
        ],
        true,
        options.rebuild === true
      );
    });
  }

  async coordinate<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
    if (this.coordinationCount >= MAX_QUEUE_DEPTH) {
      throw new SqliteOwnerError('sqlite_queue_full');
    }
    this.coordinationCount += 1;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => {
        if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
        return work();
      });
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      this.coordinationCount -= 1;
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }

  async tryCoordinate<T>(key: string, work: () => Promise<T>): Promise<CoordinateAttempt<T>> {
    if (this.locks.has(key)) return { held: false };
    return { held: true, value: await this.coordinate(key, work) };
  }

  beforeClose(drain: () => Promise<void>): () => void {
    if (this.closed || this.closing || this.closeRequested !== undefined) {
      throw new SqliteOwnerError('sqlite_owner_closed');
    }
    this.barriers.add(drain);
    return () => {
      this.barriers.delete(drain);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Concurrent callers JOIN one attempt (including its failure); a failed
    // attempt never pins the failure — an explicit close() starts a new one.
    this.closeRequested ??= this.attemptClose().catch((error: unknown) => {
      this.closeRequested = undefined;
      throw error;
    });
    return this.closeRequested;
  }

  private async attemptClose(): Promise<void> {
    const results = await Promise.allSettled([...this.barriers].map((drain) => drain()));
    const failed = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failed.length > 0) {
      // Before any release begins: the driver stays fully usable.
      throw new SqliteOwnerError(
        'sqlite_dependents_not_drained',
        failed
          .map((result) =>
            result.reason instanceof Error ? result.reason.message : String(result.reason)
          )
          .join(' · ')
      );
    }
    this.closing = true;
    await this.tail.catch(() => undefined);
    // A checkpoint failure must not lose the REAL close result: the native
    // release runs regardless, and its outcome decides retryability below.
    let checkpointError: unknown;
    try {
      this.binding.executeScript('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      checkpointError = error;
    }
    try {
      this.binding.close();
    } catch (error) {
      // Native release FAILED: reject honestly, never declare closed. New
      // work stays refused (closing) and the handle is retained so an
      // explicit close() retries the release; the release result outranks
      // a checkpoint failure because it is the state callers may retry.
      throw error instanceof SqliteOwnerError ? error : this.typedFailure(error, 'query');
    }
    this.closed = true;
    if (checkpointError !== undefined) {
      // Released and closed for real; the checkpoint failure still crosses
      // typed — reported, never swallowed — but nothing is left to retry.
      throw checkpointError instanceof SqliteOwnerError
        ? checkpointError
        : this.typedFailure(checkpointError, 'query');
    }
  }

  private enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.closed || this.closing) {
      return Promise.reject(new SqliteOwnerError('sqlite_owner_closed'));
    }
    if (this.pending >= MAX_QUEUE_DEPTH) {
      return Promise.reject(new SqliteOwnerError('sqlite_queue_full'));
    }
    this.pending += 1;
    const next = this.tail.then(() => {
      if (this.closed || this.closing) throw new SqliteOwnerError('sqlite_owner_closed');
      return work();
    });
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next.finally(() => {
      this.pending -= 1;
    });
  }

  private executeStatements(
    statements: readonly SqliteDriverStatement[],
    transactional: boolean
  ): SqliteDriverResult[] {
    this.sessionWritePending = false;
    if (transactional) this.binding.executeScript('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => this.executeStatement(statement));
      if (transactional) this.binding.executeScript('COMMIT');
      this.notifySessionCommit();
      return results;
    } catch (error) {
      if (transactional) {
        try {
          this.binding.executeScript('ROLLBACK');
        } catch {
          // Preserve the original failure; the rollback outcome is secondary.
        }
      }
      throw this.typedFailure(error, 'query');
    }
  }

  /**
   * SQLite's table rebuild procedure. foreign_keys is a no-op inside a
   * transaction, and this queue turn is the only one on the connection until
   * it is restored.
   */
  private executeRebuild(statements: readonly SqliteDriverStatement[]): SqliteDriverResult[] {
    try {
      this.binding.executeScript('PRAGMA foreign_keys=OFF');
      this.binding.executeScript('BEGIN IMMEDIATE');
    } catch (error) {
      this.restoreForeignKeys();
      throw this.typedFailure(error, 'query');
    }
    try {
      this.binding.executeScript('PRAGMA legacy_alter_table=ON');
      const before = this.foreignKeyViolations();
      const results = statements.map((statement) => this.executeStatement(statement));
      for (const [key, count] of this.foreignKeyViolations())
        if (count > (before.get(key) ?? 0))
          throw new SqliteOwnerError('sqlite_migration_foreign_key_violation');
      this.binding.executeScript('COMMIT');
      return results;
    } catch (error) {
      try {
        this.binding.executeScript('ROLLBACK');
      } catch {
        // Preserve the original failure; the rollback outcome is secondary.
      }
      throw this.typedFailure(error, 'query');
    } finally {
      this.restoreForeignKeys();
    }
  }

  /** Violation count per (child table, parent table) pair. */
  private foreignKeyViolations(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of this.binding.execute('PRAGMA foreign_key_check', []).rows) {
      const key = JSON.stringify([row['table'], row['parent']]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  /** A connection that cannot prove foreign keys are enforced again takes no further work. */
  private restoreForeignKeys(): void {
    try {
      this.binding.executeScript('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON');
      const read = (pragma: string) =>
        Number(this.binding.execute(`PRAGMA ${pragma}`, []).rows[0]?.[pragma]);
      if (read('foreign_keys') === 1 && read('legacy_alter_table') === 0) return;
    } catch {
      // Refused below.
    }
    this.closing = true;
  }

  private notifySessionCommit() {
    if (!this.sessionWritePending) return;
    this.sessionWritePending = false;
    try {
      this.onSessionCommit?.();
    } catch {
      // A failed wake cannot roll back or reject a committed write.
    }
  }

  private executeStatement(statement: SqliteDriverStatement): SqliteDriverResult {
    if (typeof statement.sql !== 'string' || statement.sql.trim().length === 0) {
      throw new SqliteOwnerError('sqlite_query_failed', 'statement sql must be a non-empty string');
    }
    if (statement.script === true) {
      if ((statement.params?.length ?? 0) > 0 || statement.expectRows !== undefined) {
        throw new SqliteOwnerError('sqlite_script_parameters_forbidden');
      }
      this.binding.executeScript(statement.sql);
      return { rows: [], changes: 0 };
    }
    const outcome = this.binding.execute(statement.sql, statement.params ?? []);
    if (
      this.onSessionCommit &&
      !this.sessionWritePending &&
      (outcome.changes > 0 || outcome.rows.length > 0) &&
      sessionWrite.test(statement.sql) &&
      !lockOnly.test(statement.sql)
    )
      this.sessionWritePending = true;
    if (outcome.read) {
      this.assertResultLimits(outcome.rows);
      if (statement.expectRows !== undefined && outcome.rows.length !== statement.expectRows) {
        throw new SqliteOwnerError('sqlite_compare_and_swap_failed');
      }
      return { rows: outcome.rows, changes: 0 };
    }
    if (statement.expectRows !== undefined && outcome.changes !== statement.expectRows) {
      throw new SqliteOwnerError('sqlite_compare_and_swap_failed');
    }
    return { rows: [], changes: outcome.changes };
  }

  private assertRequestLimits(statements: readonly SqliteDriverStatement[]): void {
    if (statements.length > MAX_REQUEST_STATEMENTS) {
      throw new SqliteOwnerError('sqlite_request_limit');
    }
    if (utf8Length(JSON.stringify(statements)) > MAX_REQUEST_BYTES) {
      throw new SqliteOwnerError('sqlite_request_limit');
    }
  }

  private assertResultLimits(rows: readonly MobileSqliteRow[]): void {
    if (rows.length > MAX_RESULT_ROWS) throw new SqliteOwnerError('sqlite_result_limit');
    let bytes = 0;
    for (const row of rows) {
      bytes += utf8Length(JSON.stringify(row));
      if (bytes > MAX_RESULT_BYTES) throw new SqliteOwnerError('sqlite_result_limit');
    }
  }

  private typedFailure(error: unknown, context: 'open' | 'query'): SqliteOwnerError {
    if (error instanceof SqliteOwnerError) return error;
    const record =
      typeof error === 'object' && error !== null
        ? (error as { code?: unknown; message?: unknown })
        : {};
    if (typeof record.code === 'string' && isSqliteOwnerErrorCode(record.code)) {
      return new SqliteOwnerError(
        record.code,
        typeof record.message === 'string' ? record.message : record.code
      );
    }
    const message = typeof record.message === 'string' ? record.message : String(error);
    if (/^keeco_host: sqlite_result_too_large(?::|$)/.test(message))
      return new SqliteOwnerError('sqlite_result_limit');
    if (isSqliteOwnerErrorCode(message)) return new SqliteOwnerError(message);
    return new SqliteOwnerError(classifySqliteFailure(error, context), message);
  }

  /** Releases the native binding, REPORTING the outcome instead of swallowing it. */
  private tryReleaseBinding(): { released: boolean } {
    try {
      this.binding.close();
      return { released: true };
    } catch {
      return { released: false };
    }
  }
}

/** Narrow helper for hosts that pass values from untyped native APIs. */
export const isMobileSqliteValue = (value: unknown): value is MobileSqliteValue =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  value instanceof Uint8Array;
