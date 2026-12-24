import { ChannelError, type OutboundMessage, type RunCompletionRoute } from './types.js';
import type { OutboundStore, OutboundReceipt } from './outbound.js';
import type { RunCompletionRouteStore } from './completion.js';

/**
 * In-memory channel stores: the same outbox and fenced-route
 * semantics as the PostgreSQL adapters, for tests and the local profile.
 * Deviation: single-process, so SKIP LOCKED concurrency is trivially
 * serialized; state guards and fence tokens are still enforced exactly.
 */

const cloneOutbound = (message: OutboundMessage): OutboundMessage => ({ ...message });
const cloneRoute = (route: RunCompletionRoute): RunCompletionRoute => ({ ...route });

export class InMemoryOutboundStore implements OutboundStore {
  private readonly rows = new Map<string, OutboundMessage>();
  private readonly byDeliveryKey = new Map<string, string>();

  /** Legacy Enqueue: ON CONFLICT(delivery_key) DO NOTHING. */
  enqueue(message: OutboundMessage): Promise<boolean> {
    if (this.byDeliveryKey.has(message.deliveryKey)) return Promise.resolve(false);
    this.rows.set(message.id, cloneOutbound(message));
    this.byDeliveryKey.set(message.deliveryKey, message.id);
    return Promise.resolve(true);
  }

  /** Legacy ClaimDue: lease due pending rows and reclaim stale delivering rows. */
  claimDue(now: Date, batchSize: number, staleBefore: Date): Promise<OutboundMessage[]> {
    for (const row of this.rows.values()) {
      if (
        (row.state === 'delivering' && row.updatedAt < staleBefore) ||
        (row.state === 'pending' && row.attemptCount >= row.maxAttempts)
      ) {
        this.rows.set(row.id, {
          ...row,
          state: 'dead',
          updatedAt: now,
          lastFailureCode:
            row.state === 'delivering' ? 'delivery_outcome_unknown' : 'retry_budget_exhausted'
        });
      }
    }
    const due = [...this.rows.values()]
      .filter(
        (row) =>
          row.state === 'pending' &&
          row.nextAttemptAt.getTime() <= now.getTime() &&
          row.attemptCount < row.maxAttempts
      )
      .sort((left, right) => left.nextAttemptAt.getTime() - right.nextAttemptAt.getTime())
      .slice(0, batchSize);
    for (const row of due) {
      this.rows.set(row.id, {
        ...row,
        state: 'delivering',
        attemptCount: row.attemptCount + 1,
        updatedAt: now
      });
    }
    return Promise.resolve(due.map((row) => cloneOutbound(this.rows.get(row.id)!)));
  }

  /** Legacy MarkSent: only a delivering row can become sent. */
  markSent(
    id: string,
    sentAt: Date,
    attemptCount?: number,
    receipt?: OutboundReceipt
  ): Promise<void> {
    const row = this.rows.get(id);
    if (
      !row ||
      row.state !== 'delivering' ||
      (attemptCount !== undefined && row.attemptCount !== attemptCount)
    )
      return Promise.resolve();
    this.rows.set(id, {
      ...row,
      state: 'sent',
      sentAt,
      updatedAt: sentAt,
      ...(receipt ? { providerMessageIds: [...receipt.messageIds] } : {})
    });
    return Promise.resolve();
  }

  /** Legacy MarkFailed: delivering → pending (retry) or dead. */
  markFailed(
    id: string,
    failureCode: string,
    retryAt: Date,
    dead: boolean,
    attemptCount?: number
  ): Promise<void> {
    const row = this.rows.get(id);
    if (
      !row ||
      row.state !== 'delivering' ||
      (attemptCount !== undefined && row.attemptCount !== attemptCount)
    )
      return Promise.resolve();
    this.rows.set(id, {
      ...row,
      state: dead ? 'dead' : 'pending',
      lastFailureCode: failureCode,
      nextAttemptAt: retryAt,
      updatedAt: retryAt
    });
    return Promise.resolve();
  }
}

export class InMemoryRunCompletionRouteStore implements RunCompletionRouteStore {
  private readonly routes = new Map<string, RunCompletionRoute>();

  /**
   * Legacy Register: ON CONFLICT(run_id) DO UPDATE … WHERE identity matches —
   * a conflicting durable identity fails loudly, a matching one pulls
   * next_check_at earlier only.
   */
  register(route: RunCompletionRoute): Promise<void> {
    const existing = this.routes.get(route.runId);
    if (existing) {
      const sameIdentity =
        existing.tenantId === route.tenantId &&
        existing.userId === route.userId &&
        existing.collaborationId === route.collaborationId &&
        existing.provider === route.provider &&
        existing.accountId === route.accountId &&
        (existing.authorizationKey ?? '') === (route.authorizationKey ?? '') &&
        existing.providerConversation === route.providerConversation;
      if (!sameIdentity)
        return Promise.reject(
          new ChannelError(
            'channel_route_conflict',
            'messaging: run completion route conflicts with durable identity'
          )
        );
      if (route.nextCheckAt.getTime() < existing.nextCheckAt.getTime())
        this.routes.set(route.runId, { ...existing, nextCheckAt: route.nextCheckAt });
      return Promise.resolve();
    }
    this.routes.set(route.runId, cloneRoute(route));
    return Promise.resolve();
  }

  /** Legacy ClaimDue: fence_token increments on every claim. */
  claimDue(now: Date, staleBefore: Date, limit: number): Promise<RunCompletionRoute[]> {
    const due = [...this.routes.values()]
      .filter(
        (route) =>
          (route.state === 'pending' && route.nextCheckAt.getTime() <= now.getTime()) ||
          (route.state === 'checking' && route.updatedAt.getTime() < staleBefore.getTime())
      )
      .sort((left, right) => {
        const byTime = left.nextCheckAt.getTime() - right.nextCheckAt.getTime();
        return byTime !== 0 ? byTime : left.runId < right.runId ? -1 : 1;
      })
      .slice(0, limit);
    for (const route of due) {
      this.routes.set(route.runId, {
        ...route,
        state: 'checking',
        fenceToken: route.fenceToken + 1,
        updatedAt: now
      });
    }
    return Promise.resolve(due.map((route) => cloneRoute(this.routes.get(route.runId)!)));
  }

  /** Legacy Release: fenced — an expired checker cannot release a reclaimed route. */
  release(
    runId: string,
    fenceToken: number,
    nextCheckAt: Date,
    releasedAt: Date
  ): Promise<boolean> {
    const route = this.routes.get(runId);
    if (!route || route.fenceToken !== fenceToken || route.state !== 'checking')
      return Promise.resolve(false);
    this.routes.set(runId, {
      ...route,
      state: 'pending',
      nextCheckAt,
      updatedAt: releasedAt
    });
    return Promise.resolve(true);
  }

  /** Legacy Complete: fenced terminal transition. */
  complete(runId: string, fenceToken: number, completedAt: Date): Promise<boolean> {
    const route = this.routes.get(runId);
    if (!route || route.fenceToken !== fenceToken || route.state !== 'checking')
      return Promise.resolve(false);
    this.routes.set(runId, {
      ...route,
      state: 'completed',
      completedAt,
      updatedAt: completedAt
    });
    return Promise.resolve(true);
  }
}
