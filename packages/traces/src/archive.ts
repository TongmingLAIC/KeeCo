import type { Pool, QueryResultRow } from 'pg';
import type { ObjectStore } from '@keeco/storage';
import { readVerifiedTraceArchive } from './archive-object.js';
import { encodeTraceArchiveAsync } from './codec.js';
import { traceArchiveKey } from './keys.js';
import type { TraceRow } from './pg-store.js';

/**
 * Rolling trace archiver (追踪板块存储优化). Completed traces older than
 * hotRetentionDays move from the request_traces hot table to object storage:
 *
 *   select due rows → encode+gzip → upload and verify by reading back
 *   → one transaction: DELETE due rows RETURNING → INSERT ledger for the
 *     actually-deleted ids only → COMMIT.
 *
 * Crash safety: immutable object generations cannot overwrite ledgered bytes;
 * unreferenced generations require separate orphan retention maintenance. DELETE re-checks
 * the due condition so a trace that raced back to life (completed_at moved)
 * is neither deleted nor ledgered. Re-runs converge (ledger insert is
 * ON CONFLICT DO NOTHING) — no smoke data, hot rows never leave before their
 * verified copy exists in object storage.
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

const DUE_SQL = `SELECT request_id,total_tokens,xmin::text AS archive_revision FROM request_traces
  WHERE tenant_id = $1 AND completed_at IS NOT NULL AND completed_at < $2
  ORDER BY completed_at, request_id
  LIMIT $3`;

export async function archiveDueTraces(
  options: ArchiveDueTracesOptions,
  run: ArchiveDueTracesRun = {}
): Promise<ArchiveDueTracesReport> {
  if (!run.apply) return archiveUnlocked(options, run);
  // All writers (manual and scheduled) share the same cross-process lock.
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
    const connection = {
      query: client.query.bind(client),
      connect: async () => ({ query: client.query.bind(client), release() {} })
    } as unknown as Pool;
    return await archiveUnlocked({ ...options, pool: connection }, run);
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
  run: ArchiveDueTracesRun
): Promise<ArchiveDueTracesReport> {
  const now = run.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.hotRetentionDays * 86_400_000);
  const limit = Math.min(500, Math.max(1, options.batchLimit ?? 500));
  const selected = await options.pool.query<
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
  type LedgerTrace = Pick<
    TraceRow,
    | 'request_id'
    | 'tenant_id'
    | 'user_id'
    | 'model_catalog_id'
    | 'status'
    | 'prompt_tokens'
    | 'completion_tokens'
    | 'total_tokens'
    | 'cost_cents'
    | 'cost_currency'
    | 'latency_ms'
    | 'created_at'
  > & { logical_request_id: string | null };
  const encoded: {
    row: LedgerTrace;
    revision: string;
    key: string;
    bytes: number;
    sha256: string;
  }[] = [];
  for (const candidate of rows) {
    // Fetch bodies one at a time; retaining 500 large snapshots/gzip buffers
    // would turn a bounded row count into several GiB of process memory.
    const selectedRow = await options.pool.query<TraceRow>(
      `SELECT * FROM request_traces WHERE tenant_id=$1 AND request_id=$2 AND xmin::text=$3`,
      [options.tenantId, candidate.request_id, candidate.archive_revision]
    );
    const trace = selectedRow.rows[0];
    if (!trace) continue;
    const revision = candidate.archive_revision;
    const archive = await encodeTraceArchiveAsync(trace, now);
    const key = `${traceArchiveKey(trace.tenant_id, trace.created_at, trace.request_id)}.${archive.sha256}`;
    await options.store.put(key, archive.body);
    await readVerifiedTraceArchive(options.store, key, archive);
    const {
      request_id,
      tenant_id,
      user_id,
      model_catalog_id,
      status,
      prompt_tokens,
      completion_tokens,
      total_tokens,
      cost_cents,
      cost_currency,
      latency_ms,
      created_at
    } = trace;
    encoded.push({
      row: {
        request_id,
        tenant_id,
        user_id,
        model_catalog_id,
        status,
        prompt_tokens,
        completion_tokens,
        total_tokens,
        cost_cents,
        cost_currency,
        latency_ms,
        created_at,
        logical_request_id:
          typeof (trace.request_snapshot as { logicalRequestId?: unknown } | null)
            ?.logicalRequestId === 'string'
            ? (trace.request_snapshot as { logicalRequestId: string }).logicalRequestId
            : null
      },
      revision,
      key,
      bytes: archive.bytes,
      sha256: archive.sha256
    });
  }

  // One transaction: delete only rows still due; ledger exactly the deleted.
  const client = await options.pool.connect();
  let deletedIds: string[];
  try {
    await client.query('BEGIN');
    const removed = await client.query<QueryResultRow & { request_id: string }>(
      `DELETE FROM request_traces t USING unnest($3::text[], $4::text[]) AS expected(id, revision)
        WHERE t.tenant_id = $1 AND t.completed_at IS NOT NULL AND t.completed_at < $2
          AND t.request_id = expected.id AND t.xmin::text = expected.revision
          AND NOT EXISTS (SELECT 1 FROM trace_archive_ledger l WHERE l.tenant_id=t.tenant_id AND l.request_id=t.request_id)
        RETURNING t.request_id`,
      [
        options.tenantId,
        cutoff.toISOString(),
        encoded.map((e) => e.row.request_id),
        encoded.map((e) => e.revision)
      ]
    );
    deletedIds = removed.rows.map((r) => r.request_id);
    const deletedSet = new Set(deletedIds);
    const deletedEncoded = encoded.filter((e) => deletedSet.has(e.row.request_id));
    for (const { row, key, bytes, sha256 } of deletedEncoded) {
      await client.query(
        `INSERT INTO trace_archive_ledger (
           tenant_id, request_id, archive_key, sha256, bytes, source, user_id,
           user_display_name, model_catalog_id, status, prompt_tokens,
           completion_tokens, total_tokens, cost_cents, cost_currency,
           latency_ms, created_at, logical_request_id
         ) VALUES ($1,$2,$3,$4,$5,'hot',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (tenant_id, request_id) DO NOTHING`,
        [
          options.tenantId,
          row.request_id,
          key,
          // Integrity anchors the stored gzip bytes, matching cold reads.
          sha256,
          bytes,
          row.user_id,
          null, // display name resolved at read time via identity_users
          row.model_catalog_id,
          row.status,
          row.prompt_tokens,
          row.completion_tokens,
          row.total_tokens,
          row.cost_cents,
          row.cost_currency,
          row.latency_ms,
          row.created_at,
          row.logical_request_id
        ]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const ledgerSum = await options.pool.query<{ token_sum: string | null }>(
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
    reconciled: tokenSumLedger === tokenSumSource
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
      `SELECT tenant_id FROM request_traces WHERE completed_at IS NOT NULL AND completed_at < $1 AND tenant_id > $2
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
