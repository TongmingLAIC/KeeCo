import { visibleSessionTitle } from './title.js';
import type { EngineValue } from '@keeco/storage/driver';
import { activeHumanMemberSql, ordinarySessionSql } from './catalog-listing-sqlite.js';
import {
  activeReadingPosition,
  audienceRank,
  contentSourceInputSeq,
  contentVisible,
  type ReadingPosition,
  type SessionAudience
} from './policy.js';
import { foldProjectedItem, sessionItemFold, type RebuiltItem } from './projection.js';
import type { ProjectActor } from './project-store.js';
import type { ProjectOwner, SqlProjects } from './projects-store.js';
import { itemInRecovery, type ConversationRecovery } from './recovery/model.js';
import { mapEventRow } from './session-store.js';

export interface SessionSearchHit {
  id: string;
  kind: 'session';
  title: string;
  location: string;
  updated_at: Date;
  matched_field: 'title' | 'content';
  excerpt: string;
}

type Row = Record<string, EngineValue>;
type Result = {
  hit: SessionSearchHit;
  policyRevision: number;
  position: ReadingPosition;
};
type Candidate = Result & {
  recovery: ConversationRecovery | undefined;
  hasTail: boolean;
  newest: number;
};
const SESSION_PAGE = 100;
const MESSAGE_PAGE = 200;
const marks = (ids: readonly string[]) => ids.map(() => '?').join(',');
const payloadOf = (value: EngineValue | undefined): Record<string, unknown> =>
  value ? (JSON.parse(String(value)) ?? {}) : {};
const readingColumns =
  's.policy_revision,s.next_input_seq,m.role,m.history_grant,m.history_from_input_seq';
const positionOf = (row: Row) =>
  activeReadingPosition(
    String(row.role),
    {
      historyGrant: Number(row.history_grant) === 1,
      historyFromInputSeq:
        row.history_from_input_seq === null ? null : Number(row.history_from_input_seq)
    },
    Number(row.next_input_seq)
  );
const projectJoin = (owner: ProjectOwner | null) =>
  owner
    ? `LEFT JOIN project_sessions ps ON ps.session_id=s.id AND ps.tenant_id=s.tenant_id
       LEFT JOIN projects p ON p.id=ps.project_id AND p.tenant_id=s.tenant_id AND p.owner_user_id=m.principal_id
         AND p.${owner.column}=? AND p.lifecycle<>'deleted'`
    : '';

function match(
  session: Candidate,
  query: string,
  kind: string,
  audience: SessionAudience,
  seq: number,
  payload: Record<string, unknown>
) {
  if (
    seq <= session.newest ||
    (kind !== 'user_message' && kind !== 'agent_message') ||
    audienceRank(audience) === undefined ||
    !contentVisible(session.position, audience, contentSourceInputSeq(payload)) ||
    itemInRecovery(session.recovery, payload, seq)
  )
    return;
  const text = payload.text ?? (kind === 'user_message' ? payload.excerpt : undefined);
  if (typeof text !== 'string') return;
  const lower = text.toLowerCase();
  let at = lower.indexOf(query);
  if (at < 0) return;
  // Lowercasing can expand a letter. Keep both ends of the window on original code points.
  if (text.length !== lower.length) {
    let original = 0;
    let folded = 0;
    for (const point of text) {
      folded += point.toLowerCase().length;
      if (folded > at) break;
      original += point.length;
    }
    at = original;
  }
  const before = Array.from(text.slice(Math.max(0, at - 120), at)).slice(-60);
  session.hit.excerpt = before
    .concat(Array.from(text.slice(at, at + 360)))
    .slice(0, 180)
    .join('');
  session.newest = seq;
}

const offsetJoin = (id: string) => `LEFT JOIN session_projection_offsets o ON o.session_id=${id}
  AND o.source_kind='session' AND o.source_event_id='log' AND o.projection_kind='items'`;
const unkeyedMessage = `e.item_id IS NULL AND e.type IN
  ('input.accepted','history.user_message','history.agent_message','agent.message.committed')`;
const messageState = `,(SELECT e.payload FROM session_events e WHERE e.session_id=s.id
    AND e.type='session.conversation_restored' ORDER BY e.seq DESC LIMIT 1) AS restored,
  (EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id AND e.seq>COALESCE(o.durable_offset,-1))
    OR EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id AND ${unkeyedMessage})) AS has_tail`;

/** Searches the same semantic messages as the timeline, including a projection's unprocessed tail. */
export class SqlSessionSearch {
  constructor(
    private readonly projects: Pick<SqlProjects, 'engine' | 'ownership'>,
    private readonly workspaceId: string,
    private readonly includeProjectNames = true
  ) {}

