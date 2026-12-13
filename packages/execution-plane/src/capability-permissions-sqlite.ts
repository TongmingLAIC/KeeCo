import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  sqliteCommitFence,
  sqliteEngine,
  type CommitFence,
  type SqliteDriverPort
} from '@keeco/storage/driver';
import type { RunRecord } from '@keeco/agent-runtime/portable';
import type { TaskEvidenceQuery } from './session-task-lineage.js';
import type { TaskDelegationManagement } from './task-delegation-management.js';
import type { OfficeTaskPermissionEvidence } from './office-task-permission.js';
import {
  OwnerApplicationSettings,
  SqlCapabilityPermissionStorage,
  type PermissionRuns
} from './capability-permission-storage.js';
import type { CapabilityPermissionStorage } from './capability-permissions-core.js';
type ExecutorSource = (tenants: string[]) => Promise<{ key: string; name: string }[]>;
type SqliteDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks'>> &
  Partial<Pick<import('@keeco/storage').SqliteDatabase, 'withCommitGuard'>>;

/** The owner's application policy holds while the driver re-runs its guard in every commit. */
function ownerFence(db: SqliteDatabase): CommitFence | undefined {
  const withCommitGuard = db.withCommitGuard;
  return withCommitGuard && sqliteCommitFence({ withCommitGuard: withCommitGuard.bind(db) });
}

