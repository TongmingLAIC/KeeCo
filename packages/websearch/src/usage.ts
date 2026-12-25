import { NonModelUsageError, NonModelUsageMeter } from '@keeco/usage';
import type { UsagePort } from './types.js';

/**
 * First-party adapter: records measured WebSearch facts in the existing usage
 * authority, without model IDs/tokens/prices. The service's per-request `id`
 * is both the event identity and the request identity (one outcome per
 * request), so redelivery deduplicates and changed content conflicts.
 * `durationMs` is observability, not a metered quantity, and is not persisted.
 */
export function createWebSearchUsageAdapter(meter: NonModelUsageMeter): UsagePort {
  return {
    async record(input) {
      // Reject old/incomplete facts instead of inferring whether network work occurred.
      if (
        input.status === undefined ||
        input.errorCode === undefined ||
        input.requestCount === undefined ||
        input.success !== (input.status === 'succeeded' || input.status === 'truncated') ||
        (input.status === 'refused' && input.requestCount !== 0)
      )
        throw new NonModelUsageError('invalid_event');
      await meter.record({
        kind: 'nonmodel',
        id: input.id,
        tenantId: input.tenantId,
        requestId: input.id,
        subject: input.subject,
        service: 'websearch',
        action: input.action,
        status: input.status,
        errorCode: input.errorCode,
        requestCount: input.requestCount,
        receivedBytes: input.bytes,
        // Measured socket bytes from the current port; a missing value is
        // rejected by the meter's normalization rather than defaulted to zero.
        sentBytes: input.sentBytes,
        occurredAt: input.at
      });
    }
  };
}
