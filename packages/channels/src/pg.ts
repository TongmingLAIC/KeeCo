import type { Pool, QueryResultRow } from 'pg';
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

/**
 * PostgreSQL channel stores (P15 batch 2), ported from the legacy Go
 * `messaging/repository/postgres` (outbound.go + run_route.go). ClaimDue uses
 * FOR UPDATE SKIP LOCKED so concurrent dispatchers never deliver the same
 * message twice; route completion is fenced by fence_token.
 */

interface OutboundRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  collaboration_id: string;
  run_id: string;
  provider: ChannelProvider;
  account_id: string;
  authorization_key: string;
  provider_conversation: string;
  kind: OutboundKind;
  payload_ciphertext: string;
  payload_digest: string;
  delivery_key: string;
  state: OutboundState;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: Date;
  last_failure_code: string;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
  provider_message_ids: string[];
}

const OUTBOUND_COLUMNS = `id, tenant_id, collaboration_id, run_id, provider, account_id, authorization_key,
  provider_conversation, kind, payload_ciphertext, payload_digest, delivery_key, state,
  attempt_count, max_attempts, next_attempt_at, last_failure_code, created_at, updated_at, sent_at, provider_message_ids`;

const toOutbound = (row: OutboundRow): OutboundMessage => ({
  id: row.id,
  tenantId: row.tenant_id,
  collaborationId: row.collaboration_id,
  runId: row.run_id,
  provider: row.provider,
  accountId: row.account_id,
  ...(row.authorization_key ? { authorizationKey: row.authorization_key } : {}),
  providerConversation: row.provider_conversation,
  kind: row.kind,
  payloadCiphertext: row.payload_ciphertext,
  payloadDigest: row.payload_digest,
  deliveryKey: row.delivery_key,
  state: row.state,
  attemptCount: Number(row.attempt_count),
  maxAttempts: Number(row.max_attempts),
  nextAttemptAt: row.next_attempt_at,
  lastFailureCode: row.last_failure_code,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  sentAt: row.sent_at,
  providerMessageIds: row.provider_message_ids
});

export class PgOutboundStore implements OutboundStore {
  constructor(private readonly pool: Pool) {}

