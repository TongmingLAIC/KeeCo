import { reconcileItemConflict } from './projection-rebuild-sql.js';
import { prepareConversationEvent } from './conversation-events.js';
import {
  ProcessAppendGuard,
  prepareProcessEvent,
  assertProcessReplay
} from './process-event-integrity.js';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import { checkSessionCommitPolicy, commitSessionTransaction } from './commit-policy-pg.js';
import { attentionSql, attentionSessionsSql } from './attention.js';
import { sessionImportOriginSchema } from '@keeco/contracts';
import { RECOVERY_ITEM_SQL } from './recovery/model.js';
import { membershipEvent } from './membership-events.js';
import { sessionItemEvidence, type SessionItemEvidence } from './item-evidence.js';
import type { MembershipChangeAudit } from './ports.js';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { newEntityId } from '@keeco/ids';
import { admitProject, projectOwnerAccount } from './projects-pg.js';
import { assertCurrentAliasKind, readHistoricalContext } from './historical-context.js';
import type { SessionItemView } from '@keeco/contracts';
import {
  SessionError,
  effectiveRole,
  roleAllows,
  sameForkOrigin,
  type PrincipalType,
  type RunBindingInput,
  type SessionAliasRecord,
  type SessionAliasSourceKind,
  type SessionLifecycle,
  type SessionMemberRole,
  type SessionMembershipRecord,
  type SessionRecord
} from './domain.js';
import type {
  CreateGoalInput,
  SessionGoalRecord,
  SessionGoalStore,
  UpdateGoalPatch
} from './goal-continuation.js';
import {
  DELEGATION_READ_LIMIT_CAP,
  sameDelegationIntent,
  type CreateDelegationInput,
  type CreateDelegationOutcome,
  type DelegationSettlement,
  type SessionDelegationRecord,
  type SessionDelegationStore,
  questionOffersOption,
  type SessionQuestionRecord
} from './delegation.js';
import {
  ITEM_PROJECTION_KIND,
  foldProjectedItem,
  type FoldOutcome,
  type ItemFoldInput,
  type ItemProjectionSnapshot,
  type SessionProjectionStore
} from './projection.js';
import type {
  AddMemberOutcome,
  AppendEventInput,
  AppendedEvent,
  BindRunOutcome,
  CreateSessionInput,
  EnsureSessionByAliasInput,
  LifecycleOutcome,
  RenameOutcome,
  SessionEventRow,
  SessionScope,
  SessionStore,
  SessionTenantScope,
  StopEpochOutcome
} from './ports.js';

/**
 * PostgreSQL store for unified sessions (migration 0164). Every mutation
 * takes the session row lock before allocating sequences or bumping
 * revisions, and repeated projection delivery deduplicates on
 * (session_id, source_kind, source_event_id) instead of re-appending.
 *
 * S16 stamping rule: `sessions.updated_at` (the sync watermark column) is
 * always written by the DATABASE clock — `now()`, the transaction start — never
 * by an application-supplied Date. The lagging watermark window proves that a
 * late-committing row cannot hide behind an advanced cursor only if
 * `commit - updated_at <= maxTransactionDurationMs`; with `now()` that bound is
 * exactly the server's enforced `transaction_timeout`, while an app clock can
 * skew against the database clock and break the proof. The `now` argument of a
 * store method is still accepted (the SQLite host stamps rows in-process with
 * it, and callers are shared), but it no longer reaches this column: methods
 * where it is now unused name it `_now`.
 */

interface SessionRow extends QueryResultRow {
  import_origin?: SessionRecord['importOrigin'];
  fork_origin?: SessionRecord['forkOrigin'];
  conversation_recovery?: SessionRecord['conversationRecovery'];
  id: string;
  tenant_id: string;
  workspace_id: string;
  owner_type: string;
  owner_id: string;
  lifecycle: string;
  title: string;
  title_source?: SessionRecord['titleSource'];
  revision: string | number;
  control_revision: string | number;
  policy_revision: string | number;
  stop_epoch: string | number;
  dispatch_paused?: boolean;
  main_run_id: string | null;
  next_input_seq: string | number;
  next_event_seq: string | number;
  created_at: Date;
  updated_at: Date;
}

interface MembershipRow extends QueryResultRow {
  id: string;
  session_id: string;
  tenant_id: string;
  principal_type: string;
  principal_id: string;
  role: string;
  history_grant: boolean;
  history_from_input_seq: string | number | null;
  status: string;
  policy_revision: string | number;
  created_at: Date;
  updated_at: Date;
}

interface EventRow extends QueryResultRow {
  session_id: string;
  seq: string | number;
  event_id: string;
  schema_version: number;
  source_kind: string;
  source_id: string;
  source_event_id: string;
  actor_type: string;
  actor_id: string;
  cause: unknown;
  type: string;
  item_id: string | null;
  item_revision: string | number | null;
  audience: string;
  payload: unknown;
  occurred_at: Date;
}

interface AliasRow extends QueryResultRow {
  tenant_id: string;
  source_kind: string;
  source_id: string;
  session_id: string;
  created_at: Date;
}

interface ItemRow extends QueryResultRow {
  id: string;
  session_id: string;
  tenant_id: string;
  kind: string;
  parent_item_id: string | null;
  audience: string;
  revision: string | number;
  through_seq: string | number;
  payload: unknown;
  updated_at: Date;
}

interface GoalRow extends QueryResultRow {
  id: string;
  session_id: string;
  tenant_id: string;
  revision: string | number;
  objective: string;
  status: string;
  next_wake: Date | null;
  stop_epoch: string | number;
  quota: unknown;
  continuation_policy: unknown;
  authorization: unknown;
  attention: unknown;
  completion: unknown;
  created_at: Date;
  updated_at: Date;
}

const num = (value: string | number | null | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    ...(row.authoring_agent_id
      ? {
          agentDraftTarget: {
            agentId: String(row.authoring_agent_id),
            version: num(row.authoring_draft_version)
          }
        }
      : {}),
    conversationRecovery: row.conversation_recovery ?? { version: 1, ranges: [] },
    importOrigin: row.import_origin ?? null,
    forkOrigin: row.fork_origin
      ? { ...row.fork_origin, context: readHistoricalContext(row.fork_origin.context) }
      : null,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id,
    ownerType: row.owner_type as PrincipalType,
    ownerId: row.owner_id,
    lifecycle: row.lifecycle as SessionLifecycle,
    title: row.title,
    titleSource: row.title_source ?? null,
    revision: num(row.revision),
    controlRevision: num(row.control_revision),
    policyRevision: num(row.policy_revision),
    stopEpoch: num(row.stop_epoch),
    dispatchPaused: row.dispatch_paused ?? false,
    mainRunId: row.main_run_id,
    nextInputSeq: num(row.next_input_seq),
    nextEventSeq: num(row.next_event_seq),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

function mapMembership(row: MembershipRow): SessionMembershipRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    tenantId: row.tenant_id,
    principalType: row.principal_type as PrincipalType,
    principalId: row.principal_id,
    role: row.role as SessionMemberRole,
    historyGrant: row.history_grant,
    historyFromInputSeq:
      row.history_from_input_seq === null ? null : num(row.history_from_input_seq),
    status: row.status as SessionMembershipRecord['status'],
    policyRevision: num(row.policy_revision),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

function mapEventRow(row: EventRow): SessionEventRow {
  return {
    sessionId: row.session_id,
    seq: num(row.seq),
    eventId: row.event_id,
    schemaVersion: row.schema_version,
    source: { kind: row.source_kind, id: row.source_id, eventId: row.source_event_id },
    actor: { type: row.actor_type as PrincipalType, id: row.actor_id },
    cause: row.cause ?? undefined,
    itemId: row.item_id,
    itemRevision: row.item_revision === null ? null : num(row.item_revision),
    audience: row.audience as 'members' | 'editors' | 'owner',
    type: row.type,
    payload: row.payload,
    occurredAt: new Date(row.occurred_at)
  };
}

function mapAlias(row: AliasRow): SessionAliasRecord {
  return {
    tenantId: row.tenant_id,
    sourceKind: row.source_kind as SessionAliasSourceKind,
    sourceId: row.source_id,
    sessionId: row.session_id,
    createdAt: new Date(row.created_at)
  };
}

function mapItemRow(row: ItemRow): SessionItemView {
  return {
    itemId: row.id,
    sessionId: row.session_id,
    kind: row.kind as SessionItemView['kind'],
    parentItemId: row.parent_item_id,
    revision: num(row.revision),
    throughCursor: String(num(row.through_seq)),
    audience: row.audience as SessionItemView['audience'],
    payload: row.payload
  };
}

function mapGoalRow(row: GoalRow): SessionGoalRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    tenantId: row.tenant_id,
    revision: num(row.revision),
    objective: row.objective,
    status: row.status as SessionGoalRecord['status'],
    nextWake: row.next_wake === null ? null : new Date(row.next_wake),
    stopEpoch: num(row.stop_epoch),
    quota: (row.quota as SessionGoalRecord['quota']) ?? null,
    continuationPolicy:
      (row.continuation_policy as SessionGoalRecord['continuationPolicy']) ?? null,
    authorization: (row.authorization as SessionGoalRecord['authorization']) ?? null,
    completion: (row.completion as SessionGoalRecord['completion']) ?? null,
    attention: (row.attention as SessionGoalRecord['attention']) ?? null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

interface DelegationRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  session_id: string;
  parent_run_id: string;
  child_run_id: string | null;
  kind: string;
  task_prompt: string;
  result_schema: unknown;
  context: unknown;
  recovery_capability: string | null;
  depth: string | number;
  resource_keys: string[];
  wait_for: string[];
  state: string;
  result: unknown;
  result_digest: string | null;
  result_valid: boolean | null;
  failure: unknown;
  created_by_type: string;
  created_by_id: string;
  authority_ceiling: unknown;
  execution_scope: string | null;
  created_at: Date;
  updated_at: Date;
}

function mapDelegationRow(row: DelegationRow): SessionDelegationRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    tenantId: row.tenant_id,
    parentRunId: row.parent_run_id,
    childRunId: row.child_run_id,
    kind: row.kind as SessionDelegationRecord['kind'],
    taskPrompt: row.task_prompt,
    resultSchema: row.result_schema as SessionDelegationRecord['resultSchema'],
    context: row.context as SessionDelegationRecord['context'],
    recoveryCapability: row.recovery_capability as SessionDelegationRecord['recoveryCapability'],
    depth: num(row.depth),
    resourceKeys: row.resource_keys ?? [],
    waitFor: row.wait_for ?? [],
    state: row.state as SessionDelegationRecord['state'],
    result: row.result,
    resultDigest: row.result_digest,
    resultValid: row.result_valid,
    failure: (row.failure as SessionDelegationRecord['failure']) ?? null,
    createdByType: row.created_by_type as SessionDelegationRecord['createdByType'],
    createdById: row.created_by_id,
    authorityCeiling: row.authority_ceiling,
    executionScope: row.execution_scope ?? null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

interface QuestionRow extends QueryResultRow {
  tenant_id: string;
  session_id: string;
  question_id: string;
  source_key: string | null;
  response_mode: 'continue' | 'respond';
  question: string;
  options: SessionQuestionRecord['options'];
  blocking: string;
  asked_by_run: string | null;
  source_input_seq: string | number | null;
  waiting_delegation_ids: string[];
  status: string;
  answer: unknown;
  answered_by_type: string | null;
  answered_by_id: string | null;
  answered_at: Date | null;
  follow_up_input_id: string | null;
  follow_up_requested: boolean;
  answer_effects_pending: boolean;
  answer_recovery_after: Date | null;
  created_at: Date;
}

