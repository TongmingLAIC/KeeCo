/**
 * EC-05b Document domain.
 *
 * A Document is a versioned byte resource owned by exactly one user inside a
 * tenant (`document_revisions`); bytes never travel through this port — only
 * the revision metadata does, and the content digest is the reference the
 * bytes authority uses. The projection is "latest revision per document",
 * ordered by that revision's `created_at`, so a new version of an existing
 * document is one upsert and the keyset stays monotonic.
 *
 * Deletion: the Document store has no delete path (revisions are immutable and
 * reference-restricted), so this adapter never invents a delete fact. A
 * tombstone must come from the authority that actually deleted the document.
 *
 * Boundary contract identical to the Session domain: the watermark is the
 * maximum `created_at` over rows this principal can READ and that are
 * committed. `document_revisions.created_at` defaults to `now()` (transaction
 * start), so S16's commit-order requirement still applies to this table: reads
 * stop at `dbNow - maxTransactionDurationMs` and the cursor watermark never
 * passes that bound (`watermark-window.ts`).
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

export interface DocumentSyncItem {
  readonly id: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly version: number;
  readonly digest: string;
  readonly format: string;
  readonly sourceName: string;
  readonly updatedAt: string;
}

export type DocumentSyncRow = Record<string, unknown>;
export type DocumentSyncQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<DocumentSyncRow[]>;

export interface DocumentSyncDomainOptions extends SyncHorizonOptions {
  placeholder?: (index: number) => string;
  sourceTable?: 'document_revisions' | 'document_sync_heads';
  projectionGeneration?: string;
  /**
   * Explicit document id/time selection. Documents have no directory
   * or workspace column, so a workspace/project bound is refused at
   * construction instead of being ignored.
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

const POSITION = /^(\d+)\|(.*)\|(\d+)$/;
const parsePosition = (position: string): { time: number; id: string; version: number } | null => {
  const match = POSITION.exec(position);
  return match ? { time: Number(match[1]), id: match[2]!, version: Number(match[3]) } : null;
};
const positionOf = (time: number, id: string, version: number): string =>
  `${time}|${id}|${version}`;

const COLUMNS = `r.document_id AS id, r.tenant_id, r.owner_user_id, r.version,
  r.content_digest, r.format, r.source_name, r.created_at AS updated_at`;

export class DocumentSyncDomain implements SyncDomainPort<DocumentSyncItem> {
  readonly projectionGeneration: string;
  private readonly sourceTable: 'document_revisions' | 'document_sync_heads';
  private readonly at: (index: number) => string;
  private readonly selection: NormalizedSyncSelection;
  private readonly window: SyncWatermarkWindow;

  constructor(
    private readonly query: DocumentSyncQueryFn,
    options: DocumentSyncDomainOptions = {}
  ) {
    this.sourceTable = options.sourceTable ?? 'document_revisions';
    if (!['document_revisions', 'document_sync_heads'].includes(this.sourceTable))
      throw new Error('invalid_document_sync_projection');
    this.selection = normalizeSyncSelection(options.selection, {
      resourceId: true,
      workspace: false
    });
    this.projectionGeneration = withSelectionGeneration(
      options.projectionGeneration ?? 'document-v1',
      this.selection
    );
    this.at = options.placeholder ?? ((index) => `$${index}`);
    this.window = new SyncWatermarkWindow(options);
  }

  async snapshot(
    scope: SyncScope,
    request: SyncPageRequest
  ): Promise<SyncSnapshotPage<DocumentSyncItem>> {
    this.assertPrincipal(scope);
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
    const { sql, params } = this.pageSql(scope, {
      through: watermarkValue,
      after: parsePosition(position)
    });
    const rows = await this.query(sql, [...params, Math.max(1, request.limit)]);
    const more = rows.length >= request.limit;
    const last = rows[rows.length - 1];
    const nextPosition = last
      ? positionOf(num(last['updated_at']), text(last['id']), num(last['version']))
      : position;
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
  ): Promise<SyncIncrementalPage<DocumentSyncItem>> {
    this.assertPrincipal(scope);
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
    const { sql, params } = this.pageSql(scope, {
      through,
      after: parsePosition(cursor.position)
    });
    const rows = await this.query(sql, [...params, Math.max(1, request.limit)]);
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
        last ? positionOf(lastTime, text(last['id']), num(last['version'])) : cursor.position,
        undefined,
        nextWatermark
      ),
      hasMore: more,
      highWater: { value: String(boundary), committedAt: iso(boundary), ordinal: boundary }
    };
  }

  async highWater(scope: SyncScope): Promise<SyncWatermark> {
    this.assertPrincipal(scope);
    const value = await this.boundary(scope);
    return { value: String(value), committedAt: iso(value), ordinal: value };
  }

  /** Documents are owner-scoped user data; a device/agent needs a user scope. */
  private assertPrincipal(scope: SyncScope): void {
    if (scope.principal.type !== 'user')
      throw new SyncError(
        'sync_scope_mismatch',
        403,
        'Document sync requires a resolved user principal'
      );
  }

  private pageSql(
    scope: SyncScope,
    bounds: {
      through: number | null;
      after: { time: number; id: string; version: number } | null;
    }
  ): { sql: string; params: (string | number)[] } {
    // Bind in the order placeholders appear in the SQL text. PG accepts
    // repeated values as distinct $n; SQLite `?` requires one array entry per
    // occurrence, so a shared [tenant, principal] prefix would misbind once
    // the JOIN subquery also consumes placeholders.
    const params: (string | number)[] = [];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    // The latest version is resolved AS OF the frozen watermark. Using the
    // current MAX(version) would drop a document whose new revision landed
    // after the watermark, so a frozen snapshot could silently omit it.
    let latestWhere = `tenant_id=${bind(scope.tenantId)} AND owner_user_id=${bind(scope.principal.id)}`;
    if (bounds.through !== null)
      latestWhere += ` AND created_at<=${bind(this.window.bind(bounds.through))}`;
    const latest = `JOIN (
    SELECT document_id, MAX(version) AS version
      FROM ${this.sourceTable}
     WHERE ${latestWhere}
     GROUP BY document_id
  ) latest ON latest.document_id = r.document_id AND latest.version = r.version`;
    let where = `r.tenant_id=${bind(scope.tenantId)} AND r.owner_user_id=${bind(scope.principal.id)}`;
    if (bounds.through !== null)
      where += ` AND r.created_at<=${bind(this.window.bind(bounds.through))}`;
    where += appendSelection(this.selection, bind, {
      id: 'r.document_id',
      time: 'r.created_at',
      encodeTime: (epochMs) => this.window.bind(epochMs)
    });
    if (bounds.after) {
      const afterTime = this.window.bind(bounds.after.time);
      where +=
        ` AND (r.created_at>${bind(afterTime)}` +
        ` OR (r.created_at=${bind(afterTime)}` +
        ` AND (r.document_id>${bind(bounds.after.id)}` +
        ` OR (r.document_id=${bind(bounds.after.id)} AND r.version>${bind(bounds.after.version)}))))`;
    }
    return {
      sql: `SELECT ${COLUMNS} FROM ${this.sourceTable} r ${latest}
        WHERE ${where}
        ORDER BY r.created_at, r.document_id, r.version
        LIMIT ${this.at(params.length + 1)}`,
      params
    };
  }

  private async boundary(scope: SyncScope): Promise<number> {
    const params: (string | number)[] = [scope.tenantId, scope.principal.id];
    const bind = (value: string | number): string => {
      params.push(value);
      return this.at(params.length);
    };
    const where =
      `tenant_id=${this.at(1)} AND owner_user_id=${this.at(2)}` +
      appendSelection(this.selection, bind, {
        id: 'document_id',
        time: 'created_at',
        encodeTime: (epochMs) => this.window.bind(epochMs)
      });
    const rows = await this.query(
      `SELECT MAX(created_at) AS w FROM ${this.sourceTable} WHERE ${where}`,
      params
    );
    const value = rows[0]?.['w'];
    return value === null || value === undefined ? 0 : num(value);
  }
}

const snapshotIdFor = (scope: SyncScope, watermark: number): string =>
  `document-snapshot:${scope.tenantId}:${scope.principal.id}:${watermark}`;

const mapItem = (row: DocumentSyncRow): DocumentSyncItem => ({
  id: text(row['id']),
  tenantId: text(row['tenant_id']),
  ownerUserId: text(row['owner_user_id']),
  version: num(row['version']),
  digest: text(row['content_digest']),
  format: text(row['format']),
  sourceName: text(row['source_name']),
  updatedAt: iso(row['updated_at'])
});

const mapChange = (row: DocumentSyncRow): SyncChange<DocumentSyncItem> => ({
  kind: 'upsert',
  resourceId: text(row['id']),
  version: `r${num(row['version'])}`,
  digest: text(row['content_digest']),
  item: mapItem(row)
});
