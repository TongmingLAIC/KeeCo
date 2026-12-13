import { newEntityId } from '@keeco/ids';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { UsageOutboxEntry } from './outbox.js';
import { validateClaim } from './nonmodel-memory.js';
import {
  NonModelUsageError,
  decodeCursor,
  encodeCursor,
  eventFingerprint,
  identifier,
  normalizeNonModelEvent,
  normalizeQuery,
  timestamp,
  type NonModelUsageEvent,
  type NonModelUsageOutboxStore,
  type NonModelUsagePage,
  type NonModelUsagePageQuery,
  type NonModelUsageQuery,
  type NonModelUsageRecord,
  type NonModelUsageStore,
  type NonModelUsageTotals,
  type NonModelWriteResult
} from './nonmodel.js';

const optionalText = { type: 'text', nullable: true } as const;
const optionalInteger = { type: 'integer', nullable: true } as const;

export const usageNonModelEventsTable = defineTable({
  name: 'usage_nonmodel_events',
  columns: {
    tenant_id: { type: 'text' },
    id: { type: 'text' },
    service: { type: 'text' },
    request_id: { type: 'text' },
    occurred_at: { type: 'timestamp' },
    event: { type: 'json' },
    fingerprint: { type: 'text' },
    recorded_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    attempts: { type: 'integer' },
    last_error: optionalText,
    next_attempt_at: { type: 'timestamp' },
    lease_token: optionalText,
    action: optionalText,
    subject_kind: optionalText,
    subject_id: optionalText,
    status: optionalText,
    request_count: optionalInteger,
    received_bytes: optionalInteger,
    sent_bytes: optionalInteger
  },
  unique: [
    ['tenant_id', 'id'],
    ['tenant_id', 'service', 'request_id']
  ]
});

/** Every writer of a new fact holds it: it bounds pending facts and serializes the two identity checks. */
const ADMISSION = 'usage-nonmodel/admission';
const PENDING_LIMIT = 10_000n;
const COLUMNS =
  'tenant_id,id,event,fingerprint,recorded_at,attempts,last_error,next_attempt_at,created_at,lease_token';

function eventOf(row: Record<string, EngineValue>): NonModelUsageEvent {
  const event = normalizeNonModelEvent(JSON.parse(String(row['event'])));
  if (
    event.tenantId !== row['tenant_id'] ||
    event.id !== row['id'] ||
    eventFingerprint(event) !== row['fingerprint']
  )
    throw new NonModelUsageError('unavailable');
  return event;
}

function decodeIdentity(id: string): [string, string] {
  try {
    const value: unknown = JSON.parse(id);
    if (!Array.isArray(value) || value.length !== 2) throw new Error();
    return [identifier(value[0]), identifier(value[1])];
  } catch {
    throw new NonModelUsageError('invalid_event');
  }
}

/**
 * Non-model usage facts and their pending replay state, on the same authority
 * as model usage; the host supplies the engine. A fact's identity and content
 * never change once stored; only its delivery state does.
 */
export class SqlNonModelUsageLedger implements NonModelUsageStore {
  constructor(private readonly engine: StorageEngine) {}

