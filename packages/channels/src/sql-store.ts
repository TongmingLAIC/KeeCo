import { ownsExecution, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import {
  ChannelError,
  type ChannelProvider,
  type OutboundKind,
  type OutboundMessage,
  type OutboundState,
  type RunCompletionRoute,
  type RunCompletionRouteState
} from './types.js';
import type { OutboundStore } from './outbound.js';
import type { RunCompletionRouteStore } from './completion.js';

type Row = Record<string, EngineValue>;

const OUTBOUND_COLUMNS = `id, tenant_id, collaboration_id, run_id, provider, account_id, authorization_key,
  provider_conversation, kind, payload_ciphertext, payload_digest, delivery_key, state,
  attempt_count, max_attempts, next_attempt_at, last_failure_code, created_at, updated_at, sent_at, provider_message_ids`;

const instant = (value: EngineValue): Date => new Date(String(value));

const toOutbound = (row: Row): OutboundMessage => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  collaborationId: String(row['collaboration_id']),
  runId: String(row['run_id']),
  provider: row['provider'] as ChannelProvider,
  accountId: String(row['account_id']),
  ...(row['authorization_key'] ? { authorizationKey: String(row['authorization_key']) } : {}),
  providerConversation: String(row['provider_conversation']),
  kind: row['kind'] as OutboundKind,
  payloadCiphertext: String(row['payload_ciphertext']),
  payloadDigest: String(row['payload_digest']),
  deliveryKey: String(row['delivery_key']),
  state: row['state'] as OutboundState,
  attemptCount: Number(row['attempt_count']),
  maxAttempts: Number(row['max_attempts']),
  nextAttemptAt: instant(row['next_attempt_at']!),
  lastFailureCode: String(row['last_failure_code']),
  createdAt: instant(row['created_at']!),
  updatedAt: instant(row['updated_at']!),
  sentAt: row['sent_at'] === null ? null : instant(row['sent_at']!),
  providerMessageIds: JSON.parse(String(row['provider_message_ids'])) as string[]
});

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',');

/**
 * Outbound channel messages. A dispatcher claims due messages by re-checking
 * the claim condition in the update itself, so a message another dispatcher
 * claimed first, of this release or an earlier one, is never delivered twice.
 */
export class SqlOutboundStore implements OutboundStore {
  constructor(private readonly engine: StorageEngine) {}

  async enqueue(message: OutboundMessage): Promise<boolean> {
    const { rows } = await this.engine.query(
      `INSERT INTO channel_outbound_messages(
         id, tenant_id, collaboration_id, run_id, provider, account_id, provider_conversation, kind, authorization_key,
         payload_ciphertext, payload_digest, delivery_key, state, attempt_count, max_attempts,
         next_attempt_at, last_failure_code, created_at, updated_at, execution_scope
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,'',?,?,?)
       ON CONFLICT(delivery_key) DO NOTHING RETURNING id`,
      [
        message.id,
        message.tenantId,
        message.collaborationId,
        message.runId,
        message.provider,
        message.accountId,
        message.providerConversation,
        message.kind,
        message.authorizationKey ?? '',
        message.payloadCiphertext,
        message.payloadDigest,
        message.deliveryKey,
        message.state,
        message.maxAttempts,
        message.nextAttemptAt.toISOString(),
        message.createdAt.toISOString(),
        message.createdAt.toISOString(),
        this.engine.executionScope
      ]
    );
    return rows.length === 1;
  }

