import type { Pool } from 'pg';
import type { ObjectStore } from '@keeco/storage';
import { readVerifiedTraceArchive } from './archive-object.js';
import { encodeTraceArchiveAsync } from './codec.js';
import { traceArchiveKey } from './keys.js';
import type { TraceRow } from './sql-store.js';

/**
 * Rolling trace archiver (追踪板块存储优化). Completed traces older than
 * hotRetentionDays move from the request_traces hot table to object storage:
 *
 *   select due rows → encode+gzip → upload and verify by reading back
 *   → lock still-due, unchanged rows → insert their cold ledger entries
 *   → delete only the rows whose ledger entries this statement inserted.
 *
 * Crash safety: immutable object generations cannot overwrite ledgered bytes;
 * unreferenced generations require separate orphan retention maintenance. A concurrent
 * legacy import can claim the same ledger key; its hot counterpart stays readable.
 */

export interface ArchiveDueTracesOptions {
  readonly pool: Pool;
  readonly store: ObjectStore;
  readonly tenantId: string;
  readonly hotRetentionDays: number;
  readonly batchLimit?: number;
}

export interface ArchiveDueTracesRun {
  /** Default dry-run: report what would move, write nothing. */
  readonly apply?: boolean;
  readonly now?: Date;
}

export interface ArchiveDueTracesReport {
  readonly mode: 'dry-run' | 'apply';
  readonly tenantId: string;
  readonly cutoff: string;
  readonly scanned: number;
  readonly uploaded: number;
  readonly ledgerRows: number;
  readonly deleted: number;
  readonly bytes: number;
  readonly tokenSumSource: string;
  readonly tokenSumLedger: string;
  readonly reconciled: boolean;
}

// A legacy import can own the ledger key while the corresponding hot trace is
// still authoritative. Leave it readable and keep it out of future batches.
const WITHOUT_LEDGER = `NOT EXISTS (
  SELECT 1 FROM trace_archive_ledger l WHERE l.tenant_id=t.tenant_id AND l.request_id=t.request_id
)`;
const DUE_SQL = `SELECT request_id,total_tokens,xmin::text AS archive_revision FROM request_traces t
  WHERE tenant_id = $1 AND completed_at IS NOT NULL AND completed_at < $2 AND ${WITHOUT_LEDGER}
  ORDER BY completed_at, request_id
  LIMIT $3`;

export async function archiveDueTraces(
  options: ArchiveDueTracesOptions,
  run: ArchiveDueTracesRun = {}
): Promise<ArchiveDueTracesReport> {
  if (!run.apply) return archiveUnlocked(options, run);
  // Manual and scheduled rolling archivers share the same cross-process lock.
  // Keep one connection, but do not hold a SQL transaction during object IO.
  const client = await options.pool.connect();
  const key = `keeco:trace-archive:${options.tenantId}`;
  let locked = false;
  try {
    locked =
      (
        await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended(current_schema() || $1, 0)) AS acquired',
          [key]
        )
      ).rows[0]?.acquired === true;
    if (!locked)
      return {
        mode: 'apply',
        tenantId: options.tenantId,
        cutoff: new Date(
          (run.now ?? new Date()).getTime() - options.hotRetentionDays * 86_400_000
        ).toISOString(),
        scanned: 0,
        uploaded: 0,
        ledgerRows: 0,
        deleted: 0,
        bytes: 0,
        tokenSumSource: '0',
        tokenSumLedger: '0',
        reconciled: true
      };
    return await archiveUnlocked(options, run, client);
  } finally {
    let failed = false;
    if (locked)
      await client
        .query('SELECT pg_advisory_unlock(hashtextextended(current_schema() || $1, 0))', [key])
        .catch(() => {
          failed = true;
        });
    client.release(failed);
  }
}