  /** One owner-scoped snapshot. Only a settled reply with its published message
   * identity can supply assistant text. Never open model or tool receipts here. */
  async recentPreviews(actor: ProjectActor, ids: readonly string[]) {
    const previews = new Map<string, { preview: string; inputPreview?: string }>();
    if (!ids.length) return previews;
    const { rows } = await this.projects.engine.query(
      `SELECT s.id,${readingColumns},e.type,e.seq,e.audience,
         e.payload->'inputSeq' AS input_seq,e.payload->'sourceInputSeq' AS source_input_seq,
         e.payload->'answeringInputSeq' AS answering_input_seq,
         (SELECT x.payload->'recovery'->'ranges' FROM session_events x
          WHERE x.session_id=s.id AND x.type='session.conversation_restored'
          ORDER BY x.seq DESC LIMIT 1) AS ranges,
         SUBSTR(CASE WHEN e.type='input.accepted' THEN e.payload->>'excerpt'
                     ELSE r.output END,1,160) AS preview
       FROM sessions s
       JOIN session_memberships m ON ${activeHumanMemberSql} AND m.principal_id=?
       JOIN session_events e ON e.session_id=s.id AND e.seq IN (
         (SELECT seq FROM session_events WHERE session_id=s.id AND type='input.accepted'
          AND actor_type='human' AND payload->>'origin' IS NULL ORDER BY seq DESC LIMIT 1),
         (SELECT seq FROM session_events WHERE session_id=s.id AND type='agent.message.committed'
          ORDER BY seq DESC LIMIT 1))
       LEFT JOIN agent_runs r ON e.type='agent.message.committed' AND e.source_kind='run'
         AND e.actor_type='agent' AND e.payload->>'status'='succeeded'
         AND CAST(e.payload->>'outputLength' AS BIGINT)>0
         AND r.id=e.source_id AND r.tenant_id=s.tenant_id AND r.session_id=s.id
         AND r.status='succeeded' AND r.run_role IN ('root','continuation')
         AND EXISTS (SELECT 1 FROM session_events t WHERE t.session_id=s.id
           AND t.source_kind='run' AND t.source_id=r.id AND t.type='run.settled'
           AND t.source_event_id='run:'||r.id||':settled' AND t.payload->>'resultItemId'=e.item_id)
       WHERE s.tenant_id=? AND ${ordinarySessionSql} AND s.owner_type='human'
         AND s.owner_id=m.principal_id AND s.id IN (${marks(ids)})
       ORDER BY e.seq DESC`,
      [actor.userId, actor.tenantId, this.workspaceId, ...ids]
    );
    for (const row of rows) {
      const id = String(row.id);
      if (typeof row.preview !== 'string') continue;
      const payload = {
        inputSeq: JSON.parse(String(row.input_seq ?? 'null')),
        sourceInputSeq: JSON.parse(String(row.source_input_seq ?? 'null')),
        answeringInputSeq: JSON.parse(String(row.answering_input_seq ?? 'null'))
      };
      const audience = row.audience as SessionAudience;
      if (
        audienceRank(audience) === undefined ||
        !contentVisible(positionOf(row), audience, contentSourceInputSeq(payload)) ||
        (row.ranges &&
          itemInRecovery(
            { version: 1, ranges: JSON.parse(String(row.ranges)) },
            payload,
            Number(row.seq)
          ))
      )
        continue;
      const preview = row.preview.replace(/\s+/gu, ' ').trim();
      if (!preview) continue;
      const message = previews.get(id) ?? { preview };
      if (row.type === 'input.accepted') message.inputPreview = preview;
      previews.set(id, message);
    }
    return previews;
  }

