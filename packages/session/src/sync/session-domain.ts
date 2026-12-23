/**
 * EC-05b Session domain.
 *
 * Sessions sync as a principal-scoped collection: a membership row (or direct
 * ownership) is the ONLY way a session enters a principal's stream, so a
 * revoked membership simply leaves the visible set and its removal is handled
 * by the authorization generation, not by leaking a "deleted by someone else"
 * fact. Lifecycle `tombstoned` travels as a delete change — deletion is
 * a fact, not a cache clear.
 *
 * Boundary contract: the cursor's watermark is the maximum `updated_at` over
 * rows this principal can READ and that are committed. Both hosts must stamp
 * `updated_at` with the database clock AT COMMIT (PG: `clock_timestamp()`;
 * SQLite: the single writer serializes). S16 is closed by the lagging window
 * (`watermark-window.ts`): reads stop at `dbNow - maxTransactionDurationMs`
 * and the cursor watermark never passes that bound, so a transaction that
 * commits late can never land behind an already advanced position.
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

export interface SessionSyncItem {
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerType: string;
  readonly ownerId: string;
  readonly lifecycle: string;
  readonly revision: number;
  readonly contentVersion: number;
  readonly title: string;
  readonly updatedAt: string;
}

export type SessionSyncRow = Record<string, unknown>;
export type SessionSyncQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<SessionSyncRow[]>;

export interface SessionSyncDomainOptions extends SyncHorizonOptions {
  /** $1-style for PG, ? for SQLite. */
  placeholder?: (index: number) => string;
  projectionGeneration?: string;
  /**
   * Explicit selection. `workspaceIds` is the project/workspace
   * allow-list; the composition root resolves a project to its workspaces.
   */
  selection?: SyncSelection;
}

/** Sync principal vocabulary → session principal vocabulary. */
const principalTypeOf = (type: SyncScope['principal']['type']): 'human' | 'agent' | 'service' =>
  type === 'user' ? 'human' : type === 'agent' ? 'agent' : 'service';

const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value);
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

const SELECT_COLUMNS = `s.id, s.tenant_id, s.workspace_id, s.owner_type, s.owner_id,
  s.lifecycle, s.revision, s.title, s.updated_at, s.next_event_seq`;

export class SessionSyncDomain implements SyncDomainPort<SessionSyncItem> {
  readonly projectionGeneration: string;
  private readonly at: (index: number) => string;
  private readonly selection: NormalizedSyncSelection;
  private readonly window: SyncWatermarkWindow;

  constructor(
    private readonly query: SessionSyncQueryFn,
    options: SessionSyncDomainOptions = {}
  ) {
    this.selection = normalizeSyncSelection(options.selection, {
      resourceId: true,
      workspace: true
    });
    this.projectionGeneration = withSelectionGeneration(
      options.projectionGeneration ?? 'session-v3',
      this.selection
    );
    this.at = options.placeholder ?? ((index) => `$${index}`);
    // `sessions.updated_at` is a timestamp on every host.
    this.window = new SyncWatermarkWindow({
      ...options,
      timeParam: (epochMs) => new Date(epochMs).toISOString()
    });
  }

