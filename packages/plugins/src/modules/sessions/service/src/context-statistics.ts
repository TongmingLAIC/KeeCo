import {
  modelContextStatisticsSchema,
  type SessionContextStatistics,
  type SessionItemView
} from '@keeco/contracts';
import type { SessionTenantScope } from './ports.js';
import type { SessionProjectionStore } from './projection.js';
import { contentSourceInputSeq, contentVisible, type ReadingPosition } from './policy.js';

const tokenCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One current item per call, including old receipts without classification. Never sum event revisions. */
export function summarizeSessionContext(
  items: Iterable<SessionItemView>
): SessionContextStatistics {
  const calls = new Map<string, SessionItemView>();
  for (const item of items) {
    const payload = item.payload as Record<string, unknown> | null;
    if (
      item.kind !== 'call' ||
      payload?.kind !== 'model' ||
      !['succeeded', 'failed', 'cancelled', 'canceled'].includes(String(payload.status))
    )
      continue;
    const key =
      typeof payload.runId === 'string' && typeof payload.callId === 'string'
        ? JSON.stringify([payload.runId, payload.callId])
        : item.itemId;
    const prior = calls.get(key);
    if (!prior || Number(item.throughCursor) > Number(prior.throughCursor)) calls.set(key, item);
  }
  const result: SessionContextStatistics = {
    latest: null,
    cache: {
      precision: 'reported',
      reportedCalls: 0,
      eligibleCalls: calls.size,
      inputTokens: 0,
      readTokens: 0,
      hitRate: null
    }
  };
  let latestOrder = -Infinity;
  let latestSeq = -Infinity;
  for (const item of calls.values()) {
    const payload = item.payload as Record<string, unknown>;
    let detail: {
      usage?: { promptTokens?: unknown; cacheReadTokens?: unknown };
      contextStatistics?: unknown;
    } = {};
    try {
      if (typeof payload.detail === 'string') detail = JSON.parse(payload.detail) ?? {};
    } catch {
      /* Historical or unavailable detail is unknown, not a zero cache hit. */
    }
    const usage = detail.usage;
    if (
      tokenCount(usage?.promptTokens) &&
      tokenCount(usage.cacheReadTokens) &&
      usage.cacheReadTokens <= usage.promptTokens
    ) {
      result.cache.reportedCalls += 1;
      result.cache.inputTokens += usage.promptTokens;
      result.cache.readTokens += usage.cacheReadTokens;
    }
    // Child requests contribute usage, but must not replace the main conversation's context.
    if (item.parentItemId || payload.parentItemId) continue;
    const timestamp = typeof payload.timelineAt === 'string' ? Date.parse(payload.timelineAt) : NaN;
    const seq = Number(item.throughCursor);
    const order = Number.isFinite(timestamp) ? timestamp : 0;
    if (order > latestOrder || (order === latestOrder && seq > latestSeq)) {
      latestOrder = order;
      latestSeq = seq;
      result.latest = {
        modelName: typeof payload.modelName === 'string' ? payload.modelName : null,
        observedAt: typeof payload.settledAt === 'string' ? payload.settledAt : null,
        inputTokens: tokenCount(usage?.promptTokens) ? usage.promptTokens : null,
        statistics: modelContextStatisticsSchema.safeParse(detail.contextStatistics).data ?? null
      };
    }
  }
  if (result.cache.inputTokens > 0)
    result.cache.hitRate = result.cache.readTokens / result.cache.inputTokens;
  return result;
}

/** Statistics use the same audience and history grant as the timeline, across all pages. */
export async function readSessionContextStatistics(
  store: SessionProjectionStore,
  scope: SessionTenantScope,
  sessionId: string,
  access: ReadingPosition
): Promise<SessionContextStatistics> {
  const calls = new Map<string, SessionItemView>();
  let afterSeq = -1;
  for (;;) {
    const page = await store.listItems(scope, sessionId, { afterSeq, limit: 200 });
    for (const item of page) {
      afterSeq = Math.max(afterSeq, Number(item.throughCursor));
      if (
        item.kind === 'call' &&
        (item.payload as { kind?: string } | null)?.kind === 'model' &&
        contentVisible(access, item.audience, contentSourceInputSeq(item.payload))
      )
        calls.set(item.itemId, item);
    }
    if (page.length < 200) break;
  }
  return summarizeSessionContext(calls.values());
}
