import type { EngineValue, StorageEngine } from '@keeco/storage';

import { type MatterFact } from './facts.js';

import {
  MatterError,
  matterUnavailable,
  defaultMatterWorkspaceFields,
  validateCollaborationMatterBinding,
  validateMatter,
  type CollaborationMatterBinding,
  type Matter,
  type MatterActor,
  type MatterAggregates,
  type MatterContextRecord,
  type MatterEvent,
  type MatterMemberBrief,
  type MatterMemberRecord,
  type MatterMemoryView,
  type MatterPriority,
  type MatterQueryFilter,
  type MatterStage,
  type MatterStats,
  type MatterSummary,
  type MatterWorkspaceFields
} from './types.js';

type Row = Record<string, EngineValue>;
type Cell = EngineValue | undefined;

function notFound(): MatterError {
  return new MatterError('resource_not_found', 'Resource not found.');
}

function mapMatterError(error: unknown): never {
  if (error instanceof MatterError) throw error;
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case '23505':
      throw new MatterError('resource_conflict', 'Resource already exists.');
    case '23503':
      throw new MatterError(
        'reference_conflict',
        'Related resource conflicts with this operation.'
      );
    case '23514':
      throw new MatterError('constraint_violation', 'Resource violates a data constraint.');
    case '40001':
      throw new MatterError(
        'transaction_retry_required',
        'The operation could not be completed. Please retry.'
      );
    case '57014':
      throw new MatterError('query_canceled', 'The operation was canceled or timed out.');
    default:
      throw new MatterError('database_error', 'A database operation failed.');
  }
}

const MATTER_COLUMNS = `matter.id,matter.tenant_id,matter.kind,matter.title,
  matter.description,matter.fact_revision,
  matter.accountable_owner_type,matter.accountable_owner_id,
  matter.business_object_refs,matter.policy_refs,
  matter.closure_policy_ref,matter.state,
  matter.created_at,matter.updated_at,matter.row_version`;

/** The actor's active human membership; every read below is limited to it. */
const ACTIVE_MEMBER = `member.tenant_id=matter.tenant_id AND member.matter_id=matter.id
  AND member.principal_type='human' AND member.principal_id=? AND member.status='active'`;

const SELECT_ACCESSIBLE_MATTERS_SQL = `SELECT ${MATTER_COLUMNS}
FROM matters matter
JOIN matter_members member ON ${ACTIVE_MEMBER}
WHERE matter.tenant_id=?
ORDER BY matter.updated_at DESC,matter.id DESC
LIMIT ?`;

const SELECT_ACCESSIBLE_MATTER_SQL = `SELECT ${MATTER_COLUMNS}
FROM matters matter
JOIN matter_members member ON ${ACTIVE_MEMBER}
WHERE matter.tenant_id=? AND matter.id=?`;

const LIST_MATTER_MEMBERS_SQL = `SELECT
  member.matter_id,member.principal_type,member.principal_id,member.role,member.status,
  member.added_by_type,member.added_by_id,member.joined_at,member.left_at,member.row_version
FROM matter_members member
WHERE member.tenant_id=? AND member.matter_id=?
  AND EXISTS(
    SELECT 1 FROM matter_members requester
    WHERE requester.tenant_id=member.tenant_id AND requester.matter_id=member.matter_id
      AND requester.principal_type='human' AND requester.principal_id=?
      AND requester.status='active'
  )
ORDER BY CASE member.status WHEN 'active' THEN 0 ELSE 1 END,
  CASE member.role WHEN 'owner' THEN 0 ELSE 1 END,member.joined_at,member.principal_id
LIMIT 100`;