function mapQuestionRow(row: QuestionRow): SessionQuestionRecord {
  return {
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    questionId: row.question_id,
    sourceKey: row.source_key,
    responseMode: row.response_mode ?? 'continue',
    question: row.question,
    options: row.options ?? null,
    blocking: row.blocking as SessionQuestionRecord['blocking'],
    askedByRun: row.asked_by_run,
    sourceInputSeq: row.source_input_seq == null ? null : Number(row.source_input_seq),
    waitingDelegationIds: row.waiting_delegation_ids ?? [],
    status: row.status as SessionQuestionRecord['status'],
    answer: row.answer,
    answeredByType: (row.answered_by_type as SessionQuestionRecord['answeredByType']) ?? null,
    answeredById: row.answered_by_id,
    answeredAt: row.answered_at === null ? null : new Date(row.answered_at),
    followUpInputId: row.follow_up_input_id,
    followUpRequested: row.follow_up_requested,
    answerEffectsPending: row.answer_effects_pending,
    answerRecoveryAfter:
      row.answer_recovery_after == null ? null : new Date(row.answer_recovery_after),
    createdAt: new Date(row.created_at)
  };
}

export class PgSessionStore
  implements SessionStore, SessionProjectionStore, SessionGoalStore, SessionDelegationStore
{
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async getDraftId(
    scope: SessionTenantScope,
    actorId: string,
    token: string
  ): Promise<string | null> {
    const result = await this.pool.query<{ id: string }>(
      'SELECT id FROM session_drafts WHERE tenant_id=$1 AND actor_id=$2 AND submission_token=$3',
      [scope.tenantId, actorId, token]
    );
    return result.rows[0]?.id ?? null;
  }

  async createFork(
    input: CreateSessionInput & {
      origin: NonNullable<SessionRecord['forkOrigin']>;
      expectedPolicyRevision: number;
      creationToken?: string;
    }
  ) {
    if (input.sessionId === input.origin.sourceSessionId)
      throw new SessionError('fork_identity_conflict', '分支必须使用新的会话身份。');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        'session-fork',
        input.sessionId
      ]);
      const prior = await client.query<SessionRow>('SELECT * FROM sessions WHERE id=$1', [
        input.sessionId
      ]);
      const existing = prior.rows[0];
      if (existing) {
        if (
          existing.tenant_id !== input.tenantId ||
          existing.owner_type !== input.ownerType ||
          existing.owner_id !== input.ownerId ||
          !existing.fork_origin ||
          !sameForkOrigin(existing.fork_origin, input.origin)
        )
          throw new SessionError('fork_identity_conflict', '分支凭据已用于其他内容。');
        await commitSessionTransaction(this.pool, client);
        return { session: mapSession(existing), replayed: true };
      }
      if (input.creationToken) {
        const credential = await client.query(
          `UPDATE session_drafts SET consumed_at=$4
          WHERE tenant_id=$1 AND actor_id=$2 AND submission_token=$3 AND consumed_at IS NULL AND expires_at>$4 RETURNING id`,
          [input.tenantId, input.ownerId, input.creationToken, input.now]
        );
        if (!credential.rows[0]) throw new SessionError('draft_expired', '分支创建凭据已失效。');
      }
      const source = await client.query<SessionRow>(
        'SELECT * FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [input.origin.sourceSessionId, input.tenantId]
      );
      const row = source.rows[0];
      const member = await client.query(
        `SELECT 1 FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
        AND principal_type=$3 AND principal_id=$4 AND status='active'`,
        [input.origin.sourceSessionId, input.tenantId, input.ownerType, input.ownerId]
      );
      if (
        !row ||
        row.lifecycle === 'tombstoned' ||
        !member.rows[0] ||
        num(row.policy_revision) !== input.expectedPolicyRevision
      )
        throw new SessionError('permission_denied', '分支来源授权已变化。');
      if (input.origin.throughSeq > Math.max(0, num(row.next_event_seq) - 1))
        throw new SessionError('invalid_request', '分支边界尚未存在。');
      const created = await client.query<SessionRow>(
        `INSERT INTO sessions
        (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,fork_origin,next_event_seq,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,'open',$6,$7::jsonb,1,$8,now()) RETURNING *`,
        [
          input.sessionId,
          input.tenantId,
          input.workspaceId,
          input.ownerType,
          input.ownerId,
          input.title,
          JSON.stringify(input.origin),
          input.now
        ]
      );
      await client.query(
        `INSERT INTO session_memberships
        (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,'owner',true,'active',0,$6,$6)`,
        [newEntityId(), input.sessionId, input.tenantId, input.ownerType, input.ownerId, input.now]
      );
      const sourceEventId = `fork:${input.sessionId}:of-source`;
      const forkEventId = `fork:${input.sessionId}:created`;
      for (const event of [
        {
          sessionId: row.id,
          seq: num(row.next_event_seq),
          eventId: sourceEventId,
          type: 'session.forked',
          audience: 'owner',
          payload: { forkSessionId: input.sessionId, throughSeq: input.origin.throughSeq }
        },
        {
          sessionId: input.sessionId,
          seq: 0,
          eventId: forkEventId,
          type: 'fork.created',
          audience: 'members',
          payload: {
            sourceSessionId: row.id,
            throughSeq: input.origin.throughSeq,
            contextRef: input.origin.contextRef,
            sourceInputSeq: 1,
            summary: '已建立分支，未复制队列、审批或正在运行的任务。'
          }
        }
      ])
        await client.query(
          `INSERT INTO session_events
        (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,audience,payload,occurred_at,item_id)
        VALUES ($1,$2,$3,1,'session',$1,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)`,
          [
            event.sessionId,
            event.seq,
            event.eventId,
            input.ownerType,
            input.ownerId,
            event.type,
            event.audience,
            JSON.stringify(event.payload),
            input.now,
            event.type === 'fork.created' ? `fork:${input.sessionId}` : null
          ]
        );
      await client.query(
        'UPDATE sessions SET next_event_seq=next_event_seq+1,updated_at=now() WHERE id=$1',
        [row.id]
      );
      await commitSessionTransaction(this.pool, client);
      return { session: mapSession(requiredRow(created.rows[0])), replayed: false };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession(
    input: CreateSessionInput & {
      management?: { commandKey: string; projectId?: string };
    }
  ): Promise<SessionRecord> {
    const imported = input.importOrigin
      ? sessionImportOriginSchema.parse(input.importOrigin)
      : null;
    if (imported && (imported.sourceSessionId === input.sessionId || input.ownerType !== 'human'))
      throw new Error('session_import_identity_conflict');
    for (const alias of input.aliases ?? []) assertCurrentAliasKind(alias.sourceKind);
    return pgTransaction(this.pool, async (client) => {
      if (imported) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
          'session-import',
          input.sessionId
        ]);
        const existing = (
          await client.query<SessionRow>('SELECT * FROM sessions WHERE id=$1', [input.sessionId])
        ).rows[0];
        if (existing) {
          if (
            existing.tenant_id !== input.tenantId ||
            existing.owner_type !== 'human' ||
            existing.owner_id !== input.ownerId ||
            existing.lifecycle === 'tombstoned' ||
            !existing.import_origin ||
            JSON.stringify(sessionImportOriginSchema.parse(existing.import_origin)) !==
              JSON.stringify(imported)
          )
            throw new Error('session_import_identity_conflict');
          await checkSessionCommitPolicy(this.pool, client);
          return mapSession(existing);
        }
      }
      let managementDigest: string | undefined;
      if (input.management) {
        if (
          input.ownerType !== 'human' ||
          !(await projectOwnerAccount(client, { tenantId: input.tenantId, userId: input.ownerId }))
        )
          throw new Error('session_management_identity_denied');
        managementDigest = createHash('sha256')
          .update(
            JSON.stringify([
              input.title,
              input.workspaceId,
              input.management.projectId ?? null,
              ...(input.management.agentDraftTarget
                ? [
                    input.management.agentDraftTarget.agentId,
                    input.management.agentDraftTarget.version
                  ]
                : [])
            ])
          )
          .digest('hex');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          JSON.stringify([input.tenantId, input.ownerId, input.management.commandKey])
        ]);
        const prior = await client.query<{ digest: string; session_id: string }>(
          'SELECT digest,session_id FROM session_management_creations WHERE tenant_id=$1 AND owner_user_id=$2 AND command_key=$3',
          [input.tenantId, input.ownerId, input.management.commandKey]
        );
        if (prior.rows[0]) {
          if (prior.rows[0].digest !== managementDigest)
            throw new Error('session_creation_conflict');
          const existing = await client.query<SessionRow>(
            "SELECT * FROM sessions WHERE id=$1 AND tenant_id=$2 AND owner_id=$3 AND lifecycle<>'tombstoned'",
            [prior.rows[0].session_id, input.tenantId, input.ownerId]
          );
          if (!existing.rows[0]) throw new Error('session_not_accessible');
          await checkSessionCommitPolicy(this.pool, client);
          return mapSession(existing.rows[0]);
        }
      }
      const inserted = await client.query<SessionRow>(
        `INSERT INTO sessions (id, tenant_id, workspace_id, owner_type, owner_id,
                               lifecycle, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, now())
         ON CONFLICT (id) DO NOTHING
         RETURNING *`,
        [
          input.sessionId,
          input.tenantId,
          input.workspaceId,
          input.ownerType,
          input.ownerId,
          input.title,
          input.now
        ]
      );
      if (imported) {
        if (!inserted.rows[0]) throw new Error('session_import_identity_conflict');
        await client.query('UPDATE sessions SET import_origin=$1 WHERE id=$2', [
          imported,
          input.sessionId
        ]);
        if (inserted.rows[0]) inserted.rows[0].import_origin = imported;
      }
      if (input.aliases && input.aliases.length > 0) {
        for (const alias of input.aliases) {
          await client.query(
            `INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (tenant_id, source_kind, source_id) DO NOTHING`,
            [input.tenantId, alias.sourceKind, alias.sourceId, input.sessionId]
          );
        }
      }
      if (inserted.rowCount === 1) {
        if (input.management) {
          const target = input.management.agentDraftTarget;
          if (target) {
            const bound = await client.query(
              `UPDATE sessions SET authoring_agent_id=d.agent_id,authoring_draft_version=d.version
               FROM agent_drafts d WHERE sessions.id=$1 AND d.agent_id=$2 AND d.tenant_id=sessions.tenant_id AND d.version=$3`,
              [input.sessionId, target.agentId, target.version]
            );
            if (bound.rowCount !== 1) throw new Error('agent_draft_changed');
            inserted.rows[0]!.authoring_agent_id = target.agentId;
            inserted.rows[0]!.authoring_draft_version = target.version;
          }
          if (
            !(
              await admitProject(client, {
                tenantId: input.tenantId,
                userId: input.ownerId,
                sessionId: input.sessionId,
                newSession: true,
                ...(input.management.projectId
                  ? { requestedProjectId: input.management.projectId }
                  : {})
              })
            ).ok
          )
            throw new Error('project_not_accessible');
          await client.query("UPDATE sessions SET title_source='delegated' WHERE id=$1", [
            input.sessionId
          ]);
          await client.query(
            'INSERT INTO session_management_creations(tenant_id,owner_user_id,command_key,digest,session_id) VALUES($1,$2,$3,$4,$5)',
            [
              input.tenantId,
              input.ownerId,
              input.management.commandKey,
              managementDigest,
              input.sessionId
            ]
          );
          inserted.rows[0]!.title_source = 'delegated';
        }
        // Owner membership; idempotent on conflict.
        await client.query(
          `INSERT INTO session_memberships (id, session_id, tenant_id, principal_type,
                                            principal_id, role, history_grant, status,
                                            policy_revision, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'owner', true, 'active', 0, $6, $6)
           ON CONFLICT (session_id, principal_type, principal_id) DO NOTHING`,
          [
            newEntityId(),
            input.sessionId,
            input.tenantId,
            input.ownerType,
            input.ownerId,
            input.now
          ]
        );
        await checkSessionCommitPolicy(this.pool, client);
        return mapSession(requiredRow(inserted.rows[0]));
      }
      await checkSessionCommitPolicy(this.pool, client);
      const existing = await this.getSession({ tenantId: input.tenantId }, input.sessionId);
      if (!existing) {
        throw new SessionError('session_not_found', 'session disappeared after insert');
      }
      return existing;
    });
  }

  async ensureSessionByAlias(
    input: EnsureSessionByAliasInput
  ): Promise<{ session: SessionRecord; created: boolean }> {
    assertCurrentAliasKind(input.sourceKind);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize concurrent find-or-create on the alias key. Without this,
      // two webhooks for one channel conversation could both miss the alias
      // and each create a session — one alias insert would win while the
      // other session orphaned. The lock is transaction-scoped and keyed on
      // the alias identity only (never on a session row that may not exist).
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        `${input.tenantId}:${input.sourceKind}`,
        input.sourceId
      ]);
      const found = await client.query<QueryResultRow>(
        `SELECT session_id FROM session_aliases
         WHERE tenant_id = $1 AND source_kind = $2 AND source_id = $3`,
        [input.tenantId, input.sourceKind, input.sourceId]
      );
      if ((found.rowCount ?? 0) === 1) {
        const sessionRow = await client.query<SessionRow>(
          `SELECT * FROM sessions WHERE id = $1 AND tenant_id = $2`,
          [String(found.rows[0]!['session_id']), input.tenantId]
        );
        if (sessionRow.rowCount !== 1) {
          // An alias without its session is corruption, not a create signal:
          // fail closed instead of silently rebinding history to a new row.
          throw new SessionError('session_not_found', 'alias points at a missing session');
        }
        await commitSessionTransaction(this.pool, client);
        return { session: mapSession(requiredRow(sessionRow.rows[0])), created: false };
      }
      const sessionId = newEntityId();
      const inserted = await client.query<SessionRow>(
        `INSERT INTO sessions (id, tenant_id, workspace_id, owner_type, owner_id,
                               lifecycle, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, now())
         RETURNING *`,
        [
          sessionId,
          input.tenantId,
          input.workspaceId,
          input.ownerType,
          input.ownerId,
          input.title,
          input.now
        ]
      );
      await client.query(
        `INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id)
         VALUES ($1, $2, $3, $4)`,
        [input.tenantId, input.sourceKind, input.sourceId, sessionId]
      );
      await client.query(
        `INSERT INTO session_memberships (id, session_id, tenant_id, principal_type,
                                          principal_id, role, history_grant, status,
                                          policy_revision, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'owner', true, 'active', 0, $6, $6)`,
        [newEntityId(), sessionId, input.tenantId, input.ownerType, input.ownerId, input.now]
      );
      if (
        input.projectId &&
        !(
          await admitProject(client, {
            tenantId: input.tenantId,
            userId: input.ownerType === 'human' ? input.ownerId : null,
            sessionId,
            newSession: true,
            requestedProjectId: input.projectId
          })
        ).ok
      )
        throw new Error('project_not_accessible');
      await commitSessionTransaction(this.pool, client);
      return { session: mapSession(requiredRow(inserted.rows[0])), created: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getSession(scope: SessionTenantScope, sessionId: string): Promise<SessionRecord | null> {
    const result = await pgExecutor(this.pool).query<SessionRow>(
      `SELECT sessions.*, (SELECT e.payload->'recovery' FROM session_events e
         WHERE e.session_id=sessions.id AND e.type='session.conversation_restored'
         ORDER BY e.seq DESC LIMIT 1) AS conversation_recovery
       FROM sessions WHERE id = $1 AND tenant_id = $2`,
      [sessionId, scope.tenantId]
    );
    return result.rowCount === 1 ? mapSession(requiredRow(result.rows[0])) : null;
  }

  async listForks(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { limit?: number }
  ): Promise<
    Array<{
      sessionId: string;
      title: string;
      lifecycle: string;
      throughSeq: number;
      updatedAt: Date;
    }>
  > {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const result = await this.pool.query<{
      id: string;
      title: string;
      lifecycle: string;
      through_seq: string | number;
      updated_at: Date | string;
    }>(
      `SELECT id, title, lifecycle, fork_origin->>'throughSeq' AS through_seq, updated_at
       FROM sessions
       WHERE tenant_id = $1 AND fork_origin->>'sourceSessionId' = $2
       ORDER BY updated_at DESC
       LIMIT $3`,
      [scope.tenantId, sessionId, limit]
    );
    return result.rows.map((row) => ({
      sessionId: row.id,
      title: row.title,
      lifecycle: row.lifecycle,
      throughSeq: num(row.through_seq ?? 0),
      updatedAt: new Date(row.updated_at)
    }));
  }

  async resolveAlias(
    tenantId: string,
    sourceKind: SessionAliasSourceKind,
    sourceId: string
  ): Promise<SessionAliasRecord | null> {
    const result = await this.pool.query<AliasRow>(
      `SELECT * FROM session_aliases
       WHERE tenant_id = $1 AND source_kind = $2 AND source_id = $3`,
      [tenantId, sourceKind, sourceId]
    );
    return result.rowCount === 1 ? mapAlias(requiredRow(result.rows[0])) : null;
  }

  async listSessions(
    scope: SessionScope,
    principalId: string,
    options?: {
      runningOnly?: boolean;
      attentionOnly?: boolean;
      sessionIds?: readonly string[];
      limit?: number;
      cursor?: string;
      subjects?: readonly { tenantId: string; userId: string }[];
    }
  ): Promise<{ sessions: SessionRecord[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const cursor = options?.cursor;
    const subjects = options?.subjects ?? [{ tenantId: scope.tenantId, userId: principalId }];
    const params: unknown[] = [JSON.stringify(subjects), scope.workspaceId, limit + 1];
    let cursorFilter = '';
    if (cursor) {
      const [at, id] = decodeCursor(cursor);
      params.push(new Date(at), id);
      cursorFilter = ' AND (s.updated_at, s.id) < ($4, $5)';
    }
    let attentionFilter = options?.attentionOnly ? ` AND ${attentionSessionsSql('pg')}` : '';
    if (options?.sessionIds) {
      params.push(options.sessionIds);
      attentionFilter += ` AND s.id = ANY($${params.length}::text[])`;
    }
    const result = await this.pool.query<SessionRow>(
      `SELECT s.* FROM sessions s
       WHERE s.workspace_id = $2 AND s.lifecycle <> 'tombstoned'
         AND EXISTS (SELECT 1 FROM session_memberships m
           JOIN jsonb_to_recordset($1::jsonb) AS subject("tenantId" text,"userId" text)
             ON subject."tenantId"=m.tenant_id AND subject."userId"=m.principal_id
           WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human' AND m.status='active')
         AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id
           AND i.input_seq=1 AND i.authority_ceiling#>>'{executionBinding,agentDebug,agentId}' IS NOT NULL)
         ${options?.runningOnly ? "AND s.lifecycle='open' AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id AND r.run_role IN ('root','continuation') AND r.parent_run_id IS NULL AND r.status='running')" : ''}
         ${cursorFilter} ${attentionFilter}
       ORDER BY s.updated_at DESC, s.id DESC
       LIMIT $3`,
      params
    );
    const rows = result.rows.slice(0, limit);
    const nextCursor =
      result.rows.length > limit && rows.length > 0
        ? encodeCursor(requiredRow(rows.at(-1)).updated_at, requiredRow(rows.at(-1)).id)
        : null;
    return { sessions: rows.map(mapSession), nextCursor };
  }

  async listDebugSessions(
    scope: SessionScope,
    input: { agentId: string; ownerId: string; limit?: number }
  ): Promise<SessionRecord[]> {
    // T8 调试历史: the same input_seq=1 ceiling join that listSessions uses
    // to EXCLUDE debug sessions, inverted — filtered to the sealing owner's
    // user subject so no other member's debug conversations leak.
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const result = await this.pool.query<SessionRow>(
      `SELECT s.* FROM sessions s
       WHERE s.tenant_id = $1 AND s.workspace_id = $2 AND s.lifecycle <> 'tombstoned'
         AND EXISTS (SELECT 1 FROM session_inputs i
           WHERE i.session_id = s.id AND i.tenant_id = s.tenant_id AND i.input_seq = 1
             AND i.authority_ceiling#>>'{executionBinding,agentDebug,agentId}' = $3
             AND i.authority_ceiling#>>'{executionBinding,principal,subject,kind}' = 'user'
             AND i.authority_ceiling#>>'{executionBinding,principal,subject,id}' = $4)
       ORDER BY s.updated_at DESC, s.id DESC
       LIMIT $5`,
      [scope.tenantId, scope.workspaceId, input.agentId, input.ownerId, limit]
    );
    return result.rows.map(mapSession);
  }

  async renameSession(
    scope: SessionTenantScope,
    sessionId: string,
    title: string,
    expectedRevision: number,
    now: Date,
    source: 'manual' | 'requested' | 'auto' | 'delegated' = 'manual'
  ): Promise<RenameOutcome> {
    const result = await this.revisionCas(scope, sessionId, expectedRevision, now, (client) =>
      client.query<SessionRow>(
        `UPDATE sessions SET title = $4, title_source = $5, revision = revision + 1, updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND revision = $3
         RETURNING *`,
        [sessionId, scope.tenantId, expectedRevision, title, source]
      )
    );
    return result.outcome === 'ok'
      ? { outcome: 'renamed', session: result.session }
      : { outcome: 'revision_conflict', session: result.session };
  }

  async setLifecycle(
    scope: SessionTenantScope,
    sessionId: string,
    lifecycle: SessionLifecycle,
    expectedRevision: number,
    now: Date
  ): Promise<LifecycleOutcome> {
    const result = await this.revisionCas(scope, sessionId, expectedRevision, now, (client) =>
      client.query<SessionRow>(
        `UPDATE sessions SET lifecycle = $4, revision = revision + 1, updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND revision = $3
         RETURNING *`,
        [sessionId, scope.tenantId, expectedRevision, lifecycle]
      )
    );
    return result.outcome === 'ok'
      ? { outcome: 'updated', session: result.session }
      : { outcome: 'revision_conflict', session: result.session };
  }

  private async revisionCas(
    scope: SessionTenantScope,
    sessionId: string,
    expectedRevision: number,
    now: Date,
    run: (client: PoolClient) => Promise<{ rowCount: number | null; rows: SessionRow[] }>
  ): Promise<
    | { outcome: 'ok'; session: SessionRecord }
    | { outcome: 'revision_conflict'; session: SessionRecord }
  > {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the session row first (lock order: submission → session → run).
      await client.query(`SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        sessionId,
        scope.tenantId
      ]);
      const result = await run(client);
      if ((result.rowCount ?? 0) === 1) {
        await commitSessionTransaction(this.pool, client);
        return { outcome: 'ok' as const, session: mapSession(requiredRow(result.rows[0])) };
      }
      const current = await client.query<SessionRow>(
        `SELECT * FROM sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, scope.tenantId]
      );
      await commitSessionTransaction(this.pool, client);
      if (current.rowCount !== 1) {
        throw new SessionError('session_not_found', `session ${sessionId} not found`);
      }
      return {
        outcome: 'revision_conflict' as const,
        session: mapSession(requiredRow(current.rows[0]))
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async bumpStopEpoch(
    scope: SessionTenantScope,
    sessionId: string,
    expectedStopEpoch: number,
    // Kept for the shared store port; this host stamps `updated_at` from the
    // database clock (S16).
    _now: Date,
    dispatchPaused = false
  ): Promise<StopEpochOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        sessionId,
        scope.tenantId
      ]);
      const updated = await client.query<SessionRow>(
        `UPDATE sessions
         SET stop_epoch = stop_epoch + 1, control_revision = control_revision + 1,
             updated_at = now(), dispatch_paused = $4
         WHERE id = $1 AND tenant_id = $2 AND stop_epoch = $3
         RETURNING *`,
        [sessionId, scope.tenantId, expectedStopEpoch, dispatchPaused]
      );
      if ((updated.rowCount ?? 0) === 1) {
        await commitSessionTransaction(this.pool, client);
        return { outcome: 'bumped' as const, session: mapSession(requiredRow(updated.rows[0])) };
      }
      const current = await client.query<SessionRow>(
        `SELECT * FROM sessions WHERE id = $1 AND tenant_id = $2`,
        [sessionId, scope.tenantId]
      );
      await commitSessionTransaction(this.pool, client);
      if (current.rowCount !== 1) {
        throw new SessionError('session_not_found', `session ${sessionId} not found`);
      }
      return {
        outcome: 'stop_epoch_conflict' as const,
        session: mapSession(requiredRow(current.rows[0]))
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async addMembership(input: {
    sessionId: string;
    tenantId: string;
    principalType: PrincipalType;
    principalId: string;
    role: SessionMemberRole;
    historyGrant: boolean;
    historyFromInputSeq?: number | null;
    audit?: MembershipChangeAudit;
    now: Date;
  }): Promise<AddMemberOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        input.sessionId,
        input.tenantId
      ]);
      if (input.audit) {
        const session = await client.query(
          `SELECT lifecycle FROM sessions WHERE id=$1 AND tenant_id=$2`,
          [input.sessionId, input.tenantId]
        );
        if (session.rows[0]?.lifecycle !== 'open')
          throw new SessionError('session_not_writable', '会话不可写入。');
        await this.assertMembershipActor(client, input.sessionId, input.tenantId, input.audit);
      }
      const inserted = await client.query<MembershipRow>(
        `INSERT INTO session_memberships (id, session_id, tenant_id, principal_type,
                                          principal_id, role, history_grant,
                                          history_from_input_seq, status, policy_revision,
                                          created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', 0, $9, $9)
         ON CONFLICT (session_id, principal_type, principal_id) DO UPDATE
           SET role = EXCLUDED.role,
               history_grant = EXCLUDED.history_grant,
               history_from_input_seq = EXCLUDED.history_from_input_seq,
               status = 'active',
               policy_revision = session_memberships.policy_revision + 1,
               updated_at = EXCLUDED.updated_at
           WHERE session_memberships.status = 'removed'
         RETURNING *`,
        [
          newEntityId(),
          input.sessionId,
          input.tenantId,
          input.principalType,
          input.principalId,
          input.role,
          input.historyGrant,
          input.historyFromInputSeq ?? null,
          input.now
        ]
      );
      if ((inserted.rowCount ?? 0) === 1) {
        // Membership changes are policy changes: bump policy_revision so
        // cursors and streams invalidate (contract §7).
        await client.query(
          `UPDATE sessions SET policy_revision = policy_revision + 1, updated_at = now()
           WHERE id = $1 AND tenant_id = $2`,
          [input.sessionId, input.tenantId]
        );
        if (input.audit)
          await this.recordMembershipEvent(
            client,
            mapMembership(requiredRow(inserted.rows[0])),
            'invited',
            input.audit,
            input.now
          );
        await commitSessionTransaction(this.pool, client);
        return {
          outcome: 'added' as const,
          membership: mapMembership(requiredRow(inserted.rows[0]))
        };
      }
      const existing = await client.query<MembershipRow>(
        `SELECT * FROM session_memberships
         WHERE session_id = $1 AND tenant_id = $2 AND principal_type = $3 AND principal_id = $4`,
        [input.sessionId, input.tenantId, input.principalType, input.principalId]
      );
      await commitSessionTransaction(this.pool, client);
      if (existing.rowCount !== 1) {
        throw new SessionError('member_exists', 'membership conflict without existing row');
      }
      return {
        outcome: 'duplicate' as const,
        membership: mapMembership(requiredRow(existing.rows[0]))
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async removeMembership(
    scope: SessionTenantScope,
    sessionId: string,
    principalType: PrincipalType,
    principalId: string,
    now: Date,
    audit?: MembershipChangeAudit
  ): Promise<{ outcome: 'removed' | 'member_not_found' | 'last_owner' }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        sessionId,
        scope.tenantId
      ]);
      const row = await client.query<MembershipRow>(
        `SELECT * FROM session_memberships
         WHERE session_id = $1 AND tenant_id = $2 AND principal_type = $3 AND principal_id = $4
         FOR UPDATE`,
        [sessionId, scope.tenantId, principalType, principalId]
      );
      if ((row.rowCount ?? 0) !== 1) {
        await commitSessionTransaction(this.pool, client);
        return { outcome: 'member_not_found' as const };
      }
      const target = mapMembership(requiredRow(row.rows[0]));
      if (target.status === 'removed') {
        await commitSessionTransaction(this.pool, client);
        return { outcome: 'member_not_found' as const };
      }
      if (audit)
        await this.assertMembershipActor(client, sessionId, scope.tenantId, audit, {
          type: principalType,
          id: principalId
        });
      if (target.role === 'owner' && target.status === 'active') {
        const owners = await client.query(
          `SELECT COUNT(*)::int AS count FROM session_memberships
           WHERE session_id = $1 AND tenant_id = $2 AND role = 'owner' AND status = 'active'`,
          [sessionId, scope.tenantId]
        );
        if ((owners.rows[0]?.count ?? 0) <= 1) {
          await commitSessionTransaction(this.pool, client);
          return { outcome: 'last_owner' as const };
        }
      }
      await client.query(
        `UPDATE session_memberships SET status = 'removed', updated_at = $5
         WHERE session_id = $1 AND tenant_id = $2 AND principal_type = $3 AND principal_id = $4`,
        [sessionId, scope.tenantId, principalType, principalId, now]
      );
      await client.query(
        `UPDATE sessions SET policy_revision = policy_revision + 1, updated_at = now()
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, scope.tenantId]
      );
      if (audit) await this.recordMembershipEvent(client, target, 'removed', audit, now);
      await commitSessionTransaction(this.pool, client);
      return { outcome: 'removed' as const };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async assertMembershipActor(
    client: PoolClient,
    sessionId: string,
    tenantId: string,
    audit: MembershipChangeAudit,
    target?: { type: PrincipalType; id: string }
  ): Promise<void> {
    const result = await client.query(
      `SELECT role FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
      AND principal_type=$3 AND principal_id=$4 AND status='active'`,
      [sessionId, tenantId, audit.actor.type, audit.actor.id]
    );
    const role = result.rows[0]?.role as SessionMemberRole | undefined;
    if (
      !role ||
      !(
        roleAllows(role, 'member.manage') ||
        (audit.self && target?.type === audit.actor.type && target.id === audit.actor.id)
      )
    )
      throw new SessionError('permission_denied', '成员管理权限已失效。');
  }

  private async recordMembershipEvent(
    client: PoolClient,
    member: SessionMembershipRecord,
    kind: 'invited' | 'removed',
    audit: MembershipChangeAudit,
    now: Date
  ): Promise<void> {
    const head = await client.query<{ seq: string; policy_revision: string }>(
      `UPDATE sessions SET next_event_seq=next_event_seq+1 WHERE id=$1 AND tenant_id=$2
       RETURNING next_event_seq-1 AS seq, policy_revision`,
      [member.sessionId, member.tenantId]
    );
    const row = requiredRow(head.rows[0]);
    const event = membershipEvent(member, kind, num(row.policy_revision), audit, now);
    await client.query(
      `INSERT INTO session_events (session_id,seq,event_id,schema_version,source_kind,source_id,
        source_event_id,actor_type,actor_id,type,audience,payload,occurred_at)
       VALUES ($1,$2,$3,1,'session',$1,$3,$4,$5,$6,'members',$7::jsonb,$8)`,
      [
        member.sessionId,
        row.seq,
        event.eventId,
        audit.actor.type,
        audit.actor.id,
        event.type,
        JSON.stringify(event.payload),
        now
      ]
    );
  }

  async listMemberships(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionMembershipRecord[]> {
    const result = await pgExecutor(this.pool).query<MembershipRow>(
      `SELECT * FROM session_memberships WHERE session_id = $1 AND tenant_id = $2
       ORDER BY created_at ASC`,
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapMembership);
  }

  async bindRun(
    scope: SessionTenantScope,
    input: RunBindingInput,
    // Kept for the shared store port; this host stamps `updated_at` from the
    // database clock (S16).
    _now: Date
  ): Promise<BindRunOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock order: session row, then run row.
      const locked = await client.query<{ policy_revision: string; next_input_seq: string }>(
        `SELECT policy_revision, next_input_seq FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [input.sessionId, scope.tenantId]
      );
      const run = await client.query<{
        id: string;
        session_id: string | null;
        session_context: unknown;
      }>(
        `SELECT id, session_id, input->'sessionContext' AS session_context
         FROM agent_runs WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [input.runId, scope.tenantId]
      );
      if ((locked.rowCount ?? 0) !== 1) {
        throw new SessionError('session_not_found', `session ${input.sessionId} not found`);
      }
      if ((run.rowCount ?? 0) !== 1) {
        throw new SessionError('run_not_bound', `run ${input.runId} not found in tenant`);
      }
      if (
        requiredRow(run.rows[0]).session_id &&
        requiredRow(run.rows[0]).session_id !== input.sessionId
      ) {
        throw new SessionError(
          'run_already_bound',
          `run ${input.runId} already bound to session ${requiredRow(run.rows[0]).session_id}`
        );
      }
      try {
        // A run becomes session-bound HERE, so it leaves this transaction
        // carrying the authorization context the dispatch fence revalidates
        // (revalidateSessionRun denies a session-bound run without one). Runs
        // submitted through the session-input port already carry their own
        // richer snapshot — those are stamped only on first binding; a bound
        // run's context is never rewritten. The bind-time snapshot is honest
        // about what a projected lane authorizes: no session inputs exist for
        // this run, so no sections — the same digest formula over an empty
        // list — authorized at the session's current input position.
        const stampContext =
          requiredRow(run.rows[0]).session_context === null
            ? JSON.stringify({
                sessionId: input.sessionId,
                policyRevision: num(locked.rows[0]!.policy_revision),
                digest: createHash('sha256').update(JSON.stringify([])).digest('hex'),
                sourceInputSeq: num(locked.rows[0]!.next_input_seq),
                sections: []
              })
            : null;
        const updated = await client.query(
          `UPDATE agent_runs
           SET session_id = $3, run_role = $4, parent_run_id = $5, sealed_strategy = $6,
               session_stop_epoch = $7,
               input = CASE WHEN $8::jsonb IS NULL THEN input
                            ELSE jsonb_set(input, '{sessionContext}', $8::jsonb) END
           WHERE id = $1 AND tenant_id = $2
           RETURNING id`,
          [
            input.runId,
            scope.tenantId,
            input.sessionId,
            input.runRole,
            input.parentRunId ?? null,
            input.sealedStrategy ?? null,
            input.stopEpoch ?? null,
            stampContext
          ]
        );
        if ((updated.rowCount ?? 0) === 1) {
          await client.query(
            `UPDATE sessions SET updated_at = now() WHERE id = $1 AND tenant_id = $2`,
            [input.sessionId, scope.tenantId]
          );
          await commitSessionTransaction(this.pool, client);
          return { outcome: 'bound' as const, runId: input.runId };
        }
      } catch (error) {
        if (isUniqueViolation(error)) {
          await client.query('ROLLBACK').catch(() => undefined);
          return { outcome: 'live_root_exists' as const, runId: input.runId };
        }
        throw error;
      }
      await commitSessionTransaction(this.pool, client);
      return { outcome: 'bound' as const, runId: input.runId };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async setMainRun(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string | null
  ): Promise<void> {
    await this.pool.query(
      `UPDATE sessions SET main_run_id = $3, updated_at = now()
       WHERE id = $1 AND tenant_id = $2`,
      [sessionId, scope.tenantId, runId]
    );
  }

  async appendEvents(
    scope: SessionTenantScope,
    sessionId: string,
    events: readonly AppendEventInput[]
  ): Promise<AppendedEvent[]> {
    events = events
      .map(prepareProcessEvent)
      .map((event) => prepareConversationEvent(event, sessionId));
    if (events.length === 0) return [];
    // Read-model refreshes re-append the same facts many times. Replays must
    // not queue behind the session row lock that submit and dispatch share.
    const known = await this.pool.query<EventRow>(
      `SELECT e.* FROM session_events e
       JOIN unnest($2::text[], $3::text[]) AS k(kind, event_id)
         ON e.source_kind = k.kind AND e.source_event_id = k.event_id
       WHERE e.session_id = $1
         AND EXISTS (SELECT 1 FROM sessions WHERE id = $1 AND tenant_id = $4)`,
      [
        sessionId,
        events.map((event) => event.source.kind),
        events.map((event) => event.source.eventId),
        scope.tenantId
      ]
    );
    if ((known.rowCount ?? 0) > 0) {
      const stored = new Map(
        known.rows.map((row) => [`${row.source_kind}\u0000${row.source_event_id}`, row])
      );
      const replayed = events.map((event) =>
        stored.get(`${event.source.kind}\u0000${event.source.eventId}`)
      );
      if (replayed.every((row) => row !== undefined))
        return replayed.map((row, index) => {
          const replay = mapEventRow(row!);
          assertProcessReplay(replay, events[index]!);
          return replay;
        });
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<SessionRow>(
        `SELECT * FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [sessionId, scope.tenantId]
      );
      if ((locked.rowCount ?? 0) !== 1) {
        throw new SessionError('session_not_found', `session ${sessionId} not found`);
      }
      let nextSeq = num(requiredRow(locked.rows[0]).next_event_seq);
      const appended: AppendedEvent[] = [];
      const processGuard = new ProcessAppendGuard();
      for (const event of events) {
        const existing = await client.query<EventRow>(
          `SELECT * FROM session_events
           WHERE session_id = $1 AND source_kind = $2 AND source_event_id = $3`,
          [sessionId, event.source.kind, event.source.eventId]
        );
        if ((existing.rowCount ?? 0) === 1) {
          // Repeated delivery replays the stored fact (idempotent projection).
          const replay = mapEventRow(requiredRow(existing.rows[0]));
          assertProcessReplay(replay, event);
          appended.push(replay);
          continue;
        }
        await processGuard.accept(event, async (itemId, version) => {
          const result = await client.query<EventRow>(
            `SELECT * FROM session_events WHERE session_id=$1 AND item_id=$2
             AND type='process.updated' AND jsonb_typeof(payload->'processSource')='object'
             ${version ? "AND payload->'processSource'->'generation'=to_jsonb($3::bigint) AND payload->'processSource'->'revision'=to_jsonb($4::bigint)" : ''}
             ORDER BY seq ASC LIMIT 1`,
            [sessionId, itemId, ...(version ? [version.generation, version.revision] : [])]
          );
          return result.rows[0] ? mapEventRow(result.rows[0]) : null;
        });
        const seq = nextSeq++;
        await client.query(
          `INSERT INTO session_events (session_id, seq, event_id, schema_version,
                                       source_kind, source_id, source_event_id,
                                       actor_type, actor_id, cause, type, item_id,
                                       item_revision, audience, payload, occurred_at)
           VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13,
                   $14::jsonb, $15)`,
          [
            sessionId,
            seq,
            event.eventId,
            event.source.kind,
            event.source.id,
            event.source.eventId,
            event.actor.type,
            event.actor.id,
            event.cause === undefined ? null : JSON.stringify(event.cause),
            event.type,
            event.itemId ?? null,
            event.itemRevision ?? null,
            event.audience ?? 'members',
            JSON.stringify(event.payload ?? null),
            event.occurredAt
          ]
        );
        appended.push({ ...event, sessionId, seq });
      }
      if (nextSeq !== num(requiredRow(locked.rows[0]).next_event_seq))
        await client.query(
          `UPDATE sessions SET next_event_seq = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2`,
          [sessionId, scope.tenantId, nextSeq]
        );
      await commitSessionTransaction(this.pool, client);
      return appended;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listEvents(
    scope: SessionTenantScope,
    sessionId: string,
    options: { afterSeq?: number; limit?: number }
  ): Promise<{ events: SessionEventRow[]; lastSeq: number }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const result = await this.pool.query<EventRow>(
      `SELECT * FROM session_events
       WHERE session_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [sessionId, options.afterSeq ?? -1, limit]
    );
    const events = result.rows.map(mapEventRow);
    await this.eventHead(scope, sessionId);
    return { events, lastSeq: events.at(-1)?.seq ?? options.afterSeq ?? -1 };
  }

  async listItemEvents(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[],
    throughSeq: number
  ): Promise<SessionEventRow[]> {
    await this.eventHead(scope, sessionId);
    if (!itemIds.length) return [];
    const rows = await this.pool.query<EventRow>(
      'SELECT * FROM session_events WHERE session_id=$1 AND item_id=ANY($2::text[]) AND seq<=$3 ORDER BY seq',
      [sessionId, itemIds, throughSeq]
    );
    return rows.rows.map(mapEventRow);
  }

  async eventHead(scope: SessionTenantScope, sessionId: string): Promise<number> {
    const result = await this.pool.query<{ next_event_seq: string | number }>(
      `SELECT next_event_seq FROM sessions WHERE id = $1 AND tenant_id = $2`,
      [sessionId, scope.tenantId]
    );
    if ((result.rowCount ?? 0) !== 1) {
      throw new SessionError('session_not_found', `session ${sessionId} not found`);
    }
    return Math.max(0, num(requiredRow(result.rows[0]).next_event_seq) - 1);
  }

  // ---- Item projection (US06) --------------------------------------------------------

  async foldItemEvent(
    scope: SessionTenantScope,
    sessionId: string,
    fold: ItemFoldInput
  ): Promise<FoldOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<ItemRow>(
        `SELECT * FROM session_items WHERE session_id = $1 AND tenant_id = $2 AND id = $3
         FOR UPDATE`,
        [sessionId, scope.tenantId, fold.itemId]
      );
      const row = existing.rows[0];
      const item = foldProjectedItem(
        row
          ? {
              throughSeq: num(row.through_seq),
              revision: num(row.revision),
              payload: (row.payload ?? {}) as Record<string, unknown>
            }
          : undefined,
        fold
      );
      if (!item) {
        await commitSessionTransaction(this.pool, client);
        return { folded: false, revision: num(requiredRow(row).revision) };
      }
      if (row) {
        const updated = await client.query<ItemRow>(
          `UPDATE session_items
           SET revision = revision + 1, through_seq = $4, kind = $5, parent_item_id = $6,
               audience = $7, payload = $8::jsonb, updated_at = $9
           WHERE session_id = $1 AND tenant_id = $2 AND id = $3
           RETURNING *`,
          [
            sessionId,
            scope.tenantId,
            fold.itemId,
            fold.throughSeq,
            fold.kind,
            fold.parentItemId,
            fold.audience,
            JSON.stringify(item.payload),
            fold.now
          ]
        );
        await commitSessionTransaction(this.pool, client);
        return { folded: true, revision: num(requiredRow(updated.rows[0]).revision) };
      }
      const inserted = await client.query<ItemRow>(
        `INSERT INTO session_items (id, session_id, tenant_id, kind, parent_item_id,
                                    audience, revision, through_seq, payload, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8::jsonb, $9)
         ON CONFLICT (session_id, id) DO NOTHING
         RETURNING *`,
        [
          fold.itemId,
          sessionId,
          scope.tenantId,
          fold.kind,
          fold.parentItemId,
          fold.audience,
          fold.throughSeq,
          JSON.stringify(item.payload),
          fold.now
        ]
      );
      await commitSessionTransaction(this.pool, client);
      if ((inserted.rowCount ?? 0) === 1) {
        return { folded: true, revision: 1 };
      }
      // Lost an insert race: retry through the locked update path once.
      return this.foldItemEvent(scope, sessionId, fold);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async readItemEvidence(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[]
  ): Promise<SessionItemEvidence[]> {
    const selected = [...new Set(itemIds)],
      items: SessionItemEvidence[] = [];
    for (let offset = 0; offset < selected.length; offset += 256) {
      const result = await this.pool.query<ItemRow & { fingerprint: string }>(
        `SELECT i.id, i.session_id, i.kind, i.parent_item_id, i.revision, i.through_seq, i.audience,
          jsonb_build_object('kind', i.payload->'kind', 'runId', i.payload->'runId',
            'callId', i.payload->'callId', 'tool', i.payload->'tool',
            'sourceInputSeq', i.payload->'sourceInputSeq', 'inputSeq', i.payload->'inputSeq') AS payload,
          'row-sha256:' || encode(sha256(convert_to(to_jsonb(i)::text, 'UTF8')), 'hex') AS fingerprint
         FROM session_items i WHERE i.session_id=$1 AND i.tenant_id=$2 AND i.id=ANY($3::text[])
         ORDER BY i.id`,
        [sessionId, scope.tenantId, selected.slice(offset, offset + 256)]
      );
      items.push(
        ...result.rows.map((row) => sessionItemEvidence(mapItemRow(row), row.fingerprint))
      );
    }
    return items;
  }

  async listItems(
    scope: SessionTenantScope,
    sessionId: string,
    options?: {
      limit?: number;
      afterSeq?: number;
      beforeSeq?: number;
      actionableOnly?: boolean;
      attentionOnly?: boolean;
      compactedOnly?: boolean;
      itemIds?: readonly string[];
    }
  ): Promise<SessionItemView[]> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const result = await this.pool.query<ItemRow>(
      `SELECT session_items.*,
         CASE WHEN kind='user_message' AND EXISTS (
           SELECT 1 FROM session_questions q
           WHERE q.session_id=session_items.session_id AND q.tenant_id=session_items.tenant_id
             AND q.follow_up_input_id=COALESCE(session_items.payload->>'inputId',
               CASE WHEN session_items.id LIKE 'input:%' THEN substring(session_items.id FROM 7) END)
         ) THEN payload || '{"origin":"question-answer"}'::jsonb ELSE payload END AS payload
       FROM session_items
       WHERE session_id = $1 AND tenant_id = $2 AND through_seq > $3 AND through_seq < $5
         AND ${RECOVERY_ITEM_SQL}
         AND ($7::text[] IS NULL OR id = ANY($7::text[]))
         AND (NOT $8::boolean OR payload->>'compacted'='true')
         AND (NOT $6::boolean OR (kind='question' AND payload->>'status'='open')
           OR (kind='call' AND payload->'approval'->>'status'='pending'))
         ${options?.attentionOnly ? `AND ${attentionSql('pg', 'session_items')}` : ''}
       ORDER BY through_seq ${options?.beforeSeq === undefined ? 'ASC' : 'DESC'}
       LIMIT $4`,
      [
        sessionId,
        scope.tenantId,
        options?.afterSeq ?? -1,
        limit,
        options?.beforeSeq ?? Number.MAX_SAFE_INTEGER,
        options?.actionableOnly ?? false,
        options?.itemIds ?? null,
        options?.compactedOnly ?? false
      ]
    );
    return result.rows.map(mapItemRow);
  }

  async projectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string
  ): Promise<number> {
    const result = await this.pool.query<{ durable_offset: string | number }>(
      `SELECT durable_offset FROM session_projection_offsets
       WHERE session_id = $1 AND source_kind = 'session' AND source_event_id = 'log'
         AND projection_kind = $2
         AND EXISTS (SELECT 1 FROM sessions WHERE id = $1 AND tenant_id = $3)`,
      [sessionId, kind, scope.tenantId]
    );
    return (result.rowCount ?? 0) === 1 ? num(requiredRow(result.rows[0]).durable_offset) : -1;
  }

  async advanceProjectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string,
    throughSeq: number,
    now: Date
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO session_projection_offsets
         (session_id, source_kind, source_event_id, projection_kind,
          durable_offset, updated_at)
       SELECT $1, 'session', 'log', $3, $4, $5
       FROM sessions WHERE id = $1 AND tenant_id = $2
       ON CONFLICT (session_id, source_kind, source_event_id, projection_kind)
       DO UPDATE SET
         durable_offset = GREATEST(session_projection_offsets.durable_offset,
                                   EXCLUDED.durable_offset),
         updated_at = EXCLUDED.updated_at`,
      [sessionId, scope.tenantId, kind, throughSeq, now]
    );
  }

  async reconcileItemProjection(
    scope: SessionTenantScope,
    sessionId: string,
    snapshot: ItemProjectionSnapshot
  ) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const head = await client.query(
        'SELECT next_event_seq FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [sessionId, scope.tenantId]
      );
      if (!head.rows.length || num(head.rows[0].next_event_seq) !== snapshot.nextEventSeq) {
        await client.query('ROLLBACK');
        return false;
      }
      for (let i = 0; i < snapshot.items.length; i += 200) {
        await client.query(
          `INSERT INTO session_items(id,session_id,tenant_id,kind,parent_item_id,audience,revision,through_seq,payload,updated_at)
          SELECT "itemId",$1,$2,kind,"parentItemId",audience,revision,"throughSeq",payload,$4
          FROM jsonb_to_recordset($3::jsonb) AS r("itemId" text,kind text,"parentItemId" text,audience text,revision bigint,"throughSeq" bigint,payload jsonb)
          ${reconcileItemConflict}`,
          [
            sessionId,
            scope.tenantId,
            JSON.stringify(snapshot.items.slice(i, i + 200)),
            snapshot.now
          ]
        );
      }
      await client.query(
        'DELETE FROM session_items WHERE session_id=$1 AND tenant_id=$2 AND NOT (id=ANY($3::text[]))',
        [sessionId, scope.tenantId, snapshot.items.map((row) => row.itemId)]
      );
      await client.query(
        `INSERT INTO session_projection_offsets(session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
        VALUES($1,'session','log',$2,$3,$4) ON CONFLICT(session_id,source_kind,source_event_id,projection_kind)
        DO UPDATE SET durable_offset=excluded.durable_offset, updated_at=excluded.updated_at`,
        [sessionId, ITEM_PROJECTION_KIND, snapshot.through, snapshot.now]
      );
      await commitSessionTransaction(this.pool, client);
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async resetItemProjection(scope: SessionTenantScope, sessionId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM session_items WHERE session_id = $1 AND tenant_id = $2`, [
        sessionId,
        scope.tenantId
      ]);
      await client.query(
        `DELETE FROM session_projection_offsets
         WHERE session_id = $1 AND projection_kind = $2
           AND EXISTS (SELECT 1 FROM sessions WHERE id = $1 AND tenant_id = $3)`,
        [sessionId, ITEM_PROJECTION_KIND, scope.tenantId]
      );
      await commitSessionTransaction(this.pool, client);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  // ---- Goals (US06) --------------------------------------------------------------------

  async createGoal(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateGoalInput
  ): Promise<SessionGoalRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        'session-goal',
        input.goalId
      ]);
      const prior = await client.query<GoalRow>('SELECT * FROM session_goals WHERE id=$1', [
        input.goalId
      ]);
      const existing = prior.rows[0];
      if (existing) {
        const goal = mapGoalRow(existing);
        if (
          goal.tenantId !== scope.tenantId ||
          goal.sessionId !== sessionId ||
          (input.authorization &&
            (goal.authorization?.principalId !== input.authorization.principalId ||
              goal.authorization?.creationDigest !== input.authorization.creationDigest))
        )
          throw new SessionError('goal_revision_conflict', '目标创建凭据已用于其他内容。');
        await commitSessionTransaction(this.pool, client);
        return goal;
      }
      if (input.creationToken) {
        const consumed = await client.query(
          `UPDATE session_drafts SET consumed_at=$4
        WHERE tenant_id=$1 AND actor_id=$2 AND submission_token=$3 AND consumed_at IS NULL AND expires_at>$4 RETURNING id`,
          [scope.tenantId, input.authorization?.principalId, input.creationToken, input.now]
        );
        if (!consumed.rows[0]) throw new SessionError('draft_expired', '目标创建凭据已失效。');
      }
      const locked = await client.query<SessionRow>(
        'SELECT * FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [sessionId, scope.tenantId]
      );
      const session = locked.rows[0];
      if (!session) throw new SessionError('session_not_found', '会话不存在。');
      if (input.authorization) {
        const members = await client.query<MembershipRow>(
          'SELECT * FROM session_memberships WHERE session_id=$1 AND tenant_id=$2',
          [sessionId, scope.tenantId]
        );
        const role = effectiveRole(
          members.rows.map(mapMembership),
          'human',
          input.authorization.principalId
        );
        if (
          session.lifecycle !== 'open' ||
          session.dispatch_paused ||
          num(session.stop_epoch) !== input.stopEpoch ||
          num(session.policy_revision) !== input.authorization.policyRevision ||
          !role ||
          !roleAllows(role, 'input.submit')
        )
          throw new SessionError('goal_authorization_required', '目标授权或会话状态已变化。');
      }
      const inserted = await client.query<GoalRow>(
        `INSERT INTO session_goals (id, session_id, tenant_id, revision, objective, status,
                                  next_wake, stop_epoch, quota, continuation_policy,
                                  created_at, updated_at, "authorization")
       VALUES ($1, $2, $3, 0, $4, 'active', $5, $6, $7::jsonb, $8::jsonb, $9, $9, $10::jsonb)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
        [
          input.goalId,
          sessionId,
          scope.tenantId,
          input.objective,
          input.nextWake ?? null,
          input.stopEpoch,
          input.quota == null ? null : JSON.stringify(input.quota),
          input.continuationPolicy == null ? null : JSON.stringify(input.continuationPolicy),
          input.now,
          input.authorization == null ? null : JSON.stringify(input.authorization)
        ]
      );
      const goal = mapGoalRow(requiredRow(inserted.rows[0]));
      await commitSessionTransaction(this.pool, client);
      return goal;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async updateGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string,
    patch: UpdateGoalPatch
  ): Promise<SessionGoalRecord> {
    const sets: string[] = ['revision = revision + 1'];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.authorization !== undefined) {
      params.push(JSON.stringify(patch.authorization));
      sets.push(`"authorization" = $${params.length}::jsonb`);
    }
    if (patch.nextWake !== undefined) {
      params.push(patch.nextWake);
      sets.push(`next_wake = $${params.length}`);
    }
    if (patch.completion !== undefined) {
      params.push(patch.completion === null ? null : JSON.stringify(patch.completion));
      sets.push(`completion = $${params.length}::jsonb`);
    }
    if (patch.attention !== undefined) {
      params.push(patch.attention === null ? null : JSON.stringify(patch.attention));
      sets.push(`attention = $${params.length}::jsonb`);
    }
    if (patch.stopEpoch !== undefined) {
      params.push(patch.stopEpoch);
      sets.push(`stop_epoch = $${params.length}`);
    }
    params.push(patch.now, goalId, sessionId, scope.tenantId, patch.expectedRevision);
    // params.length is the 1-based position of the LAST pushed value; the
    // five tail values occupy positions length-4 … length.
    const [nowIdx, idIdx, sessionIdx, tenantIdx, revIdx] = [
      params.length - 4,
      params.length - 3,
      params.length - 2,
      params.length - 1,
      params.length
    ];
    sets.push(`updated_at = $${nowIdx}`);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [
        sessionId,
        scope.tenantId
      ]);
      if (patch.sessionFence) {
        const f = patch.sessionFence;
        const valid = await client.query(
          "SELECT 1 FROM sessions WHERE id=$1 AND tenant_id=$2 AND lifecycle='open' AND NOT dispatch_paused AND policy_revision=$3 AND control_revision=$4 AND stop_epoch=$5 AND next_input_seq=$6",
          [
            sessionId,
            scope.tenantId,
            f.policyRevision,
            f.controlRevision,
            f.stopEpoch,
            f.nextInputSeq
          ]
        );
        if (!valid.rowCount)
          throw new SessionError('goal_revision_conflict', '目标完成依据已过期。');
      }
      const updated = await client.query<GoalRow>(
        `UPDATE session_goals SET ${sets.join(', ')}
       WHERE id = $${idIdx} AND session_id = $${sessionIdx}
         AND tenant_id = $${tenantIdx} AND revision = $${revIdx}
       RETURNING *`,
        params
      );
      if ((updated.rowCount ?? 0) === 1) {
        for (const event of [...(patch.event ? [patch.event] : []), ...(patch.events ?? [])]) {
          const existing = await client.query(
            'SELECT 1 FROM session_events WHERE session_id=$1 AND source_kind=$2 AND source_event_id=$3',
            [sessionId, event.source.kind, event.source.eventId]
          );
          if (!existing.rowCount) {
            const allocated = await client.query<{ seq: string }>(
              'UPDATE sessions SET next_event_seq=next_event_seq+1 WHERE id=$1 AND tenant_id=$2 RETURNING (next_event_seq-1)::text AS seq',
              [sessionId, scope.tenantId]
            );
            await client.query(
              `INSERT INTO session_events(session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,
            actor_type,actor_id,type,item_id,audience,payload,occurred_at)
            VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
              [
                sessionId,
                allocated.rows[0]!.seq,
                event.eventId,
                event.source.kind,
                event.source.id,
                event.source.eventId,
                event.actor.type,
                event.actor.id,
                event.type,
                event.itemId ?? null,
                event.audience ?? 'members',
                JSON.stringify(event.payload ?? null),
                event.occurredAt
              ]
            );
          }
        }
        await commitSessionTransaction(this.pool, client);
        return mapGoalRow(requiredRow(updated.rows[0]));
      }
      const found = await client.query<GoalRow>(
        'SELECT * FROM session_goals WHERE id=$1 AND session_id=$2 AND tenant_id=$3',
        [goalId, sessionId, scope.tenantId]
      );
      const current = found.rows[0] ? mapGoalRow(found.rows[0]) : null;
      if (!current) throw new SessionError('goal_not_found', `goal ${goalId} not found`);
      throw new SessionError(
        'goal_revision_conflict',
        `goal ${goalId} moved from revision ${patch.expectedRevision} to ${current.revision}`
      );
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<SessionGoalRecord | null> {
    const result = await this.pool.query<GoalRow>(
      `SELECT * FROM session_goals
       WHERE id = $1 AND session_id = $2 AND tenant_id = $3`,
      [goalId, sessionId, scope.tenantId]
    );
    return (result.rowCount ?? 0) === 1 ? mapGoalRow(requiredRow(result.rows[0])) : null;
  }

  async listGoals(scope: SessionTenantScope, sessionId: string): Promise<SessionGoalRecord[]> {
    const result = await this.pool.query<GoalRow>(
      `SELECT * FROM session_goals WHERE session_id = $1 AND tenant_id = $2
       ORDER BY created_at ASC`,
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapGoalRow);
  }

  async listDueGoals(
    now: Date,
    limit: number
  ): Promise<Array<{ tenantId: string; sessionId: string; goal: SessionGoalRecord }>> {
    const result = await this.pool.query<GoalRow>(
      `SELECT * FROM session_goals
       WHERE keeco_owns_execution(execution_scope) AND status = 'active' AND next_wake IS NOT NULL AND next_wake <= $1
         AND NOT EXISTS (SELECT 1 FROM companion_goal_migrations m WHERE m.goal_id=session_goals.id AND m.session_id=session_goals.session_id
           AND m.tenant_id=session_goals.tenant_id AND m.state='activating')
       ORDER BY next_wake ASC
       LIMIT $2`,
      [now, limit]
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      goal: mapGoalRow(row)
    }));
  }

  // ---- Delegations + questions (US07, migration 0165) ------------------------------------

  async createDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput
  ): Promise<CreateDelegationOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock order: session row, then claims (same tail as every mutation).
      await client.query(`SELECT id FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        sessionId,
        scope.tenantId
      ]);
      const existing = await client.query<DelegationRow>(
        `SELECT * FROM session_delegations WHERE id = $1`,
        [input.delegationId]
      );
      if ((existing.rowCount ?? 0) === 1) {
        const record = mapDelegationRow(existing.rows[0]!);
        if (
          record.tenantId !== scope.tenantId ||
          record.sessionId !== sessionId ||
          !sameDelegationIntent(record, input)
        )
          throw new SessionError('delegation_identity_conflict', '委托凭据已用于其他内容。');
        await commitSessionTransaction(this.pool, client);
        return { outcome: 'replay' };
      }
      if (input.maxChildren !== undefined) {
        const count = await client.query<{ count: string }>(
          `SELECT count(*) FROM session_delegations WHERE tenant_id=$1 AND session_id=$2 AND parent_run_id=$3`,
          [scope.tenantId, sessionId, input.parentRunId]
        );
        if (Number(count.rows[0]?.count ?? 0) >= input.maxChildren) {
          await commitSessionTransaction(this.pool, client);
          return { outcome: 'max_children' };
        }
      }
      for (const resourceKey of input.resourceKeys) {
        const held = await client.query<{ delegation_id: string }>(
          `SELECT delegation_id FROM session_delegation_resources
           WHERE tenant_id = $1 AND session_id = $2 AND resource_key = $3
             AND released_at IS NULL`,
          [scope.tenantId, sessionId, resourceKey]
        );
        if ((held.rowCount ?? 0) === 1) {
          await commitSessionTransaction(this.pool, client);
          return {
            outcome: 'resource_conflict',
            resourceKey,
            heldBy: held.rows[0]!.delegation_id
          };
        }
      }
      await client.query(
        `INSERT INTO session_delegations (id, tenant_id, session_id, parent_run_id, child_run_id,
            kind, task_prompt, result_schema, context, recovery_capability, depth,
            resource_keys, wait_for, state, created_by_type, created_by_id,
            authority_ceiling, execution_scope, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7::jsonb, $8::jsonb, $9, $10,
            $11::text[], $12::text[], 'pending', $13, $14, $15::jsonb,
            COALESCE($16, keeco_execution_scope()), $17, $17)`,
        [
          input.delegationId,
          scope.tenantId,
          sessionId,
          input.parentRunId,
          input.kind,
          input.taskPrompt,
          JSON.stringify(input.resultSchema),
          JSON.stringify(input.context),
          input.recoveryCapability,
          input.depth,
          input.resourceKeys,
          input.waitFor,
          input.createdByType,
          input.createdById,
          JSON.stringify(input.authorityCeiling ?? null),
          // Omit/NULL means "this node executes": resolve it to the
          // connection's scope (the column default's own expression) so a
          // locally owned row stays claimable by keeco_owns_execution.
          input.executionScope ?? null,
          input.now
        ]
      );
      for (const resourceKey of input.resourceKeys) {
        await client.query(
          `INSERT INTO session_delegation_resources
             (tenant_id, session_id, resource_key, delegation_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, session_id, resource_key) DO UPDATE
             SET delegation_id = EXCLUDED.delegation_id, released_at = NULL
             WHERE session_delegation_resources.released_at IS NOT NULL`,
          [scope.tenantId, sessionId, resourceKey, input.delegationId]
        );
      }
      await commitSessionTransaction(this.pool, client);
      return { outcome: 'created' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null> {
    const result = await this.pool.query<DelegationRow>(
      `SELECT * FROM session_delegations
       WHERE id = $1 AND tenant_id = $2 AND session_id = $3`,
      [delegationId, scope.tenantId, sessionId]
    );
    return (result.rowCount ?? 0) === 1 ? mapDelegationRow(requiredRow(result.rows[0])) : null;
  }

  async listDelegations(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionDelegationRecord[]> {
    const result = await this.pool.query<DelegationRow>(
      `SELECT * FROM session_delegations WHERE tenant_id = $1 AND session_id = $2
       ORDER BY created_at ASC`,
      [scope.tenantId, sessionId]
    );
    return result.rows.map(mapDelegationRow);
  }

  // A05 read seam (二十三轮) — PG twin of SqliteSessionDelegationStore's pair.
  // Same bound discipline: LIMIT -1 means ALL in PostgreSQL too.
  private boundReadLimit(limit: number): number {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TypeError(
        `delegation read limit must be a positive integer (got ${String(limit)})`
      );
    }
    return Math.min(limit, DELEGATION_READ_LIMIT_CAP);
  }

  async listOpenDelegations(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]> {
    const result = await this.pool.query<DelegationRow>(
      `SELECT * FROM session_delegations WHERE tenant_id = $1
         AND state NOT IN ('settled', 'failed', 'canceled')
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT $2`,
      [scope.tenantId, this.boundReadLimit(limit)]
    );
    return result.rows.map(mapDelegationRow);
  }

  async listRecentDelegations(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]> {
    const result = await this.pool.query<DelegationRow>(
      `SELECT * FROM session_delegations WHERE tenant_id = $1
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT $2`,
      [scope.tenantId, this.boundReadLimit(limit)]
    );
    return result.rows.map(mapDelegationRow);
  }

  async scanSessionsWithActiveDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // Only open sessions converge; a terminal session's stragglers keep their
    // last durable state (its facts remain readable history).
    const result = await this.pool.query<{ session_id: string; tenant_id: string }>(
      `SELECT DISTINCT d.session_id, d.tenant_id
       FROM session_delegations d
       JOIN sessions s ON s.id = d.session_id AND s.tenant_id = d.tenant_id
       WHERE keeco_owns_execution(d.execution_scope) AND keeco_owns_execution(s.execution_scope) AND s.lifecycle = 'open' AND d.state IN ('pending', 'dispatched')
         AND d.session_id > $2
       ORDER BY d.session_id
       LIMIT $1`,
      [limit, afterSessionId ?? '']
    );
    return result.rows.map((row) => ({ sessionId: row.session_id, tenantId: row.tenant_id }));
  }

  async scanSessionsWithOutboundDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // F-B: the outbound (initiator) counterpart. No `JOIN sessions`, no
    // lifecycle filter — a closed parent session's SENT orders still owe
    // convergence. `IS NOT NULL` MUST come first: `keeco_owns_execution` is
    // `IS NOT DISTINCT FROM` (migrations/0200_independent_execution.sql), so
    // without it a cloud node (its scope set) would read NULL-scope rows as
    // "outbound" — they are historical local rows.
    const result = await this.pool.query<{ session_id: string; tenant_id: string }>(
      `SELECT DISTINCT d.session_id, d.tenant_id
       FROM session_delegations d
       WHERE d.execution_scope IS NOT NULL
         AND NOT keeco_owns_execution(d.execution_scope)
         AND d.state IN ('pending', 'dispatched')
         AND d.session_id > $2
       ORDER BY d.session_id
       LIMIT $1`,
      [limit, afterSessionId ?? '']
    );
    return result.rows.map((row) => ({ sessionId: row.session_id, tenantId: row.tenant_id }));
  }

  async delegationOfChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    childRunId: string
  ): Promise<SessionDelegationRecord | null> {
    const result = await this.pool.query<DelegationRow>(
      `SELECT * FROM session_delegations
       WHERE tenant_id = $1 AND session_id = $2 AND child_run_id = $3`,
      [scope.tenantId, sessionId, childRunId]
    );
    return (result.rowCount ?? 0) === 1 ? mapDelegationRow(requiredRow(result.rows[0])) : null;
  }

  async countActiveByParent(
    scope: SessionTenantScope,
    sessionId: string,
    parentRunId: string
  ): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_delegations
       WHERE tenant_id = $1 AND session_id = $2 AND parent_run_id = $3`,
      [scope.tenantId, sessionId, parentRunId]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async attachChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    childRunId: string,
    now: Date
  ): Promise<'attached' | 'already' | 'not_found'> {
    const updated = await this.pool.query<DelegationRow>(
      `UPDATE session_delegations
       SET child_run_id = $4, state = 'dispatched', updated_at = $5
       WHERE id = $1 AND tenant_id = $2 AND session_id = $3
         AND state NOT IN ('settled','failed','canceled')
         AND child_run_id IS NULL`,
      [delegationId, scope.tenantId, sessionId, childRunId, now]
    );
    if ((updated.rowCount ?? 0) === 1) return 'attached';
    const current = await this.getDelegation(scope, sessionId, delegationId);
    if (!current) return 'not_found';
    return current.childRunId === childRunId ? 'already' : 'not_found';
  }

  async setDelegationState(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    state: SessionDelegationRecord['state'],
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    const updated = await this.pool.query<DelegationRow>(
      `UPDATE session_delegations SET state = $4, updated_at = $5
       WHERE id = $1 AND tenant_id = $2 AND session_id = $3
         AND state NOT IN ('settled', 'failed', 'canceled')
       RETURNING *`,
      [delegationId, scope.tenantId, sessionId, state, now]
    );
    if ((updated.rowCount ?? 0) === 1) return mapDelegationRow(requiredRow(updated.rows[0]));
    return this.getDelegation(scope, sessionId, delegationId);
  }

  async settleDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    settlement: DelegationSettlement,
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize sibling settlements so the last abandoned waiter always
      // observes the other terminal rows before releasing shared questions.
      await client.query('SELECT id FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [
        sessionId,
        scope.tenantId
      ]);
      const updated = await client.query<DelegationRow>(
        `UPDATE session_delegations
         SET state = $4,
             result = $5::jsonb, result_digest = $6, result_valid = $7, failure = $8::jsonb,
             updated_at = $9
         WHERE id = $1 AND tenant_id = $2 AND session_id = $3
           AND state NOT IN ('settled', 'failed', 'canceled')
         RETURNING *`,
        [
          delegationId,
          scope.tenantId,
          sessionId,
          settlement.status,
          settlement.status === 'settled' ? JSON.stringify(settlement.result) : null,
          settlement.status === 'settled' ? settlement.resultDigest : null,
          settlement.status === 'settled' ? settlement.resultValid : null,
          settlement.status === 'settled' ? null : JSON.stringify(settlement.failure),
          now
        ]
      );
      if ((updated.rowCount ?? 0) === 0) {
        await commitSessionTransaction(this.pool, client);
        return this.getDelegation(scope, sessionId, delegationId);
      }
      if (settlement.status === 'canceled' && settlement.failure.code === 'user_abandoned') {
        await client.query(
          `UPDATE session_questions q SET blocking='none'
           WHERE q.tenant_id=$1 AND q.session_id=$2 AND q.status='asked'
             AND $3=ANY(q.waiting_delegation_ids)
             AND NOT EXISTS (SELECT 1 FROM session_delegations d
               WHERE d.tenant_id=q.tenant_id AND d.session_id=q.session_id
                 AND d.id=ANY(q.waiting_delegation_ids)
                 AND d.state NOT IN ('settled','failed','canceled'))`,
          [scope.tenantId, sessionId, delegationId]
        );
      }
      // Terminal delegations hold no claims (R10 release-on-settle).
      await client.query(
        `UPDATE session_delegation_resources SET released_at = $4
         WHERE tenant_id = $1 AND session_id = $2 AND delegation_id = $3
           AND released_at IS NULL`,
        [scope.tenantId, sessionId, delegationId, now]
      );
      await commitSessionTransaction(this.pool, client);
      return mapDelegationRow(requiredRow(updated.rows[0]));
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async countActiveResourceClaims(scope: SessionTenantScope, resourceKey: string): Promise<number> {
    // Statement mirror of the SQLite twin (delegation-sqlite.ts): claims are
    // released by settleDelegation's coordinated batch, so an unreleased row
    // IS an active claim — the count needs no state join. Read-only, no
    // transaction. Lets cloud compositions (PgSessionStore IS the delegation
    // substrate) wire the exit-facts port for real instead of passing null
    // and reading a false zero (A03 request, 2026-10-18).
    const result = await this.pool.query<{ count: string | number }>(
      `SELECT count(*) AS count FROM session_delegation_resources
       WHERE tenant_id=$1 AND resource_key=$2 AND released_at IS NULL`,
      [scope.tenantId, resourceKey]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async createQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    input: {
      questionId: string;
      sourceKey?: string;
      responseMode?: 'continue' | 'respond';
      question: string;
      options: SessionQuestionRecord['options'];
      blocking: SessionQuestionRecord['blocking'];
      askedByRun: string | null;
      sourceInputSeq?: number | null;
      waitingDelegationIds: readonly string[];
      now: Date;
    }
  ): Promise<
    | { outcome: 'created'; record: SessionQuestionRecord }
    | { outcome: 'duplicate'; record: SessionQuestionRecord }
  > {
    const inserted = await this.pool.query<QuestionRow>(
      `INSERT INTO session_questions (tenant_id, session_id, question_id, question, options,
          blocking, asked_by_run, waiting_delegation_ids, status, created_at, source_input_seq, source_key, response_mode)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::text[], 'asked', $9, $10, $11, $12)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        scope.tenantId,
        sessionId,
        input.questionId,
        input.question,
        input.options === null ? null : JSON.stringify(input.options),
        input.blocking,
        input.askedByRun,
        input.waitingDelegationIds,
        input.now,
        input.sourceInputSeq ?? null,
        input.sourceKey ?? null,
        input.responseMode ?? 'continue'
      ]
    );
    if ((inserted.rowCount ?? 0) === 1)
      return { outcome: 'created', record: mapQuestionRow(requiredRow(inserted.rows[0])) };
    const existing = input.sourceKey
      ? (await this.listQuestions(scope, sessionId)).find((q) => q.sourceKey === input.sourceKey)
      : await this.getQuestion(scope, sessionId, input.questionId);
    if (!existing) {
      throw new SessionError('question_not_found', `question ${input.questionId} disappeared`);
    }
    return { outcome: 'duplicate', record: existing };
  }

  async getQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string
  ): Promise<SessionQuestionRecord | null> {
    const result = await this.pool.query<QuestionRow>(
      `SELECT * FROM session_questions
       WHERE tenant_id = $1 AND session_id = $2 AND question_id = $3`,
      [scope.tenantId, sessionId, questionId]
    );
    return (result.rowCount ?? 0) === 1 ? mapQuestionRow(requiredRow(result.rows[0])) : null;
  }

  async listQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { status?: 'asked' | 'answered' }
  ): Promise<SessionQuestionRecord[]> {
    const result = await this.pool.query<QuestionRow>(
      `SELECT * FROM session_questions WHERE tenant_id = $1 AND session_id = $2
         AND ($3::text IS NULL OR status = $3)
       ORDER BY created_at ASC`,
      [scope.tenantId, sessionId, options?.status ?? null]
    );
    return result.rows.map(mapQuestionRow);
  }

  async answerQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    answer: unknown,
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    return this.answerQuestions(
      scope,
      sessionId,
      [{ questionId, answer }],
      actor,
      now,
      followUpRequested
    );
  }

  async answerQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    answers: readonly { questionId: string; answer: unknown }[],
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The first answer shares the Session lock with membership changes and
      // stop/archive. A stale HTTP permission check cannot authorize a write.
      const session = await client.query<SessionRow>(
        'SELECT * FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [sessionId, scope.tenantId]
      );
      if (!session.rows[0]) {
        await commitSessionTransaction(this.pool, client);
        return 'not_found';
      }
      const sessionRow = session.rows[0];
      const updates: { questionId: string; answer: unknown }[] = [];
      for (const { questionId, answer } of answers) {
        const row = await client.query<QuestionRow>(
          `SELECT * FROM session_questions
         WHERE tenant_id = $1 AND session_id = $2 AND question_id = $3 FOR UPDATE`,
          [scope.tenantId, sessionId, questionId]
        );
        if ((row.rowCount ?? 0) === 0) {
          await commitSessionTransaction(this.pool, client);
          return 'not_found';
        }
        const current = requiredRow(row.rows[0]);
        const membership = await client.query<MembershipRow>(
          `SELECT * FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
          AND principal_type=$3 AND principal_id=$4 AND status='active'`,
          [sessionId, scope.tenantId, actor.type, actor.id]
        );
        const member = membership.rows[0];
        if (
          !member ||
          !roleAllows(member.role as SessionMemberRole, 'interaction.respond') ||
          (!roleAllows(member.role as SessionMemberRole, 'input.submit') &&
            !questionOffersOption(current.options, answer)) ||
          (member.role !== 'owner' &&
            !member.history_grant &&
            (current.source_input_seq == null ||
              Number(current.source_input_seq) <
                Number(member.history_from_input_seq ?? sessionRow.next_input_seq))) ||
          (current.status === 'asked' && sessionRow.lifecycle !== 'open')
        ) {
          await commitSessionTransaction(this.pool, client);
          return 'permission_denied';
        }
        if (current.status === 'answered') {
          const same =
            JSON.stringify(current.answer) === JSON.stringify(answer) ||
            (current.answer === null && answer === null);
          if (!same) await client.query('ROLLBACK');
          if (!same) return 'answer_conflict';
          continue;
        }
        updates.push({ questionId, answer });
      }
      for (const { questionId, answer } of updates) {
        await client.query(
          `UPDATE session_questions
         SET status = 'answered', answer = $4::jsonb, answered_by_type = $5,
             answered_by_id = $6, answered_at = $7, follow_up_requested = $8,
             answer_effects_pending = true, answer_recovery_after = $7
         WHERE tenant_id = $1 AND session_id = $2 AND question_id = $3`,
          [
            scope.tenantId,
            sessionId,
            questionId,
            JSON.stringify(answer),
            actor.type,
            actor.id,
            now,
            followUpRequested
          ]
        );
      }
      await commitSessionTransaction(this.pool, client);
      return updates.length ? 'answered' : 'replay';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async setFollowUpInput(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    inputId: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE session_questions SET follow_up_input_id = $4
       WHERE tenant_id = $1 AND session_id = $2 AND question_id = $3
         AND follow_up_input_id IS NULL`,
      [scope.tenantId, sessionId, questionId, inputId]
    );
  }

  async scanPendingQuestionEffects(
    limit: number,
    now: Date
  ): Promise<
    readonly {
      sessionId: string;
      tenantId: string;
      questionId: string;
    }[]
  > {
    const result = await this.pool.query<{
      session_id: string;
      tenant_id: string;
      question_id: string;
    }>(
      `SELECT q.session_id, q.tenant_id, q.question_id FROM session_questions q
       WHERE q.status='answered' AND q.answer_effects_pending
         AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=q.session_id AND keeco_owns_execution(s.execution_scope))
         AND (q.answer_recovery_after IS NULL OR q.answer_recovery_after<=$2)
       ORDER BY q.answer_recovery_after NULLS FIRST, q.answered_at, q.session_id, q.question_id LIMIT $1`,
      [limit, now]
    );
    return result.rows.map((row) => ({
      sessionId: row.session_id,
      tenantId: row.tenant_id,
      questionId: row.question_id
    }));
  }

  async refuseQuestionFollowUp(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    event: AppendEventInput
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [
        sessionId,
        scope.tenantId
      ]);
      const closed = await client.query(
        `UPDATE session_questions q SET follow_up_requested=false,answer_effects_pending=false,answer_recovery_after=NULL
         WHERE q.session_id=$1 AND q.tenant_id=$2 AND q.question_id=$3 AND q.status='answered'
           AND q.follow_up_requested AND q.answer_effects_pending AND q.follow_up_input_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=q.session_id AND i.tenant_id=q.tenant_id
             AND i.actor_type='service' AND i.actor_id='delegation' AND i.content->>'questionId'=q.question_id)
         RETURNING question_id`,
        [sessionId, scope.tenantId, questionId]
      );
      if (!closed.rowCount) {
        await commitSessionTransaction(this.pool, client);
        return false;
      }
      const existing = await client.query(
        'SELECT 1 FROM session_events WHERE session_id=$1 AND source_kind=$2 AND source_event_id=$3',
        [sessionId, event.source.kind, event.source.eventId]
      );
      if (!existing.rowCount) {
        const allocated = await client.query<{ seq: string }>(
          'UPDATE sessions SET next_event_seq=next_event_seq+1 WHERE id=$1 AND tenant_id=$2 RETURNING (next_event_seq-1)::text AS seq',
          [sessionId, scope.tenantId]
        );
        await client.query(
          `INSERT INTO session_events(session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,
          actor_type,actor_id,type,item_id,audience,payload,occurred_at)
          VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
          [
            sessionId,
            allocated.rows[0]!.seq,
            event.eventId,
            event.source.kind,
            event.source.id,
            event.source.eventId,
            event.actor.type,
            event.actor.id,
            event.type,
            event.itemId ?? null,
            event.audience ?? 'members',
            JSON.stringify(event.payload ?? null),
            event.occurredAt
          ]
        );
      }
      await commitSessionTransaction(this.pool, client);
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async markQuestionEffects(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    complete: boolean,
    retryAfter: Date | null
  ): Promise<void> {
    await this.pool.query(
      `UPDATE session_questions SET answer_effects_pending=NOT $4::boolean, answer_recovery_after=$5
       WHERE tenant_id=$1 AND session_id=$2 AND question_id=$3 AND status='answered' AND answer_effects_pending`,
      [scope.tenantId, sessionId, questionId, complete, retryAfter]
    );
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): [string, string] {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const separator = decoded.lastIndexOf('|');
  if (separator < 0) throw new SessionError('cursor_invalid', 'invalid session list cursor');
  return [decoded.slice(0, separator), decoded.slice(separator + 1)];
}

function requiredRow<T>(row: T | undefined): T {
  if (row === undefined) throw new Error('Session persistence returned no expected row');
  return row;
}
