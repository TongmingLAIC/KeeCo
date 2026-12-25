import { defineTable, type EngineResult, type EngineValue } from '@keeco/storage/driver';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { RunSessionLog } from './run-ledger-store.js';
import { decodeSessionEvent, encodeSessionEvent } from './session-event-codec.js';

/**
 * How a host's session writers own a stored log. `mapping-lease`: a run-bound
 * log is written under its run mapping's writer fence and lease, a standalone
 * one under its own fence and row lease. `exclusive-file`: one process owns
 * the database file, and a handle's write token in `writer_fence` decides.
 */
export type SessionOwnership = 'mapping-lease' | 'exclusive-file';

export const agentSessionLogsTable = defineTable({
  name: 'agent_session_logs',
  columns: {
    runtime_session_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    run_id: { type: 'text' },
    publication_id: { type: 'text' },
    writer_fence: { type: 'text', nullable: true },
    header: { type: 'json' },
    inherited_event_count: { type: 'integer' },
    event_count: { type: 'integer' },
    revision: { type: 'integer' },
    lease_expires_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    checkpoint_seq: { type: 'integer', nullable: true },
    checkpoint_data: { type: 'blob', nullable: true },
    checkpoint_digest: { type: 'text', nullable: true },
    materialized: { type: 'boolean' }
  }
});

export const agentSessionEventsTable = defineTable({
  name: 'agent_session_events',
  columns: {
    runtime_session_id: { type: 'text' },
    seq: { type: 'integer' },
    event: { type: 'json' }
  }
});

/** The key an exclusive-file host's appends to one log run under, the run ledger's included. */
export const sessionAppendKey = (runtimeSessionId: string): string =>
  `runtime-session:${runtimeSessionId}`;

export const parseSessionEvent = (value: EngineValue | undefined): SessionEvent =>
  decodeSessionEvent(String(value));

/**
 * The stored events in `[from, to)`. Intervals keep each result inside the
 * host's per-result byte bound; a single oversized event still fails, so no
 * evidence is ever dropped.
 */
export async function readSessionEvents(
  run: (sql: string, params: readonly EngineValue[]) => Promise<EngineResult>,
  runtimeSessionId: string,
  from: number,
  to: number
): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  const interval = async (start: number, end: number): Promise<void> => {
    let result: EngineResult;
    try {
      result = await run(
        'SELECT event FROM agent_session_events WHERE runtime_session_id = ? AND seq >= ? AND seq < ? ORDER BY seq',
        [runtimeSessionId, start, end]
      );
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'sqlite_result_limit' || end - start <= 1)
        throw error;
      const middle = start + Math.floor((end - start) / 2);
      await interval(start, middle);
      await interval(middle, end);
      return;
    }
    events.push(...result.rows.map((row) => parseSessionEvent(row['event'])));
  };
  for (let start = from; start < to; start += 128) await interval(start, Math.min(start + 128, to));
  return events;
}

/**
 * The run ledger's view of the session log. Its steps run in the ledger's
 * transaction; an exclusive-file host's session appends also hold
 * `sessionAppendKey`, so accepting an input holds it as well.
 */
export function agentSessionLog(ownership: SessionOwnership): RunSessionLog {
  return {
    ...(ownership === 'exclusive-file' ? { appendKey: sessionAppendKey } : {}),
    async hold(tx, runtimeSessionId) {
      const held = await tx.query(
        'UPDATE agent_session_logs SET event_count = event_count WHERE runtime_session_id = ?',
        [runtimeSessionId]
      );
      if (held.changes !== 1) return undefined;
      const row = (
        await tx.query('SELECT event_count FROM agent_session_logs WHERE runtime_session_id = ?', [
          runtimeSessionId
        ])
      ).rows[0];
      return Number(row?.['event_count']);
    },
    async event(tx, runtimeSessionId, seq) {
      const row = (
        await tx.query(
          'SELECT event FROM agent_session_events WHERE runtime_session_id = ? AND seq = ?',
          [runtimeSessionId, seq]
        )
      ).rows[0];
      return row ? parseSessionEvent(row['event']) : undefined;
    },
    async events(tx, runtimeSessionId, from) {
      const count = Number(
        (
          await tx.query(
            'SELECT event_count FROM agent_session_logs WHERE runtime_session_id = ?',
            [runtimeSessionId]
          )
        ).rows[0]?.['event_count'] ?? 0
      );
      // A batch is a savepoint, so a result over the host's bound leaves the transaction usable.
      return readSessionEvents(
        async (sql, params) => (await tx.transaction([{ sql, params }]))[0]!,
        runtimeSessionId,
        from,
        count
      );
    },
    async append(tx, runtimeSessionId, seq, event) {
      const appended = await tx.query(
        `INSERT INTO agent_session_events (runtime_session_id, seq, event) VALUES (?, ?, ?)
         ON CONFLICT (runtime_session_id, seq) DO NOTHING`,
        [runtimeSessionId, seq, encodeSessionEvent(event as SessionEvent)]
      );
      if (appended.changes !== 1) return false;
      const counted = await tx.query(
        `UPDATE agent_session_logs SET event_count = event_count + 1, revision = revision + 1
          WHERE runtime_session_id = ?`,
        [runtimeSessionId]
      );
      if (counted.changes !== 1) throw new Error('runtime_session_missing');
      return true;
    }
  };
}
