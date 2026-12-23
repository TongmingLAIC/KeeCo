import type { DeliveryManifest } from '@keeco/contracts';
import type { EngineValue } from '@keeco/storage/driver';

const prefix = 'delivery:';
const receiptSegment = ':receipt:';
type ReceiptOutcome = DeliveryManifest['receipts'][number]['outcome'];
const terminalOutcomes: readonly ReceiptOutcome[] = ['succeeded', 'failed'];

export function isTerminalReceipt(outcome: ReceiptOutcome) {
  return terminalOutcomes.includes(outcome);
}

export function deliveryReceiptEventId(manifest: string, target: string, outcome: string) {
  return `${prefix}${manifest}${receiptSegment}${target}:${outcome}`;
}

export interface DeliveryRecoveryCursor {
  manifestId: string;
  targetId: string;
}

/**
 * The claimed targets still owed recovery: those without a terminal receipt,
 * and those whose terminal receipt has no projected event yet. `owned` is the
 * condition that the manifest row `m` belongs to this host.
 */
export function pendingDeliveryTargetsQuery(
  owned: { sql: string; params: readonly EngineValue[] },
  limit: number,
  after?: DeliveryRecoveryCursor,
  hasEventLog = true
) {
  const eventKey = `'${prefix}' || m.id || '${receiptSegment}' || c.target_id || ':' || r.outcome`;
  const rotation = after
    ? 'CASE WHEN m.id > ? OR (m.id = ? AND c.target_id > ?) THEN 0 ELSE 1 END,'
    : '';
  const missingEvent = hasEventLog
    ? `NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=m.session_id AND e.source_kind='session'
          AND e.type='delivery.receipt' AND e.source_event_id=${eventKey})`
    : '1=1';
  // Repair durable receipts first. Within each group continue after the last attempted
  // target, wrapping once so claims awaiting manual reconciliation cannot block the queue.
  return {
    sql: `SELECT m.tenant_id,m.id,c.target_id
      FROM session_delivery_manifests m
      JOIN session_delivery_claims c ON c.manifest_id=m.id
      LEFT JOIN session_delivery_receipts r ON r.manifest_id=c.manifest_id AND r.target_id=c.target_id
        AND r.outcome IN (${terminalOutcomes.map((outcome) => `'${outcome}'`).join(',')})
      WHERE ${owned.sql} AND m.status IN ('executing','partial','completed','failed')
        AND (r.target_id IS NULL OR ${missingEvent})
      ORDER BY CASE WHEN r.target_id IS NULL THEN 1 ELSE 0 END,${rotation} m.id,c.target_id LIMIT ?`,
    params: [
      ...owned.params,
      ...(after ? [after.manifestId, after.manifestId, after.targetId] : []),
      Math.max(1, Math.min(100, limit))
    ]
  };
}