const WORKSPACE_COLUMNS = `matter.priority,matter.external,matter.tags,matter.due_at,matter.stages,matter.stage_key,
  COALESCE((SELECT count(*) FROM matter_message_assignments assignment
    WHERE assignment.tenant_id=matter.tenant_id AND assignment.matter_id=matter.id
      AND assignment.superseded_at IS NULL),0) AS discussion_count,
  COALESCE((SELECT count(*) FROM matter_facts fact
    WHERE fact.tenant_id=matter.tenant_id AND fact.matter_id=matter.id
      AND fact.kind='todo'
      AND fact.validity IN ('effective','pending_verification','candidate')),0) AS todo_count,
  COALESCE((SELECT count(*) FROM matter_facts fact
    WHERE fact.tenant_id=matter.tenant_id AND fact.matter_id=matter.id
      AND fact.validity IN ('candidate','pending_verification')),0) AS pending_count`;

const COLLABORATION_MATTER_CONTEXT_SQL = `SELECT
  ${MATTER_COLUMNS},
  ${WORKSPACE_COLUMNS},
  COALESCE(NULLIF(owner_user.display_name,''),'') AS owner_display,
  binding.id AS binding_id,binding.tenant_id AS binding_tenant_id,
  binding.session_id AS binding_collaboration_id,binding.matter_id AS binding_matter_id,
  binding.created_by_type AS binding_created_by_type,
  binding.created_by_id AS binding_created_by_id,
  binding.created_at AS binding_created_at,
  (SELECT COUNT(*)
    FROM matter_goal_bindings goal_binding
    JOIN matter_goal_binding_revisions goal_revision
      ON goal_revision.tenant_id=goal_binding.tenant_id
     AND goal_revision.id=goal_binding.current_revision_id
    WHERE goal_binding.tenant_id=matter.tenant_id
      AND goal_binding.matter_id=matter.id
      AND goal_revision.state='active'
      AND goal_revision.effective_from <= ?
      AND (goal_revision.effective_until IS NULL OR goal_revision.effective_until > ?)
  ) AS active_goal_bindings
FROM sessions collaboration
JOIN session_memberships collaboration_member
  ON collaboration_member.session_id=collaboration.id AND collaboration_member.tenant_id=collaboration.tenant_id
JOIN session_matter_bindings binding
  ON binding.tenant_id=collaboration.tenant_id
 AND binding.session_id=collaboration.id AND binding.state='active'
JOIN matters matter
  ON matter.tenant_id=binding.tenant_id AND matter.id=binding.matter_id
JOIN matter_members member ON ${ACTIVE_MEMBER}
LEFT JOIN identity_users owner_user
  ON owner_user.tenant_id=matter.tenant_id AND owner_user.id=matter.accountable_owner_id
WHERE collaboration.tenant_id=? AND collaboration.id=?
  AND collaboration_member.principal_type='human'
  AND collaboration_member.principal_id=?
  AND collaboration_member.status='active'
ORDER BY binding.created_at,binding.id`;

const READ_MATTER_MEMORY_SQL = `SELECT matter.id,
  COALESCE(memory.content,'') AS content,
  COALESCE(memory.revision,0) AS revision,
  COALESCE(memory.updated_by_id,'') AS updated_by_id,
  COALESCE(memory.updated_at,matter.created_at) AS updated_at,
  member.role,matter.state
FROM matters matter
JOIN matter_members member ON ${ACTIVE_MEMBER}
LEFT JOIN matter_memories memory ON memory.tenant_id=matter.tenant_id AND memory.matter_id=matter.id
WHERE matter.tenant_id=? AND matter.id=?`;

const MATTER_EVENTS_SQL = `SELECT event.event_id,event.matter_id,event.event_type,event.sequence,
  event.actor_type,event.actor_id,event.payload,event.created_at
FROM matter_events event
WHERE event.tenant_id=? AND event.matter_id=? AND event.sequence>?
  AND EXISTS (SELECT 1 FROM matter_members member
    WHERE member.tenant_id=event.tenant_id AND member.matter_id=event.matter_id
      AND member.principal_type='human' AND member.principal_id=? AND member.status='active')
ORDER BY event.sequence LIMIT ?`;

