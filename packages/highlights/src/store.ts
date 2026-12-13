/**
 * Highlights (重点): one Highlight entity per marked fact. The server is the only writer of
 * actor identity: humans arrive as authenticated principals through the API,
 * system rows are minted by the internal discovery streams only. Dismiss and
 * restore are human actions by construction — no code path lets a system
 * actor cancel or overwrite a human marking, and a human dismissal is
 * recorded as a suppression the system can never re-create past.
 */

import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { itemInRecovery, type ConversationRecovery } from '@keeco/session';
import {
  StorageEngineError,
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import {
  type CreateHighlight,
  type EditHighlight,
  type HighlightListQuery,
  type HighlightScope,
  type HighlightSourceKind,
  type HighlightType,
  type HighlightView,
  createHighlightSchema,
  editHighlightSchema,
  highlightListQuerySchema
} from '@keeco/contracts';
import { withdrawHighlightView, withdrawnHighlightText } from './retention.js';

export class HighlightsError extends Error {
  constructor(
    readonly code:
      'highlight_denied' | 'highlight_not_found' | 'highlight_invalid' | 'highlight_conflict'
  ) {
    super(code);
    this.name = 'HighlightsError';
  }
}

/** Authenticated human principal; assigned by the API layer, never by a body. */
export interface HighlightActor {
  tenantId: string;
  userId: string;
  readableMemoryScopes?: { kind: string; id: string }[];
}

export interface SystemHighlightCandidate {
  tenantId: string;
  scope: { kind: HighlightScope; id: string };
  task: 'memory-events' | 'approval-events' | 'semantic-analysis';
  type: HighlightType;
  title: string;
  note?: string | null;
  reason?: string | null;
  excerpt?: string | null;
  source: {
    kind: HighlightSourceKind;
    id: string;
    locator?: Record<string, unknown> | null;
    eventKey: string;
  };
  /** One system highlight per key — routine repeats collapse instead of piling up. */
  systemKey: string;
  occurrence?: Record<string, unknown>;
  /** Consecutive system marks sharing this prefix within a day update one row. */
  collapsePrefix?: string;
  sessionId?: string | null;
  evidenceItemIds?: string[];
  evidenceTexts?: Record<string, string>;
  redacted?: boolean;
}

export type SystemCreateOutcome =
  | { outcome: 'created'; id: string }
  | { outcome: 'updated'; id: string }
  | { outcome: 'replayed'; id: string }
  | { outcome: 'suppressed' };

/**
 * Who owns the personal partition. The Web host resolves principals through
 * the account directory; the desktop host through its single local owner.
 */
export interface HighlightsOptions {
  owner: 'account' | 'local-owner';
}

export const highlightsTable = defineTable({
  name: 'highlights',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    scope_kind: { type: 'text' },
    scope_id: { type: 'text' },
    type: { type: 'text' },
    actor_kind: { type: 'text' },
    actor_id: { type: 'text' },
    title: { type: 'text' },
    note: { type: 'text', nullable: true },
    reason: { type: 'text', nullable: true },
    excerpt: { type: 'text', nullable: true },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    source_locator: { type: 'json', nullable: true },
    source_event_key: { type: 'text' },
    system_key: { type: 'text', nullable: true },
    occurrence: { type: 'json' },
    status: { type: 'text' },
    featured_at: { type: 'timestamp', nullable: true },
    featured_by: { type: 'text', nullable: true },
    revision: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    dismissed_at: { type: 'timestamp', nullable: true },
    dismissed_by: { type: 'text', nullable: true },
    source_session_id: { type: 'text', nullable: true },
    redacted: { type: 'boolean' },
    curated: { type: 'boolean' }
  }
});

export const highlightEvidenceItemsTable = defineTable({
  name: 'highlight_evidence_items',
  columns: {
    highlight_id: { type: 'text' },
    item_id: { type: 'text' }
  },
  indexes: [{ name: 'highlight_evidence_items_item', columns: ['item_id'] }]
});