/** The desktop and mobile hosts' capability permission storage, opened on their SQLite database. */
export class SqliteCapabilityPermissionStorage extends SqlCapabilityPermissionStorage {
  declare readonly sessionTaskLineage: (run: RunRecord) => Promise<RunRecord[]>;
  declare readonly taskDelegations: TaskDelegationManagement;
  declare readonly officeTasks: OfficeTaskPermissionEvidence;
  private constructor(
    db: SqliteDatabase,
    runs: PermissionRuns,
    installedExecutors?: ExecutorSource,
    sessionFolder?: CapabilityPermissionStorage['sessionFolder']
  ) {
    const query: TaskEvidenceQuery = (sql, values) => {
      const params: unknown[] = [];
      const statement = sql.replace(/\$(\d+)/g, (_, index: string) => {
        params.push(values[Number(index) - 1]);
        return '?';
      });
      return db.query(statement, params as Parameters<SqliteDatabase['query']>[1]);
    };
    super(
      sqliteEngine(db),
      runs,
      {
        owner: 'local-owner',
        installedExecutors,
        sessionFolder,
        taskEvidence: { query, sqlite: true }
      },
      ownerFence(db)
    );
  }
  /** Finish a historical policy migration only when its original Run-schema parent exists. */
  static async openOwnerSettings(db: SqliteDatabase): Promise<OwnerApplicationSettings> {
    const { rows } = await db.query(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM sqlite_master WHERE name='agent_runs' AND type='table')
      AND EXISTS(SELECT 1 FROM keeco_schema_versions WHERE domain='capability-permissions')
      AND NOT EXISTS(SELECT 1 FROM host_owner_migration_receipts WHERE domain='capability_permissions')`);
    if (rows.length) await this.prepareSchema(db);
    return new OwnerApplicationSettings(sqliteEngine(db), ownerFence(db));
  }

  static async open(
    db: SqliteDatabase,
    runs: PermissionRuns,
    installedExecutors?: ExecutorSource,
    sessionFolder?: CapabilityPermissionStorage['sessionFolder']
  ) {
    await this.prepareSchema(db);
    return new SqliteCapabilityPermissionStorage(db, runs, installedExecutors, sessionFolder);
  }

  private static async prepareSchema(db: SqliteDatabase) {
    const version = Number(
      (
        await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'capability-permissions'
        ])
      ).rows[0]?.version ?? 0
    );
    if (version <= 1)
      await db.migrate('capability-permissions', 1, [
        {
          script: true,
          sql: `
      CREATE TABLE account_capability_settings (
        account_id TEXT NOT NULL REFERENCES identity_accounts(id), capability TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL,
        authorization_scope TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,capability));
      CREATE TABLE account_capability_setting_events (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, capability TEXT NOT NULL,
        enabled INTEGER NOT NULL, revision INTEGER NOT NULL, authorization_scope TEXT,
        created_at TEXT NOT NULL);
    `
        }
      ]);
    if (version <= 2)
      await db.migrate('capability-permissions', 2, [
        {
          script: true,
          sql: `
      ALTER TABLE account_capability_settings ADD COLUMN mode TEXT CHECK(mode IN ('ask','allow','deny'));
      ALTER TABLE account_capability_setting_events ADD COLUMN mode TEXT CHECK(mode IN ('ask','allow','deny'));
      UPDATE account_capability_settings SET mode=CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END;
      UPDATE account_capability_setting_events SET mode=CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END;
    `
        }
      ]);
    if (version <= 3)
      await db.migrate('capability-permissions', 3, [
        {
          script: true,
          sql: `
      ALTER TABLE account_capability_settings RENAME TO legacy_account_capability_settings;
      CREATE TABLE account_capability_settings (
        account_id TEXT NOT NULL REFERENCES identity_accounts(id), executor_key TEXT NOT NULL,
        capability TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        revision INTEGER NOT NULL, authorization_scope TEXT,
        mode TEXT NOT NULL CHECK(mode IN ('unset','allow','deny')), migrated_from TEXT,
        updated_at TEXT NOT NULL, PRIMARY KEY(account_id,executor_key,capability));
      INSERT INTO account_capability_settings
        SELECT account_id,'builtin:assistant',capability,CASE WHEN mode='ask' THEN 0 ELSE enabled END,revision,authorization_scope,
          CASE WHEN mode='ask' THEN 'unset' ELSE COALESCE(mode,CASE WHEN enabled=1 THEN 'allow' ELSE 'deny' END) END,
          'account:agents',updated_at FROM legacy_account_capability_settings;
      ALTER TABLE account_capability_setting_events RENAME TO legacy_account_capability_setting_events;
      CREATE TABLE account_capability_setting_events (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, capability TEXT NOT NULL,
        enabled INTEGER NOT NULL, revision INTEGER NOT NULL, authorization_scope TEXT,
        created_at TEXT NOT NULL, mode TEXT CHECK(mode IN ('ask','unset','allow','deny')),
        executor_key TEXT NOT NULL);
      INSERT INTO account_capability_setting_events SELECT *, 'account:agents' FROM legacy_account_capability_setting_events;
      CREATE TABLE capability_task_delegations (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,scope TEXT NOT NULL,settings_revision INTEGER NOT NULL,
        policy_revision INTEGER NOT NULL,source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,
        UNIQUE(run_id,executor_key,capability));
    `
        }
      ]);
    if (version <= 4)
      await db.migrate('capability-permissions', 4, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_run_refusals (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,settings_revision INTEGER NOT NULL,policy_revision INTEGER NOT NULL,
        source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(run_id,executor_key,capability));
    `
        }
      ]);
    if (version <= 5)
      await db.migrate('capability-permissions', 5, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_authorization_records (
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES identity_accounts(id),run_id TEXT NOT NULL REFERENCES agent_runs(id),
        call_id TEXT NOT NULL,capability TEXT NOT NULL,executor_key TEXT NOT NULL,basis TEXT NOT NULL CHECK(basis='task-full-access'),
        revision INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(run_id,call_id,executor_key,revision,basis));
      CREATE INDEX capability_authorization_records_owner ON capability_authorization_records(account_id,executor_key,created_at DESC);
    `
        }
      ]);
    if (version <= 6)
      await db.migrate('capability-permissions', 6, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_permission_decisions (
        run_id TEXT NOT NULL REFERENCES agent_runs(id),call_id TEXT NOT NULL,principal_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,offer_digest TEXT NOT NULL,task_only INTEGER NOT NULL,
        authorization_id TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(run_id,call_id));
    `
        }
      ]);
    if (version <= 7)
      await db.migrate('capability-permissions', 7, [
        {
          script: true,
          sql: `
      CREATE TABLE capability_task_delegations_resources (
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES agent_runs(id),executor_key TEXT NOT NULL,
        capability TEXT NOT NULL,scope TEXT NOT NULL,settings_revision INTEGER NOT NULL,
        policy_revision INTEGER NOT NULL,source_call_id TEXT NOT NULL,created_at TEXT NOT NULL,
        resource_key TEXT NOT NULL DEFAULT '',UNIQUE(run_id,executor_key,capability,resource_key));
      INSERT INTO capability_task_delegations_resources SELECT *,'' FROM capability_task_delegations;
      DROP TABLE capability_task_delegations;
      ALTER TABLE capability_task_delegations_resources RENAME TO capability_task_delegations;
    `
        }
      ]);
    if (version <= 8)
      await db.migrate('capability-permissions', 8, [
        {
          script: true,
          sql: `
CREATE TABLE tool_permission_decisions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES agent_runs(id),
  session_id TEXT,
  call_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  executor_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  rule TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('allow','ask','deny')),
  created_at TEXT NOT NULL,
  evidence TEXT NOT NULL,
  UNIQUE(run_id,call_id,evidence)
);
CREATE INDEX tool_permission_decisions_owner ON tool_permission_decisions(owner_id,created_at DESC,id DESC);
`
        }
      ]);
    await migrateLocalOwnerTables(db, 'capability_permissions', [
      { table: 'account_capability_settings', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
      {
        table: 'account_capability_setting_events',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id'
      },
      {
        table: 'capability_authorization_records',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id'
      }
    ]);
    // The device owner has no enterprise authority, so its events carry no policy basis.
    if (version <= 9)
      await db.migrate('capability-permissions', 9, [
        {
          sql: 'ALTER TABLE account_capability_setting_events ADD COLUMN policy_basis TEXT'
        }
      ]);
  }
}