const MATTER_STATS_SQL = `SELECT
  COALESCE(SUM(CASE WHEN matter.state IN ('active','blocked')
    AND matter.accountable_owner_id=?
    AND (EXISTS (
      SELECT 1 FROM matter_facts fact
      WHERE fact.tenant_id=matter.tenant_id AND fact.matter_id=matter.id
        AND fact.validity IN ('candidate','pending_verification'))
      OR (matter.due_at IS NOT NULL AND matter.due_at < ?)) THEN 1 ELSE 0 END),0) AS needs_action,
  COALESCE(SUM(CASE WHEN matter.state='active' THEN 1 ELSE 0 END),0) AS in_progress,
  COALESCE(SUM(CASE WHEN matter.state='blocked' THEN 1 ELSE 0 END),0) AS waiting,
  COALESCE(SUM(CASE WHEN matter.state='completed' AND matter.updated_at >= ?
    THEN 1 ELSE 0 END),0) AS completed_recent
FROM matters matter
JOIN matter_members member ON ${ACTIVE_MEMBER}
WHERE matter.tenant_id=?`;

const ACCESSIBLE_MATTER_SUMMARY_SQL = `SELECT
  ${MATTER_COLUMNS},
  COALESCE(NULLIF(owner.display_name,''),'成员信息不可用') AS owner_display,
  ${WORKSPACE_COLUMNS}
FROM matters matter
JOIN matter_members member ON ${ACTIVE_MEMBER}
LEFT JOIN identity_users owner
  ON owner.tenant_id=matter.tenant_id AND owner.id=matter.accountable_owner_id
WHERE matter.tenant_id=?`;

const QUERY_ACCESSIBLE_MATTERS_SQL = `${ACCESSIBLE_MATTER_SUMMARY_SQL}
  AND (?='all' OR (?='owned' AND matter.accountable_owner_id=?)
    OR (?='participating' AND matter.accountable_owner_id<>?))
  AND (?='' OR matter.state=?)
  AND (?='' OR lower(matter.title || ? || matter.description) LIKE ('%' || lower(?) || '%') ESCAPE '\\')
  AND (CAST(? AS TEXT) IS NULL OR matter.updated_at<? OR (matter.updated_at=? AND matter.id<?))
ORDER BY matter.updated_at DESC,matter.id DESC
LIMIT ?`;

const GET_ACCESSIBLE_MATTER_SUMMARY_SQL = `${ACCESSIBLE_MATTER_SUMMARY_SQL} AND matter.id=?`;

const LOAD_MATTER_FACTS_SQL = `SELECT f.fact_id,f.matter_id,f.kind,f.fact_key,f.value,f.summary,
  f.source_ref,f.occurred_at,f.recorded_at,f.revision,f.validity,
  f.supersedes,f.recorded_by_type,f.recorded_by_id
FROM matter_facts f
JOIN matter_members member
  ON member.tenant_id=f.tenant_id AND member.matter_id=f.matter_id
    AND member.principal_type='human' AND member.principal_id=?
    AND member.status='active'
WHERE f.tenant_id=? AND f.matter_id=?
ORDER BY f.recorded_at,f.fact_id`;

const ID_BATCH = 500;

function date(value: Cell): Date {
  return new Date(String(value));
}

function optionalDate(value: Cell): Date | null {
  return value === null || value === undefined ? null : date(value);
}

function jsonValue(value: Cell): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function jsonArray<T>(value: Cell): T[] {
  return jsonValue(value) as T[];
}

