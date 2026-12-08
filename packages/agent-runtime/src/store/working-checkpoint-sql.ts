import { StorageEngineError, type StorageEngine } from '@keeco/storage/driver';
import {
  readWorkingCheckpoint,
  assertWorkingCheckpointScope,
  assertWorkingCheckpointRevision,
  type WorkingCheckpointStore,
  type WorkingCheckpointScope,
  type WorkingStateCheckpoint,
  type WorkingCheckpointWrite
} from '../working-checkpoint.js';

const lockKey = (runId: string) => `working-checkpoint:${runId}`;
const stored = (data: unknown): unknown => JSON.parse(String(data));

export class SqlWorkingCheckpointStore implements WorkingCheckpointStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => Date = () => new Date()
  ) {}

  async load(scope: WorkingCheckpointScope, runId: string) {
    const row = (
      await this.engine.query(
        `SELECT c.revision, c.data FROM agent_working_checkpoints c JOIN agent_runs r ON r.id = c.run_id
         WHERE c.run_id = ? AND c.tenant_id = ? AND c.workspace_id = ? AND r.tenant_id = ? AND r.workspace_id = ?`,
        [runId, scope.tenantId, scope.workspaceId, scope.tenantId, scope.workspaceId]
      )
    ).rows[0];
    if (!row || row['data'] === null) return null;
    const checkpoint = readWorkingCheckpoint(stored(row['data']));
    assertWorkingCheckpointScope(scope, checkpoint);
    if (checkpoint.runId !== runId) throw new Error('working_checkpoint_scope_denied');
    return { revision: Number(row['revision']), checkpoint };
  }

  async save(
    scope: WorkingCheckpointScope,
    value: WorkingStateCheckpoint,
    expectedRevision: number
  ): Promise<WorkingCheckpointWrite> {
    const checkpoint = readWorkingCheckpoint(value);
    assertWorkingCheckpointScope(scope, checkpoint);
    assertWorkingCheckpointRevision(expectedRevision);
    return this.engine.transact(async (tx) => {
      // No lock on the run row: personal cleanup deletes children before
      // parents, and the foreign key closes the source-delete race.
      if (
        !(
          await tx.query(
            'SELECT 1 FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ?',
            [checkpoint.runId, scope.tenantId, scope.workspaceId]
          )
        ).rows.length
      )
        throw new Error('working_checkpoint_source_missing');
      await tx.lock(lockKey(checkpoint.runId));
      const current = (
        await tx.query('SELECT revision, data FROM agent_working_checkpoints WHERE run_id = ?', [
          checkpoint.runId
        ])
      ).rows[0];
      const currentRevision = current ? Number(current['revision']) : 0;
      if (current && current['data'] !== null) {
        const saved = readWorkingCheckpoint(stored(current['data']));
        assertWorkingCheckpointScope(scope, saved);
        if (saved.digest === checkpoint.digest)
          return {
            outcome: 'replayed' as const,
            record: { revision: currentRevision, checkpoint: saved }
          };
      }
      if ((current && current['data'] !== null ? currentRevision : 0) !== expectedRevision)
        return { outcome: 'conflict' as const };
      const revision = currentRevision + 1;
      try {
        // Compare-and-set on the stored revision: a remover that does not
        // take the lock still advances it.
        await tx.transaction([
          {
            sql: `INSERT INTO agent_working_checkpoints(run_id, tenant_id, workspace_id, revision, data, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(run_id) DO UPDATE SET revision = excluded.revision, data = excluded.data,
                updated_at = excluded.updated_at
              WHERE agent_working_checkpoints.revision = ?`,
            params: [
              checkpoint.runId,
              scope.tenantId,
              scope.workspaceId,
              revision,
              JSON.stringify(checkpoint),
              this.now().toISOString(),
              currentRevision
            ],
            expectRows: 1
          }
        ]);
      } catch (error) {
        if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
          return { outcome: 'conflict' as const };
        throw error;
      }
      return { outcome: 'written' as const, record: { revision, checkpoint } };
    });
  }

  async remove(scope: WorkingCheckpointScope, runId: string, expectedRevision: number) {
    assertWorkingCheckpointRevision(expectedRevision);
    return this.engine.transact(async (tx) => {
      await tx.lock(lockKey(runId));
      const result = await tx.query(
        `UPDATE agent_working_checkpoints SET data = NULL, revision = revision + 1, updated_at = ?
          WHERE run_id = ? AND tenant_id = ? AND workspace_id = ? AND revision = ? AND data IS NOT NULL
            AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = agent_working_checkpoints.run_id
              AND r.tenant_id = ? AND r.workspace_id = ?)`,
        [
          this.now().toISOString(),
          runId,
          scope.tenantId,
          scope.workspaceId,
          expectedRevision,
          scope.tenantId,
          scope.workspaceId
        ]
      );
      return result.changes === 1;
    });
  }
}
