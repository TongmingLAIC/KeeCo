import { randomUUID } from 'node:crypto';
import type { UsageOutboxEntry } from './outbox.js';
import {
  NonModelUsageError,
  decodeCursor,
  encodeCursor,
  eventFingerprint,
  identifier,
  matchesQuery,
  normalizeNonModelEvent,
  normalizeQuery,
  summarizeNonModel,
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
interface Stored {
  event: NonModelUsageEvent;
  fingerprint: string;
  createdAt: string;
  recordedAt: string | null;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string;
  leaseToken: string | null;
}
/** Non-model facet of the existing memory usage authority. One row is pending OR recorded. */
export class NonModelMemoryLedger implements NonModelUsageStore {
  private readonly nonModelRows = new Map<string, Stored>();
  private readonly nonModelRequests = new Map<string, string>();
  private readonly maxPending = 10000;
  private nonModelPending = 0;
  private eventKey(event: NonModelUsageEvent): string {
    return JSON.stringify([event.tenantId, event.id]);
  }
  private requestKey(event: NonModelUsageEvent): string {
    return JSON.stringify([event.tenantId, event.service, event.requestId]);
  }
  private write(input: NonModelUsageEvent, now: string, recorded: boolean): NonModelWriteResult {
    const event = normalizeNonModelEvent(input);
    timestamp(now);
    const key = this.eventKey(event);
    const requestKey = this.requestKey(event);
    const existing =
      this.nonModelRows.get(key) ??
      this.nonModelRows.get(this.nonModelRequests.get(requestKey) ?? '');
    const fingerprint = eventFingerprint(event);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new NonModelUsageError('identity_conflict');
      if (recorded && existing.recordedAt === null) {
        existing.recordedAt = now;
        existing.leaseToken = null;
        this.nonModelPending -= 1;
      }
      return { outcome: 'duplicate', state: existing.recordedAt === null ? 'pending' : 'recorded' };
    }
    if (!recorded && this.nonModelPending >= this.maxPending)
      throw new NonModelUsageError('capacity_exceeded');
    this.nonModelRows.set(key, {
      event,
      fingerprint,
      createdAt: now,
      recordedAt: recorded ? now : null,
      attempts: 0,
      lastError: null,
      nextAttemptAt: now,
      leaseToken: null
    });
    this.nonModelRequests.set(requestKey, key);
    if (!recorded) this.nonModelPending += 1;
    return { outcome: 'recorded', state: recorded ? 'recorded' : 'pending' };
  }
  async recordNonModel(event: NonModelUsageEvent): Promise<NonModelWriteResult> {
    return this.write(event, new Date().toISOString(), true);
  }
  async listNonModel(
    tenantId: string,
    input: NonModelUsagePageQuery = {}
  ): Promise<NonModelUsagePage> {
    const query = normalizeQuery(tenantId, input);
    const after = decodeCursor(tenantId, query);
    const rows = [...this.nonModelRows.values()]
      .filter(
        (row) =>
          row.recordedAt !== null &&
          row.event.tenantId === tenantId &&
          matchesQuery(row.event, query)
      )
      .map((row): NonModelUsageRecord => ({ ...row.event, recordedAt: row.recordedAt! }))
      .filter(
        (row) =>
          !after ||
          row.occurredAt > after.time ||
          (row.occurredAt === after.time &&
            Buffer.compare(Buffer.from(row.id), Buffer.from(after.id)) > 0)
      )
      .sort((a, b) =>
        a.occurredAt < b.occurredAt
          ? -1
          : a.occurredAt > b.occurredAt
            ? 1
            : Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
      );
    const page = rows.slice(0, query.limit);
    return {
      events: structuredClone(page),
      nextCursor: rows.length > query.limit ? encodeCursor(tenantId, query, page.at(-1)!) : null
    };
  }
  async totalsNonModel(
    tenantId: string,
    input: NonModelUsageQuery = {}
  ): Promise<NonModelUsageTotals> {
    const query = normalizeQuery(tenantId, input);
    return summarizeNonModel(
      [...this.nonModelRows.values()]
        .filter(
          (row) =>
            row.recordedAt !== null &&
            row.event.tenantId === tenantId &&
            matchesQuery(row.event, query)
        )
        .map((row) => row.event)
    );
  }
  nonModelOutbox(): NonModelUsageOutboxStore {
    const accept = async (event: NonModelUsageEvent, now: string): Promise<NonModelWriteResult> =>
      this.write(event, now, false);
    const find = (id: string, leaseToken: string | undefined): Stored | undefined => {
      const row = this.nonModelRows.get(id);
      return row &&
        row.recordedAt === null &&
        leaseToken !== undefined &&
        row.leaseToken === leaseToken
        ? row
        : undefined;
    };
    return {
      accept,
      enqueue: async (event, now) => {
        await accept(event, now);
      },
      claimDue: async (limit, now, leaseMs) => {
        validateClaim(limit, now, leaseMs);
        const result: UsageOutboxEntry<NonModelUsageEvent>[] = [];
        const due = [...this.nonModelRows]
          .filter(([, row]) => row.recordedAt === null && row.nextAttemptAt <= now)
          .sort(([, left], [, right]) => {
            if (left.nextAttemptAt !== right.nextAttemptAt)
              return left.nextAttemptAt < right.nextAttemptAt ? -1 : 1;
            if (left.event.tenantId !== right.event.tenantId)
              return left.event.tenantId < right.event.tenantId ? -1 : 1;
            return left.event.id < right.event.id ? -1 : Number(left.event.id !== right.event.id);
          })
          .slice(0, limit);
        for (const [id, row] of due) {
          row.leaseToken = randomUUID();
          row.nextAttemptAt = new Date(Date.parse(now) + leaseMs).toISOString();
          result.push({
            id,
            event: structuredClone(row.event),
            attempts: row.attempts,
            lastError: row.lastError,
            nextAttemptAt: row.nextAttemptAt,
            createdAt: row.createdAt,
            leaseToken: row.leaseToken
          });
        }
        return result;
      },
      markDelivered: async (id, leaseToken) => {
        const row = find(id, leaseToken);
        if (row)
          throw new NonModelUsageError(
            'unavailable'
          ); /* primary record is the only transition to recorded */
      },
      markFailed: async (id, attempts, error, next, leaseToken) => {
        const row = find(id, leaseToken);
        if (!row) return;
        if (!Number.isInteger(attempts) || attempts !== row.attempts + 1)
          throw new NonModelUsageError('invalid_event');
        timestamp(next);
        identifier(error);
        row.attempts = attempts;
        row.lastError = error.slice(0, 64);
        row.nextAttemptAt = next;
        row.leaseToken = null;
      },
      pendingCount: async () => this.nonModelPending
    };
  }
}
export function validateClaim(limit: number, now: string, leaseMs: number): void {
  timestamp(now);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isInteger(leaseMs) ||
    leaseMs < 1 ||
    leaseMs > 3600000
  )
    throw new NonModelUsageError('invalid_event');
}