/** `->>` of a JSON value: a string as itself, anything else but null as its JSON text. */
function jsonText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function rowToFact(row: Row, tenantId: string): MatterFact {
  const value = jsonValue(row['value']);
  return {
    id: String(row['fact_id']),
    tenantId,
    matterId: String(row['matter_id']),
    kind: row['kind'] as MatterFact['kind'],
    key: String(row['fact_key']),
    value: value === null ? undefined : value,
    summary: String(row['summary']),
    sourceRef: String(row['source_ref']),
    occurredAt: date(row['occurred_at']),
    recordedAt: date(row['recorded_at']),
    revision: Number(row['revision']),
    validity: row['validity'] as MatterFact['validity'],
    supersedes: String(row['supersedes']),
    recordedBy: { type: row['recorded_by_type'] as 'human', id: String(row['recorded_by_id']) }
  };
}

function rowToMatter(row: Row): Matter {
  const item: Matter = {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    kind: String(row['kind']),
    title: String(row['title']),
    description: String(row['description']),
    factRevision: Number(row['fact_revision']),
    accountableOwner: {
      type: row['accountable_owner_type'] as 'human',
      id: String(row['accountable_owner_id'])
    },
    businessObjectRefs: jsonArray<string>(row['business_object_refs']),
    policyRefs: jsonArray<string>(row['policy_refs']),
    closurePolicyRef: String(row['closure_policy_ref']),
    state: row['state'] as Matter['state'],
    createdAt: date(row['created_at']),
    updatedAt: date(row['updated_at']),
    rowVersion: Number(row['row_version'])
  };
  if (!validateMatter(item)) throw matterUnavailable();
  return item;
}

function rowToMember(row: Row): MatterMemberRecord {
  return {
    matterId: String(row['matter_id']),
    principal: { type: row['principal_type'] as 'human', id: String(row['principal_id']) },
    role: row['role'] as MatterMemberRecord['role'],
    status: String(row['status']),
    addedBy: { type: row['added_by_type'] as 'human', id: String(row['added_by_id']) },
    joinedAt: date(row['joined_at']),
    leftAt: optionalDate(row['left_at']),
    rowVersion: Number(row['row_version'])
  };
}

function rowToBinding(row: Row): CollaborationMatterBinding {
  const binding: CollaborationMatterBinding = {
    id: String(row['binding_id']),
    tenantId: String(row['binding_tenant_id']),
    collaborationId: String(row['binding_collaboration_id']),
    matterId: String(row['binding_matter_id']),
    createdBy: {
      type: row['binding_created_by_type'] as 'human',
      id: String(row['binding_created_by_id'])
    },
    createdAt: date(row['binding_created_at'])
  };
  if (!validateCollaborationMatterBinding(binding)) throw matterUnavailable();
  return binding;
}

function buildWorkspaceFields(row: Row): MatterWorkspaceFields {
  const fields = defaultMatterWorkspaceFields();
  const priority = row['priority'] as MatterPriority;
  fields.priority = priority === ('' as MatterPriority) ? 'normal' : priority;
  fields.external = Boolean(row['external']);
  fields.dueAt = optionalDate(row['due_at']);
  fields.stageKey = String(row['stage_key']);
  fields.tags = jsonArray<string>(row['tags']);
  fields.stages = jsonArray<MatterStage>(row['stages']);
  return fields;
}

function progressSummary(payload: Cell): string {
  if (payload === null || payload === undefined) return '';
  try {
    const parsed = jsonValue(payload) as { summary?: unknown } | null;
    return typeof parsed?.summary === 'string' ? parsed.summary : '';
  } catch {
    return '';
  }
}

interface MatterDetails {
  readonly progress: Map<string, Row>;
  readonly members: Map<string, MatterMemberBrief[]>;
}

function rowToAggregates(row: Row, details: MatterDetails): MatterAggregates {
  const id = String(row['id']);
  const members = details.members.get(id) ?? [];
  const progress = details.progress.get(id);
  return {
    discussionCount: Number(row['discussion_count']),
    openTodoCount: Number(row['todo_count']),
    pendingDecisionCount: Number(row['pending_count']),
    memberCount: members.length,
    members,
    latestProgress: progress
      ? {
          type: String(progress['event_type']),
          actorName: String(progress['actor_name']),
          summary: progressSummary(progress['payload']),
          at: date(progress['created_at'])
        }
      : null
  };
}

