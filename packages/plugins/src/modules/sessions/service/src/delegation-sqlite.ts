import { sqliteEngine } from '@keeco/storage/driver';
import { SqlSessionDelegationStore } from './delegation-store.js';
import { sqliteSessionProjects, type ProjectsSqliteDatabase } from './projects-sqlite.js';
import type { SessionSqlStatement } from './sqlite.js';

const DELEGATION_TABLES = [
  'session_delegations',
  'session_delegation_resources',
  'session_questions'
];

const LISTS_DOMAIN = 'session-delegation-lists';
/** Each list column step 1 added, with the column every host reads the list from. */
const LIST_COLUMNS = [
  ['session_delegations', 'resource_key_list', 'resource_keys'],
  ['session_delegations', 'wait_for_list', 'wait_for'],
  ['session_questions', 'waiting_delegation_list', 'waiting_delegation_ids']
] as const;
const LIST_TABLES = ['session_delegations', 'session_questions'];
const LIST_TRIGGERS = `SELECT name, sql FROM sqlite_master
  WHERE type = 'trigger' AND tbl_name IN (${LIST_TABLES.map(() => '?').join(',')}) ORDER BY name`;

/**
 * Moves each list into the column every host reads and drops the list
 * columns. The handoff fences on these tables refuse any update to a frozen
 * session, so the step lifts every trigger on them around the move and
 * restores it as it was; it fails if those triggers change before it commits.
 */
async function listColumnRetirement(
  database: ProjectsSqliteDatabase
): Promise<SessionSqlStatement[]> {
  const triggers = (await database.query(LIST_TRIGGERS, LIST_TABLES)).rows;
  const fingerprint = `SELECT group_concat(name || ' ' || sql, char(10)) AS schema FROM (${LIST_TRIGGERS})`;
  return [
    {
      sql: `SELECT 1 FROM (${fingerprint}) WHERE schema IS ?`,
      params: [
        ...LIST_TABLES,
        triggers.length
          ? triggers.map((row) => `${String(row['name'])} ${String(row['sql'])}`).join('\n')
          : null
      ],
      expectRows: 1
    },
    ...triggers.map((row) => ({ sql: `DROP TRIGGER "${String(row['name'])}"` })),
    ...LIST_COLUMNS.map(([table, list, column]) => ({
      sql: `UPDATE ${table} SET ${column} = ${list} WHERE ${list} IS NOT NULL`
    })),
    ...LIST_COLUMNS.map(([table, list]) => ({ sql: `ALTER TABLE ${table} DROP COLUMN ${list}` })),
    ...triggers.map((row) => ({ sql: String(row['sql']) }))
  ];
}

/** A composition prerequisite, outside the closed SessionError vocabulary. */
export class DelegationStoreUnavailableError extends Error {
  readonly code = 'delegation_store_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'DelegationStoreUnavailableError';
  }
}

/** The desktop and mobile hosts' delegation store. */
export class SqliteSessionDelegationStore extends SqlSessionDelegationStore {
  static async open(database: ProjectsSqliteDatabase): Promise<SqliteSessionDelegationStore> {
    const store = new SqliteSessionDelegationStore(database);
    await store.initialize();
    return store;
  }

  constructor(private readonly database: ProjectsSqliteDatabase) {
    super(sqliteEngine(database), sqliteSessionProjects(database));
  }

  /** Refuses until the Session tables exist, then settles the list columns. */
  async initialize(): Promise<void> {
    const present = (
      await this.database.query(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${DELEGATION_TABLES.map(() => '?').join(',')})`,
        DELEGATION_TABLES
      )
    ).rows.map((row) => String(row['name']));
    const missing = DELEGATION_TABLES.filter((name) => !present.includes(name));
    if (missing.length)
      throw new DelegationStoreUnavailableError(
        `委托持久表未就绪（${missing.join(', ')}）：需先应用 sessions 域 v2 迁移。`
      );
    await this.database.coordinate(`${LISTS_DOMAIN}:initialize`, async () => {
      const version = Number(
        (
          await this.database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
            LISTS_DOMAIN
          ])
        ).rows[0]?.['version'] ?? 0
      );
      if (version <= 1)
        await this.database.migrate(LISTS_DOMAIN, 1, [
          { sql: 'ALTER TABLE session_delegations ADD COLUMN resource_key_list TEXT' },
          { sql: 'ALTER TABLE session_delegations ADD COLUMN wait_for_list TEXT' },
          { sql: 'ALTER TABLE session_questions ADD COLUMN waiting_delegation_list TEXT' }
        ]);
      // Step 2 depends on the database it changes, so step 3 is the fixed latest step.
      if (version < 2)
        await this.database.migrate(LISTS_DOMAIN, 2, await listColumnRetirement(this.database));
      await this.database.migrate(LISTS_DOMAIN, 3, [
        {
          sql: `SELECT 1 WHERE NOT EXISTS (${LIST_COLUMNS.map(
            ([table, list]) => `SELECT 1 FROM pragma_table_info('${table}') WHERE name='${list}'`
          ).join(' UNION ALL ')})`,
          expectRows: 1
        }
      ]);
    });
  }
}
