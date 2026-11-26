import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import {
  PgProjects,
  PgProjectMaterials,
  type ProjectMaterialStore,
  PgSessionStore,
  PgSessionAdmission,
  SessionTitles,
  SessionEventReader,
  SessionItemProjection,
  readingPositionOf,
  effectiveRole,
  roleAllows,
  canTransitionSessionLifecycle,
  type ProjectRepository,
  type SessionStore,
  type SessionProjectionStore,
  type SessionAdmissionStore,
  type ProjectActor,
  type SessionRecord,
  type SessionAction
} from '@keeco/session';
import { permissionSource, type CapabilityPermissionPort } from '@keeco/plugin-permissions';
import { workManagementSpecs } from './specs.js';

/** The document read call the project-material flow needs (host-owned store). */
export interface WorkManagementDocumentsPort {
  readDocument(
    actor: ProjectActor,
    documentId: string,
    version: number
  ): Promise<{ version: number; digest: string; format: string; sourceName: string }>;
}

export interface WorkManagementOptions {
  pool?: Pool;
  services?: {
    projects: ProjectRepository;
    materials?: ProjectMaterialStore;
    sessions: SessionStore & SessionProjectionStore;
    questions: Pick<PgSessionStore, 'listQuestions'>;
    admission: SessionAdmissionStore;
    reader: WorkManagementReader;
  };
  permissions: CapabilityPermissionPort;
  documents?: WorkManagementDocumentsPort;
  documentAccess?: import('@keeco/document').DocumentConsumerGuard;
  reconcileMessages: (scope: { tenantId: string }, sessionId: string) => Promise<void>;
}

export interface WorkManagementReader {
  projectOwner(id: string): Promise<{ tenant_id: string; owner_user_id: string } | undefined>;
  sessionScope(id: string): Promise<{ tenant_id: string } | undefined>;
  searchProjects(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    limit: number,
    offset: number
  ): Promise<{ id: string }[]>;
  searchSessions(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    projectId: string | null,
    limit: number,
    offset: number
  ): Promise<{ id: string }[]>;
  latestRun(
    tenantId: string,
    sessionId: string,
    fromSeq: number
  ): Promise<{ id: string; status: string; updated_at: Date } | undefined>;
}

/**
 * Business operations shared by the session-management and projects modules,
 * dispatched by native tool calls and the MCP adapter. The class owns no
 * plugin: both modules own their tool surfaces and pass this service's
 * execution entry through a resolve port. No HTTP loopback, model-supplied
 * identity, or separate execution engine.
 */
export class WorkManagement {
  private readonly projects: ProjectRepository;
  private readonly materials: ProjectMaterialStore | undefined;
  private readonly sessions: SessionStore & SessionProjectionStore;
  private readonly admission: SessionAdmissionStore;
  private readonly reader: WorkManagementReader;
  private readonly titles: SessionTitles;
  private readonly questions: Pick<PgSessionStore, 'listQuestions'>;
  constructor(private readonly options: WorkManagementOptions) {
    const services = options.services;
    if (!services && !options.pool) throw new Error('work_management_storage_required');
    this.projects = services?.projects ?? new PgProjects(options.pool!);
    this.materials = services ? services.materials : new PgProjectMaterials(options.pool!);
    this.sessions = services?.sessions ?? new PgSessionStore(options.pool!);
    this.admission = services?.admission ?? new PgSessionAdmission(options.pool!);
    this.reader = services?.reader ?? new PgWorkManagementReader(options.pool!);
    this.questions = services?.questions ?? new PgSessionStore(options.pool!);
    this.titles = new SessionTitles({ store: this.sessions });
  }

