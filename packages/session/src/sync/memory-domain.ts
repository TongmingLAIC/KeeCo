/**
 * EC-05b Memory domain.
 *
 * The memory engine owns which scopes a principal may read (`global`, `team`,
 * `personal`, `agent`). This adapter never re-derives that authority: the
 * caller injects an adapter-local resolver wired by the composition root from
 * the existing MemoryScopeAuthority, so no second memory authority and no new
 * cross-domain contract is created here. An empty scope list is answered with
 * an empty page — never with a tenant-wide fallback.
 *
 * Soft-deleted rows travel as `delete` changes (S12: index deletion and
 * duplicate extraction must be reconstructable without inventing new facts).
 * `revision` is the memory engine's own monotonic revision; the version string
 * changes even when the body digest repeats.
 *
 * S16: reads stop at `dbNow - maxTransactionDurationMs` and the cursor
 * watermark never passes that bound (`watermark-window.ts`), so a row whose
 * commit is still in flight can never land behind an advanced position.
 *
 * Nothing here rewrites the ongoing Memory business: reads only, no writes.
 */

import { cursorFor, decodeCursor } from './cursor.js';
import {
  appendSelection,
  normalizeSyncSelection,
  withSelectionGeneration,
  type NormalizedSyncSelection,
  type SyncSelection
} from './selection.js';
import { SyncWatermarkWindow, type SyncHorizonOptions } from './watermark-window.js';
import {
  SyncError,
  type SyncChange,
  type SyncDomainPort,
  type SyncIncrementalPage,
  type SyncPageRequest,
  type SyncScope,
  type SyncSnapshotPage,
  type SyncWatermark
} from './types.js';

export type MemoryScopeKind = 'global' | 'team' | 'personal' | 'agent' | 'project';

export interface MemoryScopeRef {
  readonly kind: MemoryScopeKind;
  readonly id: string;
}

export interface MemorySyncItem {
  readonly id: string;
  readonly tenantId: string;
  readonly scopeKind: MemoryScopeKind;
  readonly scopeId: string;
  readonly title: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly deleted: boolean;
  readonly updatedAt: string;
}

export type MemorySyncRow = Record<string, unknown>;
export type MemorySyncQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<MemorySyncRow[]>;

export interface MemorySyncDomainOptions extends SyncHorizonOptions {
  /**
   * Scopes the principal may read, resolved by the memory engine's authority.
   * Wiring point for A01 — deliberately a function type, not a new exported
   * port, until `interfaces.md` freezes it.
   */
  visibleScopes: (scope: SyncScope) => Promise<readonly MemoryScopeRef[]>;
  placeholder?: (index: number) => string;
  projectionGeneration?: string;
  /**
   * Explicit memory record id/time selection. Scope visibility still
   * comes from `visibleScopes`; selection can only narrow it. There is no
   * workspace column here, so `workspaceIds` is refused.
   */
  selection?: SyncSelection;
}

const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value);
const num = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return Number(value ?? 0);
};
const iso = (value: unknown): string => new Date(num(value)).toISOString();
const flag = (value: unknown): boolean =>
  value === true || value === 1 || value === '1' || value === 't' || value === 'true';

const POSITION = /^(\d+)\|(.*)$/;
const parsePosition = (position: string): { time: number; id: string } | null => {
  const match = POSITION.exec(position);
  return match ? { time: Number(match[1]), id: match[2]! } : null;
};
const positionOf = (time: number, id: string): string => `${time}|${id}`;

const COLUMNS = `id, tenant_id, scope_kind, scope_id, title, revision, enabled, deleted,
  updated_at`;

export class MemorySyncDomain implements SyncDomainPort<MemorySyncItem> {
  readonly projectionGeneration: string;
  private readonly at: (index: number) => string;
  private readonly selection: NormalizedSyncSelection;
  private readonly window: SyncWatermarkWindow;

