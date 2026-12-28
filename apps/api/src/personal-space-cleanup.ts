import type { Pool } from 'pg';
import type { ArtifactBlobStore } from '@keeco/artifacts';
import type { ObjectStore } from '@keeco/storage';

/** Durable byte cleanup; failures retain the receipt for restart/retry. */
export class PersonalSpaceCleanup {
  constructor(
    private readonly pool: Pool,
    private readonly blobs: ArtifactBlobStore | null,
    private readonly traces: ObjectStore | null
  ) {}

  async status(id: string): Promise<{ id: string; status: string } | null> {
    const result = await this.pool.query<{ id: string; status: string }>(
      'SELECT id,status FROM personal_space_deletions WHERE id=$1',
      [id]
    );
    return result.rows[0] ?? null;
  }

  async runOnce(): Promise<void> {
    const jobs = await this.pool.query<{ id: string }>(
      "SELECT id FROM personal_space_deletions WHERE status='pending_bytes' ORDER BY created_at LIMIT 20"
    );
    const failures: unknown[] = [];
    for (const job of jobs.rows) {
      try {
        await this.finish(job.id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, '个人空间清理仍未完成。');
  }

  async finish(id: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{
        status: string;
        artifact_keys: string[];
        staging_ids: string[];
        trace_keys: string[];
      }>('SELECT * FROM personal_space_deletions WHERE id=$1 FOR UPDATE SKIP LOCKED', [id]);
      const job = result.rows[0];
      if (!job || job.status === 'completed') {
        await client.query('COMMIT');
        return;
      }
      if ((job.artifact_keys.length || job.staging_ids.length) && !this.blobs)
        throw new Error('产物清理所有者不可用。');
      if (job.trace_keys.length && !this.traces) throw new Error('追踪清理所有者不可用。');
      // Reference checks and byte deletion must not race a new logical owner.
      await client.query('LOCK TABLE artifacts, trace_archive_ledger IN SHARE ROW EXCLUSIVE MODE');
      for (const key of job.artifact_keys) {
        const owners = await client.query(
          "SELECT 1 FROM artifacts WHERE blob_key=$1 AND status NOT IN ('failed','deleted') LIMIT 1",
          [key]
        );
        if (!owners.rowCount) await this.blobs!.deleteBlob(key);
      }
      for (const stagingId of job.staging_ids) await this.blobs!.discardStaging(stagingId);
      for (const key of job.trace_keys) {
        const owners = await client.query(
          'SELECT 1 FROM trace_archive_ledger WHERE archive_key=$1 LIMIT 1',
          [key]
        );
        if (!owners.rowCount) await this.traces!.delete(key);
      }
      await client.query(
        "UPDATE personal_space_deletions SET status='completed',completed_at=now(),artifact_keys='[]',staging_ids='[]',trace_keys='[]' WHERE id=$1",
        [id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