export const highlightSuppressionsTable = defineTable({
  name: 'highlight_suppressions',
  columns: {
    tenant_id: { type: 'text' },
    scope_kind: { type: 'text' },
    scope_id: { type: 'text' },
    type: { type: 'text' },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    locator_hash: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

export const highlightUserStateTable = defineTable({
  name: 'highlight_user_state',
  columns: {
    user_id: { type: 'text' },
    highlight_id: { type: 'text' },
    hidden: { type: 'boolean' },
    pinned: { type: 'boolean' },
    pin_updated_at: { type: 'timestamp', nullable: true }
  }
});

export const highlightOpsTable = defineTable({
  name: 'highlight_ops',
  columns: {
    id: { type: 'text', primaryKey: true },
    highlight_id: { type: 'text' },
    op: { type: 'text' },
    actor_kind: { type: 'text' },
    actor_id: { type: 'text' },
    detail: { type: 'json', nullable: true },
    at: { type: 'timestamp' }
  },
  indexes: [{ name: 'highlight_ops_highlight', columns: ['highlight_id', 'at'] }]
});

export const highlightProjectFeaturesTable = defineTable({
  name: 'highlight_project_features',
  columns: {
    project_id: { type: 'text' },
    highlight_id: { type: 'text' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

interface Sql {
  readonly text: string;
  readonly params: readonly EngineValue[];
}
const isSql = (value: unknown): value is Sql =>
  typeof value === 'object' && value !== null && 'text' in value && 'params' in value;
/** Interpolated values become parameters; nested fragments keep their own in order. */
function sql(strings: TemplateStringsArray, ...values: readonly (Sql | EngineValue)[]): Sql {
  let text = strings[0]!;
  const params: EngineValue[] = [];
  values.forEach((value, index) => {
    if (isSql(value)) {
      text += value.text;
      params.push(...value.params);
    } else {
      text += '?';
      params.push(value);
    }
    text += strings[index + 1]!;
  });
  return { text, params };
}
const raw = (text: string): Sql => ({ text, params: [] });
const joined = (parts: readonly Sql[], separator: string): Sql => ({
  text: parts.map((part) => part.text).join(separator),
  params: parts.flatMap((part) => part.params)
});
const NONE = raw('1=0');

type Queryable = Pick<StorageTransaction, 'query'>;
const run = (db: Queryable, statement: Sql) => db.query(statement.text, statement.params);

type Row = Record<string, EngineValue>;
const str = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);
const truthy = (value: EngineValue | undefined) =>
  value !== null && value !== undefined && !!Number(value);
const json = (value: EngineValue | undefined): unknown => {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Optional domains of a host; absent tables read as no source. */
interface Sources {
  memory: boolean;
  approvals: boolean;
  projects: boolean;
}

const locatorHash = (locator: Record<string, unknown> | null | undefined): string =>
  createHash('sha256')
    .update(locator ? JSON.stringify([locator.itemId, locator.quote ?? null]) : '[]')
    .digest('hex');

const suppressionHash = (
  kind: string,
  eventKey: string,
  locator: Record<string, unknown> | null | undefined
) =>
  kind === 'memory_record' || kind === 'tool_approval'
    ? createHash('sha256').update(eventKey).digest('hex')
    : locatorHash(locator);

/** The human dedupe key of a session source, as both hosts have written it. */
export function humanSourceEventKey(
  sessionId: string,
  locator: { itemId: string; quote?: string; resourceId?: string; versionRef?: string }
) {
  if (locator.resourceId !== undefined)
    return `file:${sessionId}:${locator.resourceId}:${locator.versionRef}`;
  return locator.quote
    ? `quote:${sessionId}:${locator.itemId}:${locatorHash({ itemId: locator.itemId, quote: locator.quote })}`
    : `quote:${sessionId}:${locator.itemId}`;
}

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Message text as the timeline shows it — one extraction, used by marking,
 * validation, drift detection and discovery alike. */
export function itemTextOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const text = (payload as Record<string, unknown>).text;
  if (typeof text === 'string' && text.trim()) return text;
  const excerpt = (payload as Record<string, unknown>).excerpt;
  if (typeof excerpt === 'string' && excerpt.trim()) return excerpt;
  const summary = (payload as Record<string, unknown>).summary;
  if (typeof summary === 'string' && summary.trim()) return summary;
  return null;
}

const audienceVisible = (audience: string | null | undefined, role: string): boolean => {
  if (audience === 'owner') return role === 'owner';
  if (audience === 'editors') return role === 'owner' || role === 'editor';
  return true;
};

const ORGANIZER_ROLES = " AND mm.role IN ('owner','editor')";
const EPOCH = "'1970-01-01T00:00:00.000Z'";
const PINNED = 'COALESCE(us.pinned,0=1)';
const FEATURED = `COALESCE(hf.created_at,${EPOCH})`;
const ORDER = `${PINNED} DESC,${FEATURED} DESC,h.created_at DESC,h.id DESC`;
/** A timestamp as the engine spells it in text, at full stored precision. */
const STORED_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

interface Page {
  highlights: HighlightView[];
  total: number;
  nextCursor: string | null;
}

export class SqlHighlights {
  private readonly present = new Set<string>();

  constructor(
    private readonly engine: StorageEngine,
    private readonly options: HighlightsOptions
  ) {}

  // ---- identity / access ------------------------------------------------------------------

  private async sources(): Promise<Sources> {
    const has = async (table: string) => {
      if (this.present.has(table)) return true;
      if (!(await this.engine.describe(table)).length) return false;
      this.present.add(table);
      return true;
    };
    const [memory, approvals, runs, links, projects] = await Promise.all(
      [
        'memory_records',
        'agent_run_tool_approvals',
        'agent_runs',
        'project_sessions',
        'projects'
      ].map(has)
    );
    return { memory: memory!, approvals: approvals! && runs!, projects: links! && projects! };
  }

  /** The actor's authentication subject is live. */
  private principal(actor: HighlightActor): Sql {
    return this.options.owner === 'account'
      ? sql`EXISTS(SELECT 1 FROM identity_users pu JOIN identity_tenants pt ON pt.id=pu.tenant_id
          WHERE pu.id=${actor.userId} AND pu.tenant_id=${actor.tenantId} AND pu.status='active' AND pt.status='active')`
      : sql`EXISTS(SELECT 1 FROM host_owners po
          JOIN identity_users pu ON pu.id=po.owner_user_id AND pu.tenant_id=po.tenant_id AND pu.status='active'
          JOIN identity_tenants pt ON pt.id=po.tenant_id AND pt.status='active'
          WHERE po.tenant_id=${actor.tenantId} AND po.owner_user_id=${actor.userId})`;
  }

  /** `scope` is the actor's personal partition: its account, or the device's local owner. */
  private personalScope(scope: Sql, actor: HighlightActor): Sql {
    return this.options.owner === 'account'
      ? sql`EXISTS(SELECT 1 FROM identity_accounts pa JOIN identity_account_memberships pm ON pm.account_id=pa.id
          WHERE pa.id=${scope} AND pa.status='active' AND pm.user_id=${actor.userId} AND pm.status='linked')`
      : sql`EXISTS(SELECT 1 FROM host_owners po WHERE po.owner_id=${scope}
          AND po.tenant_id=${actor.tenantId} AND po.owner_user_id=${actor.userId})`;
  }

  private projectAccess(project: Sql, actor: HighlightActor, sources: Sources): Sql {
    if (!sources.projects) return NONE;
    return this.options.owner === 'account'
      ? sql`EXISTS(SELECT 1 FROM projects pp JOIN identity_users pu ON pu.id=pp.owner_user_id
          JOIN identity_tenants pt ON pt.id=pp.tenant_id WHERE pp.id=${project}
          AND pp.owner_user_id=${actor.userId} AND pu.status='active' AND pt.status='active')`
      : // Projects carry the local owner once their owner migration has a receipt.
        sql`EXISTS(SELECT 1 FROM projects pp WHERE pp.id=${project} AND pp.tenant_id=${actor.tenantId}
          AND pp.owner_user_id=${actor.userId}
          AND EXISTS(SELECT 1 FROM host_owner_migration_receipts pr WHERE pr.domain='projects'))`;
  }

  private projectOwned(project: Sql, actor: HighlightActor, sources: Sources): Sql {
    if (!sources.projects) return NONE;
    return this.options.owner === 'account'
      ? sql`EXISTS(SELECT 1 FROM projects pp WHERE pp.id=${project} AND pp.owner_user_id=${actor.userId})`
      : this.projectAccess(project, actor, sources);
  }

  private sessionMember(session: Sql, actor: HighlightActor, organizer = false): Sql {
    return sql`EXISTS(SELECT 1 FROM sessions ms JOIN session_memberships mm ON mm.session_id=ms.id AND mm.tenant_id=ms.tenant_id
      WHERE ms.id=${session} AND ms.tenant_id=${actor.tenantId} AND ms.lifecycle<>'tombstoned'
      AND mm.principal_type='human' AND mm.principal_id=${actor.userId} AND mm.status='active'${raw(
        organizer ? ORGANIZER_ROLES : ''
      )})`;
  }

  /** Audience and history boundary of one session item, as `contentVisible` decides them. */
  private itemVisible(item: string, actor: HighlightActor): Sql {
    const i = (column: string) => raw(`${item}.${column}`);
    return sql`EXISTS(SELECT 1 FROM session_memberships hm JOIN sessions hs ON hs.id=hm.session_id AND hs.tenant_id=hm.tenant_id
      WHERE hm.session_id=${i('session_id')} AND hs.tenant_id=${actor.tenantId} AND hm.principal_type='human'
      AND hm.principal_id=${actor.userId} AND hm.status='active' AND hs.lifecycle<>'tombstoned'
      AND (${i('audience')}='members' OR (${i('audience')}='editors' AND hm.role IN ('owner','editor'))
        OR (${i('audience')}='owner' AND hm.role='owner'))
      AND (hm.history_grant
        OR COALESCE(${i('source_input_seq')},${i('input_seq')})>=COALESCE(hm.history_from_input_seq,hs.next_input_seq)))`;
  }

  private memoryVisible(actor: HighlightActor, sources: Sources): Sql {
    if (!sources.memory) return NONE;
    const scopes = actor.readableMemoryScopes;
    const readable = scopes
      ? scopes.length
        ? joined(
            scopes.map((scope) => sql`(mv.scope_kind=${scope.kind} AND mv.scope_id=${scope.id})`),
            ' OR '
          )
        : NONE
      : this.options.owner === 'account'
        ? sql`(mv.scope_kind='personal' AND EXISTS(SELECT 1 FROM identity_account_memberships am
            JOIN identity_accounts aa ON aa.id=am.account_id AND aa.status='active' AND aa.owner_user_id=am.user_id
            JOIN identity_users mu ON mu.id=am.user_id AND mu.status='active'
            JOIN identity_tenants mt ON mt.id=mu.tenant_id AND mt.status='active' AND NOT mt.sso_required
            WHERE am.account_id=mv.scope_id AND am.user_id=${actor.userId} AND am.status='linked'))
          OR (mv.scope_kind='project' AND ${
            sources.projects
              ? sql`EXISTS(SELECT 1 FROM projects mp JOIN identity_account_memberships mpm ON mpm.user_id=mp.owner_user_id
                  AND mpm.account_id=mp.owner_account_id AND mpm.status='linked'
                  JOIN identity_accounts mpa ON mpa.id=mpm.account_id AND mpa.status='active'
                  WHERE mp.id=mv.scope_id AND mp.owner_user_id=${actor.userId})`
              : NONE
          })`
        : sql`(mv.scope_kind='personal' AND ${this.personalScope(raw('mv.scope_id'), actor)})
          OR (mv.scope_kind='project' AND ${this.projectAccess(raw('mv.scope_id'), actor, sources)})`;
    return sql`EXISTS(SELECT 1 FROM memory_records mv WHERE mv.id=h.source_id AND (${readable}))`;
  }

  /** A tool approval source id is `<run id>:<call id>`; run ids are UUIDs. */
  private approvalVisible(actor: HighlightActor, sources: Sources): Sql {
    if (!sources.approvals) return NONE;
    return sql`EXISTS(SELECT 1 FROM agent_run_tool_approvals ta JOIN agent_runs tr ON tr.id=ta.run_id
      JOIN sessions ts ON ts.id=tr.session_id AND ts.lifecycle<>'tombstoned'
      JOIN session_memberships tm ON tm.session_id=ts.id AND tm.tenant_id=ts.tenant_id
      WHERE ta.run_id=substr(h.source_id,1,36) AND h.source_id=ta.run_id || ':' || ta.call_id
        AND tm.principal_type='human' AND tm.principal_id=${actor.userId} AND tm.status='active'
        AND (tm.history_grant OR EXISTS(SELECT 1 FROM session_inputs ti WHERE ti.session_id=ts.id
          AND ti.target_run_id=tr.id AND ti.input_seq>=COALESCE(tm.history_from_input_seq,ts.next_input_seq))))`;
  }

  /** Every read and write of a highlight row passes this predicate first. */
  private visibility(actor: HighlightActor, sources: Sources): Sql {
    return sql`${this.principal(actor)} AND (
      (h.scope_kind='session' AND ${this.sessionMember(raw('h.scope_id'), actor)})
      OR (h.scope_kind='project' AND ${this.projectOwned(raw('h.scope_id'), actor, sources)})
      OR (h.scope_kind='personal' AND ${this.personalScope(raw('h.scope_id'), actor)}))
    AND CASE h.source_kind
      WHEN 'session_item' THEN EXISTS(SELECT 1 FROM session_items vi WHERE vi.id=h.source_id AND ${this.itemVisible('vi', actor)})
      WHEN 'artifact_version' THEN EXISTS(SELECT 1 FROM session_items vi WHERE vi.id=h.source_id
        AND vi.kind='artifact_version' AND ${this.itemVisible('vi', actor)})
      WHEN 'memory_record' THEN ${this.memoryVisible(actor, sources)}
      WHEN 'tool_approval' THEN ${this.approvalVisible(actor, sources)}
      ELSE 1=0 END
    AND (h.source_session_id IS NULL OR ${this.sessionMember(raw('h.source_session_id'), actor)})
    AND NOT EXISTS(SELECT 1 FROM highlight_evidence_items ve WHERE ve.highlight_id=h.id
      AND NOT EXISTS(SELECT 1 FROM session_items vi WHERE vi.id=ve.item_id AND ${this.itemVisible('vi', actor)}))`;
  }

  /** Scope organizer = session owner/editor, project owner, personal partition owner. */
  private organizer(actor: HighlightActor, sources: Sources): Sql {
    return sql`CASE h.scope_kind
      WHEN 'session' THEN ${this.sessionMember(raw('h.scope_id'), actor, true)}
      WHEN 'project' THEN ${this.projectAccess(raw('h.scope_id'), actor, sources)}
      WHEN 'personal' THEN ${this.personalScope(raw('h.scope_id'), actor)}
      ELSE 1=0 END`;
  }

  private async personalId(db: Queryable, actor: HighlightActor): Promise<string | null> {
    const rows = (
      await run(
        db,
        this.options.owner === 'account'
          ? sql`SELECT a.id FROM identity_accounts a
              JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
              JOIN identity_users u ON u.id=m.user_id AND u.status='active'
              JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active'
              WHERE m.user_id=${actor.userId} AND u.tenant_id=${actor.tenantId} AND a.status='active' LIMIT 1`
          : sql`SELECT o.owner_id AS id FROM host_owners o
              JOIN identity_users u ON u.id=o.owner_user_id AND u.tenant_id=o.tenant_id AND u.status='active'
              JOIN identity_tenants t ON t.id=o.tenant_id AND t.status='active'
              WHERE o.tenant_id=${actor.tenantId} AND o.owner_user_id=${actor.userId}`
      )
    ).rows;
    return rows.length === 1 ? String(rows[0]!.id) : null;
  }

  /** Hide and pin belong to the person: the Web user, or the desktop's local owner. */
  private async stateOwner(db: Queryable, actor: HighlightActor): Promise<string | null> {
    return this.options.owner === 'account' ? actor.userId : this.personalId(db, actor);
  }

  private async allowed(db: Queryable, condition: Sql): Promise<boolean> {
    return (await run(db, sql`SELECT 1 AS ok WHERE ${condition}`)).rows.length > 0;
  }

  private async sessionRole(
    db: Queryable,
    actor: HighlightActor,
    sessionId: string
  ): Promise<string | null> {
    const row = (
      await run(
        db,
        sql`SELECT m.role FROM sessions s JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
          AND m.principal_type='human' AND m.principal_id=${actor.userId} AND m.status='active'
          WHERE s.id=${sessionId} AND s.tenant_id=${actor.tenantId} AND s.lifecycle<>'tombstoned'
          AND ${this.principal(actor)}`
      )
    ).rows[0];
    return row ? String(row.role) : null;
  }

  async canOrganizeDiscovery(actor: HighlightActor, sessionId: string): Promise<boolean> {
    return this.allowed(
      this.engine,
      sql`${this.principal(actor)} AND ${this.sessionMember(sql`${sessionId}`, actor, true)}`
    );
  }

  // ---- human commands -----------------------------------------------------------------------

  async create(actor: HighlightActor, input: CreateHighlight): Promise<HighlightView> {
    const parsed = createHighlightSchema.parse(input);
    const sources = await this.sources();
    return this.engine.transact((tx) => this.createWithin(tx, actor, parsed, sources));
  }

  private async recoveries(
    db: Queryable,
    sessionIds: readonly string[]
  ): Promise<Map<string, ConversationRecovery>> {
    const recoveries = new Map<string, ConversationRecovery>();
    const ids = [...new Set(sessionIds)];
    if (!ids.length) return recoveries;
    const rows = (
      await run(
        db,
        sql`SELECT session_id,payload FROM session_events WHERE type='session.conversation_restored'
          AND session_id IN (${joined(
            ids.map((id) => sql`${id}`),
            ','
          )}) ORDER BY seq DESC`
      )
    ).rows;
    for (const row of rows) {
      const session = String(row.session_id);
      if (recoveries.has(session)) continue;
      const recovery = record(record(json(row.payload))?.recovery);
      if (recovery && Array.isArray(recovery.ranges))
        recoveries.set(session, recovery as unknown as ConversationRecovery);
    }
    return recoveries;
  }

  private async createWithin(
    tx: StorageTransaction,
    actor: HighlightActor,
    input: CreateHighlight,
    sources: Sources
  ): Promise<HighlightView> {
    let scope: { kind: HighlightScope; id: string };
    let source: {
      kind: HighlightSourceKind;
      id: string;
      locator: Record<string, unknown> | null;
      eventKey: string;
      excerpt: string | null;
      title: string;
    };

    if (input.source.kind === 'session_item' || input.source.kind === 'artifact_version') {
      const { sessionId } = input.source;
      if (input.scope.kind !== 'session' || input.scope.sessionId !== sessionId)
        throw new HighlightsError('highlight_invalid');
      const role = await this.sessionRole(tx, actor, sessionId);
      if (!role) throw new HighlightsError('highlight_denied');
      const recovery = (await this.recoveries(tx, [sessionId])).get(sessionId);
      const candidates = (
        await run(
          tx,
          input.source.kind === 'session_item'
            ? sql`SELECT i.id,i.audience,i.payload,i.through_seq FROM session_items i
                WHERE i.session_id=${sessionId} AND i.id=${input.source.itemId} AND ${this.itemVisible('i', actor)}`
            : sql`SELECT i.id,i.audience,i.payload,i.through_seq FROM session_items i
                WHERE i.session_id=${sessionId} AND i.kind='artifact_version' AND ${this.itemVisible('i', actor)}
                ORDER BY i.through_seq DESC`
        )
      ).rows.map((row) => ({ row, payload: record(json(row.payload)) }));
      const found = candidates.find(
        ({ row, payload }) =>
          !itemInRecovery(recovery, payload, Number(row.through_seq)) &&
          (input.source.kind !== 'artifact_version' ||
            (payload?.resourceId === input.source.resourceId &&
              payload?.versionRef === input.source.versionRef))
      );
      if (!found || !audienceVisible(str(found.row.audience), role))
        throw new HighlightsError('highlight_invalid');
      const itemId = String(found.row.id);
      // The decision above read this item; it holds until commit only if it is unchanged.
      const held = await this.guarded(tx, {
        sql: 'SELECT id,audience,payload FROM session_items WHERE id=? AND session_id=?',
        params: [itemId, sessionId],
        expectRows: 1
      });
      if (
        !held ||
        held[0]!.payload !== found.row.payload ||
        held[0]!.audience !== found.row.audience
      )
        throw new HighlightsError('highlight_conflict');
      scope = { kind: 'session', id: sessionId };
      if (input.source.kind === 'artifact_version') {
        const { resourceId, versionRef } = input.source;
        source = {
          kind: 'artifact_version',
          id: itemId,
          locator: { itemId, resourceId, versionRef },
          eventKey: humanSourceEventKey(sessionId, { itemId, resourceId, versionRef }),
          excerpt: null,
          title: '文件重点'
        };
      } else {
        const text = itemTextOf(found.payload);
        const quote = input.source.quote;
        if (!text || (quote && !text.includes(quote)))
          throw new HighlightsError('highlight_invalid');
        if (quote) {
          const at = text.indexOf(quote);
          source = {
            kind: 'session_item',
            id: itemId,
            locator: {
              itemId,
              quote,
              prefix: text.slice(Math.max(0, at - 80), at) || null,
              suffix: text.slice(at + quote.length, at + quote.length + 80) || null
            },
            eventKey: humanSourceEventKey(sessionId, { itemId, quote }),
            excerpt: clip(quote, 400),
            title: clip(quote, 60)
          };
        } else
          source = {
            kind: 'session_item',
            id: itemId,
            locator: { itemId },
            eventKey: humanSourceEventKey(sessionId, { itemId }),
            excerpt: clip(text, 400),
            title: clip(text, 60)
          };
      }
    } else {
      const { scopeKind, scopeId } = input.source;
      const row = sources.memory
        ? (
            await this.guarded(tx, {
              sql: 'SELECT id,revision,title,body FROM memory_records WHERE scope_kind=? AND scope_id=? AND NOT deleted',
              params: [scopeKind, scopeId],
              expectRows: 1
            })
          )?.[0]
        : undefined;
      if (!row) throw new HighlightsError('highlight_invalid');
      if (scopeKind === 'personal') {
        if (input.scope.kind !== 'personal') throw new HighlightsError('highlight_invalid');
        if ((await this.personalId(tx, actor)) !== scopeId)
          throw new HighlightsError('highlight_denied');
        scope = { kind: 'personal', id: scopeId };
      } else {
        if (input.scope.kind !== 'project' || input.scope.projectId !== scopeId)
          throw new HighlightsError('highlight_invalid');
        if (
          !(await this.allowed(
            tx,
            sql`${this.principal(actor)} AND ${this.projectAccess(sql`${scopeId}`, actor, sources)}`
          ))
        )
          throw new HighlightsError('highlight_denied');
        scope = { kind: 'project', id: scopeId };
      }
      const id = String(row.id),
        revision = Number(row.revision),
        body = str(row.body);
      source = {
        kind: 'memory_record',
        id,
        locator: { recordId: id, revision },
        eventKey: `memory:${id}:${revision}`,
        excerpt: body ? clip(body, 400) : null,
        title:
          str(row.title) ||
          clip(body ?? '', 60) ||
          (scopeKind === 'project' ? '项目记忆' : '个人记忆')
      };
    }

    const existingOf = async (eventKey: string) => {
      await tx.lock(
        `human:${actor.tenantId}:${scope.kind}:${scope.id}:${actor.userId}:${eventKey}:${locatorHash(source.locator)}`
      );
      return (
        await tx.query(
          `SELECT id,type FROM highlights WHERE scope_kind=? AND scope_id=? AND actor_kind='human'
           AND actor_id=? AND source_event_key=?`,
          [scope.kind, scope.id, actor.userId, eventKey]
        )
      ).rows[0];
    };
    let existing = await existingOf(source.eventKey);
    // A decision recorded on an earlier favorite keeps that favorite and its links.
    if (
      input.type === 'decision' &&
      input.source.kind === 'session_item' &&
      existing &&
      existing.type !== 'decision'
    ) {
      source.eventKey += ':decision';
      existing = await existingOf(source.eventKey);
    }
    const now = await tx.now();
    const id = existing ? String(existing.id) : newEntityId();
    if (existing) {
      await tx.query(
        "UPDATE highlights SET status='active',dismissed_at=NULL,dismissed_by=NULL WHERE id=?",
        [id]
      );
      await tx.query(
        'DELETE FROM highlight_suppressions WHERE scope_kind=? AND scope_id=? AND type=? AND source_kind=? AND source_id=? AND locator_hash=?',
        [
          scope.kind,
          scope.id,
          input.type,
          source.kind,
          source.id,
          suppressionHash(source.kind, source.eventKey, source.locator)
        ]
      );
    } else {
      await tx.query(
        `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,
           title,note,reason,excerpt,source_kind,source_id,source_locator,source_event_key,
           system_key,occurrence,status,revision,redacted,curated,created_at,updated_at)
         VALUES(?,?,?,?,?,'human',?,?,?,NULL,?,?,?,?,?,NULL,'{}','active',1,?,?,?,?)`,
        [
          id,
          actor.tenantId,
          scope.kind,
          scope.id,
          input.type,
          actor.userId,
          input.title || source.title,
          input.note ?? null,
          source.excerpt,
          source.kind,
          source.id,
          JSON.stringify(source.locator),
          source.eventKey,
          0,
          0,
          now,
          now
        ]
      );
      await this.logOp(tx, id, 'create', 'human', actor.userId, now);
    }
    const view = await this.readWithin(tx, actor, sources, id);
    if (!view) throw new HighlightsError('highlight_invalid');
    return view;
  }

  /** Rows held until commit, or null when they are not exactly the expected ones. */
  private async guarded(
    tx: StorageTransaction,
    statement: { sql: string; params: EngineValue[]; expectRows: number }
  ): Promise<Row[] | null> {
    try {
      return (await tx.guard([statement]))[0]!.rows;
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return null;
      throw error;
    }
  }

  /** Every writer of a highlight row writes it first, so they exclude each other. */
  private async lockRow(tx: StorageTransaction, id: string): Promise<Row> {
    const touched = await tx.query('UPDATE highlights SET revision=revision WHERE id=?', [id]);
    if (!touched.changes) throw new HighlightsError('highlight_not_found');
    return (
      await tx.query(
        `SELECT id,tenant_id,scope_kind,scope_id,type,source_kind,source_id,source_locator,
          source_event_key,status,note FROM highlights WHERE id=?`,
        [id]
      )
    ).rows[0]!;
  }

  private rowSuppression(row: Row) {
    return [
      String(row.scope_kind),
      String(row.scope_id),
      String(row.type),
      String(row.source_kind),
      String(row.source_id),
      suppressionHash(
        String(row.source_kind),
        String(row.source_event_key),
        record(json(row.source_locator))
      )
    ];
  }

  private async afterCommit(actor: HighlightActor, id: string): Promise<HighlightView> {
    const view = await this.read(actor, id);
    if (!view) throw new HighlightsError('highlight_denied');
    return view;
  }

  /** Human-only by construction: no system code path calls this. */
  async dismiss(actor: HighlightActor, id: string): Promise<HighlightView> {
    const sources = await this.sources();
    await this.engine.transact(async (tx) => {
      const row = await this.lockRow(tx, id);
      if (row.status === 'dismissed') return;
      if (!(await this.readWithin(tx, actor, sources, id))?.canDismiss)
        throw new HighlightsError('highlight_denied');
      const key = this.rowSuppression(row);
      await tx.lock(`suppress:${String(row.tenant_id)}:${JSON.stringify(key)}`);
      const now = await tx.now();
      await tx.query(
        `UPDATE highlights SET status='dismissed',dismissed_at=?,dismissed_by=?,updated_at=?,
           revision=revision+1 WHERE id=?`,
        [now, actor.userId, now, id]
      );
      await tx.query(
        `INSERT INTO highlight_suppressions(tenant_id,scope_kind,scope_id,type,source_kind,source_id,locator_hash,created_by,created_at)
         VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        [String(row.tenant_id), ...key, actor.userId, now]
      );
      await this.logOp(tx, id, 'dismiss', 'human', actor.userId, now);
    });
    return this.afterCommit(actor, id);
  }

  /** Restore re-activates the same entity — the ID never changes. */
  async restore(actor: HighlightActor, id: string): Promise<HighlightView> {
    const sources = await this.sources();
    await this.engine.transact(async (tx) => {
      const row = await this.lockRow(tx, id);
      if (!(await this.readWithin(tx, actor, sources, id))?.canDismiss)
        throw new HighlightsError('highlight_denied');
      await tx.query(
        `DELETE FROM highlight_suppressions WHERE scope_kind=? AND scope_id=? AND type=?
           AND source_kind=? AND source_id=? AND locator_hash=?`,
        this.rowSuppression(row)
      );
      const now = await tx.now();
      await tx.query(
        `UPDATE highlights SET status='active',dismissed_at=NULL,dismissed_by=NULL,updated_at=?,
           revision=revision+1 WHERE id=?`,
        [now, id]
      );
      await this.logOp(tx, id, 'restore', 'human', actor.userId, now);
    });
    return this.afterCommit(actor, id);
  }

  async edit(actor: HighlightActor, id: string, input: EditHighlight): Promise<HighlightView> {
    const parsed = editHighlightSchema.parse(input);
    const sources = await this.sources();
    await this.engine.transact(async (tx) => {
      const row = await this.lockRow(tx, id);
      // Humans may curate any available row's title/note; the system never calls this.
      if (!(await this.readWithin(tx, actor, sources, id))?.canEdit)
        throw new HighlightsError('highlight_denied');
      const now = await tx.now();
      const updated = await tx.query(
        `UPDATE highlights SET title=COALESCE(?,title),note=?,curated=?,updated_at=?,revision=revision+1
         WHERE id=? AND revision=?`,
        [
          parsed.title ?? null,
          parsed.note === undefined ? str(row.note) : parsed.note,
          1,
          now,
          id,
          parsed.expectedRevision
        ]
      );
      if (!updated.changes) throw new HighlightsError('highlight_conflict');
      await this.logOp(tx, id, 'edit', 'human', actor.userId, now);
    });
    return this.afterCommit(actor, id);
  }

  /** Personal display state: hide-for-me never touches the shared entity. */
  setHidden(actor: HighlightActor, id: string, hidden: boolean): Promise<void> {
    return this.preference(actor, id, 'hidden', hidden);
  }

  setPinned(actor: HighlightActor, id: string, pinned: boolean): Promise<void> {
    return this.preference(actor, id, 'pinned', pinned);
  }

  private async preference(
    actor: HighlightActor,
    id: string,
    key: 'hidden' | 'pinned',
    value: boolean
  ): Promise<void> {
    const sources = await this.sources();
    await this.engine.transact(async (tx) => {
      const owner = await this.stateOwner(tx, actor);
      if (!owner || !(await this.readWithin(tx, actor, sources, id)))
        throw new HighlightsError('highlight_denied');
      const now = await tx.now();
      await tx.query(
        `INSERT INTO highlight_user_state(user_id,highlight_id,hidden,pinned,pin_updated_at) VALUES(?,?,?,?,?)
         ON CONFLICT (user_id,highlight_id) DO UPDATE SET ${key}=excluded.${key},pin_updated_at=excluded.pin_updated_at`,
        [owner, id, key === 'hidden' && value ? 1 : 0, key === 'pinned' && value ? 1 : 0, now]
      );
      const op = key === 'hidden' ? (value ? 'hide' : 'unhide') : value ? 'pin' : 'unpin';
      await this.logOp(tx, id, op, 'human', actor.userId, now);
    });
  }

  /** Project shared curation (精选); project owners organize it. */
  async setFeatured(actor: HighlightActor, id: string, featured: boolean): Promise<void> {
    const sources = await this.sources();
    await this.engine.transact(async (tx) => {
      await this.lockRow(tx, id);
      const projectId = (await this.readWithin(tx, actor, sources, id))?.source.projectId;
      if (
        !projectId ||
        !(await this.allowed(
          tx,
          sql`${this.principal(actor)} AND ${this.projectAccess(sql`${projectId}`, actor, sources)}`
        ))
      )
        throw new HighlightsError('highlight_denied');
      const now = await tx.now();
      if (featured)
        await tx.query(
          'INSERT INTO highlight_project_features(project_id,highlight_id,created_by,created_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
          [projectId, id, actor.userId, now]
        );
      else
        await tx.query(
          'DELETE FROM highlight_project_features WHERE project_id=? AND highlight_id=?',
          [projectId, id]
        );
      await this.logOp(tx, id, featured ? 'feature' : 'unfeature', 'human', actor.userId, now);
    });
  }

  // ---- system path (discovery only) ---------------------------------------------------------

  async systemCreate(candidate: SystemHighlightCandidate): Promise<SystemCreateOutcome> {
    return this.engine.transact(async (tx) => {
      const guard = (statement: { sql: string; params: EngineValue[]; expectRows: number }) =>
        this.guarded(tx, statement);
      if (candidate.source.kind === 'memory_record') {
        const source = await guard({
          sql: 'SELECT revision,deleted FROM memory_records WHERE id=?',
          params: [candidate.source.id],
          expectRows: 1
        });
        if (!source) return { outcome: 'suppressed' };
        // The discovery queue is the Web host's; the memory trigger marks its jobs withdrawn.
        const job = (
          await tx.query(
            "SELECT redacted FROM highlight_discovery_jobs WHERE stream='memory' AND source_id=? AND event_key=?",
            [
              candidate.source.id,
              String(candidate.source.locator?.revision ?? candidate.occurrence?.revision)
            ]
          )
        ).rows[0];
        if (truthy(source[0]!.deleted) || truthy(job?.redacted) || candidate.redacted)
          candidate = {
            ...candidate,
            redacted: true,
            ...withdrawnHighlightText('记忆曾发生变化'),
            occurrence: {},
            source: { ...candidate.source, locator: null }
          };
      } else if (candidate.source.kind === 'session_item') {
        const ids = [
          ...new Set([candidate.source.id, ...(candidate.evidenceItemIds ?? [])])
        ].sort();
        const sources = await guard({
          sql: `SELECT id,payload FROM session_items WHERE id IN (${ids.map(() => '?').join(',')})`,
          params: ids,
          expectRows: ids.length
        });
        if (!sources) return { outcome: 'suppressed' };
        const texts = new Map(
          sources.map((source) => [String(source.id), itemTextOf(json(source.payload))])
        );
        for (const [itemId, text] of texts) {
          const expected = candidate.evidenceTexts?.[itemId];
          if (expected !== undefined && text !== expected)
            throw new HighlightsError('highlight_conflict');
        }
        const text = texts.get(candidate.source.id);
        if (
          candidate.source.locator?.quote &&
          !text?.includes(String(candidate.source.locator.quote))
        )
          throw new HighlightsError('highlight_conflict');
      }
      const suppressKey = [
        candidate.scope.kind,
        candidate.scope.id,
        candidate.type,
        candidate.source.kind,
        candidate.source.id,
        suppressionHash(candidate.source.kind, candidate.source.eventKey, candidate.source.locator)
      ];
      await tx.lock(`suppress:${candidate.tenantId}:${JSON.stringify(suppressKey)}`);
      const suppressed = await tx.query(
        `SELECT 1 AS hit FROM highlight_suppressions
        WHERE scope_kind=? AND scope_id=? AND type=? AND source_kind=? AND source_id=? AND locator_hash=?`,
        suppressKey
      );
      if (suppressed.rows.length) return { outcome: 'suppressed' };
      const existing = (
        await tx.query(
          "SELECT id,status FROM highlights WHERE actor_kind='system' AND system_key=?",
          [candidate.systemKey]
        )
      ).rows[0];
      if (existing)
        return existing.status === 'active'
          ? { outcome: 'replayed', id: String(existing.id) }
          : { outcome: 'suppressed' };
      const id = newEntityId();
      const now = await tx.now();
      await tx.query(
        `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,
           title,note,reason,excerpt,source_kind,source_id,source_locator,source_event_key,
           system_key,occurrence,status,revision,source_session_id,redacted,curated,created_at,updated_at)
         VALUES(?,?,?,?,?,'system',?,?,NULL,?,?,?,?,?,?,?,?,'active',1,?,?,?,?,?)
         ON CONFLICT (system_key) WHERE actor_kind='system' DO NOTHING`,
        [
          id,
          candidate.tenantId,
          candidate.scope.kind,
          candidate.scope.id,
          candidate.type,
          candidate.task,
          candidate.title,
          candidate.reason ?? null,
          candidate.excerpt ?? null,
          candidate.source.kind,
          candidate.source.id,
          JSON.stringify(candidate.source.locator ?? null),
          candidate.source.eventKey,
          candidate.systemKey,
          JSON.stringify(candidate.occurrence ?? {}),
          candidate.sessionId ?? (candidate.scope.kind === 'session' ? candidate.scope.id : null),
          candidate.redacted ? 1 : 0,
          0,
          now,
          now
        ]
      );
      const landed = (
        await tx.query("SELECT id FROM highlights WHERE actor_kind='system' AND system_key=?", [
          candidate.systemKey
        ])
      ).rows[0];
      // A concurrent writer landed the same key first — this is a replay.
      if (String(landed?.id) !== id) return { outcome: 'replayed', id: String(landed!.id) };
      for (const itemId of new Set(candidate.evidenceItemIds ?? []))
        await tx.query(
          'INSERT INTO highlight_evidence_items(highlight_id,item_id) VALUES(?,?) ON CONFLICT DO NOTHING',
          [id, itemId]
        );
      await this.logOp(tx, id, 'system-create', 'system', candidate.task, now);
      return { outcome: 'created', id };
    });
  }

  // ---- reads --------------------------------------------------------------------------------

  async listSession(
    actor: HighlightActor,
    sessionId: string,
    query: Partial<HighlightListQuery> = {}
  ): Promise<Page> {
    const sources = await this.sources();
    if (!(await this.sessionRole(this.engine, actor, sessionId)))
      throw new HighlightsError('highlight_denied');
    return this.listWithin(
      actor,
      query,
      sources,
      sql`((h.scope_kind='session' AND h.scope_id=${sessionId}) OR h.source_session_id=${sessionId})`
    );
  }

  async listProject(
    actor: HighlightActor,
    projectId: string,
    query: Partial<HighlightListQuery> = {}
  ): Promise<Page> {
    const sources = await this.sources();
    if (
      !(await this.allowed(
        this.engine,
        sql`${this.principal(actor)} AND ${this.projectAccess(sql`${projectId}`, actor, sources)}`
      ))
    )
      throw new HighlightsError('highlight_denied');
    return this.listWithin(
      actor,
      query,
      sources,
      sql`((h.scope_kind='project' AND h.scope_id=${projectId})
        OR (h.scope_kind='session' AND EXISTS(SELECT 1 FROM project_sessions lps WHERE lps.project_id=${projectId}
          AND lps.session_id=COALESCE(h.source_session_id,CASE WHEN h.scope_kind='session' THEN h.scope_id END))))`
    );
  }

  /** Personal overview: everything this person can read, deduped by id. */
  async listPersonal(
    actor: HighlightActor,
    query: Partial<HighlightListQuery> = {}
  ): Promise<Page> {
    const sources = await this.sources();
    const personal = await this.personalId(this.engine, actor);
    if (!personal) throw new HighlightsError('highlight_denied');
    return this.listWithin(
      actor,
      query,
      sources,
      sql`((h.scope_kind='personal' AND h.scope_id=${personal})
        OR (h.scope_kind='session' AND ${this.sessionMember(raw('h.scope_id'), actor)})
        OR (h.scope_kind='project' AND ${this.projectOwned(raw('h.scope_id'), actor, sources)}))`
    );
  }

  async read(actor: HighlightActor, id: string): Promise<HighlightView | null> {
    return this.readWithin(this.engine, actor, await this.sources(), id);
  }

  async sessionCount(actor: HighlightActor, sessionId: string): Promise<number> {
    return (await this.listSession(actor, sessionId, { limit: 1 })).total;
  }

  // ---- internals ------------------------------------------------------------------------------

  private async logOp(
    tx: StorageTransaction,
    highlightId: string,
    op: string,
    actorKind: 'human' | 'system',
    actorId: string,
    at: string
  ): Promise<void> {
    await tx.query(
      'INSERT INTO highlight_ops(id,highlight_id,op,actor_kind,actor_id,detail,at) VALUES(?,?,?,?,?,?,?)',
      [
        newEntityId(),
        highlightId,
        op,
        actorKind,
        actorId,
        JSON.stringify(op === 'edit' ? { edited: true } : {}),
        at
      ]
    );
  }

  private from(actor: HighlightActor, sources: Sources, stateOwner: string | null): Sql {
    return sql`FROM highlights h
      LEFT JOIN session_items si ON si.id=h.source_id AND h.source_kind IN ('session_item','artifact_version')
      ${raw(sources.memory ? "LEFT JOIN memory_records mr ON mr.id=h.source_id AND h.source_kind='memory_record'" : '')}
      ${raw(
        sources.approvals
          ? `LEFT JOIN agent_run_tool_approvals ap ON h.source_kind='tool_approval'
             AND ap.run_id=substr(h.source_id,1,36) AND h.source_id=ap.run_id || ':' || ap.call_id`
          : ''
      )}
      LEFT JOIN sessions ss ON ss.id=COALESCE(h.source_session_id,CASE WHEN h.scope_kind='session' THEN h.scope_id END)
      ${raw(
        sources.projects
          ? `LEFT JOIN project_sessions ps ON ps.session_id=ss.id
             LEFT JOIN projects sp ON sp.id=CASE WHEN h.scope_kind='project' THEN h.scope_id ELSE ps.project_id END`
          : ''
      )}
      LEFT JOIN identity_users author ON author.id=h.actor_id AND h.actor_kind='human'
      LEFT JOIN highlight_user_state us ON us.highlight_id=h.id AND us.user_id=${stateOwner ?? ''}
      LEFT JOIN highlight_project_features hf ON hf.highlight_id=h.id AND ${raw(
        sources.projects ? 'hf.project_id=sp.id' : '1=0'
      )}`;
  }

  private columns(actor: HighlightActor, sources: Sources): Sql {
    return sql`h.id,h.scope_kind,h.scope_id,h.type,h.actor_kind,h.actor_id,h.title,h.note,h.reason,h.excerpt,
      h.source_kind,h.source_id,h.source_locator,h.occurrence,h.status,h.revision,h.redacted,
      h.created_at,h.updated_at,h.dismissed_at,CAST(h.created_at AS TEXT) AS cursor_created,
      COALESCE(us.hidden,0=1) AS hidden,${raw(PINNED)} AS pinned,
      si.id AS item_id,si.session_id AS item_session_id,si.payload AS item_payload,si.through_seq AS item_through_seq,
      ${raw(
        sources.memory
          ? 'mr.id AS memory_id,mr.deleted AS memory_deleted,mr.enabled AS memory_enabled,mr.scope_kind AS memory_scope_kind,mr.scope_id AS memory_scope_id,mr.body AS memory_body'
          : 'NULL AS memory_id,NULL AS memory_deleted,NULL AS memory_enabled,NULL AS memory_scope_kind,NULL AS memory_scope_id,NULL AS memory_body'
      )},
      ${raw(
        sources.approvals
          ? 'ap.run_id AS approval_run_id,ap.status AS approval_status,ap.expires_at AS approval_expires_at'
          : 'NULL AS approval_run_id,NULL AS approval_status,NULL AS approval_expires_at'
      )},
      ss.id AS source_session_id,
      ${raw(
        sources.projects
          ? "sp.id AS source_project_id,sp.owner_user_id AS project_owner,COALESCE(ss.title,sp.name,'记忆') AS source_label"
          : "NULL AS source_project_id,NULL AS project_owner,COALESCE(ss.title,'记忆') AS source_label"
      )},
      author.display_name AS actor_name,hf.created_at AS feature_at,
      CAST(${raw(FEATURED)} AS TEXT) AS cursor_feature,
      ((h.actor_kind='human' AND h.actor_id=${actor.userId}) OR ${this.organizer(actor, sources)}) AS can_manage`;
  }

  private async select(
    db: Queryable,
    actor: HighlightActor,
    sources: Sources,
    where: readonly Sql[],
    tail: Sql
  ): Promise<Row[]> {
    const owner = await this.stateOwner(db, actor);
    return (
      await run(
        db,
        sql`SELECT ${this.columns(actor, sources)} ${this.from(actor, sources, owner)}
          WHERE ${joined([...where, this.visibility(actor, sources)], ' AND ')} ${tail}`
      )
    ).rows;
  }

  private async views(db: Queryable, actor: HighlightActor, rows: readonly Row[]) {
    const recoveries = await this.recoveries(
      db,
      rows.flatMap((row) => (row.item_session_id === null ? [] : [String(row.item_session_id)]))
    );
    const prepared = rows.map((row) => {
      const payload = record(json(row.item_payload));
      const recovered =
        row.item_id !== null &&
        itemInRecovery(
          recoveries.get(String(row.item_session_id)),
          payload,
          Number(row.item_through_seq)
        );
      const kind = String(row.source_kind);
      const sourceAvailable =
        kind === 'memory_record'
          ? row.memory_id !== null && !truthy(row.memory_deleted)
          : kind === 'session_item' || kind === 'artifact_version'
            ? row.item_id !== null && !recovered
            : kind === 'tool_approval'
              ? row.approval_run_id !== null
              : false;
      const occurrence = record(json(row.occurrence));
      return {
        row,
        payload,
        occurrence,
        available: sourceAvailable && !truthy(row.redacted),
        evidenceIds: Array.isArray(occurrence?.evidenceItemIds)
          ? occurrence.evidenceItemIds.filter((id): id is string => typeof id === 'string')
          : []
      };
    });
    const wanted = [
      ...new Set(prepared.flatMap((entry) => (entry.available ? entry.evidenceIds : [])))
    ];
    const evidence = new Map<string, { itemId: string; text: string; role: string; at: number }>();
    if (wanted.length)
      for (const item of (
        await run(
          db,
          sql`SELECT id,kind,payload,through_seq FROM session_items WHERE id IN (${joined(
            wanted.map((id) => sql`${id}`),
            ','
          )})`
        )
      ).rows) {
        const payload = record(json(item.payload));
        const text =
          typeof payload?.text === 'string'
            ? payload.text
            : typeof payload?.excerpt === 'string'
              ? payload.excerpt
              : '';
        evidence.set(String(item.id), {
          itemId: String(item.id),
          text: Array.from(text).slice(0, 400).join(''),
          role: String(item.kind),
          at: Number(item.through_seq)
        });
      }
    return prepared.map((entry) => ({
      row: entry.row,
      original: entry.available
        ? String(entry.row.source_kind) === 'memory_record'
          ? str(entry.row.memory_body)
          : itemTextOf(entry.payload)
        : null,
      view: this.viewOf(
        entry.row,
        actor,
        entry.available,
        entry.payload,
        entry.occurrence,
        entry.evidenceIds
          .flatMap((id) => {
            const item = evidence.get(id);
            return item ? [item] : [];
          })
          .sort((a, b) => a.at - b.at)
          .map(({ itemId, text, role }) => ({ itemId, text, role }))
      )
    }));
  }

  private async listWithin(
    actor: HighlightActor,
    query: Partial<HighlightListQuery>,
    sources: Sources,
    scope: Sql
  ): Promise<Page> {
    const q = highlightListQuerySchema.parse(query ?? {}),
      limit = q.limit ?? 30;
    const filters: Sql[] = [scope];
    if (q.status === 'dismissed') filters.push(raw("h.status='dismissed'"));
    else if (q.status !== 'all' && !q.includeDismissed) filters.push(raw("h.status='active'"));
    if (q.origin === 'mine') filters.push(sql`h.actor_kind='human' AND h.actor_id=${actor.userId}`);
    if (q.origin === 'system') filters.push(raw("h.actor_kind='system'"));
    if (q.type) filters.push(sql`h.type=${q.type}`);
    if (q.projectId) filters.push(sources.projects ? sql`sp.id=${q.projectId}` : NONE);
    if (q.hidden === 'hidden') filters.push(raw('COALESCE(us.hidden,0=1)'));
    else if (q.hidden !== 'all') filters.push(raw('NOT COALESCE(us.hidden,0=1)'));
    let cursor: [boolean, string, string, string] | null = null;
    if (q.cursor) {
      try {
        const c: unknown = JSON.parse(Buffer.from(q.cursor, 'base64url').toString());
        if (
          !Array.isArray(c) ||
          c.length !== 4 ||
          typeof c[0] !== 'boolean' ||
          typeof c[1] !== 'string' ||
          typeof c[2] !== 'string' ||
          typeof c[3] !== 'string' ||
          !STORED_TIME.test(c[1]) ||
          !STORED_TIME.test(c[2])
        )
          throw new Error('invalid');
        cursor = c as [boolean, string, string, string];
      } catch {
        throw new HighlightsError('highlight_invalid');
      }
    }
    const order = raw(`ORDER BY ${ORDER}`);
    const encode = (row: Row) =>
      Buffer.from(
        JSON.stringify([
          truthy(row.pinned),
          String(row.cursor_feature),
          String(row.cursor_created),
          String(row.id)
        ])
      ).toString('base64url');
    if (q.q) {
      // Search reads what the reader is shown plus the source text it may still open.
      // SQL narrows to candidates; the shown text decides.
      const needle = q.q.toLowerCase();
      const pattern = `%${needle.replace(/[\\%_]/g, '\\$&')}%`;
      const like = (column: string) => sql`lower(${raw(column)}) LIKE ${pattern} ESCAPE '\\'`;
      filters.push(
        sql`(${joined(
          [
            'h.title',
            "COALESCE(h.note,'')",
            "COALESCE(h.reason,'')",
            "COALESCE(h.excerpt,'')",
            "COALESCE(CAST(si.payload AS TEXT),'')",
            ...(sources.memory ? ["COALESCE(mr.body,'')"] : [])
          ].map(like),
          ' OR '
        )})`
      );
      const matches = (
        await this.views(
          this.engine,
          actor,
          await this.select(this.engine, actor, sources, filters, order)
        )
      ).filter(({ view, original }) =>
        [view.title, view.note, view.excerpt, view.reason, original]
          .join('\n')
          .toLowerCase()
          .includes(needle)
      );
      let offset = 0;
      if (cursor) {
        const at = matches.findIndex(({ row }) => String(row.id) === cursor[3]);
        if (at < 0) throw new HighlightsError('highlight_invalid');
        offset = at + 1;
      }
      const page = matches.slice(offset, offset + limit);
      return {
        highlights: page.map(({ view }) => view),
        total: matches.length,
        nextCursor: offset + limit < matches.length && page.length ? encode(page.at(-1)!.row) : null
      };
    }
    const owner = await this.stateOwner(this.engine, actor);
    const total = (
      await run(
        this.engine,
        sql`SELECT count(*) AS count ${this.from(actor, sources, owner)}
          WHERE ${joined([...filters, this.visibility(actor, sources)], ' AND ')}`
      )
    ).rows[0];
    if (cursor) {
      const [pinned, feature, created, id] = cursor;
      const p = raw(PINNED),
        f = raw(FEATURED);
      const flag = pinned ? 1 : 0;
      filters.push(
        sql`(${p}<${flag} OR (${p}=${flag} AND (${f}<${feature} OR (${f}=${feature}
          AND (h.created_at<${created} OR (h.created_at=${created} AND h.id<${id}))))))`
      );
    }
    const rows = await this.select(
      this.engine,
      actor,
      sources,
      filters,
      sql`${order} LIMIT ${limit + 1}`
    );
    const page = await this.views(this.engine, actor, rows.slice(0, limit));
    return {
      highlights: page.map(({ view }) => view),
      total: Number(total?.count ?? 0),
      nextCursor: rows.length > limit && page.length ? encode(page.at(-1)!.row) : null
    };
  }

  private async readWithin(
    db: Queryable,
    actor: HighlightActor,
    sources: Sources,
    id: string
  ): Promise<HighlightView | null> {
    const rows = await this.select(db, actor, sources, [sql`h.id=${id}`], raw(''));
    return rows.length ? (await this.views(db, actor, rows))[0]!.view : null;
  }

  private viewOf(
    row: Row,
    actor: HighlightActor,
    available: boolean,
    payload: Record<string, unknown> | null,
    occurrence: Record<string, unknown> | null,
    evidence: NonNullable<HighlightView['evidence']>
  ): HighlightView {
    const kind = String(row.source_kind) as HighlightSourceKind;
    const actorKind = String(row.actor_kind) as 'human' | 'system';
    const actorId = String(row.actor_id);
    const locator = available
      ? (record(json(row.source_locator)) as HighlightView['source']['locator'])
      : null;
    const text = itemTextOf(payload);
    let currentStatus: string | null =
      kind === 'memory_record'
        ? truthy(row.memory_deleted)
          ? '已遗忘'
          : truthy(row.memory_enabled)
            ? '参与后续任务'
            : '已停用'
        : null;
    if (kind === 'tool_approval') {
      const expires = str(row.approval_expires_at);
      currentStatus =
        row.approval_status === 'approved'
          ? expires && Date.parse(expires) <= Date.now()
            ? '已到期'
            : '有效'
          : row.approval_status === 'rejected'
            ? '已拒绝'
            : row.approval_status === 'cancelled'
              ? '已撤销'
              : null;
    }
    const canManage = truthy(row.can_manage);
    const projectId = str(row.source_project_id);
    const memoryScope =
      row.memory_scope_kind !== null && row.memory_scope_id !== null
        ? { memoryScope: { kind: String(row.memory_scope_kind), id: String(row.memory_scope_id) } }
        : {};
    const view: HighlightView = {
      id: String(row.id),
      scope: { kind: String(row.scope_kind) as HighlightScope, id: String(row.scope_id) },
      type: String(row.type) as HighlightType,
      actor: {
        kind: actorKind,
        id: actorId,
        task: actorKind === 'system' ? actorId : null,
        name: actorKind === 'human' ? str(row.actor_name) || '成员' : '系统',
        isMe: actorId === actor.userId
      },
      title: String(row.title),
      note: available ? str(row.note) : null,
      reason: available ? str(row.reason) : null,
      excerpt: available ? str(row.excerpt) : null,
      source: {
        kind,
        id: String(row.source_id),
        sessionId: str(row.source_session_id),
        projectId,
        available,
        locator,
        label: str(row.source_label) ?? '来源',
        ...memoryScope
      },
      occurrence,
      currentStatus,
      status: String(row.status) as HighlightView['status'],
      revision: Number(row.revision),
      evidence: available ? evidence : [],
      excerptDrifted: locator?.quote && text !== null ? !text.includes(locator.quote) : null,
      featured: row.feature_at !== null,
      featureProjectId: projectId,
      hiddenForMe: truthy(row.hidden),
      pinnedForMe: truthy(row.pinned),
      canDismiss: canManage,
      canEdit: canManage && available,
      canFeature: !!projectId && row.project_owner === actor.userId,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      dismissedAt: str(row.dismissed_at)
    };
    if (truthy(row.redacted)) return withdrawHighlightView(view, '记忆或来源已变化');
    return available ? view : withdrawHighlightView(view, '来源已不可用');
  }
}
