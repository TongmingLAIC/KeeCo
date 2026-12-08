/**
 * EC-05b model-config domain (desktop catalog).
 *
 * The catalog is tenant-scoped, but grants are personal: a row with an owner
 * is visible only to that owner, while platform rows (owner NULL) are visible
 * to everyone in the tenant. Soft-deleted rows travel as delete changes so a
 * client never keeps a grant the authority revoked.
 *
 * Same boundary contract as the Session domain: `updated_at` is stamped at
 * commit by the single writer (SQLite) / `clock_timestamp()` (PG). S16 uses
 * the lagging window (`watermark-window.ts`): reads stop at
 * `dbNow - maxTransactionDurationMs` and the cursor never passes that bound.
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

export interface ModelConfigSyncItem {
  readonly id: string;
  readonly tenantId: string;
  readonly entity: string;
  readonly ownerUserId: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly modelCatalogId: string | null;
  readonly status: string;
  readonly deleted: boolean;
  readonly updatedAt: string;
}

export type ModelConfigRow = Record<string, unknown>;
export type ModelConfigQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<ModelConfigRow[]>;

export interface ModelConfigSyncDomainOptions extends SyncHorizonOptions {
  placeholder?: (index: number) => string;
  projectionGeneration?: string;
  /** Explicit model-catalog id/time selection. */
  selection?: SyncSelection;
}

const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value);
const nullable = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const num = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && !/^\d+$/.test(value)) return Date.parse(value);
  return Number(value ?? 0);
};
const iso = (value: unknown): string => new Date(num(value)).toISOString();

const POSITION = /^(\d+)\|(.*)$/;
const parsePosition = (position: string): { time: number; id: string } | null => {
  const match = POSITION.exec(position);
  return match ? { time: Number(match[1]), id: match[2]! } : null;
};
const positionOf = (time: number, id: string): string => `${time}|${id}`;

/** Every catalog row with the time it last changed; a protocol check never changes. */
const CATALOG = `(
  SELECT id, tenant_id, 'provider' AS entity, owner_user_id, NULL AS provider_id, NULL AS model_id,
    NULL AS model_catalog_id, status, CASE WHEN deleted THEN 1 ELSE 0 END AS deleted, updated_at
    FROM model_providers
  UNION ALL
  SELECT id, tenant_id, 'model', owner_user_id, provider_id, model_id, NULL, status,
    CASE WHEN deleted THEN 1 ELSE 0 END, updated_at
    FROM models
  UNION ALL
  SELECT id, tenant_id, 'route', NULL, provider_id, NULL, model_catalog_id, status,
    CASE WHEN deleted THEN 1 ELSE 0 END, updated_at
    FROM model_routes
  UNION ALL
  SELECT id, tenant_id, 'grant', NULL, NULL, NULL, model_catalog_id, status,
    CASE WHEN deleted THEN 1 ELSE 0 END, updated_at
    FROM model_grants
  UNION ALL
  SELECT id, tenant_id, 'protocol_check', NULL, provider_id, NULL, NULL, status, 0, created_at
    FROM provider_protocol_checks
) model_config`;

export class ModelConfigSyncDomain implements SyncDomainPort<ModelConfigSyncItem> {
  readonly projectionGeneration: string;
  private readonly at: (index: number) => string;
  private readonly selection: NormalizedSyncSelection;
  private readonly window: SyncWatermarkWindow;

  constructor(
    private readonly query: ModelConfigQueryFn,
    options: ModelConfigSyncDomainOptions = {}
  ) {
    this.selection = normalizeSyncSelection(options.selection, {
      resourceId: true,
      workspace: false
    });
    this.projectionGeneration = withSelectionGeneration(
      options.projectionGeneration ?? 'model-config-v1',
      this.selection
    );
    this.at = options.placeholder ?? ((index) => `$${index}`);
    // Catalog rows carry timestamps on every host.
    this.window = new SyncWatermarkWindow({
      ...options,
      timeParam: (epochMs) => new Date(epochMs).toISOString()
    });
  }