  async execute(
    operation: string,
    raw: Record<string, unknown>,
    run: RunRecord,
    callId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const permissions = this.options.permissions;
    const principal = run.input.principal;
    // Keep original input/principal validation and diagnostics authoritative.
    if (!principal || principal.subject.kind !== 'user')
      return this.executeAuthorized(operation, raw, run, callId, signal);
    const target =
      operation === 'project.create'
        ? 'projects.create'
        : ['project.search', 'project.read', 'project.materials.list'].includes(operation)
          ? 'projects.read'
          : operation.startsWith('project.')
            ? 'projects.manage'
            : operation === 'session.create'
              ? 'sessions.create'
              : [
                    'session.update',
                    'session.archive',
                    'session.restore',
                    'session.project.assign'
                  ].includes(operation)
                ? 'sessions.manage'
                : 'sessions.read';
    const required = [
      ...new Set([
        'sessions.read',
        target,
        ...(operation === 'session.project.assign' ? ['projects.manage'] : [])
      ])
    ].filter((permission) => permissions.applicationPolicyKey?.(permission));
    const apply = permissions.withApplicationPolicy?.bind(permissions);
    if (required.length && !apply) throw new Error('application_policy_guard_unavailable');
    const source = permissionSource(principal);
    const task = required.reduceRight(
      (inner: () => Promise<Record<string, unknown>>, permission) => () =>
        apply!(source, permission, inner),
      () => this.executeAuthorized(operation, raw, run, callId, signal)
    );
    const result = await task();
    // Read-only calls do not necessarily commit: their final disclosure still
    // consumes the current policy after the original fresh/source checks.
    for (const permission of required) await apply!(source, permission, async () => undefined);
    return result;
  }

