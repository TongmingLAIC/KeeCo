/** Only this dedicated thread imports DatabaseSync. Never imported by the API. */
import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { DatabaseSync, backup, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { chmodSync, openSync, closeSync, statSync } from 'node:fs';
import { classifySqliteFailure, isSqliteOwnerErrorCode } from './sqlite-errors.js';
import { tableEffects } from './sqlite-read-cache.js';
import { setupRevision, SqliteStatements } from './sqlite-statements.js';

const port = parentPort!;
let db: DatabaseSync | undefined, owner: DatabaseSync | undefined;
let statements: SqliteStatements | undefined;
let totalChangesStmt: StatementSync | undefined;

function totalChanges(): number {
  return Number((totalChangesStmt!.get() as { changes: number | bigint }).changes);
}
function describeTables() {
  return tableEffects(
    db!
      .prepare(
        'SELECT type, name, tbl_name, sql FROM sqlite_schema UNION ALL SELECT type, name, tbl_name, sql FROM sqlite_temp_schema'
      )
      .all() as unknown as Parameters<typeof tableEffects>[0]
  );
}
// Without statistics the planner cannot tell that a tenant index matches
// every row of a single-tenant file, and scans through it.
function refreshStatistics(pragma: string) {
  try {
    db!.exec(pragma);
  } catch {
    // Statistics only change plans; a database that refuses them stays usable.
  }
}
// Compiled once: the read-only mode check runs before every transaction, and a
// prepared PRAGMA reads live connection state on each step.
let queryOnlyProbe: StatementSync | undefined;
try {
  let created = true;
  for (const path of [workerData.path, `${workerData.path}.owner`]) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      created = false;
      closeSync(openSync(path, 'a', 0o600));
    }
    if (statSync(path).nlink !== 1) throw new Error('sqlite_hardlink_not_supported');
    chmodSync(path, 0o600);
  }
  // A separate rollback-journal DB supplies an OS-released lifetime owner
  // lock. Do not delete/rename it: crashes release locks without stale PID files.
  owner = new DatabaseSync(`${workerData.path}.owner`);
  owner.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  db = new DatabaseSync(workerData.path);
  db.function('keeco_text_sha256', { deterministic: true, directOnly: true }, (value) => {
    if (value == null) return null;
    if (typeof value !== 'string') throw new Error('expected_text');
    return createHash('sha256').update(value).digest('hex');
  });
  const version = Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
  const fresh =
    created && version === 0 && db.prepare('PRAGMA page_count').get()?.['page_count'] === 0;
  if (version > 1) throw new Error('sqlite_schema_newer_than_runtime');
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=1000'
  );
  if (version === 0) db.exec('PRAGMA user_version=1');
  db.exec(
    'CREATE TABLE IF NOT EXISTS keeco_schema_versions (domain TEXT PRIMARY KEY, version INTEGER NOT NULL)'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS keeco_domain_migrations (domain TEXT NOT NULL, version INTEGER NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY(domain,version))'
  );
  chmodSync(workerData.path, 0o600);
  chmodSync(`${workerData.path}.owner`, 0o600);
  refreshStatistics('PRAGMA optimize=0x10002');
  statements = new SqliteStatements((sql) => db!.prepare(sql));
  totalChangesStmt = db!.prepare('SELECT total_changes() AS changes');
  queryOnlyProbe = db.prepare('PRAGMA query_only');
  port.postMessage({ ready: true, fresh });
} catch (error) {
  db?.close();
  owner?.close();
  const message = error instanceof Error ? error.message : 'sqlite_open_failed';
  port.postMessage({
    ready: false,
    error: message,
    code: isSqliteOwnerErrorCode(message) ? message : classifySqliteFailure(error, 'open')
  });
  port.close();
}
/** Violation count per (child table, parent table) pair. */
function foreignKeyViolations(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of db!.prepare('PRAGMA foreign_key_check').iterate()) {
    const key = JSON.stringify([row['table'], row['parent']]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** A connection that cannot prove foreign keys are enforced again is never used. */
function restoreForeignKeys() {
  try {
    db!.exec('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON');
    if (
      Number(db!.prepare('PRAGMA foreign_keys').get()?.['foreign_keys']) === 1 &&
      Number(db!.prepare('PRAGMA legacy_alter_table').get()?.['legacy_alter_table']) === 0
    )
      return;
  } catch {
    // Refused below.
  }
  try {
    statements!.clear();
    db!.close();
    owner!.close();
  } catch {
    // The worker exits either way and the owner reports itself closed.
  } finally {
    process.exit(1);
  }
}

// The interactive transaction that currently holds the connection.
let openTransaction: number | undefined;
let commandTail = Promise.resolve();
setInterval(() => {
  commandTail = commandTail.then(() => {
    if (openTransaction === undefined) refreshStatistics('PRAGMA optimize');
  });
}, 3_600_000).unref();
port.on(
  'message',
  (request: {
    id: number;
    measure?: boolean;
    describe?: boolean;
    close?: boolean;
    backupPath?: string;
    hostFacts?: { diskType?: string };
    statements: { sql: string; params?: SQLInputValue[]; expectRows?: number; script?: boolean }[];
    transaction?: boolean;
    rebuild?: boolean;
    expectedRevision?: string;
    lifecycleFences?: Int32Array[];
    tx?: { id: number; phase: 'begin' | 'run' | 'commit' | 'rollback'; savepoint?: boolean };
  }) => {
    commandTail = commandTail.then(async () => {
      const startedAt = request.measure ? performance.now() : 0;
      const phase = request.tx?.phase;
      // Whether a failure of this request ends a transaction that must be rolled back.
      let ends = false;
      let savepoint: 'open' | 'released' | undefined;
      let rebuilding = false;
      try {
        // Fail closed if a command ever arrives across a transaction boundary.
        if (
          openTransaction === undefined
            ? phase !== undefined && phase !== 'begin'
            : request.tx?.id !== openTransaction || phase === 'begin'
        )
          throw Error('sqlite_transaction_ended');
        ends =
          request.transaction === true ||
          (phase !== undefined && phase !== 'run') ||
          request.tx?.savepoint === true;
        if (request.backupPath) {
          await backup(db!, request.backupPath);
          chmodSync(request.backupPath, 0o600);
          // The manifest is VERIFIED on the produced file, not assumed: a
          // second read-only connection proves the snapshot opens, passes
          // integrity_check and reports its real schema state.
          const check = new DatabaseSync(request.backupPath, { readOnly: true });
          try {
            const integrity = check.prepare('PRAGMA integrity_check').get()?.['integrity_check'];
            if (integrity !== 'ok') throw new Error('sqlite_corrupt');
            const userVersion = Number(
              check.prepare('PRAGMA user_version').get()?.['user_version']
            );
            const schemaVersions: Record<string, number> = {};
            for (const row of check
              .prepare('SELECT domain, version FROM keeco_schema_versions')
              .iterate()) {
              const record = row as { domain: string; version: number };
              schemaVersions[record.domain] = Number(record.version);
            }
            // Durability evidence (delivery doc: SQLite 落盘保障需记录
            // journaling/synchronous 配置、磁盘类型和备份方式). Pragmas are
            // read back from the LIVE connection — recorded settings, never
            // intentions — plus the backup file's own persisted journal mode
            // and the API that produced the snapshot (a hand copy of the live
            // file is not this method and cannot claim it).
            const backupFileJournalMode = String(
              check.prepare('PRAGMA journal_mode').get()?.['journal_mode']
            );
            const durability = {
              journalMode: String(db!.prepare('PRAGMA journal_mode').get()?.['journal_mode']),
              synchronous: Number(db!.prepare('PRAGMA synchronous').get()?.['synchronous']),
              foreignKeys: Number(db!.prepare('PRAGMA foreign_keys').get()?.['foreign_keys']),
              busyTimeoutMs: Number(db!.prepare('PRAGMA busy_timeout').get()?.['timeout']),
              walAutocheckpoint: Number(
                db!.prepare('PRAGMA wal_autocheckpoint').get()?.['wal_autocheckpoint']
              ),
              backupFileJournalMode,
              backupMethod: 'sqlite-online-backup' as const
            };
            port.postMessage({
              id: request.id,
              result: [],
              manifest: {
                path: request.backupPath,
                createdAt: new Date().toISOString(),
                integrity: 'ok',
                userVersion,
                schemaVersions,
                bytes: statSync(request.backupPath).size,
                durability,
                hostFacts: request.hostFacts
              }
            });
          } finally {
            check.close();
          }
          return;
        }
        if (request.close) {
          statements!.clear();
          db!.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          db!.close();
          owner!.close();
          port.postMessage({ id: request.id, result: [] });
          port.close();
          return;
        }
        const assertLifecycle = () => {
          if (request.lifecycleFences?.some((fence) => Atomics.load(fence, 0) !== 0))
            throw Error('sqlite_lifecycle_revoked');
        };
        assertLifecycle();
        if (request.transaction || phase === 'begin') {
          // foreign_keys is a no-op inside a transaction, and this request is the
          // only one on the connection until it is restored below.
          if (request.rebuild && request.transaction && openTransaction === undefined) {
            rebuilding = true;
            db!.exec('PRAGMA foreign_keys=OFF');
          }
          // query_only forbids acquiring a write transaction even for SELECTs.
          // Keep one consistent snapshot and all final predicates; SQLite itself
          // still rejects every write while the owner has selected read-only mode.
          const readOnly = Number(queryOnlyProbe!.get()?.['query_only']) === 1;
          db!.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
          if (
            request.expectedRevision !== undefined &&
            statements!.prepare(`SELECT ${setupRevision} AS revision`).get()?.['revision'] !==
              request.expectedRevision
          ) {
            // Only this reply proves no migration or caller guard ran and rollback succeeded.
            db!.exec('ROLLBACK');
            port.postMessage({ id: request.id, snapshotChanged: true });
            return;
          }
          if (phase === 'begin') openTransaction = request.tx!.id;
          if (rebuilding) db!.exec('PRAGMA legacy_alter_table=ON');
        }
        const violationsBefore = rebuilding ? foreignKeyViolations() : undefined;
        if (phase === 'run' && request.tx?.savepoint) {
          // A SAVEPOINT outside a transaction would commit on RELEASE.
          if (!db!.isTransaction) throw Error('sqlite_transaction_ended');
          db!.exec('SAVEPOINT keeco_worker_scope');
          ends = false;
          savepoint = 'open';
        }
        const results = [];
        let bytes = 0;
        for (const statement of request.statements) {
          if (statement.script) {
            if (statement.params?.length || statement.expectRows !== undefined)
              throw Error('sqlite_script_parameters_forbidden');
            statements!.clear();
            db!.exec(statement.sql);
            results.push({ rows: [], changes: 0 });
            continue;
          }
          const prepared = statements!.prepare(statement.sql);
          const params = statement.params ?? [];
          if (prepared.columns().length) {
            const rows = [];
            // Column-name accounting is per statement, not per row. Key bytes
            // come from the first materialized row's own keys — metadata
            // objects from columns() are not the wire keys (duplicate column
            // names already collapsed there) — and every row of one statement
            // carries the identical key set.
            let keyBytes = -1;
            // Exact int64 reads: SQLite INTEGER columns can hold values
            // beyond the JS safe-integer range — SQL expressions like
            // revision+1 or MAX(seq) can produce them even when every writer
            // binds safe numbers. The default driver mode returns those
            // lossy as Number; instead read every integer as BigInt and
            // convert back exactly, rejecting the unsafe few loudly instead
            // of silently corrupting sequence/revision fields.
            prepared.setReadBigInts(true);
            for (const row of prepared.iterate(...params)) {
              for (const key of Object.keys(row)) {
                const value = (row as Record<string, unknown>)[key];
                if (typeof value === 'bigint') {
                  // Number.MAX_SAFE_INTEGER = 2^53-1: the strict bound for an
                  // exact BigInt→Number round trip.
                  if (value > 9007199254740991n || value < -9007199254740991n)
                    throw Error('sqlite_integer_out_of_range');
                  (row as Record<string, unknown>)[key] = Number(value);
                }
              }
              if (keyBytes < 0)
                keyBytes = Object.keys(row).reduce(
                  (sum, key) => sum + Buffer.byteLength(JSON.stringify(key)) + 2,
                  0
                );
              // Structured-clone transports BLOBs as bytes, not JSON arrays of
              // decimal integers. Charging their JSON expansion rejects valid
              // Office archives far below the bounded 16 MiB result budget.
              bytes += 2 + keyBytes;
              for (const value of Object.values(row))
                bytes +=
                  value instanceof Uint8Array
                    ? value.byteLength
                    : Buffer.byteLength(JSON.stringify(value));
              if (rows.length >= 10_000 || bytes > 16 * 1024 * 1024)
                throw Error('sqlite_result_limit');
              rows.push(row);
            }
            if (statement.expectRows !== undefined && rows.length !== statement.expectRows)
              throw Error('sqlite_compare_and_swap_failed');
            results.push({ rows, changes: 0 });
          } else {
            const result = prepared.run(...params);
            if (
              statement.expectRows !== undefined &&
              Number(result.changes) !== statement.expectRows
            )
              throw Error('sqlite_compare_and_swap_failed');
            results.push({ rows: [], changes: Number(result.changes) });
          }
        }
        if (violationsBefore)
          for (const [key, count] of foreignKeyViolations())
            if (count > (violationsBefore.get(key) ?? 0))
              throw Error('sqlite_migration_foreign_key_violation');
        if (savepoint === 'open') {
          assertLifecycle();
          db!.exec('RELEASE SAVEPOINT keeco_worker_scope');
          savepoint = 'released';
          // A failure after release must roll back the outer transaction.
          ends = true;
        }
        // Final atomic active check is the commit linearization point. There is
        // no await before COMMIT; a later revoke cannot undo an accepted commit.
        if (phase !== 'rollback') assertLifecycle();
        if (phase === 'rollback') db!.exec('ROLLBACK');
        else if (request.transaction || phase === 'commit') db!.exec('COMMIT');
        if (phase === 'commit' || phase === 'rollback') openTransaction = undefined;
        port.postMessage({
          id: request.id,
          result: results,
          totalChanges: totalChanges(),
          ...(request.describe && { effects: describeTables() }),
          ...(request.measure && { workerMs: performance.now() - startedAt })
        });
      } catch (error) {
        let savepointStatements = savepoint === 'released' ? 2 : 0;
        if (savepoint === 'open') {
          savepointStatements = 1;
          try {
            db!.exec('ROLLBACK TO SAVEPOINT keeco_worker_scope');
            savepointStatements++;
            db!.exec('RELEASE SAVEPOINT keeco_worker_scope');
            savepointStatements++;
            // A revoked inner scope must also invalidate the enclosing transaction.
            if (request.lifecycleFences?.some((fence) => Atomics.load(fence, 0) !== 0)) ends = true;
          } catch {
            ends = true;
          }
        }
        if (phase === 'run' && openTransaction === request.tx!.id && !db!.isTransaction)
          ends = true;
        if (ends) {
          if (phase !== undefined) openTransaction = undefined;
          try {
            db!.exec('ROLLBACK');
          } catch {
            /* preserve original failure */
          }
        }
        const message = error instanceof Error ? error.message : 'sqlite_query_failed';
        let changes: number | undefined;
        if (!request.close)
          try {
            changes = totalChanges();
          } catch {
            // A closed database cannot report changes. Preserve the original error.
          }
        port.postMessage({
          id: request.id,
          error: message,
          ...(request.measure && { savepointStatements }),
          code: isSqliteOwnerErrorCode(message) ? message : classifySqliteFailure(error, 'query'),
          totalChanges: changes
        });
      } finally {
        if (rebuilding) restoreForeignKeys();
      }
    });
  }
);