  async sessions(actor: ProjectActor, query: string, take: number): Promise<SessionSearchHit[]> {
    if (take <= 0) return [];
    const owner = this.includeProjectNames ? await this.projects.ownership(actor) : null;
    const needle = query.toLowerCase();
    const titles: Result[] = [];
    const messages: Result[] = [];
    let after: [string, string, string] | null = null;
    while (titles.length < take) {
      const rows: Row[] = (
        await this.projects.engine.query(
          `SELECT s.id,s.title,s.title_source,s.updated_at,${readingColumns},
            CAST(s.updated_at AS TEXT) AS page_at, ${owner ? 'p.name' : 'NULL'} AS location
            ${needle ? messageState : ''}
          FROM sessions s
          JOIN session_memberships m ON ${activeHumanMemberSql} AND m.principal_id=?
          ${needle ? offsetJoin('s.id') : ''}
          ${projectJoin(owner)}
          WHERE s.tenant_id=? AND ${ordinarySessionSql}
            ${after ? 'AND (s.updated_at<? OR (s.updated_at=? AND s.id>?))' : ''}
          ORDER BY s.updated_at DESC,s.id LIMIT ?`,
          [
            actor.userId,
            ...(owner ? [owner.id] : []),
            actor.tenantId,
            this.workspaceId,
            ...(after ?? []),
            needle ? SESSION_PAGE : Math.min(SESSION_PAGE, take - titles.length)
          ]
        )
      ).rows;
      const candidates = new Map<string, Candidate>();
      for (const row of rows) {
        const position = positionOf(row);
        const title = visibleSessionTitle(
          String(row.title),
          row.title_source,
          position.historyFromInputSeq
        );
        const location = String(row.location ?? '');
        const byTitle =
          !needle ||
          title.toLowerCase().includes(needle) ||
          location.toLowerCase().includes(needle);
        const hit: SessionSearchHit = {
          id: String(row.id),
          kind: 'session',
          title,
          location,
          updated_at: new Date(String(row.updated_at)),
          matched_field: byTitle ? 'title' : 'content',
          excerpt: ''
        };
        const result = {
          hit,
          policyRevision: Number(row.policy_revision),
          position
        };
        if (byTitle) titles.push(result);
        if (needle && (byTitle || titles.length + messages.length < take))
          candidates.set(hit.id, {
            ...result,
            recovery: payloadOf(row.restored).recovery as ConversationRecovery | undefined,
            hasTail: Number(row.has_tail) === 1,
            newest: -1
          });
        if (titles.length >= take) break;
      }
      if (titles.length + messages.length >= take) {
        for (const [id, session] of candidates)
          if (session.hit.matched_field === 'content') candidates.delete(id);
      }
      if (candidates.size) {
        await this.searchMessages(
          actor.tenantId,
          candidates,
          needle,
          take - titles.length - messages.length
        );
        for (const { hit, policyRevision, position } of candidates.values())
          if (hit.matched_field === 'content' && hit.excerpt)
            messages.push({ hit, policyRevision, position });
      }
      if (rows.length < SESSION_PAGE) break;
      const last = rows.at(-1)!;
      after = [String(last.page_at), String(last.page_at), String(last.id)];
    }
    return this.currentHits(actor, [...titles, ...messages].slice(0, take));
  }

  // A membership change or conversation recovery advances the session policy revision.
  // A scan can span many reads, so recheck only the rows about to leave the store.
  private async currentHits(actor: ProjectActor, results: Result[]): Promise<SessionSearchHit[]> {
    const owner = results.some(({ hit }) => hit.location)
      ? await this.projects.ownership(actor)
      : null;
    const visible: SessionSearchHit[] = [];
    for (let start = 0; start < results.length; start += SESSION_PAGE) {
      const batch = results.slice(start, start + SESSION_PAGE);
      const ids = batch.map(({ hit }) => hit.id);
      const { rows } = await this.projects.engine.query(
        `SELECT s.id,s.title,s.title_source,${readingColumns},${owner ? 'p.name' : 'NULL'} AS location
         FROM sessions s
         JOIN session_memberships m ON ${activeHumanMemberSql} AND m.principal_id=?
         ${projectJoin(owner)}
         WHERE s.tenant_id=? AND ${ordinarySessionSql} AND s.id IN (${marks(ids)})`,
        [actor.userId, ...(owner ? [owner.id] : []), actor.tenantId, this.workspaceId, ...ids]
      );
      const current = new Map(rows.map((row) => [String(row.id), row]));
      for (const { hit, policyRevision, position } of batch) {
        const row = current.get(hit.id);
        if (!row || Number(row.policy_revision) !== policyRevision) continue;
        if (hit.location && hit.location !== row.location) continue;
        const now = positionOf(row);
        if (
          hit.title !==
          visibleSessionTitle(String(row.title), row.title_source, now.historyFromInputSeq)
        )
          continue;
        if (
          position.audience === now.audience &&
          position.historyFromInputSeq === now.historyFromInputSeq
        )
          visible.push(hit);
      }
    }
    return visible;
  }