  private async executeAuthorized(
    operation: string,
    raw: Record<string, unknown>,
    run: RunRecord,
    callId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const spec = workManagementSpecs.find((s) => s.id === operation);
    if (!spec) throw new Error('未知的项目或会话操作。');
    const input = spec.schema.parse(raw) as Record<string, unknown>;
    const principal = run.input.principal;
    const sourceId = run.input.sessionContext?.sessionId;
    if (
      !principal ||
      principal.subject.kind !== 'user' ||
      principal.delegatedBy ||
      run.input.sessionContext?.parentRunId ||
      !sourceId
    )
      throw new Error('需要由当前账号的主会话执行项目与会话管理。');
    const source = permissionSource(principal);
    if (operation === 'session.current') input.sessionId = sourceId;
    const { permissions } = this.options;
    const authorize = async () => {
      signal?.throwIfAborted();
      const offer = await permissions.assertCall(run, operation, input, callId);
      if (offer.scope.kind !== 'resources') throw new Error('管理能力授权范围不正确。');
      const ids = offer.scope.contextIds;
      const current = await permissions.contexts(source, operation);
      const actors = current.contexts
        .filter((c) => ids.includes(c.id) && c.canRemember)
        .map((c) => ({ tenantId: c.tenantId, userId: c.id, kind: c.kind }));
      const sourceSession = await this.sessions.getSession(
        { tenantId: principal.tenantId },
        sourceId
      );
      const members = await this.sessions.listMemberships(
        { tenantId: principal.tenantId },
        sourceId
      );
      if (
        !sourceSession ||
        sourceSession.lifecycle !== 'open' ||
        !readingPositionOf(sourceSession, members, 'human', principal.subject.id)
      )
        throw new Error('当前会话已不可访问。');
      // A capability grant is not consent to expose private account resources
      // to another participant. Keep broad management in a private conversation.
      const shared = members.some(
        (m) =>
          m.status === 'active' &&
          (m.principalType !== 'human' || m.principalId !== principal.subject.id)
      );
      if (
        shared &&
        !(
          input.sessionId === sourceId &&
          ['session.current', 'session.read', 'session.messages.read', 'session.status'].includes(
            operation
          )
        )
      )
        throw new Error('请在只有你参与的会话中管理其他项目或会话，避免向当前参与者透露私密内容。');
      return { actors, shared, sourcePolicy: sourceSession.policyRevision };
    };
    if (operation === 'session.archive' && input.sessionId === sourceId)
      throw new Error('当前会话正在执行本次操作，请从另一个会话归档它。');
    const initial = await authorize();
    const actors = initial.actors;
    const observedPolicies = new Map<string, { tenantId: string; revision: number }>();
    const fresh = async () => {
      const latest = await authorize();
      if (JSON.stringify(latest) !== JSON.stringify(initial))
        throw new Error('权限或会话参与者已变化，请重新操作。');
      for (const [id, observed] of observedPolicies) {
        const current = await this.sessions.getSession({ tenantId: observed.tenantId }, id);
        if (
          !current ||
          current.lifecycle === 'tombstoned' ||
          current.policyRevision !== observed.revision
        )
          throw new Error('目标会话权限已变化，请重新操作。');
      }
    };
    const actorForProject = async (projectId: string) => {
      const row = await this.reader.projectOwner(projectId);
      const actor =
        row && actors.find((a) => a.tenantId === row.tenant_id && a.userId === row.owner_user_id);
      if (!actor) throw new Error('项目不存在或你没有操作权限。');
      await this.projects.get(actor, projectId);
      return actor;
    };
    const resolveSession = async (sessionId: string, action: SessionAction = 'session.read') => {
      const row = await this.reader.sessionScope(sessionId);
      if (!row) throw new Error('会话不存在或你没有操作权限。');
      const scope = { tenantId: row.tenant_id };
      const session = await this.sessions.getSession(scope, sessionId);
      const memberships = await this.sessions.listMemberships(scope, sessionId);
      for (const actor of actors.filter((a) => a.tenantId === row.tenant_id)) {
        const role = effectiveRole(memberships, 'human', actor.userId);
        const position = session && readingPositionOf(session, memberships, 'human', actor.userId);
        if (
          session &&
          session.lifecycle !== 'tombstoned' &&
          role &&
          roleAllows(role, action) &&
          position
        ) {
          if (!observedPolicies.has(sessionId))
            observedPolicies.set(sessionId, {
              tenantId: scope.tenantId,
              revision: session.policyRevision
            });
          if (initial.shared) {
            const positions = memberships
              .filter((m) => m.status === 'active')
              .map((m) => readingPositionOf(session, memberships, m.principalType, m.principalId));
            if (positions.some((p) => !p)) throw new Error('会话可见范围已变化。');
            return {
              actor,
              session,
              role,
              position: {
                audience: 'members' as const,
                historyFromInputSeq: Math.max(
                  position.historyFromInputSeq,
                  ...positions.map((p) => p!.historyFromInputSeq)
                )
              }
            };
          }
          return { actor, session, role, position };
        }
      }
      throw new Error('会话不存在或你没有操作权限。');
    };
    const sessionView = async (session: SessionRecord, actor: ProjectActor) => ({
      id: session.id,
      title: session.title,
      lifecycle: session.lifecycle,
      revision: session.revision,
      projectId: initial.shared
        ? null
        : ((await this.projects.sessionProjects(actor, [session.id]))[session.id] ?? null),
      createdAt: session.createdAt.toISOString(),
      updatedAt: session.updatedAt.toISOString()
    });
    let result: Record<string, unknown>;
    const query = (input.query as string | undefined) ?? '';
    const offset = (input.offset as number | undefined) ?? 0;
    const limit = (input.limit as number | undefined) ?? 20;
    if (operation === 'project.search') {
      const rows = {
        rows: await this.reader.searchProjects(
          actors,
          input.lifecycle as string,
          query,
          limit + 1,
          offset
        )
      };
      const projects = [];
      for (const row of rows.rows.slice(0, limit))
        projects.push(await this.projects.get(await actorForProject(row.id), row.id));
      result = { projects, nextOffset: rows.rows.length > limit ? offset + limit : null };
    } else if (operation === 'project.create') {
      const actor = actors.find((a) => a.kind === 'personal');
      if (!actor) throw new Error('当前授权不包含个人项目创建权限。');
      await fresh();
      result = {
        project: await this.projects.create(actor, {
          name: input.name as string,
          description: input.description as string,
          commandKey: `agent:${run.id}:${callId}`
        })
      };
    } else if (operation.startsWith('project.')) {
      const projectId = input.projectId as string;
      const actor = await actorForProject(projectId);
      const project = await this.projects.get(actor, projectId);
      if (operation === 'project.read') result = { project };
      else if (operation === 'project.materials.list') {
        if (!this.materials) throw new Error('项目资料服务暂不可用。');
        const materials = await this.materials.list(actor, projectId);
        result = {
          materials: materials.slice(offset, offset + limit),
          nextOffset: materials.length > offset + limit ? offset + limit : null
        };
      } else if (operation === 'project.materials.add') {
        const documents = this.options.documents;
        if (!documents || !this.materials) throw new Error('文档服务暂不可用。');
        await fresh();
        result = {
          material: await this.materials.add(
            actor,
            projectId,
            { documentId: input.documentId as string, commandKey: `agent:${run.id}:${callId}` },
            async (documentId) => {
              const read = () => documents.readDocument(actor, documentId, 0);
              const document = this.options.documentAccess
                ? await this.options.documentAccess(actor, 'read', fresh, read)
                : await read();
              return {
                version: document.version,
                digest: document.digest,
                format: document.format,
                sourceName: document.sourceName
              };
            }
          )
        };
      } else if (operation === 'project.materials.remove') {
        if (!this.materials) throw new Error('项目资料服务暂不可用。');
        await fresh();
        await this.materials.remove(actor, projectId, input.materialId as string);
        result = { removed: true, sourceDocumentDeleted: false };
      } else {
        await fresh();
        result = {
          project: await this.projects.update(actor, projectId, {
            expectedRevision: input.expectedRevision as number,
            name: (input.name as string | undefined) ?? project.name,
            description: (input.description as string | undefined) ?? project.description,
            lifecycle:
              operation === 'project.archive'
                ? 'archived'
                : operation === 'project.restore'
                  ? 'active'
                  : project.lifecycle
          })
        };
      }
    } else if (operation === 'session.search') {
      if (input.projectId) await actorForProject(input.projectId as string);
      const rows = {
        rows: await this.reader.searchSessions(
          actors,
          input.lifecycle as string,
          query,
          (input.projectId as string | undefined) ?? null,
          limit + 1,
          offset
        )
      };
      const sessions = [];
      for (const row of rows.rows.slice(0, limit)) {
        const access = await resolveSession(row.id);
        sessions.push(await sessionView(access.session, access.actor));
      }
      result = {
        sessions,
        nextOffset: rows.rows.length > limit ? offset + limit : null,
        searchScope: '会话名称；历史内容请读取会话记录。'
      };
    } else if (operation === 'session.create') {
      const projectId = input.projectId as string | undefined;
      const actor = projectId
        ? await actorForProject(projectId)
        : actors.find((a) => a.kind === 'personal');
      if (!actor) throw new Error('当前授权不包含个人会话创建权限。');
      await fresh();
      const created = await this.sessions.createSession({
        sessionId: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: run.workspaceId,
        ownerType: 'human',
        ownerId: actor.userId,
        title: input.title as string,
        now: new Date(),
        management: { commandKey: `agent:${run.id}:${callId}`, ...(projectId ? { projectId } : {}) }
      });
      result = { session: await sessionView(created, actor), taskStarted: false };
    } else {
      const sessionId = input.sessionId as string;
      const action: SessionAction =
        operation === 'session.update'
          ? 'session.rename'
          : ['session.archive', 'session.restore'].includes(operation)
            ? 'session.archive'
            : 'session.read';
      const { actor, session, role, position } = await resolveSession(sessionId, action);
      const scope = { tenantId: actor.tenantId };
      if (operation === 'session.read' || operation === 'session.current') {
        const view = await sessionView(session, actor);
        // A private project's name/identity is not automatically shared with session guests.
        if (initial.shared) view.projectId = null;
        const project = view.projectId ? await this.projects.get(actor, view.projectId) : null;
        result = {
          session: view,
          role,
          historyFromInputSeq: position.historyFromInputSeq,
          ...(operation === 'session.current'
            ? {
                project,
                projectState: initial.shared ? 'not_visible' : project ? 'attached' : 'none'
              }
            : {})
        };
      } else if (operation === 'session.messages.read') {
        await this.options.reconcileMessages(scope, sessionId);
        await new SessionItemProjection({ store: this.sessions }).advance(scope, sessionId);
        const page = await new SessionEventReader({ store: this.sessions }).items(
          scope,
          sessionId,
          position,
          this.sessions,
          { afterSeq: input.afterSeq as number, limit }
        );
        const current = await resolveSession(sessionId);
        if (
          current.session.policyRevision !== session.policyRevision ||
          JSON.stringify(current.position) !== JSON.stringify(position)
        )
          throw new Error('会话可见范围已变化，请重新读取。');
        // Return visible semantic records only; never raw tool arguments/results.
        result = {
          items: page.items
            .filter((i) => ['user_message', 'agent_message'].includes(i.kind))
            .map((i) => {
              const text = JSON.stringify(i.payload);
              return {
                itemId: i.itemId,
                kind: i.kind,
                throughCursor: i.throughCursor,
                content: text.slice(0, 16000),
                truncated: text.length > 16000
              };
            }),
          hasMore: page.hasMore,
          nextAfterSeq: page.hasMore ? page.through : null,
          coverage: '已提交且当前可见的消息；不包含工具原始参数或尚未保存的流式输出。'
        };
      } else if (operation === 'session.status') {
        const live = await this.admission.liveRootRun(scope, sessionId);
        const pending = await this.admission.listInputs(scope, sessionId, {
          pendingOnly: true,
          afterSeq: Math.max(0, position.historyFromInputSeq - 1),
          limit: 100,
          withAuthorityCeiling: false
        });
        const questions = await this.questions.listQuestions(scope, sessionId, { status: 'asked' });
        const latest = await this.reader.latestRun(
          actor.tenantId,
          sessionId,
          position.historyFromInputSeq
        );
        const visibleLive = live && latest?.id === live.runId ? live : null;
        result = {
          session: await sessionView(session, actor),
          dispatchPaused: session.dispatchPaused ?? false,
          liveRun: visibleLive,
          latestRun: latest
            ? { id: latest.id, status: latest.status, updatedAt: latest.updated_at }
            : null,
          pendingInputs: pending.map((i) => ({ id: i.id, status: i.status, inputSeq: i.inputSeq })),
          pendingInputsTruncated: pending.length === 100,
          waitingQuestionCount: questions.filter(
            (q) =>
              position.historyFromInputSeq === 0 ||
              (q.sourceInputSeq !== null &&
                q.sourceInputSeq !== undefined &&
                q.sourceInputSeq >= position.historyFromInputSeq)
          ).length,
          note: '这里只报告执行状态；没有运行中的任务，不代表用户目标已经完成。'
        };
      } else if (operation === 'session.update') {
        await fresh();
        const changed = await this.titles.rename(
          scope,
          { type: 'human', id: actor.userId },
          sessionId,
          {
            title: input.title as string,
            source: 'delegated',
            expectedRevision: input.expectedRevision as number,
            eventId: `agent:${run.id}:${callId}`
          }
        );
        if (changed.outcome !== 'renamed' && changed.outcome !== 'kept')
          throw new Error(
            changed.outcome === 'refused' ? changed.message : '会话已变化，请读取最新版本后重试。'
          );
        result = { session: await sessionView(changed.session, actor) };
      } else if (operation === 'session.project.assign') {
        if (input.projectId) {
          const target = await actorForProject(input.projectId as string);
          if (target.tenantId !== actor.tenantId || target.userId !== actor.userId)
            throw new Error('会话与项目归属不一致，不能直接移动。');
        }
        await fresh();
        await this.projects.assign(
          actor,
          sessionId,
          input.projectId as string | null,
          input.expectedRevision as number
        );
        result = {
          session: await sessionView((await this.sessions.getSession(scope, sessionId))!, actor)
        };
      } else {
        const lifecycle = operation === 'session.archive' ? 'archived' : 'open';
        if (!canTransitionSessionLifecycle(session.lifecycle, lifecycle))
          throw new Error('当前会话状态不允许这次操作。');
        await fresh();
        const changed = await this.sessions.setLifecycle(
          scope,
          sessionId,
          lifecycle,
          input.expectedRevision as number,
          new Date()
        );
        if (changed.outcome === 'revision_conflict')
          throw new Error('会话已变化，请读取最新版本后重试。');
        result = { session: await sessionView(changed.session, actor), executionChanged: false };
      }
    }
    await fresh();
    return result;
  }
}