function rowToSummary(row: Row, details: MatterDetails): MatterSummary {
  return {
    matter: rowToMatter(row),
    ownerDisplayName: String(row['owner_display']),
    workspace: buildWorkspaceFields(row),
    aggregates: rowToAggregates(row, details)
  };
}

interface EvidenceApplication {
  readonly matterId?: unknown;
  readonly reasons?: unknown;
}

/**
 * Read-only access to the retired Matter tables. Every read is limited to
 * matters the actor is an active human member of, and an event payload never
 * names another matter the actor is not an active member of.
 */
export class MatterHistoryStore {
  constructor(private readonly engine: StorageEngine) {}

  private async rows(sql: string, params: readonly EngineValue[]): Promise<Row[]> {
    try {
      return (await this.engine.query(sql, params)).rows;
    } catch (error) {
      mapMatterError(error);
    }
  }

  /** Latest event and active human members of matters the caller already authorized. */
  private async details(tenantId: string, matterIds: readonly string[]): Promise<MatterDetails> {
    const progress = new Map<string, Row>();
    const members = new Map<string, MatterMemberBrief[]>();
    const ids = [...new Set(matterIds)];
    for (let start = 0; start < ids.length; start += ID_BATCH) {
      const batch = ids.slice(start, start + ID_BATCH);
      const latest = await this.rows(
        `SELECT event.matter_id,event.event_type,event.payload,event.created_at,
           COALESCE(NULLIF(actor.display_name,''),'') AS actor_name
         FROM matter_events event
         LEFT JOIN identity_users actor ON actor.tenant_id=event.tenant_id AND actor.id=event.actor_id
         WHERE event.tenant_id=? AND event.matter_id IN (${placeholders(batch.length)})
           AND event.sequence=(SELECT MAX(newest.sequence) FROM matter_events newest
             WHERE newest.tenant_id=event.tenant_id AND newest.matter_id=event.matter_id)`,
        [tenantId, ...batch]
      );
      for (const row of latest) progress.set(String(row['matter_id']), row);
      const briefs = await this.rows(
        `SELECT brief_member.matter_id,brief_member.principal_id,brief_member.role,
           COALESCE(NULLIF(brief_user.display_name,''),'成员') AS name
         FROM matter_members brief_member
         LEFT JOIN identity_users brief_user
           ON brief_user.tenant_id=brief_member.tenant_id AND brief_user.id=brief_member.principal_id
         WHERE brief_member.tenant_id=? AND brief_member.matter_id IN (${placeholders(batch.length)})
           AND brief_member.principal_type='human' AND brief_member.status='active'
         ORDER BY brief_member.matter_id,brief_member.joined_at,brief_member.principal_id`,
        [tenantId, ...batch]
      );
      for (const row of briefs) {
        const id = String(row['matter_id']);
        const list = members.get(id) ?? [];
        list.push({
          id: String(row['principal_id']),
          displayName: String(row['name']) || '成员',
          role: String(row['role'])
        });
        members.set(id, list);
      }
    }
    return { progress, members };
  }

  private async summaries(actor: MatterActor, rows: Row[]): Promise<MatterSummary[]> {
    const details = await this.details(
      actor.tenantId,
      rows.map((row) => String(row['id']))
    );
    return rows.map((row) => rowToSummary(row, details));
  }

  /** The matters among `ids` the actor is an active human member of. */
  private async memberOf(actor: MatterActor, ids: ReadonlySet<string>): Promise<Set<string>> {
    const all = [...ids];
    const found = new Set<string>();
    for (let start = 0; start < all.length; start += ID_BATCH) {
      const batch = all.slice(start, start + ID_BATCH);
      for (const row of await this.rows(
        `SELECT matter_id FROM matter_members
         WHERE tenant_id=? AND principal_type='human' AND principal_id=? AND status='active'
           AND matter_id IN (${placeholders(batch.length)})`,
        [actor.tenantId, actor.userId, ...batch]
      ))
        found.add(String(row['matter_id']));
    }
    return found;
  }

