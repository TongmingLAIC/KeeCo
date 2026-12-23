/**
 * EC-05b artifact domain.
 *
 * Only metadata flows here — bytes have their own authority and their own
 * EC-05a material transfer. Rows are visible to their creator inside a tenant
 * (service principals see the whole tenant). A soft-deleted row travels as a
 * delete change; the cached copy is NEVER wiped on a sync stop or a channel
 * switch, only on an explicit delete fact or tombstone expiry.
 *
 * S16: reads stop at `dbNow - maxTransactionDurationMs` and the cursor
 * watermark never passes that bound (`watermark-window.ts`), so a row whose
 * commit is still in flight can never land behind an advanced position.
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

export interface ArtifactSyncItem {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly digest: string | null;
  readonly status: string;
  readonly createdBy: string;
  readonly updatedAt: string;
}

export type ArtifactSyncRow = Record<string, unknown>;
export type ArtifactSyncQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<ArtifactSyncRow[]>;

export interface ArtifactSyncDomainOptions extends SyncHorizonOptions {
  placeholder?: (index: number) => string;
  projectionGeneration?: string;
  /** Explicit id/time selection; artifacts have no workspace column. */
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

const COLUMNS = `id, tenant_id, name, media_type, size_bytes, digest, status,
  created_by, updated_at`;

export class ArtifactSyncDomain implements SyncDomainPort<ArtifactSyncItem> {
  readonly projectionGeneration: string;
  private readonly at: (index: number) => string;
  private readonly selection: NormalizedSyncSelection;
  private readonly window: SyncWatermarkWindow;

  constructor(
    private readonly query: ArtifactSyncQueryFn,
    options: ArtifactSyncDomainOptions = {}
  ) {
    this.selection = normalizeSyncSelection(options.selection, {
      resourceId: true,
      workspace: false
    });
    this.projectionGeneration = withSelectionGeneration(
      options.projectionGeneration ?? 'artifact-v1',
      this.selection
    );
    this.at = options.placeholder ?? ((index) => `$${index}`);
    // `artifacts.updated_at` is a timestamp on every host.
    this.window = new SyncWatermarkWindow({
      ...options,
      timeParam: (epochMs) => new Date(epochMs).toISOString()
    });
  }

  async snapshot(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncSnapshotPage<ArtifactSyncItem>> {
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
    const { sql, params } = this.pageSql(scope, {
      through: watermarkValue,
      after: parsePosition(position)
    });
    const limit = Math.max(1, request.limit);
    const candidates = await this.query(sql, [...params, limit + 1]);
    const more = candidates.length > limit;
    const rows = candidates.slice(0, limit);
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
  ): Promise<SyncIncrementalPage<ArtifactSyncItem>> {
    if (request.cursor === null)
      throw new SyncError('sync_cursor_unknown', 409, 'Incremental sync needs a baseline cursor');
    const cursor = decodeCursor(request.cursor);
    const watermark = Number(cursor.watermark);
    if (!Number.isFinite(watermark))
      throw new SyncError('sync_cursor_invalid', 400, 'Cursor watermark is invalid');
    const after = parsePosition(cursor.position);
    const through = await this.window.through();
    const { sql, params } = this.pageSql(scope, { through, after });
    const limit = Math.max(1, request.limit);
    const candidates = await this.query(sql, [...params, limit + 1]);
    const more = candidates.length > limit;
    const rows = candidates.slice(0, limit);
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
    // Creator-scoped for every principal type; a service-wide projection would
    // be a different, explicitly authorized scope, not a silent widening.
    return {
      where: `tenant_id=${this.at(1)} AND created_by=${this.at(2)}`,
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
      sql: `SELECT ${COLUMNS} FROM artifacts WHERE ${where}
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
      `SELECT MAX(updated_at) AS w FROM artifacts WHERE ${where}`,
      params
    );
    const value = rows[0]?.['w'];
    return value === null || value === undefined ? 0 : num(value);
  }
}

const snapshotIdFor = (scope: SyncScope, watermark: number): string =>
  `artifact-snapshot:${scope.tenantId}:${scope.principal.type}:${scope.principal.id}:${watermark}`;

const mapItem = (row: ArtifactSyncRow): ArtifactSyncItem => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  name: text(row['name']),
  mediaType: text(row['media_type']),
  sizeBytes: num(row['size_bytes']),
  digest: nullable(row['digest']),
  status: text(row['status']),
  createdBy: text(row['created_by']),
  updatedAt: iso(row['updated_at'])
});

const mapChange = (row: ArtifactSyncRow): SyncChange<ArtifactSyncItem> => {
  const id = text(row['id']);
  const updatedAt = num(row['updated_at']);
  // Every committed write bumps updated_at, so the version changes even when
  // the digest repeats (delete → re-upload the same bytes is a new fact).
  const version = `${text(row['status'])}:${updatedAt}`;
  if (text(row['status']) === 'deleted')
    return { kind: 'delete', resourceId: id, version, digest: null, deletedAt: iso(updatedAt) };
  return {
    kind: 'upsert',
    resourceId: id,
    version,
    digest: nullable(row['digest']),
    item: mapItem(row)
  };
};
