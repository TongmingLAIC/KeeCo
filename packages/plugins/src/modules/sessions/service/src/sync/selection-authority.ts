/**
 * N5 cloud sync selection authority (EC-05b cloud half).
 *
 * The local host learns its explicit selection from configuration
 * (`options.syncSelection`, `local-entry.ts`). A multi-tenant cloud host has
 * no such single answer — the selection belongs to the AUTHENTICATED
 * principal, not the process — so it is stored as one authority row per
 * (tenant, principal, resource kind) and read on every request.
 *
 * This module is the ONE semantic entry: the supported-dimension matrix, the
 * normalization/validation of a write payload, the canonical equality used
 * to decide whether a write is an effective change, and the decode of a
 * stored row. The store (`selection-authority-store.ts`) owns SQL only; it
 * never re-declares the matrix or re-derives semantics.
 *
 * Three states, and the table stores exactly those three:
 *
 *   - no row            ⇒ default_all (the whole authorized collection);
 *   - a live row        ⇒ explicit selection (an empty allow-list is "none",
 *                         never "unfiltered");
 *   - a revoked row     ⇒ default_all again, but the revision remains visible
 *                         and monotonic — undoing a selection is a generation
 *                         change too, so cursors bound to the old selection
 *                         must rebuild.
 *
 * A stored row that cannot be decoded is `sync_selection_corrupt` (500): the
 * read fails visibly rather than widening the projection to everything.
 *
 * The selection itself is the frozen EC-05b `SyncSelection`; normalizing it
 * here is the same `normalizeSyncSelection` the domain adapters use, which is
 * what keeps the stored value an exact fixed point and the revision bound to
 * the projection generation the cursors are bound to.
 */

import { SyncError } from './types.js';
import type { SyncPrincipal, SyncResourceKind } from './types.js';
import {
  normalizeSyncSelection,
  type NormalizedSyncSelection,
  type SyncSelection
} from './selection.js';

/** The selection-authority failure vocabulary carried by `SyncError`. */
export type SyncSelectionErrorCode =
  /** 400 — the write payload cannot become a selection. */
  | 'sync_selection_invalid'
  /** 409 — the optional `ifRevision` CAS lost (or the row does not exist). */
  | 'sync_selection_conflict'
  /** 500 — a stored row cannot be decoded; never fall back to default_all. */
  | 'sync_selection_corrupt';

export interface SyncSelectionSupported {
  readonly resourceId: boolean;
  readonly workspace: boolean;
}

/**
 * The dimensions each resource kind can express. This mirrors the adapters'
 * own `supported` matrices — `session-domain.ts:102-105` (resourceId +
 * workspace) and `artifact-domain.ts:92-95`, `document-domain.ts:103-106`,
 * `model-domain.ts:92-95`, `memory-domain.ts:116-119` (resourceId only).
 * The store must consume THIS constant; a second copy would let a write
 * succeed for a dimension its adapter then refuses to query.
 */
export const SYNC_SELECTION_SUPPORTED: Readonly<Record<SyncResourceKind, SyncSelectionSupported>> =
  Object.freeze({
    session: Object.freeze({ resourceId: true, workspace: true }),
    artifact: Object.freeze({ resourceId: true, workspace: false }),
    document: Object.freeze({ resourceId: true, workspace: false }),
    'model-config': Object.freeze({ resourceId: true, workspace: false }),
    memory: Object.freeze({ resourceId: true, workspace: false })
  });

export function isSyncResourceKind(value: unknown): value is SyncResourceKind {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(SYNC_SELECTION_SUPPORTED, value)
  );
}

const invalid = (message: string): SyncError =>
  new SyncError('sync_selection_invalid', 400, message);

const corrupt = (message: string): SyncError =>
  new SyncError('sync_selection_corrupt', 500, message);

const conflict = (message: string): SyncError =>
  new SyncError('sync_selection_conflict', 409, message);

/**
 * Normalizes a WRITE payload for one kind.
 *
 * - The adapters' structural refusal (`sync_scope_mismatch`) is remapped to
 *   `sync_selection_invalid`: a construction-time vocabulary must never leak
 *   to the route surface, and the status stays 400.
 * - A payload that normalizes to NONE (`{}` — no dimension given) is refused:
 *   "unconstrained" is expressed by revoking, not by writing an empty body.
 *   This keeps the three stored states exactly three.
 */
export function normalizeSelectionForKind(
  resourceKind: SyncResourceKind,
  selection: SyncSelection | undefined
): NormalizedSyncSelection {
  const supported: SyncSelectionSupported | undefined = SYNC_SELECTION_SUPPORTED[resourceKind];
  if (supported === undefined) throw invalid(`Unknown sync resource kind: ${String(resourceKind)}`);
  let normalized: NormalizedSyncSelection;
  try {
    normalized = normalizeSyncSelection(selection, supported);
  } catch (error) {
    if (error instanceof SyncError && error.code === 'sync_scope_mismatch')
      throw invalid(error.message);
    throw error;
  }
  if (normalized.generation === null)
    throw invalid('An empty selection is not a stored selection; revoke to return to default_all');
  return normalized;
}

/**
 * The canonical wire/storage shape of a normalized selection: absent
 * dimensions stay absent, and `since` is re-emitted as an ISO-8601 instant.
 */
export function selectionFromNormalized(normalized: NormalizedSyncSelection): SyncSelection {
  return Object.freeze({
    ...(normalized.resourceIds === null ? {} : { resourceIds: normalized.resourceIds }),
    ...(normalized.workspaceIds === null ? {} : { workspaceIds: normalized.workspaceIds }),
    ...(normalized.sinceMs === null ? {} : { since: new Date(normalized.sinceMs).toISOString() })
  });
}