  async claimDue(now: Date, batchSize: number, staleBefore: Date): Promise<OutboundMessage[]> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const at = now.toISOString();
    // An expired send may already have reached the provider. Record uncertainty;
    // it is not safe to turn it back into a send without provider reconciliation.
    await this.engine.query(
      `UPDATE channel_outbound_messages SET state='dead', updated_at=?,
        last_failure_code=CASE WHEN state='delivering' THEN 'delivery_outcome_unknown' ELSE 'retry_budget_exhausted' END
      WHERE ${owned.sql} AND
        ((state='delivering' AND updated_at<?) OR (state='pending' AND attempt_count>=max_attempts))`,
      [at, ...owned.params, staleBefore.toISOString()]
    );
    const due = `${owned.sql} AND state='pending' AND next_attempt_at<=? AND attempt_count<max_attempts`;
    return this.engine.transact(async (tx) => {
      await tx.lock('channel-outbound:claim');
      const ids = (
        await tx.query(
          `SELECT id FROM channel_outbound_messages WHERE ${due} ORDER BY next_attempt_at, id LIMIT ?`,
          [...owned.params, at, batchSize]
        )
      ).rows.map((row) => String(row['id']));
      if (ids.length === 0) return [];
      const { rows } = await tx.query(
        `UPDATE channel_outbound_messages SET state='delivering', attempt_count=attempt_count+1, updated_at=?
         WHERE id IN (${placeholders(ids.length)}) AND ${due}
         RETURNING ${OUTBOUND_COLUMNS}`,
        [at, ...ids, ...owned.params, at]
      );
      const order = new Map(ids.map((id, index) => [id, index]));
      return rows.map(toOutbound).sort((left, right) => order.get(left.id)! - order.get(right.id)!);
    });
  }

  async markSent(
    id: string,
    sentAt: Date,
    attemptCount?: number,
    receipt?: import('./outbound.js').OutboundReceipt
  ): Promise<void> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const at = sentAt.toISOString();
    await this.engine.query(
      `UPDATE channel_outbound_messages SET state='sent', sent_at=?, updated_at=?, provider_message_ids=?
       WHERE id=? AND state='delivering' AND ${owned.sql}
         AND (CAST(? AS INTEGER) IS NULL OR attempt_count=?)`,
      [
        at,
        at,
        JSON.stringify(receipt?.messageIds ?? []),
        id,
        ...owned.params,
        attemptCount ?? null,
        attemptCount ?? null
      ]
    );
  }

  async markFailed(
    id: string,
    failureCode: string,
    retryAt: Date,
    dead: boolean,
    attemptCount?: number
  ): Promise<void> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const at = retryAt.toISOString();
    await this.engine.query(
      `UPDATE channel_outbound_messages SET state=?, last_failure_code=?, next_attempt_at=?, updated_at=?
       WHERE id=? AND state='delivering' AND ${owned.sql}
         AND (CAST(? AS INTEGER) IS NULL OR attempt_count=?)`,
      [
        dead ? 'dead' : 'pending',
        failureCode,
        at,
        at,
        id,
        ...owned.params,
        attemptCount ?? null,
        attemptCount ?? null
      ]
    );
  }
}

const ROUTE_COLUMNS = `run_id, tenant_id, user_id, collaboration_id, provider, account_id, authorization_key,
  provider_conversation, state, next_check_at, fence_token, created_at, updated_at, completed_at`;

const toRoute = (row: Row): RunCompletionRoute => ({
  runId: String(row['run_id']),
  tenantId: String(row['tenant_id']),
  userId: String(row['user_id']),
  collaborationId: String(row['collaboration_id']),
  provider: row['provider'] as ChannelProvider,
  accountId: String(row['account_id']),
  ...(row['authorization_key'] ? { authorizationKey: String(row['authorization_key']) } : {}),
  providerConversation: String(row['provider_conversation']),
  state: row['state'] as RunCompletionRouteState,
  nextCheckAt: instant(row['next_check_at']!),
  fenceToken: Number(row['fence_token']),
  createdAt: instant(row['created_at']!),
  updatedAt: instant(row['updated_at']!),
  completedAt: row['completed_at'] === null ? null : instant(row['completed_at']!)
});

/**
 * Run completion routes. Checking is a lease fenced by `fence_token`; a
 * claim re-checks its condition in the update itself, as the outbound claim
 * does.
 */
export class SqlRunCompletionRouteStore implements RunCompletionRouteStore {
  constructor(private readonly engine: StorageEngine) {}

