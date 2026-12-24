import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { sqliteCommitFence, sqliteEngine } from '@keeco/storage/driver';
import { SqlProjects, type ProjectOwnerKind } from './projects-store.js';
import type { SessionProjectGate } from './session-store.js';
import type { SessionSqliteDatabase, SessionSqlStatement } from './sqlite.js';

export type { ProjectRepository } from './project-store.js';

export type ProjectsSqliteDatabase = SessionSqliteDatabase & Parameters<typeof sqliteEngine>[0];

const isoFromEpochMs = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}/1000.0, 'unixepoch')`;

/**
 * Rebuilds `columns`' tables with ISO-8601 TEXT timestamps. Other domains add
 * columns, indexes and triggers to these tables, and the local-owner migration
 * renames their owner column, so the step is generated from the database's own
 * schema: every column, index and trigger present now is kept. A schema that
 * changes before the step commits fails the step.
 */
export async function isoTimestampRebuild(
  database: SessionSqliteDatabase,
  columns: Readonly<Record<string, readonly string[]>>
): Promise<SessionSqlStatement[]> {
  const tables = Object.keys(columns);
  const marks = tables.map(() => '?').join(',');
  const fingerprint = `SELECT group_concat(type||' '||name||' '||COALESCE(sql,''), char(10)) AS schema
    FROM (SELECT type,name,sql FROM sqlite_master WHERE tbl_name IN (${marks}) ORDER BY type,name)`;
  const schema = (await database.query(fingerprint, tables)).rows[0]?.['schema'];
  const statements: SessionSqlStatement[] = [
    {
      sql: `SELECT 1 FROM (${fingerprint}) WHERE schema=?`,
      params: [...tables, schema ?? null],
      expectRows: 1
    }
  ];
  for (const [table, timestamps] of Object.entries(columns)) {
    const replacement = `${table}_iso_rebuild`;
    const objects = (
      await database.query(
        `SELECT type,sql FROM sqlite_master WHERE tbl_name=? AND sql IS NOT NULL
          ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`,
        [table]
      )
    ).rows;
    let definition = String(objects.find((row) => row['type'] === 'table')?.['sql'] ?? '');
    const renamed = definition.replace(
      /^CREATE TABLE\s+"?\w+"?\s*\(/,
      `CREATE TABLE ${replacement} (`
    );
    if (renamed === definition) throw new Error(`project_timestamp_rebuild_unreadable:${table}`);
    definition = renamed;
    for (const column of timestamps) {
      const declaration = new RegExp(`([(,]\\s*)${column}\\s+INTEGER\\b`, 'g');
      if ((definition.match(declaration) ?? []).length !== 1)
        throw new Error(`project_timestamp_rebuild_unreadable:${table}.${column}`);
      definition = definition.replace(declaration, `$1${column} TEXT`);
    }
    const names = (
      await database.query('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])
    ).rows.map((row) => String(row['name']));
    const quoted = names.map((column) => `"${column}"`).join(',');
    const copied = names
      .map((column) =>
        timestamps.includes(column)
          ? `CASE WHEN typeof("${column}") IN ('integer','real') THEN ${isoFromEpochMs(`"${column}"`)} ELSE "${column}" END`
          : `"${column}"`
      )
      .join(',');
    statements.push(
      { sql: definition },
      { sql: `INSERT INTO ${replacement} (${quoted}) SELECT ${copied} FROM ${table}` },
      { sql: `DROP TABLE ${table}` },
      { sql: `ALTER TABLE ${replacement} RENAME TO ${table}` },
      ...objects
        .filter((row) => row['type'] === 'index' || row['type'] === 'trigger')
        .map((row) => ({ sql: String(row['sql']) }))
    );
  }
  return statements;
}

/** The fixed step after an `isoTimestampRebuild`: every listed column stores TEXT. */
export function isoTimestampCheck(
  columns: Readonly<Record<string, readonly string[]>>
): SessionSqlStatement {
  return {
    sql: `SELECT 1 WHERE NOT EXISTS (${Object.entries(columns)
      .map(
        ([table, names]) =>
          `SELECT 1 FROM pragma_table_info('${table}') WHERE name IN (${names
            .map((name) => `'${name}'`)
            .join(',')}) AND type<>'TEXT'`
      )
      .join(' UNION ALL ')})`,
    expectRows: 1
  };
}

/** Applies a generated timestamp rebuild once, then checks its fixed outcome on every open. */
export async function migrateIsoTimestamps(
  database: SessionSqliteDatabase,
  domain: string,
  columns: Readonly<Record<string, readonly string[]>>
) {
  const version = Number(
    (await database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain]))
      .rows[0]?.['version'] ?? 0
  );
  // Step 1 depends on the database it rebuilds, so step 2 is the fixed latest step.
  if (version < 1)
    await database.migrate(domain, 1, await isoTimestampRebuild(database, columns), {
      rebuild: true
    });
  await database.migrate(domain, 2, [isoTimestampCheck(columns)]);
}

const PROJECT_TIMESTAMPS = {
  projects: ['created_at', 'updated_at'],
  project_sessions: ['linked_at']
} as const;

export async function migrateSqliteProjects(database: SessionSqliteDatabase) {
  const version = Number(
    (await database.query("SELECT version FROM keeco_schema_versions WHERE domain='projects'"))
      .rows[0]?.version ?? 0
  );
  if (version <= 1)
    await database.migrate('projects', 1, [
      {
        script: true,
        sql: `
      CREATE TABLE projects(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_account_id TEXT NOT NULL REFERENCES identity_accounts(id),owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,description TEXT NOT NULL,lifecycle TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX projects_owner ON projects(tenant_id,owner_user_id,updated_at);
      CREATE TABLE project_commands(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));
      CREATE TABLE project_sessions(session_id TEXT PRIMARY KEY REFERENCES sessions(id),tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),linked_by TEXT NOT NULL,linked_at INTEGER NOT NULL);
      CREATE TABLE session_management_creations(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,session_id TEXT NOT NULL REFERENCES sessions(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));
      CREATE INDEX project_sessions_project ON project_sessions(project_id);
    `
      }
    ]);
  if (version <= 2)
    await database.migrate('projects', 2, [
      { sql: 'UPDATE projects SET revision=1 WHERE revision=0' }
    ]);
  await database.migrate('projects', 3, [
    { sql: 'ALTER TABLE projects ADD COLUMN local_path TEXT' },
    { sql: 'ALTER TABLE projects ADD COLUMN local_device TEXT' },
    { sql: 'ALTER TABLE projects ADD COLUMN local_inode TEXT' },
    {
      sql: 'CREATE UNIQUE INDEX projects_local_folder ON projects(tenant_id,owner_user_id,local_path) WHERE local_path IS NOT NULL'
    }
  ]);
  await database.migrate('project-repository-link', 1, [
    { sql: 'ALTER TABLE projects ADD COLUMN repository_link TEXT' }
  ]);
  await database.migrate('project-folder-binding', 1, [
    { sql: 'ALTER TABLE projects ADD COLUMN folder_revision INTEGER NOT NULL DEFAULT 0' }
  ]);
  await database.migrate('project-appearance', 1, [
    {
      sql: 'ALTER TABLE projects ADD COLUMN appearance TEXT CHECK(appearance IS NULL OR json_valid(appearance))'
    }
  ]);
  await database.migrate('project-external-history', 1, [
    { sql: 'ALTER TABLE projects ADD COLUMN external_history INTEGER NOT NULL DEFAULT 0' }
  ]);
  await migrateIsoTimestamps(database, 'project-timestamps', PROJECT_TIMESTAMPS);
  await database.migrate('project-auxiliary-folders', 1, [
    {
      sql: `ALTER TABLE projects ADD COLUMN auxiliary_folders TEXT
        CHECK(auxiliary_folders IS NULL OR (local_path IS NOT NULL AND json_type(auxiliary_folders)='array'))`
    }
  ]);
  await database.migrate('project-workspace-source', 1, [
    {
      sql:
        'ALTER TABLE projects ADD COLUMN workspace_source TEXT CHECK(workspace_source IS NULL ' +
        "OR workspace_source IN ('configured-root','d-drive','largest-drive','data-root-fallback','user-selected'))"
    }
  ]);
}

/**
 * A device binds its local owner after the store opens; until it does, its
 * projects belong to identity accounts.
 */
const deviceOwnerKind = (database: SessionSqliteDatabase) => async (): Promise<ProjectOwnerKind> =>
  (await database.query('SELECT 1 FROM host_owners LIMIT 1')).rows.length
    ? 'local-owner'
    : 'account';

/** The device host's projects over a database whose schema is already current. */
export function sqliteProjects(database: ProjectsSqliteDatabase): SqlProjects {
  // Recheck the migration receipt on each open. Keep neither the initiating
  // request's async context nor any actor's authority after preparation.
  let preparation: Promise<void> | 'ready' | undefined;
  return new SqlProjects(sqliteEngine(database), {
    owner: deviceOwnerKind(database),
    // The device host owns the workspace folders on disk, so it answers deletion.
    deletion: true,
    async prepare() {
      if (preparation === 'ready') return;
      if (preparation) return preparation;
      try {
        preparation = migrateLocalOwnerTables(database, 'projects', [
          { table: 'projects', legacyColumn: 'owner_account_id', ownerColumn: 'owner_id' }
        ]);
        await preparation;
        preparation = 'ready';
      } catch (error) {
        preparation = undefined;
        throw error;
      }
    },
    ...(database.withCommitGuard
      ? {
          fence: sqliteCommitFence(
            database as Parameters<typeof sqliteCommitFence>[0] & ProjectsSqliteDatabase
          )
        }
      : {})
  });
}

export async function openSqliteProjects(database: ProjectsSqliteDatabase): Promise<SqlProjects> {
  await migrateSqliteProjects(database);
  return sqliteProjects(database);
}

/** The session store's view of this device's project catalog. */
export function sqliteSessionProjects(database: ProjectsSqliteDatabase): SessionProjectGate {
  return sqliteProjects(database).sessionGate();
}