/** Managed storage reads; business decisions stay in WorkManagement. */
export class PgWorkManagementReader implements WorkManagementReader {
  constructor(private readonly pool: Pool) {}
  async projectOwner(projectId: string) {
    return (
      await this.pool.query<{ tenant_id: string; owner_user_id: string }>(
        'SELECT tenant_id,owner_user_id FROM projects WHERE id=$1',
        [projectId]
      )
    ).rows[0];
  }
  async sessionScope(sessionId: string) {
    return (
      await this.pool.query<{ tenant_id: string }>('SELECT tenant_id FROM sessions WHERE id=$1', [
        sessionId
      ])
    ).rows[0];
  }
  async searchProjects(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    limit: number,
    offset: number
  ) {
    const subjects = JSON.stringify(actors);
    return (
      await this.pool.query<{ id: string }>(
        `SELECT p.id FROM projects p JOIN jsonb_to_recordset($1::jsonb) a("tenantId" text,"userId" text)
         ON p.tenant_id=a."tenantId" AND p.owner_user_id=a."userId"
         WHERE ($2='all' OR p.lifecycle=$2) AND ($3='' OR strpos(lower(p.name||' '||p.description),lower($3))>0)
         ORDER BY p.updated_at DESC,p.id LIMIT $4 OFFSET $5`,
        [subjects, lifecycle, query, limit, offset]
      )
    ).rows;
  }
  async searchSessions(
    actors: ProjectActor[],
    lifecycle: string,
    query: string,
    projectId: string | null,
    limit: number,
    offset: number
  ) {
    const subjects = JSON.stringify(actors);
    return (
      await this.pool.query<{ id: string }>(
        `SELECT DISTINCT s.id,s.updated_at FROM sessions s JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
         JOIN jsonb_to_recordset($1::jsonb) a("tenantId" text,"userId" text) ON a."tenantId"=m.tenant_id AND a."userId"=m.principal_id
         WHERE m.principal_type='human' AND m.status='active' AND s.lifecycle<>'tombstoned'
         AND ($2='all' OR s.lifecycle=$2) AND ($3='' OR strpos(lower(s.title),lower($3))>0)
         AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id AND ps.tenant_id=s.tenant_id AND ps.project_id=$4))
         ORDER BY s.updated_at DESC,s.id LIMIT $5 OFFSET $6`,
        [subjects, lifecycle, query, projectId, limit, offset]
      )
    ).rows;
  }
  async latestRun(tenantId: string, sessionId: string, fromSeq: number) {
    return (
      await this.pool.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id,status,updated_at FROM agent_runs WHERE tenant_id=$1 AND session_id=$2 AND run_role<>'child'
           AND ($3=0 OR (input->'sessionContext'->>'sourceInputSeq')::bigint >= $3) ORDER BY created_at DESC,id DESC LIMIT 1`,
        [tenantId, sessionId, fromSeq]
      )
    ).rows[0];
  }
}