async function archiveUnlocked(
  options: ArchiveDueTracesOptions,
  run: ArchiveDueTracesRun,
  connection: Pick<Pool, 'query'> = options.pool
): Promise<ArchiveDueTracesReport> {
  const now = run.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.hotRetentionDays * 86_400_000);
  const limit = Math.min(500, Math.max(1, options.batchLimit ?? 500));
  const selected = await connection.query<
    Pick<TraceRow, 'request_id' | 'total_tokens'> & { archive_revision: string }
  >(DUE_SQL, [options.tenantId, cutoff.toISOString(), limit]);
  const rows = selected.rows;
  const tokenSumSource = rows.reduce((sum, row) => sum + BigInt(row.total_tokens), 0n).toString();

  if (!run.apply) {
    return {
      mode: 'dry-run',
      tenantId: options.tenantId,
      cutoff: cutoff.toISOString(),
      scanned: rows.length,
      uploaded: 0,
      ledgerRows: 0,
      deleted: 0,
      bytes: 0,
      tokenSumSource,
      tokenSumLedger: '0',
      reconciled: rows.length === 0
    };
  }

  // Immutable objects also fence a former lock owner whose connection died
  // while object IO was pending. No late writer can replace a ledgered copy.
  const encoded: {
    id: string;
    revision: string;
    key: string;
    bytes: number;
    sha256: string;
  }[] = [];
  for (const candidate of rows) {
    // Fetch bodies one at a time; retaining 500 large snapshots/gzip buffers
    // would turn a bounded row count into several GiB of process memory.
    const selectedRow = await connection.query<TraceRow>(
      `SELECT * FROM request_traces WHERE tenant_id=$1 AND request_id=$2 AND xmin::text=$3`,
      [options.tenantId, candidate.request_id, candidate.archive_revision]
    );
    const trace = selectedRow.rows[0];
    if (!trace) continue;
    const archive = await encodeTraceArchiveAsync(trace, now);
    const key = `${traceArchiveKey(trace.tenant_id, trace.created_at, trace.request_id)}.${archive.sha256}`;
    await options.store.put(key, archive.body);
    await readVerifiedTraceArchive(options.store, key, archive);
    encoded.push({
      id: candidate.request_id,
      revision: candidate.archive_revision,
      key,
      bytes: archive.bytes,
      sha256: archive.sha256
    });
  }

  // Only a ledger entry inserted here authorizes deleting its verified hot
  // revision. A legacy import can win the unique key after our snapshot.
  const removed = await connection.query<{ request_id: string }>(
    `WITH claimed AS (
       INSERT INTO trace_archive_ledger (
         tenant_id, request_id, archive_key, sha256, bytes, source, user_id,
         model_catalog_id, status, prompt_tokens, completion_tokens, total_tokens,
         cost_cents, cost_currency, latency_ms, created_at, logical_request_id
       )
       SELECT t.tenant_id, t.request_id, e.key, e.sha256, e.bytes, 'hot', t.user_id,
              t.model_catalog_id, t.status, t.prompt_tokens, t.completion_tokens, t.total_tokens,
              t.cost_cents, t.cost_currency, t.latency_ms, t.created_at,
              CASE WHEN jsonb_typeof(t.request_snapshot->'logicalRequestId')='string'
                   THEN t.request_snapshot->>'logicalRequestId' END
         FROM jsonb_to_recordset($3::jsonb) AS e(id text, revision text, key text, sha256 text, bytes integer)
         JOIN request_traces t ON t.request_id=e.id AND t.xmin::text=e.revision
        WHERE t.tenant_id=$1 AND t.completed_at < $2
        FOR UPDATE OF t
       ON CONFLICT (tenant_id, request_id) DO NOTHING
       RETURNING tenant_id, request_id
     )
     DELETE FROM request_traces t USING claimed
      WHERE t.tenant_id=claimed.tenant_id AND t.request_id=claimed.request_id
      RETURNING t.request_id`,
    [options.tenantId, cutoff.toISOString(), JSON.stringify(encoded)]
  );
  const deletedIds = removed.rows.map((row) => row.request_id);
  const ledgerSum = await connection.query<{ token_sum: string | null }>(
    `SELECT sum(total_tokens)::text AS token_sum
       FROM trace_archive_ledger
      WHERE tenant_id = $1 AND request_id = ANY($2)`,
    [options.tenantId, deletedIds]
  );
  const tokenSumLedger = ledgerSum.rows[0]?.token_sum ?? '0';
  return {
    mode: 'apply',
    tenantId: options.tenantId,
    cutoff: cutoff.toISOString(),
    scanned: rows.length,
    uploaded: encoded.length,
    ledgerRows: deletedIds.length,
    deleted: deletedIds.length,
    bytes: encoded.reduce((sum, e) => sum + e.bytes, 0),
    tokenSumSource,
    tokenSumLedger,
    reconciled: deletedIds.length === rows.length && tokenSumLedger === tokenSumSource
  };
}

/** Scheduled work is always applied, and discovers actual resource owners. */
const tenantCursors = new WeakMap<Pool, string>();
export async function archiveDueTraceTenants(
  options: Omit<ArchiveDueTracesOptions, 'tenantId'>,
  onReport: (report: ArchiveDueTracesReport) => void,
  onError: (error: unknown) => void
): Promise<void> {
  const cutoff = new Date(Date.now() - options.hotRetentionDays * 86_400_000);
  const next = (after: string) =>
    options.pool.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM request_traces t WHERE completed_at IS NOT NULL AND completed_at < $1 AND tenant_id > $2 AND ${WITHOUT_LEDGER}
     GROUP BY tenant_id ORDER BY tenant_id LIMIT 25`,
      [cutoff, after]
    );
  let tenants = await next(tenantCursors.get(options.pool) ?? '');
  if (!tenants.rows.length) tenants = await next('');
  for (const row of tenants.rows) {
    try {
      onReport(await archiveDueTraces({ ...options, tenantId: row.tenant_id }, { apply: true }));
    } catch (error) {
      onError(error);
    }
    tenantCursors.set(options.pool, row.tenant_id);
  }
}
