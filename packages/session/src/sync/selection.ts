/**
 * EC-05b explicit selection bounds.
 *
 * "Sync everything the principal can read" is never the default a user chose.
 * A subscription names the exact resources (and, for sessions, the exact
 * workspaces/projects) it may project, plus an optional lower time bound. The
 * domain adapters apply those bounds to BOTH the page query and the boundary
 * query, so a newly created sibling (a sensitive file in an already-referenced
 * directory, a new session in another project) can never enter a stream that
 * was not selected.
 *
 * An explicitly empty allow-list means "nothing", not "no filter". A missing
 * dimension means the dimension is unconstrained, which is why a dimension an
 * adapter cannot express must be refused at construction rather than ignored.
 *
 * The normalized selection also becomes part of the domain's projection
 * generation. Cursors are bound to the projection generation
 * (`cursor.ts:assertCursorBound`), so changing the selection invalidates old
 * cursors and forces a fresh snapshot instead of silently reusing a cursor
 * minted for a different selection.
 */

import { createHash } from 'node:crypto';
import { SyncError } from './types.js';

export interface SyncSelection {
  /**
   * Explicit resource allow-list. Omitted = the whole authorized collection;
   * `[]` = nothing selected.
   */
  readonly resourceIds?: readonly string[];
  /**
   * Session workspace/project allow-list. Omitted = every visible workspace;
   * `[]` = nothing selected. Only adapters with a workspace column accept it.
   */
  readonly workspaceIds?: readonly string[];
  /** Inclusive lower bound on the row's update time (ISO-8601 instant). */
  readonly since?: string;
}

export interface NormalizedSyncSelection {
  readonly resourceIds: readonly string[] | null;
  readonly workspaceIds: readonly string[] | null;
  readonly sinceMs: number | null;
  /** Stable digest of the selection; null when the selection is empty. */
  readonly generation: string | null;
}

const NONE: NormalizedSyncSelection = Object.freeze({
  resourceIds: null,
  workspaceIds: null,
  sinceMs: null,
  generation: null
});

const sortedUnique = (values: readonly string[]): readonly string[] => {
  const unique = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0)
      throw new SyncError('sync_scope_mismatch', 400, 'Selection ids must be non-empty strings');
    unique.add(value);
  }
  return Object.freeze([...unique].sort());
};

/**
 * `supported` names the dimensions this adapter can express in SQL. Passing an
 * unsupported dimension is a wiring error: silently dropping it would widen
 * the projection beyond what the user selected.
 */
export function normalizeSyncSelection(
  selection: SyncSelection | undefined,
  supported: { readonly resourceId: boolean; readonly workspace: boolean }
): NormalizedSyncSelection {
  if (selection === undefined) return NONE;

  if (selection.resourceIds !== undefined && !supported.resourceId)
    throw new SyncError(
      'sync_scope_mismatch',
      400,
      'This resource kind does not support an id allow-list'
    );
  if (selection.workspaceIds !== undefined && !supported.workspace)
    throw new SyncError(
      'sync_scope_mismatch',
      400,
      'This resource kind does not support a workspace/project allow-list'
    );

  const resourceIds =
    selection.resourceIds === undefined ? null : sortedUnique(selection.resourceIds);
  const workspaceIds =
    selection.workspaceIds === undefined ? null : sortedUnique(selection.workspaceIds);

  let sinceMs: number | null = null;
  if (selection.since !== undefined) {
    const parsed = Date.parse(selection.since);
    if (!Number.isFinite(parsed))
      throw new SyncError(
        'sync_scope_mismatch',
        400,
        'Selection since must be an ISO-8601 instant'
      );
    sinceMs = parsed;
  }

  if (resourceIds === null && workspaceIds === null && sinceMs === null) return NONE;

  const generation = createHash('sha256')
    .update(
      JSON.stringify({
        resourceIds,
        workspaceIds,
        sinceMs
      })
    )
    .digest('base64url')
    .slice(0, 16);

  return Object.freeze({ resourceIds, workspaceIds, sinceMs, generation });
}

/** Projection generation including the selection; unchanged when unselected. */
export function withSelectionGeneration(base: string, selection: NormalizedSyncSelection): string {
  return selection.generation === null ? base : `${base}#sel=${selection.generation}`;
}

export interface SyncSelectionColumns {
  readonly id: string;
  readonly time: string;
  /** Present only for adapters that support a workspace/project bound. */
  readonly workspace?: string;
  /**
   * Dialect encoding for the `since` instant (PG binds ISO-8601 text for
   * `timestamptz`, SQLite binds the stored integer). Defaults to epoch ms.
   */
  readonly encodeTime?: (epochMs: number) => string | number;
}

/**
 * Append the selection to an existing WHERE clause. `bind` pushes a value and
 * returns its placeholder, so SQLite `?` and PG `$n` share this builder.
 * An empty allow-list renders `AND 1=0`, never an unconstrained query.
 */
export function appendSelection(
  selection: NormalizedSyncSelection,
  bind: (value: string | number) => string,
  columns: SyncSelectionColumns
): string {
  let clause = '';
  const allowList = (column: string, values: readonly string[]): void => {
    if (values.length === 0) {
      clause += ' AND 1=0';
      return;
    }
    clause += ` AND ${column} IN (${values.map(bind).join(', ')})`;
  };

  if (selection.resourceIds !== null) allowList(columns.id, selection.resourceIds);
  if (selection.workspaceIds !== null) {
    if (columns.workspace === undefined)
      throw new SyncError(
        'sync_scope_mismatch',
        400,
        'This resource kind does not support a workspace/project allow-list'
      );
    allowList(columns.workspace, selection.workspaceIds);
  }
  if (selection.sinceMs !== null)
    clause += ` AND ${columns.time}>=${bind(
      columns.encodeTime === undefined ? selection.sinceMs : columns.encodeTime(selection.sinceMs)
    )}`;
  return clause;
}