  constructor(
    private readonly query: MemorySyncQueryFn,
    private readonly options: MemorySyncDomainOptions
  ) {
    this.selection = normalizeSyncSelection(options.selection, {
      resourceId: true,
      workspace: false
    });
    this.projectionGeneration = withSelectionGeneration(
      options.projectionGeneration ?? 'memory-v1',
      this.selection
    );
    this.at = options.placeholder ?? ((index) => `$${index}`);
    this.window = new SyncWatermarkWindow(options);
  }

  async snapshot(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncSnapshotPage<MemorySyncItem>> {
    const frozen = request.cursor === null ? null : decodeCursor(request.cursor);
    let watermarkValue: number;
    let position: string;
    let snapshotId: string;
    if (frozen) {
      watermarkValue = Number(frozen.watermark);
      if (!Number.isFinite(watermarkValue))
        throw new SyncError('sync_cursor_invalid', 400, 'Snapshot cursor watermark is invalid');
      position = frozen.position;
      snapshotId = frozen.snapshotId ?? snapshotIdFor(scope, watermarkValue);
    } else {
      // The snapshot cut lags: a row read must be provably committed, so the
      // cut never passes the same horizon the incremental stream uses.
      watermarkValue =
        request.highWater === undefined
          ? Math.min(await this.boundary(scope), await this.window.through())
          : Number(request.highWater.value);
      position = '';
      snapshotId = snapshotIdFor(scope, watermarkValue);
    }
    const watermark: SyncWatermark = {
      value: String(watermarkValue),
      committedAt: iso(watermarkValue),
      ordinal: watermarkValue
    };
    const page = await this.page(scope, {
      through: watermarkValue,
      after: parsePosition(position)
    });
    if (!page) return { snapshotId, items: [], nextCursor: null, position, highWater: watermark };
    const rows = await this.query(page.sql, [...page.params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const nextPosition = last ? positionOf(num(last['updated_at']), text(last['id'])) : position;
    return {
      snapshotId,
      items: rows.map(mapItem),
      nextCursor: more
        ? cursorFor(
            scope,
            request.authorization,
            watermark.value,
            nextPosition,
            snapshotId,
            watermarkValue
          )
        : null,
      position: nextPosition,
      highWater: watermark
    };
  }

  async incremental(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncIncrementalPage<MemorySyncItem>> {
    if (request.cursor === null)
      throw new SyncError('sync_cursor_unknown', 409, 'Incremental sync needs a baseline cursor');
    const cursor = decodeCursor(request.cursor);
    const watermark = Number(cursor.watermark);
    if (!Number.isFinite(watermark))
      throw new SyncError('sync_cursor_invalid', 400, 'Cursor watermark is invalid');
    // S16: never serve a row whose commit could still be in flight. The bound
    // is the database clock minus the enforced transaction horizon, read
    // BEFORE the page query (a conservative earlier instant on both sides).
    const through = await this.window.through();
    const page = await this.page(scope, {
      through,
      after: parsePosition(cursor.position)
    });
    if (!page) {
      // An empty page is exhausted by definition: advancing to the horizon is
      // the same rule the paged path applies, and it keeps every pull moving.
      const nextWatermark = Math.max(watermark, through);
      return {
        changes: [],
        nextCursor: cursorFor(
          scope,
          request.authorization,
          String(nextWatermark),
          cursor.position,
          undefined,
          nextWatermark
        ),
        hasMore: false,
        highWater: {
          value: String(nextWatermark),
          committedAt: iso(nextWatermark),
          ordinal: nextWatermark
        }
      };
    }
    const rows = await this.query(page.sql, [...page.params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const lastTime = last ? num(last['updated_at']) : watermark;
    // Advance the watermark to the horizon only when the page is exhausted:
    // a truncated page must stay strictly behind its last row so the next pull
    // resumes there, not at a bound that would step over unread rows.
    const nextWatermark = Math.max(watermark, more ? lastTime : through);
    const boundary = Math.max(nextWatermark, through);
    return {
      changes: rows.map(mapChange),
      nextCursor: cursorFor(
        scope,
        request.authorization,
        String(nextWatermark),
        last ? positionOf(lastTime, text(last['id'])) : cursor.position,
        undefined,
        nextWatermark
      ),
      hasMore: more,
      highWater: { value: String(boundary), committedAt: iso(boundary), ordinal: boundary }
    };
  }

  async highWater(scope: SyncScope): Promise<SyncWatermark> {
    const value = await this.boundary(scope);
    return { value: String(value), committedAt: iso(value), ordinal: value };
  }

  /**
   * `null` means "no readable scope": an empty page, not a tenant-wide read.
   * Placeholders are bound in SQL text order so a SQLite `?` adapter and a PG
   * `$n` adapter share the same builder.
   */
  private async page(
    scope: SyncScope,
    bounds: { through: number | null; after: { time: number; id: string } | null }
  ): Promise<{ sql: string; params: (string | number)[] } | null> {
    const visible = await this.options.visibleScopes(scope);
    const params: (string | number)[] = [];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    // Bind in SQL text order: SQLite `?` is positional, so the tenant must be
    // bound BEFORE the per-scope predicates it precedes in the statement.
    const tenant = bind(scope.tenantId);
    const parts = visible.map(
      (entry) => `(scope_kind=${bind(entry.kind)} AND scope_id=${bind(entry.id)})`
    );
    if (!parts.length) return null;
    let where = `tenant_id=${tenant} AND (${parts.join(' OR ')})`;
    where += appendSelection(this.selection, bind, {
      id: 'id',
      time: 'updated_at',
      encodeTime: (epochMs) => this.window.bind(epochMs)
    });
    if (bounds.through !== null)
      where += ` AND updated_at<=${bind(this.window.bind(bounds.through))}`;
    if (bounds.after) {
      const afterTime = this.window.bind(bounds.after.time);
      where +=
        ` AND (updated_at>${bind(afterTime)}` +
        ` OR (updated_at=${bind(afterTime)} AND id>${bind(bounds.after.id)}))`;
    }
    return {
      sql: `SELECT ${COLUMNS} FROM memory_records WHERE ${where}
        ORDER BY updated_at, id LIMIT ${this.at(params.length + 1)}`,
      params
    };
  }

  private async boundary(scope: SyncScope): Promise<number> {
    const visible = await this.options.visibleScopes(scope);
    if (!visible.length) return 0;
    const params: (string | number)[] = [];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    const tenant = bind(scope.tenantId);
    const parts = visible.map(
      (entry) => `(scope_kind=${bind(entry.kind)} AND scope_id=${bind(entry.id)})`
    );
    const where =
      `tenant_id=${tenant} AND (${parts.join(' OR ')})` +
      appendSelection(this.selection, bind, {
        id: 'id',
        time: 'updated_at',
        encodeTime: (epochMs) => this.window.bind(epochMs)
      });
    const rows = await this.query(
      `SELECT MAX(updated_at) AS w FROM memory_records WHERE ${where}`,
      params
    );
    const value = rows[0]?.['w'];
    return value === null || value === undefined ? 0 : num(value);
  }
}

const snapshotIdFor = (scope: SyncScope, watermark: number): string =>
  `memory-snapshot:${scope.tenantId}:${scope.principal.type}:${scope.principal.id}:${watermark}`;

const mapItem = (row: MemorySyncRow): MemorySyncItem => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  scopeKind: text(row['scope_kind']) as MemoryScopeKind,
  scopeId: text(row['scope_id']),
  title: text(row['title']),
  revision: num(row['revision']),
  enabled: flag(row['enabled']),
  deleted: flag(row['deleted']),
  updatedAt: iso(row['updated_at'])
});

const mapChange = (row: MemorySyncRow): SyncChange<MemorySyncItem> => {
  const id = text(row['id']);
  const updatedAt = num(row['updated_at']);
  const version = `r${num(row['revision'])}`;
  if (flag(row['deleted']))
    return { kind: 'delete', resourceId: id, version, digest: null, deletedAt: iso(updatedAt) };
  return { kind: 'upsert', resourceId: id, version, digest: null, item: mapItem(row) };
};