  async snapshot(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncSnapshotPage<ModelConfigSyncItem>> {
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
      watermarkValue =
        request.highWater === undefined
          ? Math.min(await this.boundary(scope), await this.window.through())
          : Number(request.highWater.value);
      position = '';
      snapshotId = snapshotIdFor(scope, watermarkValue);
    }
    const after = parsePosition(position);
    const { sql, params } = this.pageSql(scope, { through: watermarkValue, after });
    const rows = await this.query(sql, [...params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const nextPosition = last ? positionOf(num(last['updated_at']), text(last['id'])) : position;
    const watermark: SyncWatermark = {
      value: String(watermarkValue),
      committedAt: iso(watermarkValue),
      ordinal: watermarkValue
    };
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
  ): Promise<SyncIncrementalPage<ModelConfigSyncItem>> {
    if (request.cursor === null)
      throw new SyncError('sync_cursor_unknown', 409, 'Incremental sync needs a baseline cursor');
    const cursor = decodeCursor(request.cursor);
    const watermark = Number(cursor.watermark);
    if (!Number.isFinite(watermark))
      throw new SyncError('sync_cursor_invalid', 400, 'Cursor watermark is invalid');
    const through = await this.window.through();
    const { sql, params } = this.pageSql(scope, { through, after: parsePosition(cursor.position) });
    const rows = await this.query(sql, [...params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const lastTime = last ? num(last['updated_at']) : watermark;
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

  private visibility(scope: SyncScope): { where: string; params: (string | number | null)[] } {
    if (scope.principal.type === 'device' || scope.principal.type === 'agent')
      return { where: `tenant_id=${this.at(1)}`, params: [scope.tenantId] };
    return {
      where: `tenant_id=${this.at(1)} AND (owner_user_id IS NULL OR owner_user_id=${this.at(2)})`,
      params: [scope.tenantId, scope.principal.id]
    };
  }

  private pageSql(
    scope: SyncScope,
    bounds: { through: number | null; after: { time: number; id: string } | null }
  ): { sql: string; params: (string | number | null)[] } {
    const visibility = this.visibility(scope);
    const params = [...visibility.params];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    let where = visibility.where;
    where += appendSelection(this.selection, bind, {
      id: 'id',
      time: 'updated_at',
      encodeTime: (epochMs) => this.window.bind(epochMs)
    });
    if (bounds.through !== null) {
      params.push(this.window.bind(bounds.through));
      where += ` AND updated_at<=${this.at(params.length)}`;
    }
    if (bounds.after) {
      const afterTime = this.window.bind(bounds.after.time);
      where +=
        ` AND (updated_at>${bind(afterTime)}` +
        ` OR (updated_at=${bind(afterTime)} AND id>${bind(bounds.after.id)}))`;
    }
    return {
      sql: `SELECT * FROM ${CATALOG} WHERE ${where}
        ORDER BY updated_at, id LIMIT ${this.at(params.length + 1)}`,
      params
    };
  }

  private async boundary(scope: SyncScope): Promise<number> {
    const visibility = this.visibility(scope);
    const params = [...visibility.params];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    const where =
      visibility.where +
      appendSelection(this.selection, bind, {
        id: 'id',
        time: 'updated_at',
        encodeTime: (epochMs) => this.window.bind(epochMs)
      });
    const rows = await this.query(
      `SELECT MAX(updated_at) AS w FROM ${CATALOG} WHERE ${where}`,
      params
    );
    const value = rows[0]?.['w'];
    return value === null || value === undefined ? 0 : num(value);
  }
}

const snapshotIdFor = (scope: SyncScope, watermark: number): string =>
  `model-snapshot:${scope.tenantId}:${scope.principal.type}:${scope.principal.id}:${watermark}`;

const mapItem = (row: ModelConfigRow): ModelConfigSyncItem => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  entity: text(row['entity']),
  ownerUserId: nullable(row['owner_user_id']),
  providerId: nullable(row['provider_id']),
  modelId: nullable(row['model_id']),
  modelCatalogId: nullable(row['model_catalog_id']),
  status: text(row['status']),
  deleted: num(row['deleted']) === 1,
  updatedAt: iso(row['updated_at'])
});

const mapChange = (row: ModelConfigRow): SyncChange<ModelConfigSyncItem> => {
  const id = text(row['id']);
  const version = `u${num(row['updated_at'])}`;
  if (num(row['deleted']) === 1)
    return {
      kind: 'delete',
      resourceId: id,
      version,
      digest: null,
      deletedAt: iso(row['updated_at'])
    };
  return { kind: 'upsert', resourceId: id, version, digest: null, item: mapItem(row) };
};