  async goalBindings(actor: MatterActor, matterId: string) {
    await this.getAccessible(actor, matterId);
    const rows = await this.rows(
      'SELECT id,matter_id,goal_id,current_revision_id,row_version FROM matter_goal_bindings WHERE tenant_id=? AND matter_id=? ORDER BY created_at,id',
      [actor.tenantId, matterId]
    );
    return rows.map((row) => ({
      bindingId: String(row['id']),
      matterId: String(row['matter_id']),
      goalId: String(row['goal_id']),
      currentRevisionId: String(row['current_revision_id']),
      rowVersion: Number(row['row_version'])
    }));
  }
  async loadMatterFacts(actor: MatterActor, matterId: string): Promise<MatterFact[]> {
    const rows = await this.rows(LOAD_MATTER_FACTS_SQL, [actor.userId, actor.tenantId, matterId]);
    return rows.map((row) => rowToFact(row, actor.tenantId));
  }
  async listAccessible(actor: MatterActor, limit: number): Promise<Matter[]> {
    const rows = await this.rows(SELECT_ACCESSIBLE_MATTERS_SQL, [
      actor.userId,
      actor.tenantId,
      limit
    ]);
    return rows.map(rowToMatter);
  }
  async getAccessible(actor: MatterActor, matterId: string): Promise<Matter> {
    const [row] = await this.rows(SELECT_ACCESSIBLE_MATTER_SQL, [
      actor.userId,
      actor.tenantId,
      matterId
    ]);
    if (!row) throw notFound();
    return rowToMatter(row);
  }
  async listMembers(actor: MatterActor, matterId: string): Promise<MatterMemberRecord[]> {
    const rows = await this.rows(LIST_MATTER_MEMBERS_SQL, [actor.tenantId, matterId, actor.userId]);
    return rows.map(rowToMember);
  }
  async collaborationContext(
    actor: MatterActor,
    collaborationId: string
  ): Promise<MatterContextRecord[]> {
    const now = new Date().toISOString();
    const rows = await this.rows(COLLABORATION_MATTER_CONTEXT_SQL, [
      now,
      now,
      actor.userId,
      actor.tenantId,
      collaborationId,
      actor.userId
    ]);
    const summaries = await this.summaries(actor, rows);
    return rows.map((row, index): MatterContextRecord => {
      const summary = summaries[index]!;
      return {
        matter: summary.matter,
        binding: rowToBinding(row),
        activeGoalBindings: Number(row['active_goal_bindings']),
        ownerDisplayName: summary.ownerDisplayName,
        workspace: summary.workspace,
        aggregates: summary.aggregates
      };
    });
  }
  async queryAccessible(actor: MatterActor, filter: MatterQueryFilter): Promise<MatterSummary[]> {
    const after = filter.after ? filter.after.updatedAt.toISOString() : null;
    const rows = await this.rows(QUERY_ACCESSIBLE_MATTERS_SQL, [
      actor.userId,
      actor.tenantId,
      filter.relationship,
      filter.relationship,
      actor.userId,
      filter.relationship,
      actor.userId,
      filter.state,
      filter.state,
      filter.keyword,
      '\n',
      filter.keyword.replace(/[\\%_]/g, (char) => `\\${char}`),
      after,
      after,
      after,
      filter.after ? filter.after.id : '',
      filter.limit
    ]);
    return this.summaries(actor, rows);
  }
  async getAccessibleSummary(actor: MatterActor, matterId: string): Promise<MatterSummary> {
    const rows = await this.rows(GET_ACCESSIBLE_MATTER_SUMMARY_SQL, [
      actor.userId,
      actor.tenantId,
      matterId
    ]);
    if (!rows[0]) throw notFound();
    return (await this.summaries(actor, rows))[0]!;
  }
  async readMemory(actor: MatterActor, matterId: string): Promise<MatterMemoryView> {
    const [row] = await this.rows(READ_MATTER_MEMORY_SQL, [actor.userId, actor.tenantId, matterId]);
    if (!row) throw notFound();
    return {
      memory: {
        matterId: String(row['id']),
        text: String(row['content']),
        revision: Number(row['revision']),
        updatedBy: String(row['updated_by_id']),
        updatedAt: date(row['updated_at'])
      },
      canEdit:
        ['owner', 'contributor'].includes(String(row['role'])) &&
        !['completed', 'cancelled'].includes(String(row['state']))
    };
  }
  async events(
    actor: MatterActor,
    matterId: string,
    after: number,
    limit: number
  ): Promise<MatterEvent[]> {
    await this.getAccessible(actor, matterId);
    const rows = await this.rows(MATTER_EVENTS_SQL, [
      actor.tenantId,
      matterId,
      after,
      actor.userId,
      limit
    ]);
    const payloads = rows.map((row) => jsonValue(row['payload']) as Record<string, unknown>);
    const referenced = new Set<string>();
    const note = (value: unknown) => {
      const id = jsonText(value);
      if (id !== null) referenced.add(id);
    };
    rows.forEach((row, index) => {
      const payload = payloads[index]!;
      if (row['event_type'] === 'matter.evidence_received') {
        for (const application of evidenceApplications(payload)) {
          note(application.matterId);
          if (Array.isArray(application.reasons))
            for (const reason of application.reasons as Record<string, unknown>[]) {
              note(reason?.['fromMatter']);
              note(reason?.['toMatter']);
            }
        }
      } else if (row['event_type'] === 'fact_recorded' && 'sourceMatterId' in payload)
        note(payload['sourceMatterId']);
    });
    const visible = await this.memberOf(actor, referenced);
    const member = (value: unknown) => {
      const id = jsonText(value);
      return id !== null && visible.has(id);
    };
    return rows.map((row, index) => {
      const payload = payloads[index]!;
      if (row['event_type'] === 'matter.evidence_received' && 'applications' in payload)
        payload['applications'] = evidenceApplications(payload).filter(
          (application) =>
            member(application.matterId) &&
            (application.reasons === undefined ||
              application.reasons === null ||
              (Array.isArray(application.reasons) &&
                (application.reasons as Record<string, unknown>[]).every(
                  (reason) => member(reason?.['fromMatter']) && member(reason?.['toMatter'])
                )))
        );
      else if (
        row['event_type'] === 'fact_recorded' &&
        'sourceMatterId' in payload &&
        !member(payload['sourceMatterId'])
      )
        delete payload['sourceMatterId'];
      return {
        id: String(row['event_id']),
        matterId: String(row['matter_id']),
        type: String(row['event_type']),
        sequence: Number(row['sequence']),
        actor: { type: row['actor_type'] as 'human', id: String(row['actor_id']) },
        payload: JSON.stringify(payload),
        createdAt: date(row['created_at'])
      };
    });
  }
  async matterStats(actor: MatterActor): Promise<MatterStats> {
    const now = new Date();
    const [row] = await this.rows(MATTER_STATS_SQL, [
      actor.userId,
      now.toISOString(),
      new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      actor.userId,
      actor.tenantId
    ]);
    if (!row) throw matterUnavailable();
    return {
      needsAction: Number(row['needs_action']),
      inProgress: Number(row['in_progress']),
      waiting: Number(row['waiting']),
      completedRecent: Number(row['completed_recent'])
    };
  }
}

/** The payload's applications when it holds an array of them, otherwise none. */
function evidenceApplications(payload: Record<string, unknown>): EvidenceApplication[] {
  const applications = payload['applications'];
  return Array.isArray(applications) ? (applications as EvidenceApplication[]) : [];
}