  /**
   * A conflicting durable identity answers channel_route_conflict; a matching
   * one pulls next_check_at earlier only.
   */
  async register(route: RunCompletionRoute): Promise<void> {
    const { rows } = await this.engine.query(
      `INSERT INTO channel_run_completion_routes(
         run_id, tenant_id, user_id, collaboration_id, provider, account_id, provider_conversation, authorization_key,
         state, next_check_at, fence_token, created_at, updated_at, execution_scope
       ) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?,?)
       ON CONFLICT(run_id) DO UPDATE SET
         next_check_at=CASE WHEN excluded.next_check_at < channel_run_completion_routes.next_check_at
           THEN excluded.next_check_at ELSE channel_run_completion_routes.next_check_at END
       WHERE channel_run_completion_routes.tenant_id=excluded.tenant_id
         AND channel_run_completion_routes.user_id=excluded.user_id
         AND channel_run_completion_routes.collaboration_id=excluded.collaboration_id
         AND channel_run_completion_routes.provider=excluded.provider
         AND channel_run_completion_routes.account_id=excluded.account_id
         AND channel_run_completion_routes.authorization_key=excluded.authorization_key
         AND channel_run_completion_routes.provider_conversation=excluded.provider_conversation
       RETURNING run_id`,
      [
        route.runId,
        route.tenantId,
        route.userId,
        route.collaborationId,
        route.provider,
        route.accountId,
        route.providerConversation,
        route.authorizationKey ?? '',
        route.state,
        route.nextCheckAt.toISOString(),
        route.createdAt.toISOString(),
        route.createdAt.toISOString(),
        this.engine.executionScope
      ]
    );
    if (rows.length === 0)
      throw new ChannelError(
        'channel_route_conflict',
        'messaging: run completion route conflicts with durable identity'
      );
  }

  async claimDue(now: Date, staleBefore: Date, limit: number): Promise<RunCompletionRoute[]> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const at = now.toISOString();
    const due = `${owned.sql} AND ((state='pending' AND next_check_at<=?) OR (state='checking' AND updated_at<?))`;
    const dueParams = [...owned.params, at, staleBefore.toISOString()];
    return this.engine.transact(async (tx) => {
      await tx.lock('channel-route:claim');
      const ids = (
        await tx.query(
          `SELECT run_id FROM channel_run_completion_routes WHERE ${due} ORDER BY next_check_at, run_id LIMIT ?`,
          [...dueParams, limit]
        )
      ).rows.map((row) => String(row['run_id']));
      if (ids.length === 0) return [];
      const { rows } = await tx.query(
        `UPDATE channel_run_completion_routes SET state='checking', fence_token=fence_token+1, updated_at=?
         WHERE run_id IN (${placeholders(ids.length)}) AND ${due}
         RETURNING ${ROUTE_COLUMNS}`,
        [at, ...ids, ...dueParams]
      );
      const order = new Map(ids.map((id, index) => [id, index]));
      return rows
        .map(toRoute)
        .sort((left, right) => order.get(left.runId)! - order.get(right.runId)!);
    });
  }

  async release(
    runId: string,
    fenceToken: number,
    nextCheckAt: Date,
    releasedAt: Date
  ): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const { changes } = await this.engine.query(
      `UPDATE channel_run_completion_routes SET state='pending', next_check_at=?, updated_at=?
       WHERE run_id=? AND fence_token=? AND state='checking' AND ${owned.sql}`,
      [nextCheckAt.toISOString(), releasedAt.toISOString(), runId, fenceToken, ...owned.params]
    );
    return changes === 1;
  }

  async complete(runId: string, fenceToken: number, completedAt: Date): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const at = completedAt.toISOString();
    const { changes } = await this.engine.query(
      `UPDATE channel_run_completion_routes SET state='completed', completed_at=?, updated_at=?
       WHERE run_id=? AND fence_token=? AND state='checking' AND ${owned.sql}`,
      [at, at, runId, fenceToken, ...owned.params]
    );
    return changes === 1;
  }
}
