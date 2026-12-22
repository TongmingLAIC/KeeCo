/**
 * Object-key convention for the trace archive plane. Keys are deterministic
 * from (tenant, created_at, request_id) so cold reads never need an index —
 * the ledger row only confirms existence and integrity:
 *
 *   tenant=<tenant>/date=<yyyy-mm-dd>/<requestId>.json.gz
 *
 * The date partition is the UTC creation day: lifecycle expiry and bulk
 * cold scans become prefix operations.
 */

export const TRACE_ARCHIVE_SCHEMA = 'keeco.trace.v1';

export function traceDate(createdAt: Date): string {
  return createdAt.toISOString().slice(0, 10);
}

const SAFE_KEY_SEGMENT = /^[a-zA-Z0-9_.:-]{1,128}$/;

function assertKeySegment(label: string, value: string): void {
  if (!SAFE_KEY_SEGMENT.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${label} for archive key: ${JSON.stringify(value)}`);
  }
}

export function traceArchiveKey(tenantId: string, createdAt: Date, requestId: string): string {
  // Keeco request ids carry an `api:<uuid>` shape (shared with the usage
  // ledger), so `:` is allowed; path separators and traversal segments stay
  // refused — a colon cannot escape the key prefix on any S3-compatible store.
  assertKeySegment('tenant id', tenantId);
  assertKeySegment('request id', requestId);
  return `tenant=${tenantId}/date=${traceDate(createdAt)}/${requestId}.json.gz`;
}