  async snapshot(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncSnapshotPage<SessionSyncItem>> {
    const frozen = request.cursor === null ? null : decodeCursor(request.cursor);
    let watermarkValue: number;
    let position: string;
    let snapshotId: string;
    if (frozen) {
      watermarkValue = Number(frozen.watermark);
      position = frozen.position;
      snapshotId = frozen.snapshotId ?? snapshotIdFor(scope, watermarkValue);
      if (!Number.isFinite(watermarkValue))
        throw new SyncError('sync_cursor_invalid', 400, 'Snapshot cursor watermark is invalid');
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

    const after = parsePosition(position);
    const { sql, params } = this.pageSql(scope, {
      through: watermarkValue,
      after
    });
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
  ): Promise<SyncIncrementalPage<SessionSyncItem>> {
    if (request.cursor === null)
      throw new SyncError('sync_cursor_unknown', 409, 'Incremental sync needs a baseline cursor');
    const cursor = decodeCursor(request.cursor);
    const watermark = Number(cursor.watermark);
    if (!Number.isFinite(watermark))
      throw new SyncError('sync_cursor_invalid', 400, 'Cursor watermark is invalid');
    const after = parsePosition(cursor.position);
    // S16: never serve a row whose commit could still be in flight. The bound
    // is the database clock minus the enforced transaction horizon, read
    // BEFORE the page query (a conservative earlier instant on both sides).
    const through = await this.window.through();
    const { sql, params } = this.pageSql(scope, { through, after });
    const rows = await this.query(sql, [...params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const lastTime = last ? num(last['updated_at']) : watermark;
    const nextPosition = last ? positionOf(lastTime, text(last['id'])) : cursor.position;
    // Advance the watermark to the horizon only when the page is exhausted:
    // a truncated page must stay strictly behind its last row so the next pull
    // resumes there, not at a bound that would step over unread rows.
    const nextWatermark = Math.max(watermark, more ? lastTime : through);
    const boundary = Math.max(nextWatermark, through);
    return {
      changes: rows.map(mapChange),
      // Always mint a cursor: applying an empty page still advances nothing,
      // but a fetched page must be committable so a crash cannot loop on it.
      nextCursor: cursorFor(
        scope,
        request.authorization,
        String(nextWatermark),
        nextPosition,
        undefined,
        nextWatermark
      ),
      hasMore: more,
      highWater: {
        value: String(boundary),
        committedAt: iso(boundary),
        ordinal: boundary
      }
    };
  }

  async highWater(scope: SyncScope): Promise<SyncWatermark> {
    const value = await this.boundary(scope);
    return { value: String(value), committedAt: iso(value), ordinal: value };
  }

  // ---- SQL ---------------------------------------------------------------------

  private visibility(scope: SyncScope): {
    join: string;
    where: string;
    params: (string | number)[];
  } {
    const principal = principalTypeOf(scope.principal.type);
    return {
      join: `LEFT JOIN session_memberships m
        ON m.session_id=s.id AND m.tenant_id=s.tenant_id
        AND m.principal_type=${this.at(1)} AND m.principal_id=${this.at(2)} AND m.status='active'`,
      where: `s.tenant_id=${this.at(3)}
        AND (m.id IS NOT NULL OR (s.owner_type=${this.at(4)} AND s.owner_id=${this.at(5)}))`,
      params: [principal, scope.principal.id, scope.tenantId, principal, scope.principal.id]
    };
  }

  private pageSql(
    scope: SyncScope,
    bounds: { through: number | null; after: { time: number; id: string } | null }
  ): { sql: string; params: (string | number)[] } {
    const visibility = this.visibility(scope);
    const params = [...visibility.params];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    let where = visibility.where;
    where += appendSelection(this.selection, bind, {
      id: 's.id',
      time: 's.updated_at',
      workspace: 's.workspace_id',
      encodeTime: (epochMs) => this.window.bind(epochMs)
    });
    if (bounds.through !== null) {
      params.push(this.window.bind(bounds.through));
      where += ` AND s.updated_at<=${this.at(params.length)}`;
    }
    if (bounds.after) {
      const afterTime = this.window.bind(bounds.after.time);
      where +=
        ` AND (s.updated_at>${bind(afterTime)}` +
        ` OR (s.updated_at=${bind(afterTime)} AND s.id>${bind(bounds.after.id)}))`;
    }
    return {
      sql: `SELECT ${SELECT_COLUMNS} FROM sessions s ${visibility.join}
        WHERE ${where}
        ORDER BY s.updated_at, s.id
        LIMIT ${this.at(params.length + 1)}`,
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
        id: 's.id',
        time: 's.updated_at',
        workspace: 's.workspace_id',
        encodeTime: (epochMs) => this.window.bind(epochMs)
      });
    const rows = await this.query(
      `SELECT MAX(s.updated_at) AS w FROM sessions s ${visibility.join}
       WHERE ${where}`,
      params
    );
    const value = rows[0]?.['w'];
    return value === null || value === undefined ? 0 : num(value);
  }
}

const snapshotIdFor = (scope: SyncScope, watermark: number): string =>
  `session-snapshot:${scope.tenantId}:${scope.principal.type}:${scope.principal.id}:${watermark}`;

const mapItem = (row: SessionSyncRow): SessionSyncItem => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  workspaceId: text(row['workspace_id']),
  ownerType: text(row['owner_type']),
  ownerId: text(row['owner_id']),
  lifecycle: text(row['lifecycle']),
  revision: num(row['revision']),
  contentVersion: Math.max(1, num(row['next_event_seq'])),
  title: text(row['title']),
  updatedAt: iso(row['updated_at'])
});

const mapChange = (row: SessionSyncRow): SyncChange<SessionSyncItem> => {
  const id = text(row['id']);
  const version = `r${num(row['revision'])}:e${num(row['next_event_seq'])}`;
  if (text(row['lifecycle']) === 'tombstoned')
    return {
      kind: 'delete',
      resourceId: id,
      version,
      digest: null,
      deletedAt: iso(row['updated_at'])
    };
  return { kind: 'upsert', resourceId: id, version, digest: null, item: mapItem(row) };
};