const sameList = (left: readonly string[] | null, right: readonly string[] | null): boolean => {
  if (left === null || right === null) return left === right;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
};

/**
 * Effective-change test: the normalized tuple —
 * generation digest plus the three fields it digests — must be identical for
 * a write to be a no-op. Comparing raw JSON bytes would report a change for
 * a reordered allow-list that the projection generation treats as equal.
 */
export function normalizedSelectionEquals(
  left: NormalizedSyncSelection,
  right: NormalizedSyncSelection
): boolean {
  return (
    left.generation === right.generation &&
    left.sinceMs === right.sinceMs &&
    sameList(left.resourceIds, right.resourceIds) &&
    sameList(left.workspaceIds, right.workspaceIds)
  );
}

/** What a read resolves to; `selection` stays absent for default_all. */
export interface SyncSelectionAuthorityState {
  readonly selection: SyncSelection | undefined;
  readonly source: 'explicit' | 'default_all';
  readonly revision: number | null;
}

export interface SyncSelectionAuthorityPort {
  read(input: {
    tenantId: string;
    principalType: SyncPrincipal['type'];
    principalId: string;
    resourceKind: SyncResourceKind;
  }): Promise<SyncSelectionAuthorityState>;
  /**
   * Stores an explicit selection. Only an effective change bumps `revision`;
   * an identical write is a no-op that returns the live revision. A revoked
   * row is revived (cleared tombstone) and bumped. `ifRevision` given ⇒ the
   * live revision must match, and a missing row is a conflict, never
   * revision 0.
   */
  write(input: {
    tenantId: string;
    principalType: SyncPrincipal['type'];
    principalId: string;
    resourceKind: SyncResourceKind;
    selection: SyncSelection;
    updatedBy: string;
    ifRevision?: number;
  }): Promise<{ selection: SyncSelection; source: 'explicit'; revision: number }>;
  /**
   * Soft-deletes the authority (tombstone, never a physical delete). The row
   * and its revision stay visible so cursors bound to the old selection
   * rebuild. A missing row is not created; a repeated revoke is a no-op.
   */
  revoke(input: {
    tenantId: string;
    principalType: SyncPrincipal['type'];
    principalId: string;
    resourceKind: SyncResourceKind;
    updatedBy: string;
    ifRevision?: number;
  }): Promise<{ source: 'default_all'; revision: number | null }>;
}

/** One stored row as the database hands it back (snake_case columns). */
export interface SyncSelectionAuthorityRow {
  readonly revision: number;
  readonly resource_ids: unknown;
  readonly workspace_ids: unknown;
  readonly since: Date | string | null;
  /** BIGINT: node-postgres returns it as a string; 0/negative is not a clock. */
  readonly revoked_at: number | string | null;
}

const epochMillis = (value: unknown, field: string): number | null => {
  if (value === null || value === undefined) return null;
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[0-9]+$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(numeric) || numeric <= 0)
    throw corrupt(`Stored ${field} is not a canonical epoch-ms value`);
  return numeric;
};

const allowList = (value: unknown, field: string): readonly string[] | null => {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw corrupt(`Stored ${field} is not an array`);
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0)
      throw corrupt(`Stored ${field} contains a non-string or empty id`);
    seen.add(entry);
  }
  return Object.freeze([...seen]);
};

const sinceMillis = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed =
    value instanceof Date
      ? value.getTime()
      : typeof value === 'string'
        ? Date.parse(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) throw corrupt('Stored since is not an instant');
  return parsed;
};

/**
 * Decodes one stored row for `resourceKind`.
 *
 * A revoked tombstone reads as default_all but keeps its revision. A live row
 * must decode into a legal explicit selection for THIS kind (the same
 * supported matrix as the write path); anything else — non-array ids, bad
 * instants, a workspace bound on a kind that cannot express it, or an
 * all-null selection (NONE is never stored) — is `sync_selection_corrupt`.
 */
export function authorityStateFromRow(
  resourceKind: SyncResourceKind,
  row: SyncSelectionAuthorityRow
): SyncSelectionAuthorityState {
  const revision = row.revision;
  if (!Number.isSafeInteger(revision) || revision <= 0)
    throw corrupt('Stored selection revision is not a positive integer');
  if (epochMillis(row.revoked_at, 'revoked_at') !== null)
    return { selection: undefined, source: 'default_all', revision };
  if (!isSyncResourceKind(resourceKind))
    throw corrupt(`Stored row names an unknown resource kind: ${String(resourceKind)}`);

  const resourceIds = allowList(row.resource_ids, 'resource_ids');
  const workspaceIds = allowList(row.workspace_ids, 'workspace_ids');
  const since = sinceMillis(row.since);
  let normalized: NormalizedSyncSelection;
  try {
    normalized = normalizeSyncSelection(
      {
        ...(resourceIds === null ? {} : { resourceIds }),
        ...(workspaceIds === null ? {} : { workspaceIds }),
        ...(since === null ? {} : { since: new Date(since).toISOString() })
      },
      SYNC_SELECTION_SUPPORTED[resourceKind]
    );
  } catch (error) {
    if (error instanceof SyncError)
      throw corrupt(`Stored selection cannot be decoded: ${error.message}`);
    throw error;
  }
  if (normalized.generation === null)
    throw corrupt('Stored row holds no selection; NONE is never a stored state');
  return {
    selection: selectionFromNormalized(normalized),
    source: 'explicit',
    revision
  };
}

export { conflict as syncSelectionConflict };
