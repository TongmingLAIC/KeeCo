import { createHash } from 'node:crypto';
import { SyncError, type SyncAuthorizationSnapshot, type SyncScope } from './types.js';

/**
 * Persistent opaque cursors.
 *
 * The payload is bound to the exact (tenant, principal, kind, resource id,
 * authorization generation, projection generation) tuple and to the domain's
 * committed watermark and pagination position. Tamper detection is a digest;
 * the actual security boundary is that every read re-validates the binding
 * against the CURRENT authorization and projection generation — a forged
 * cursor can never widen scope.
 */

export interface SyncCursorPayload {
  readonly v: 1;
  readonly tenantId: string;
  readonly principalType: string;
  readonly principalId: string;
  readonly resourceKind: string;
  readonly resourceId: string;
  readonly authorization: string;
  readonly projection: string;
  readonly watermark: string;
  readonly watermarkOrdinal?: number;
  readonly position: string;
  readonly snapshotId?: string;
}

const checksum = (body: string): string =>
  createHash('sha256').update(`keeco-sync-cursor/v1:${body}`).digest('base64url').slice(0, 32);

export function encodeCursor(payload: SyncCursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${checksum(body)}`;
}

export function decodeCursor(cursor: string): SyncCursorPayload {
  const [body, mac, ...rest] = cursor.split('.');
  if (!body || !mac || rest.length)
    throw new SyncError('sync_cursor_invalid', 400, 'Malformed cursor');
  if (checksum(body) !== mac)
    throw new SyncError('sync_cursor_invalid', 400, 'Cursor checksum mismatch');
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new SyncError('sync_cursor_invalid', 400, 'Malformed cursor');
  }
  if (!isCursorPayload(payload))
    throw new SyncError('sync_cursor_invalid', 400, 'Malformed cursor');
  return payload;
}

function isCursorPayload(value: unknown): value is SyncCursorPayload {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    row['v'] === 1 &&
    typeof row['tenantId'] === 'string' &&
    typeof row['principalType'] === 'string' &&
    typeof row['principalId'] === 'string' &&
    typeof row['resourceKind'] === 'string' &&
    typeof row['resourceId'] === 'string' &&
    typeof row['authorization'] === 'string' &&
    typeof row['projection'] === 'string' &&
    typeof row['watermark'] === 'string' &&
    (row['watermarkOrdinal'] === undefined || typeof row['watermarkOrdinal'] === 'number') &&
    typeof row['position'] === 'string' &&
    (row['snapshotId'] === undefined || typeof row['snapshotId'] === 'string')
  );
}

export function cursorFor(
  scope: SyncScope,
  authorization: SyncAuthorizationSnapshot,
  watermark: string,
  position: string,
  snapshotId?: string,
  watermarkOrdinal?: number
): string {
  return encodeCursor({
    v: 1,
    tenantId: scope.tenantId,
    principalType: scope.principal.type,
    principalId: scope.principal.id,
    resourceKind: scope.resourceKind,
    resourceId: scope.resourceId,
    authorization: authorization.generation,
    projection: authorization.projection,
    watermark,
    ...(watermarkOrdinal === undefined ? {} : { watermarkOrdinal }),
    position,
    ...(snapshotId ? { snapshotId } : {})
  });
}

/**
 * Re-validate a stored cursor against the live scope and authorization.
 * Authorization/projection changes are NOT fatal data loss: the engine turns
 * them into an explicit rebuild (fresh snapshot under the new projection).
 */
export function assertCursorBound(
  payload: SyncCursorPayload,
  scope: SyncScope,
  authorization: SyncAuthorizationSnapshot
): void {
  if (
    payload.tenantId !== scope.tenantId ||
    payload.principalType !== scope.principal.type ||
    payload.principalId !== scope.principal.id ||
    payload.resourceKind !== scope.resourceKind ||
    payload.resourceId !== scope.resourceId
  )
    throw new SyncError('sync_scope_mismatch', 409, 'Cursor belongs to another scope');
  if (payload.authorization !== authorization.generation)
    throw new SyncError(
      'sync_authorization_stale',
      409,
      'Authorization changed; rebuild the stream'
    );
  if (payload.projection !== authorization.projection)
    throw new SyncError('sync_projection_stale', 409, 'Projection changed; rebuild the stream');
}

/** A domain-returned cursor must continue the same stream and never regress. */
export function assertCursorContinuation(
  previous: SyncCursorPayload,
  nextCursor: string | null,
  scope: SyncScope,
  authorization: SyncAuthorizationSnapshot
): SyncCursorPayload | null {
  if (nextCursor === null) return null;
  const next = decodeCursor(nextCursor);
  assertCursorBound(next, scope, authorization);
  if (
    previous.watermarkOrdinal !== undefined &&
    next.watermarkOrdinal !== undefined &&
    next.watermarkOrdinal < previous.watermarkOrdinal
  )
    throw new SyncError('sync_cursor_regression', 502, 'Domain cursor regressed');
  return next;
}