  /** Legacy enqueueChannelOutboundSQL: idempotent by delivery key. */
  async enqueue(message: OutboundMessage): Promise<boolean> {
    const result = await this.pool.query<{ id: string }>(
      `INSERT INTO channel_outbound_messages(
         id, tenant_id, collaboration_id, run_id, provider, account_id, provider_conversation, kind, authorization_key,
         payload_ciphertext, payload_digest, delivery_key, state, attempt_count, max_attempts,
         next_attempt_at, last_failure_code, created_at, updated_at
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$16,$9,$10,$11,$12,0,$13,$14,'',$15,$15)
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
        message.payloadCiphertext,
        message.payloadDigest,
        message.deliveryKey,
        message.state,
        message.maxAttempts,
        message.nextAttemptAt,
        message.createdAt,
        message.authorizationKey ?? ''
      ]
    );
    return result.rows.length === 1;
  }

  /** Legacy claimDueChannelOutboundSQL: atomic lease with SKIP LOCKED. */
  async claimDue(now: Date, batchSize: number, staleBefore: Date): Promise<OutboundMessage[]> {
    // An expired send may already have reached the provider. Record uncertainty;
    // it is not safe to turn it back into a send without provider reconciliation.
    await this.pool.query(
      `UPDATE channel_outbound_messages SET state='dead', updated_at=$1,
        last_failure_code=CASE WHEN state='delivering' THEN 'delivery_outcome_unknown' ELSE 'retry_budget_exhausted' END
      WHERE keeco_owns_execution(execution_scope) AND
        ((state='delivering' AND updated_at<$2) OR (state='pending' AND attempt_count>=max_attempts))`,
      [now, staleBefore]
    );
    const result = await this.pool.query<OutboundRow>(
      `UPDATE channel_outbound_messages SET state=$2, attempt_count=attempt_count+1, updated_at=$1
       WHERE id IN (
         SELECT id FROM channel_outbound_messages
         WHERE keeco_owns_execution(execution_scope) AND state=$3 AND next_attempt_at<=$1
           AND attempt_count<max_attempts
         ORDER BY next_attempt_at LIMIT $4
         FOR UPDATE SKIP LOCKED
       ) RETURNING ${OUTBOUND_COLUMNS}`,
      [now, 'delivering', 'pending', batchSize]
    );
    return result.rows.map(toOutbound);
  }

  /** Legacy markChannelOutboundSentSQL. */
  async markSent(
    id: string,
    sentAt: Date,
    attemptCount?: number,
    receipt?: import('./outbound.js').OutboundReceipt
  ): Promise<void> {
    await this.pool.query(
      `UPDATE channel_outbound_messages SET state=$3, sent_at=$2, updated_at=$2, provider_message_ids=$6::jsonb
       WHERE id=$1 AND state=$4 AND keeco_owns_execution(execution_scope)
         AND ($5::int IS NULL OR attempt_count=$5)`,
      [
        id,
        sentAt,
        'sent',
        'delivering',
        attemptCount ?? null,
        JSON.stringify(receipt?.messageIds ?? [])
      ]
    );
  }

  /** Legacy markChannelOutboundFailedSQL. */
  async markFailed(
    id: string,
    failureCode: string,
    retryAt: Date,
    dead: boolean,
    attemptCount?: number
  ): Promise<void> {
    await this.pool.query(
      `UPDATE channel_outbound_messages SET
         state=CASE WHEN $4 THEN $5 ELSE $6 END,
         last_failure_code=$2, next_attempt_at=$3, updated_at=$3
       WHERE id=$1 AND state=$7 AND keeco_owns_execution(execution_scope)
         AND ($8::int IS NULL OR attempt_count=$8)`,
      [id, failureCode, retryAt, dead, 'dead', 'pending', 'delivering', attemptCount ?? null]
    );
  }
}

interface RouteRow extends QueryResultRow {
  run_id: string;
  tenant_id: string;
  user_id: string;
  collaboration_id: string;
  provider: ChannelProvider;
  account_id: string;
  authorization_key: string;
  provider_conversation: string;
  state: RunCompletionRouteState;
  next_check_at: Date;
  fence_token: string;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

const ROUTE_COLUMNS = `run_id, tenant_id, user_id, collaboration_id, provider, account_id, authorization_key,
  provider_conversation, state, next_check_at, fence_token, created_at, updated_at, completed_at`;

const toRoute = (row: RouteRow): RunCompletionRoute => ({
  runId: row.run_id,
  tenantId: row.tenant_id,
  userId: row.user_id,
  collaborationId: row.collaboration_id,
  provider: row.provider,
  accountId: row.account_id,
  ...(row.authorization_key ? { authorizationKey: row.authorization_key } : {}),
  providerConversation: row.provider_conversation,
  state: row.state,
  nextCheckAt: row.next_check_at,
  fenceToken: Number(row.fence_token),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at
});

export class PgRunCompletionRouteStore implements RunCompletionRouteStore {
  constructor(private readonly pool: Pool) {}

  /**
   * Legacy registerRunCompletionRouteSQL: a conflicting durable identity
   * answers ErrRunCompletionRouteConflict; a matching one pulls next_check_at
   * earlier only.
   */
  async register(route: RunCompletionRoute): Promise<void> {
    const result = await this.pool.query<{ run_id: string }>(
      `INSERT INTO channel_run_completion_routes(
         run_id, tenant_id, user_id, collaboration_id, provider, account_id, provider_conversation, authorization_key,
         state, next_check_at, fence_token, created_at, updated_at
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$11,$8,$9,0,$10,$10)
       ON CONFLICT(run_id) DO UPDATE SET
         next_check_at=LEAST(channel_run_completion_routes.next_check_at, EXCLUDED.next_check_at)
       WHERE channel_run_completion_routes.tenant_id=EXCLUDED.tenant_id
         AND channel_run_completion_routes.user_id=EXCLUDED.user_id
         AND channel_run_completion_routes.collaboration_id=EXCLUDED.collaboration_id
         AND channel_run_completion_routes.provider=EXCLUDED.provider
         AND channel_run_completion_routes.account_id=EXCLUDED.account_id
         AND channel_run_completion_routes.authorization_key=EXCLUDED.authorization_key
         AND channel_run_completion_routes.provider_conversation=EXCLUDED.provider_conversation
       RETURNING run_id`,
      [
        route.runId,
        route.tenantId,
        route.userId,
        route.collaborationId,
        route.provider,
        route.accountId,
        route.providerConversation,
        route.state,
        route.nextCheckAt,
        route.createdAt,
        route.authorizationKey ?? ''
      ]
    );
    if (result.rows.length === 0)
      throw new ChannelError(
        'channel_route_conflict',
        'messaging: run completion route conflicts with durable identity'
      );
  }

  /** Legacy claimDueRunCompletionRoutesSQL: fenced claim with SKIP LOCKED. */
  async claimDue(now: Date, staleBefore: Date, limit: number): Promise<RunCompletionRoute[]> {
    const result = await this.pool.query<RouteRow>(
      `UPDATE channel_run_completion_routes SET
         state=$3, fence_token=fence_token+1, updated_at=$1
       WHERE run_id IN (
         SELECT run_id FROM channel_run_completion_routes
         WHERE keeco_owns_execution(execution_scope) AND ((state=$4 AND next_check_at<=$1)
            OR (state=$3 AND updated_at<$2))
         ORDER BY next_check_at, run_id LIMIT $5
         FOR UPDATE SKIP LOCKED
       ) RETURNING ${ROUTE_COLUMNS}`,
      [now, staleBefore, 'checking', 'pending', limit]
    );
    return result.rows.map(toRoute);
  }

  /** Legacy releaseRunCompletionRouteSQL. */
  async release(
    runId: string,
    fenceToken: number,
    nextCheckAt: Date,
    releasedAt: Date
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE channel_run_completion_routes SET state=$5, next_check_at=$3, updated_at=$4
       WHERE run_id=$1 AND fence_token=$2 AND state=$6`,
      [runId, fenceToken, nextCheckAt, releasedAt, 'pending', 'checking']
    );
    return result.rowCount === 1;
  }

  /** Legacy completeRunCompletionRouteSQL. */
  async complete(runId: string, fenceToken: number, completedAt: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE channel_run_completion_routes SET state=$4, completed_at=$3, updated_at=$3
       WHERE run_id=$1 AND fence_token=$2 AND state=$5`,
      [runId, fenceToken, completedAt, 'completed', 'checking']
    );
    return result.rowCount === 1;
  }
}
