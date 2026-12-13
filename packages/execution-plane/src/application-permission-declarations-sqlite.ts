import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { driverCommitFences, type CommitLifecycle } from './application-commit-fence.js';
import { ApplicationPermissionDeclarations } from './application-permission-declarations-core.js';

type SqliteDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks'>> & {
    withLifecycleCommitGuard?<T>(lifecycle: CommitLifecycle, task: () => Promise<T>): Promise<T>;
  };

type Sources =
  ConstructorParameters<typeof ApplicationPermissionDeclarations> extends [
    unknown,
    unknown,
    ...infer Rest
  ]
    ? Rest
    : never;

const immutable = (operation: 'UPDATE' | 'DELETE') => ({
  sql: `CREATE TRIGGER capability_call_declarations_${operation.toLowerCase()} BEFORE ${operation} ON capability_call_declarations BEGIN SELECT RAISE(ABORT,'application_declaration_immutable'); END`
});

/** The desktop and mobile hosts' declarations, on their SQLite database and its own lifetime fence. */
export class SqliteApplicationPermissionDeclarations extends ApplicationPermissionDeclarations {
  static async open(db: SqliteDatabase, ...sources: Sources) {
    await applyDomainMigrations(db, 'capability-application-declarations', [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE capability_call_declarations (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES agent_runs(id),
        call_id TEXT NOT NULL, generation INTEGER NOT NULL, binding_digest TEXT NOT NULL, writer_digest TEXT NOT NULL,
        capability TEXT NOT NULL, executor_key TEXT NOT NULL, record_json TEXT NOT NULL,
        UNIQUE(run_id,call_id,generation,binding_digest,writer_digest))`
          },
          immutable('UPDATE'),
          immutable('DELETE')
        ]
      },
      {
        // Declarations stay immutable: only this step lifts the update trigger, to number the existing rows in their insertion order.
        version: 2,
        statements: [
          { sql: 'DROP TRIGGER capability_call_declarations_update' },
          { sql: 'ALTER TABLE capability_call_declarations ADD COLUMN declaration_seq INTEGER' },
          { sql: 'UPDATE capability_call_declarations SET declaration_seq=rowid' },
          immutable('UPDATE'),
          {
            sql: 'CREATE UNIQUE INDEX capability_call_declarations_seq ON capability_call_declarations(declaration_seq)'
          },
          {
            sql: `ALTER TABLE capability_call_declarations ADD COLUMN arguments_digest TEXT
  GENERATED ALWAYS AS (json_extract(record_json,'$.argumentsDigest')) VIRTUAL`
          },
          {
            sql: `ALTER TABLE capability_call_declarations ADD COLUMN scope_json TEXT
  GENERATED ALWAYS AS (json_extract(record_json,'$.scope')) VIRTUAL`
          }
        ]
      }
    ]);
    const { lifecycle } = driverCommitFences(db);
    return new SqliteApplicationPermissionDeclarations(
      sqliteEngine(db),
      lifecycle ? { lifecycle } : {},
      ...sources
    );
  }
}