  private write(
    input: NonModelUsageEvent,
    now: string,
    recorded: boolean
  ): Promise<NonModelWriteResult> {
    const event = normalizeNonModelEvent(input);
    timestamp(now);
    const fingerprint = eventFingerprint(event);
    return this.engine.transact(async (tx) => {
      await tx.lock(ADMISSION);
      const found = (
        await tx.query(
          `SELECT ${COLUMNS} FROM usage_nonmodel_events
            WHERE tenant_id=? AND (id=? OR (service=? AND request_id=?))`,
          [event.tenantId, event.id, event.service, event.requestId]
        )
      ).rows;
      if (found.length) {
        const previous = found[0]!;
        if (found.length !== 1 || previous['fingerprint'] !== fingerprint)
          throw new NonModelUsageError('identity_conflict');
        eventOf(previous);
        if (recorded && previous['recorded_at'] === null)
          await tx.query(
            `UPDATE usage_nonmodel_events SET recorded_at=?,lease_token=NULL
              WHERE tenant_id=? AND id=? AND recorded_at IS NULL`,
            [now, event.tenantId, event.id]
          );
        return {
          outcome: 'duplicate',
          state: recorded || previous['recorded_at'] !== null ? 'recorded' : 'pending'
        };
      }
      if (!recorded) {
        const pending = await tx.query(
          'SELECT count(*) AS n FROM usage_nonmodel_events WHERE recorded_at IS NULL'
        );
        if (BigInt(String(pending.rows[0]!['n'])) >= PENDING_LIMIT)
          throw new NonModelUsageError('capacity_exceeded');
      }
      await tx.query(
        `INSERT INTO usage_nonmodel_events (tenant_id,id,service,request_id,occurred_at,event,fingerprint,
           recorded_at,created_at,attempts,next_attempt_at,action,subject_kind,subject_id,status,
           request_count,received_bytes,sent_bytes)
         VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
        [
          event.tenantId,
          event.id,
          event.service,
          event.requestId,
          event.occurredAt,
          JSON.stringify(event),
          fingerprint,
          recorded ? now : null,
          now,
          now,
          event.action,
          event.subject.kind,
          event.subject.id,
          event.status,
          event.requestCount,
          event.receivedBytes,
          event.sentBytes
        ]
      );
      return { outcome: 'recorded', state: recorded ? 'recorded' : 'pending' };
    });
  }

  async recordNonModel(event: NonModelUsageEvent): Promise<NonModelWriteResult> {
    return this.write(event, new Date().toISOString(), true);
  }

  private filters(
    tenantId: string,
    query: NonModelUsageQuery
  ): { where: string; params: EngineValue[] } {
    const params: EngineValue[] = [tenantId];
    let where = 'tenant_id=? AND recorded_at IS NOT NULL';
    const append = (condition: string, value: string) => {
      where += ` AND ${condition}`;
      params.push(value);
    };
    if (query.from) append('occurred_at>=?', query.from);
    if (query.to) append('occurred_at<?', query.to);
    if (query.service) append('service=?', query.service);
    if (query.action) append('action=?', query.action);
    if (query.subject) {
      append('subject_kind=?', query.subject.kind);
      append('subject_id=?', query.subject.id);
    }
    return { where, params };
  }

  /**
   * Pages in (occurred_at, id) order, compared under the column's own
   * collation, so a cursor resumes exactly where its page ended.
   */
  async listNonModel(
    tenantId: string,
    input: NonModelUsagePageQuery = {}
  ): Promise<NonModelUsagePage> {
    const query = normalizeQuery(tenantId, input);
    const after = decodeCursor(tenantId, query);
    const filters = this.filters(tenantId, query);
    let where = filters.where;
    const params = filters.params;
    if (after) {
      where += ' AND (occurred_at>? OR (occurred_at=? AND id>?))';
      params.push(after.time, after.time, after.id);
    }
    const { rows } = await this.engine.query(
      `SELECT ${COLUMNS} FROM usage_nonmodel_events WHERE ${where} ORDER BY occurred_at,id LIMIT ?`,
      [...params, query.limit + 1]
    );
    const events = rows.slice(0, query.limit).map((row): NonModelUsageRecord => ({
      ...eventOf(row),
      recordedAt: String(row['recorded_at'])
    }));
    return {
      events,
      nextCursor: rows.length > query.limit ? encodeCursor(tenantId, query, events.at(-1)!) : null
    };
  }

  async totalsNonModel(
    tenantId: string,
    input: NonModelUsageQuery = {}
  ): Promise<NonModelUsageTotals> {
    const query = normalizeQuery(tenantId, input);
    const { where, params } = this.filters(tenantId, query);
    const { rows } = await this.engine.query(
      `SELECT status,CAST(count(*) AS TEXT) AS events,
         CAST(coalesce(sum(request_count),0) AS TEXT) AS requests,
         CAST(coalesce(sum(received_bytes),0) AS TEXT) AS received,
         CAST(coalesce(sum(sent_bytes),0) AS TEXT) AS sent,
         CAST(sum(CASE WHEN sent_bytes IS NULL THEN 1 ELSE 0 END) AS TEXT) AS unknown
       FROM usage_nonmodel_events WHERE ${where} GROUP BY status`,
      params
    );
    let events = 0n,
      requests = 0n,
      received = 0n,
      sent = 0n,
      unknown = 0n;
    const byStatus: NonModelUsageTotals['byStatus'] = {};
    for (const row of rows) {
      events += BigInt(String(row['events']));
      requests += BigInt(String(row['requests']));
      received += BigInt(String(row['received']));
      sent += BigInt(String(row['sent']));
      unknown += BigInt(String(row['unknown']));
      byStatus[String(row['status']) as NonModelUsageEvent['status']] = String(row['events']);
    }
    return {
      events: String(events),
      requestCount: String(requests),
      receivedBytes: String(received),
      knownSentBytes: String(sent),
      unknownSentBytesEvents: String(unknown),
      byStatus,
      billable: false
    };
  }

  nonModelOutbox(): NonModelUsageOutboxStore {
    const accept = (event: NonModelUsageEvent, now: string): Promise<NonModelWriteResult> =>
      this.write(event, now, false);
    return {
      accept,
      enqueue: async (event, now) => {
        await accept(event, now);
      },
      /** Each due fact is claimed by a statement that re-checks it is still pending and due. */
      claimDue: async (limit, now, leaseMs) => {
        validateClaim(limit, now, leaseMs);
        const leaseToken = newEntityId();
        const until = new Date(Date.parse(now) + leaseMs).toISOString();
        const due = (
          await this.engine.query(
            `SELECT tenant_id,id FROM usage_nonmodel_events WHERE recorded_at IS NULL AND next_attempt_at<=?
              ORDER BY next_attempt_at,tenant_id,id LIMIT ?`,
            [now, limit]
          )
        ).rows;
        const claimed: UsageOutboxEntry<NonModelUsageEvent>[] = [];
        for (const candidate of due) {
          const row = (
            await this.engine.query(
              `UPDATE usage_nonmodel_events SET next_attempt_at=?,lease_token=?
                WHERE tenant_id=? AND id=? AND recorded_at IS NULL AND next_attempt_at<=?
                RETURNING ${COLUMNS}`,
              [until, leaseToken, candidate['tenant_id']!, candidate['id']!, now]
            )
          ).rows[0];
          if (row)
            claimed.push({
              id: JSON.stringify([row['tenant_id'], row['id']]),
              event: eventOf(row),
              attempts: Number(row['attempts']),
              lastError: row['last_error'] === null ? null : String(row['last_error']),
              nextAttemptAt: String(row['next_attempt_at']),
              createdAt: String(row['created_at']),
              leaseToken: String(row['lease_token'])
            });
        }
        return claimed;
      },
      markDelivered: async (id, leaseToken) => {
        const [tenantId, eventId] = decodeIdentity(id);
        const { rows } = await this.engine.query(
          'SELECT 1 AS pending FROM usage_nonmodel_events WHERE tenant_id=? AND id=? AND recorded_at IS NULL AND lease_token=?',
          [tenantId, eventId, leaseToken ?? null]
        );
        // A delivery receipt alone never fabricates ledger persistence.
        if (rows.length) throw new NonModelUsageError('unavailable');
      },
      markFailed: async (id, attempts, error, next, leaseToken) => {
        const [tenantId, eventId] = decodeIdentity(id);
        timestamp(next);
        identifier(error);
        if (!Number.isInteger(attempts) || attempts < 1 || attempts > 1000000)
          throw new NonModelUsageError('invalid_event');
        await this.engine.query(
          `UPDATE usage_nonmodel_events SET attempts=?,last_error=?,next_attempt_at=?,lease_token=NULL
            WHERE tenant_id=? AND id=? AND recorded_at IS NULL AND lease_token=? AND attempts=?`,
          [attempts, error.slice(0, 64), next, tenantId, eventId, leaseToken ?? null, attempts - 1]
        );
      },
      pendingCount: async () => {
        const { rows } = await this.engine.query(
          'SELECT count(*) AS n FROM usage_nonmodel_events WHERE recorded_at IS NULL'
        );
        return Number(rows[0]!['n']);
      }
    };
  }
}