  private async searchMessages(
    tenantId: string,
    sessions: Map<string, Candidate>,
    query: string,
    needed: number
  ) {
    const ids = [...sessions.keys()];
    const tail = ids.filter((id) => sessions.get(id)!.hasTail);
    const revised = tail.length > 0 && (await this.searchTail(tenantId, sessions, query, tail));
    let remaining = ids;
    let cursor: [number, string] | null = null;
    while (remaining.length) {
      const rows: Row[] = (
        await this.projects.engine.query(
          `SELECT i.id,i.session_id,i.kind,i.audience,i.through_seq,i.payload FROM session_items i
          WHERE i.tenant_id=? AND i.session_id IN (${marks(remaining)})
            AND i.kind IN ('user_message','agent_message')
            ${
              revised
                ? `AND NOT EXISTS (SELECT 1 FROM session_events e ${offsetJoin('e.session_id')}
              WHERE e.session_id=i.session_id AND e.item_id=i.id
              AND e.seq>i.through_seq AND e.seq>COALESCE(o.durable_offset,-1))`
                : ''
            }
            ${cursor ? 'AND (i.through_seq,i.id)<(?,?)' : ''}
          ORDER BY i.through_seq DESC,i.id DESC LIMIT ?`,
          [tenantId, ...remaining, ...(cursor ?? []), MESSAGE_PAGE]
        )
      ).rows;
      for (const row of rows) {
        const session = sessions.get(String(row.session_id))!;
        const seq = Number(row.through_seq);
        if (session.newest < seq)
          match(
            session,
            query,
            String(row.kind),
            row.audience as SessionAudience,
            seq,
            payloadOf(row.payload)
          );
      }
      if (rows.length < MESSAGE_PAGE) break;
      const last = rows.at(-1)!;
      const seq = Number(last.through_seq);
      let slots = needed;
      remaining = ids.filter((id) => {
        const session = sessions.get(id)!;
        if (session.hit.matched_field === 'content') {
          if (slots <= 0) return false;
          if (session.hit.excerpt) slots--;
        }
        return session.newest < seq;
      });
      cursor = [seq, String(last.id)];
    }
  }

  // Fold revisions together before considering a hit. A newer revision can replace text or narrow
  // its audience. The read path must never advance the durable projection watermark.
  private async searchTail(
    tenantId: string,
    sessions: Map<string, Candidate>,
    query: string,
    ids: string[]
  ) {
    let cursor: [string, string, number] | null = null;
    let sessionId = '';
    let itemId: string | null = null;
    let item: RebuiltItem | undefined;
    let revised = false;
    const finish = () => {
      if (item)
        match(
          sessions.get(sessionId)!,
          query,
          item.kind,
          item.audience,
          item.throughSeq,
          item.payload
        );
    };
    for (;;) {
      const rows: Row[] = (
        await this.projects.engine.query(
          `SELECT e.*,i.kind AS base_kind,i.through_seq AS base_seq,i.payload AS base_payload,
            i.revision AS base_revision,i.audience AS base_audience,i.parent_item_id AS base_parent
          FROM session_events e ${offsetJoin('e.session_id')}
          LEFT JOIN session_items i ON i.session_id=e.session_id AND i.id=e.item_id AND i.tenant_id=?
          WHERE e.session_id IN (${marks(ids)})
            AND ((e.item_id<>'' AND e.seq>COALESCE(o.durable_offset,-1)
              AND e.seq>COALESCE(i.through_seq,-1))
              OR (${unkeyedMessage}))
            ${cursor ? "AND (e.session_id,COALESCE(e.item_id,''),e.seq)>(?,?,?)" : ''}
          ORDER BY e.session_id,COALESCE(e.item_id,''),e.seq LIMIT ?`,
          [tenantId, ...ids, ...(cursor ?? []), MESSAGE_PAGE]
        )
      ).rows;
      for (const row of rows) {
        const event = mapEventRow(row);
        if (!event.itemId) {
          // Early inputs had no item identity and never acquired a projection row.
          match(
            sessions.get(event.sessionId)!,
            query,
            event.type === 'history.user_message' || event.type === 'input.accepted'
              ? 'user_message'
              : 'agent_message',
            event.audience ?? 'members',
            event.seq,
            (event.payload ?? {}) as Record<string, unknown>
          );
          continue;
        }
        if (sessionId !== event.sessionId || itemId !== event.itemId) {
          finish();
          sessionId = event.sessionId;
          itemId = event.itemId;
          item =
            row.base_seq === null
              ? undefined
              : {
                  itemId,
                  kind: row.base_kind as RebuiltItem['kind'],
                  parentItemId: row.base_parent as string | null,
                  audience: row.base_audience as SessionAudience,
                  throughSeq: Number(row.base_seq),
                  revision: Number(row.base_revision),
                  payload: payloadOf(row.base_payload)
                };
          if (item) revised = true;
        }
        const fold = sessionItemFold(event);
        if (fold) item = foldProjectedItem(item, fold) ?? item;
      }
      if (rows.length < MESSAGE_PAGE) break;
      const last = rows.at(-1)!;
      cursor = [String(last.session_id), String(last.item_id ?? ''), Number(last.seq)];
    }
    finish();
    return revised;
  }
}
