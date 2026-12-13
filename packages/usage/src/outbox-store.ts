import { newEntityId } from '@keeco/ids';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { UsageEventInput } from './types.js';
import {
  deserializeOutboxEvent,
  serializeOutboxEvent,
  type UsageOutboxEntry,
  type UsageOutboxStore
} from './outbox.js';

export const usageOutboxTable = defineTable({
  name: 'usage_outbox',
  columns: {
    id: { type: 'text', primaryKey: true },
    event: { type: 'json' },
    attempts: { type: 'integer' },
    last_error: { type: 'text', nullable: true },
    next_attempt_at: { type: 'timestamp' },
    created_at: { type: 'timestamp' },
    lease_token: { type: 'text', nullable: true },
    // The event's own fields, which the delivery statistics filter on.
    tenant_id: { type: 'text', nullable: true },
    request_id: { type: 'text', nullable: true },
    account_id: { type: 'text', nullable: true },
    subject_user_id: { type: 'text', nullable: true }
  }
});

function entry(row: Record<string, EngineValue>): UsageOutboxEntry {
  return {
    id: String(row['id']),
    event: deserializeOutboxEvent(JSON.parse(String(row['event']))),
    attempts: Number(row['attempts']),
    lastError: row['last_error'] === null ? null : String(row['last_error']),
    nextAttemptAt: String(row['next_attempt_at']),
    createdAt: String(row['created_at']),
    leaseToken: String(row['lease_token'])
  };
}

/**
 * The durable usage outbox of every host; the host supplies the engine.
 * A claim moves `next_attempt_at` past the lease and takes a fresh lease
 * token in one statement that re-checks the row is still due, so two
 * claimers never share an entry. Settling names the token, so a flusher
 * whose lease ran out cannot settle the entry another flusher now holds.
 */
export class SqlUsageOutbox implements UsageOutboxStore {
  constructor(private readonly engine: StorageEngine) {}

  async enqueue(event: UsageEventInput, now: string): Promise<void> {
    await this.engine.query(
      `INSERT INTO usage_outbox (id,event,attempts,next_attempt_at,created_at,tenant_id,request_id,
         account_id,subject_user_id) VALUES (?,?,0,?,?,?,?,?,?)`,
      [
        newEntityId(),
        JSON.stringify(serializeOutboxEvent(event)),
        now,
        now,
        event.tenantId,
        event.requestId,
        event.accountId ?? null,
        event.subjectUserId ?? null
      ]
    );
  }

  async claimDue(limit: number, now: string, leaseMs: number): Promise<UsageOutboxEntry[]> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    )
      throw new Error('invalid_usage_claim');
    const deadline = new Date(Date.parse(now) + leaseMs).toISOString();
    const { rows } = await this.engine.query(
      `UPDATE usage_outbox SET next_attempt_at=?,lease_token=?
        WHERE id IN (SELECT id FROM usage_outbox WHERE next_attempt_at<=? ORDER BY id LIMIT ?)
          AND next_attempt_at<=?
        RETURNING id,event,attempts,last_error,next_attempt_at,created_at,lease_token`,
      [deadline, newEntityId(), now, limit, now]
    );
    return rows.map(entry).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async markDelivered(id: string, leaseToken?: string): Promise<void> {
    if (!leaseToken) throw new Error('usage_outbox_lease_required');
    await this.engine.query('DELETE FROM usage_outbox WHERE id=? AND lease_token=?', [
      id,
      leaseToken
    ]);
  }

  async markFailed(
    id: string,
    attempts: number,
    error: string,
    nextAttemptAt: string,
    leaseToken?: string
  ): Promise<void> {
    if (!leaseToken) throw new Error('usage_outbox_lease_required');
    await this.engine.query(
      'UPDATE usage_outbox SET attempts=?,last_error=?,next_attempt_at=?,lease_token=NULL WHERE id=? AND lease_token=?',
      [attempts, error, nextAttemptAt, id, leaseToken]
    );
  }

  async pendingCount(): Promise<number> {
    const { rows } = await this.engine.query('SELECT count(*) AS n FROM usage_outbox');
    return Number(rows[0]?.['n'] ?? 0);
  }
}
