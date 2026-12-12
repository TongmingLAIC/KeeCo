import { newEntityId } from '@keeco/ids';
import { sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';
import type { ExecutionVerdict } from '@keeco/plugins/permission-control';

/** The record of what authorization decided for each executing call. It decides nothing: a
 * replayed call is judged against the same earlier scope (or its own recorded scope when
 * replayed with a mutated scope), and a run remembers the scope its last decision was made for. */
export class ExecutionGrants {
  constructor(private readonly engine: StorageEngine) {}
  issue(
    call: { runId: string; callId: string; scope: string },
    decide: (previousScope: string | undefined) => ExecutionVerdict
  ): Promise<ExecutionVerdict> {
    return this.engine.coordinate('execution-grant:' + call.runId, async () => {
      const rows = (
        await this.engine.query(
          'SELECT call_id, scope FROM execution_grants WHERE run_id=? ORDER BY id',
          [call.runId]
        )
      ).rows;
      const own = rows.findIndex((row) => row['call_id'] === call.callId);
      const recordedScope = own >= 0 ? String(rows[own]!['scope']) : undefined;
      const earlier = own < 0 ? rows.at(-1) : rows[own - 1];
      const previousScope =
        recordedScope !== undefined && recordedScope !== call.scope
          ? recordedScope
          : earlier
            ? String(earlier['scope'])
            : undefined;
      const verdict = decide(previousScope);
      if (own < 0)
        await this.engine.query(
          'INSERT INTO execution_grants (id, run_id, call_id, scope, decision, created_at) VALUES (?,?,?,?,?,?)',
          [
            newEntityId(),
            call.runId,
            call.callId,
            call.scope,
            verdict.kind,
            new Date().toISOString()
          ]
        );
      return verdict;
    });
  }
}

export async function openSqliteExecutionGrants(db: SqliteDatabase) {
  await db.migrate('execution-grants', 1, [
    {
      sql: `CREATE TABLE execution_grants (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, call_id TEXT NOT NULL, scope TEXT NOT NULL,
      decision TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(run_id, call_id))`
    }
  ]);
  return new ExecutionGrants(sqliteEngine(db));
}
