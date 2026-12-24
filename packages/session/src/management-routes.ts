import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import {
  sessionCreateRequestSchema,
  sessionDeleteRequestSchema,
  sessionListQuery,
  sessionListQuerySchema,
  sessionPatchRequestSchema
} from '@keeco/contracts/session';
import { newEntityId } from '@keeco/ids';
import type { SessionActorRef, SessionAdmissionStore } from './admission.js';
import {
  canTransitionSessionLifecycle,
  effectiveRole,
  roleAllows,
  SessionError,
  type SessionRecord
} from './domain.js';
import { readingPositionOf } from './policy.js';
import type { SessionStore } from './ports.js';
import type { ProjectRepository } from './project-store.js';
import { DEFAULT_SESSION_TITLE, SessionTitles } from './title.js';

type Subject = { tenantId: string; userId: string };
export type SessionManagementPermission =
  'sessions.read' | 'sessions.create' | 'sessions.manage' | 'sessions.send';

export function withSessionPermissions<T, Permission extends string>(
  required: readonly Permission[],
  authorize: (permission: Permission, task: () => Promise<T>) => Promise<T>,
  task: () => Promise<T>
) {
  return required.reduceRight<() => Promise<T>>(
    (next, permission) => () => authorize(permission, next),
    task
  )();
}

export interface SessionManagementContext {
  tenantId: string;
  workspaceId: string;
  actor: SessionActorRef;
  store: SessionStore;
  admission: SessionAdmissionStore;
  projects?: Pick<ProjectRepository, 'sessionProjects'>;
  titles?: SessionTitles;
  now?(): Date;
  subjects?: readonly Subject[];
  /** A device-local credential cannot act on another owner's workspace. */
  localOwnerOnly?: true;
  recentPreviews?(
    ids: string[]
  ): Promise<ReadonlyMap<string, { preview: string; inputPreview?: string }>>;
  automationSessions?(subject: Subject, ids: readonly string[]): Promise<Record<string, object>>;
  nativeSources?: {
    sources(
      subject: Subject,
      kind: 'session',
      ids: readonly string[]
    ): Promise<Record<string, unknown>>;
    history(subject: Subject, sessionId: string): Promise<unknown>;
  };
  withPermission<T>(permission: SessionManagementPermission, task: () => Promise<T>): Promise<T>;
}

export async function sessionAccess(
  ctx: Pick<
    SessionManagementContext,
    'tenantId' | 'workspaceId' | 'actor' | 'store' | 'localOwnerOnly'
  >,
  sessionId: string
) {
  const { actor, store, tenantId } = ctx;
  const scope = { tenantId };
  const record = await store.getSession(scope, sessionId);
  if (!record || record.lifecycle === 'tombstoned')
    return { ok: false, status: 404, code: 'session_not_found', message: '会话不存在。' } as const;
  const denied = {
    ok: false,
    status: 403,
    code: 'permission_denied',
    message: '无权访问该会话。'
  } as const;
  if (
    ctx.localOwnerOnly &&
    (record.workspaceId !== ctx.workspaceId ||
      record.ownerType !== 'human' ||
      record.ownerId !== actor.id)
  )
    return denied;
  const members = await store.listMemberships(scope, sessionId);
  const role = effectiveRole(members, actor.type, actor.id);
  const access = readingPositionOf(record, members, actor.type, actor.id);
  if (!role || !access) return denied;
  return { ok: true, scope, record, role, access, userId: actor.id } as const;
}

export function sameSessionAccess(
  prior: Extract<Awaited<ReturnType<typeof sessionAccess>>, { ok: true }>,
  current: Extract<Awaited<ReturnType<typeof sessionAccess>>, { ok: true }>
) {
  return (
    current.scope.tenantId === prior.scope.tenantId &&
    current.userId === prior.userId &&
    current.record.id === prior.record.id &&
    current.record.policyRevision === prior.record.policyRevision &&
    current.role === prior.role &&
    current.access.audience === prior.access.audience &&
    current.access.historyFromInputSeq === prior.access.historyFromInputSeq
  );
}

export function sessionSummary(record: SessionRecord) {
  return {
    id: record.id,
    title: record.title,
    lifecycle: record.lifecycle,
    revision: record.revision,
    mainRunId: record.mainRunId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

export async function sessionMetadata(
  ctx: Pick<
    SessionManagementContext,
    'projects' | 'automationSessions' | 'nativeSources' | 'actor' | 'tenantId'
  >,
  subjects: readonly Subject[],
  records: SessionRecord[]
) {
  const bySubject = async <T>(
    lookup: (subject: Subject, ids: string[]) => Promise<Record<string, T>> | undefined
  ) => {
    const values: Record<string, T> = {};
    const pages = await Promise.all(
      subjects.map((subject) =>
        lookup(
          subject,
          records.filter((row) => row.tenantId === subject.tenantId).map((row) => row.id)
        )
      )
    );
    for (const page of pages) if (page) Object.assign(values, page);
    return values;
  };
  const projectIds = await bySubject((subject, ids) => ctx.projects?.sessionProjects(subject, ids));
  const automation = await bySubject((subject, ids) => ctx.automationSessions?.(subject, ids));
  const sources = await ctx.nativeSources?.sources(
    { tenantId: ctx.tenantId, userId: ctx.actor.id },
    'session',
    records.map((row) => row.id)
  );
  return (record: SessionRecord) => ({
    ...sessionSummary(record),
    projectId: projectIds[record.id] ?? null,
    ...automation[record.id],
    ...(sources?.[record.id] ? { externalAgent: sources[record.id] } : {})
  });
}

export async function listSessionPage(ctx: SessionManagementContext, raw: Record<string, unknown>) {
  const parsed = sessionListQuerySchema.safeParse(sessionListQuery(raw));
  if (!parsed.success) throw new RouteError(400, 'invalid_request', '会话列表参数无效。');
  const { cursor, limit, runningOnly, historyOnly } = parsed.data;
  const { tenantId, workspaceId, actor, store, admission } = ctx;
  const subjects = ctx.subjects ?? [{ tenantId, userId: actor.id }];
  return ctx.withPermission('sessions.read', async () => {
    const page = await store
      .listSessions({ tenantId, workspaceId }, actor.id, {
        subjects,
        ...(cursor ? { cursor } : {}),
        ...(limit ? { limit } : {}),
        ...(runningOnly ? { runningOnly } : {}),
        ...(historyOnly ? { historyOnly } : {})
      })
      .catch((error: unknown) => {
        if (error instanceof SessionError && error.code === 'cursor_invalid')
          throw new RouteError(400, 'cursor_invalid', '会话列表已变化，请刷新后重试。');
        throw error;
      });
    const summary = await sessionMetadata(ctx, subjects, page.sessions);
    const previews =
      ctx.localOwnerOnly && historyOnly && !runningOnly
        ? await ctx.recentPreviews?.(page.sessions.map((session) => session.id))
        : undefined;
    const sessions = await Promise.all(
      page.sessions.map(async (record) => {
        const message = previews?.get(record.id);
        const title = record.title.trim();
        return {
          ...summary(record),
          ...(message ? { preview: message.preview } : {}),
          ...(message?.inputPreview && (!title || title === DEFAULT_SESSION_TITLE)
            ? { inputPreview: message.inputPreview }
            : {}),
          ...(runningOnly
            ? { liveRun: await admission.liveRootRun({ tenantId: record.tenantId }, record.id) }
            : {})
        };
      })
    );
    return { sessions, nextCursor: page.nextCursor };
  });
}

export async function createManagedSession(
  ctx: SessionManagementContext,
  input: ReturnType<typeof sessionCreateRequestSchema.parse> | { title?: string | undefined }
) {
  try {
    return await ctx.withPermission('sessions.create', () =>
      ctx.store.createSession({
        sessionId: newEntityId(),
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        ownerType: 'human',
        ownerId: ctx.actor.id,
        title: input.title ?? '',
        ...(input.title?.trim() ? { titleSource: 'manual' as const } : {}),
        now: ctx.now?.() ?? new Date(),
        ...('commandKey' in input
          ? {
              management: {
                commandKey: `http:${input.commandKey}`,
                ...(input.projectId ? { projectId: input.projectId } : {})
              }
            }
          : {})
      })
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'session_creation_conflict')
      throw new RouteError(409, code, '会话创建请求已变化，请重新打开。');
    if (
      [
        'permission_denied',
        'session_not_accessible',
        'project_not_found',
        'project_not_accessible',
        'session_management_identity_denied'
      ].includes(code)
    )
      throw new RouteError(403, code, '无权在该位置创建会话。');
    throw error;
  }
}

async function editSession(
  ctx: SessionManagementContext,
  sessionId: string,
  input:
    | ReturnType<typeof sessionPatchRequestSchema.parse>
    | ReturnType<typeof sessionDeleteRequestSchema.parse>
) {
  const current = await sessionAccess(ctx, sessionId);
  if (!current.ok) throw new RouteError(current.status, current.code, current.message);
  const { scope, role, record } = current;
  if (!roleAllows(role, 'title' in input ? 'session.rename' : 'session.archive'))
    throw new RouteError(403, 'permission_denied', '当前角色无权执行该操作。');
  const now = ctx.now ?? (() => new Date());
  const { expectedRevision } = input;
  const conflict = () =>
    new RouteError(409, 'revision_conflict', '会话已被其他修改更新，请刷新后重试。');
  return ctx.withPermission('sessions.manage', async () => {
    if ('title' in input) {
      const titles = ctx.titles ?? new SessionTitles({ store: ctx.store, now });
      const result = await titles.rename(scope, ctx.actor, sessionId, {
        title: input.title,
        source: 'manual',
        expectedRevision,
        eventId: `manual:${sessionId}:${expectedRevision}`
      });
      if (result.outcome === 'refused') {
        const status = {
          invalid_title: 400,
          session_not_found: 404,
          session_not_writable: 409,
          permission_denied: 403
        }[result.code];
        throw new RouteError(status, result.code, result.message);
      }
      if (result.outcome === 'revision_conflict') throw conflict();
      return { title: result.session.title, revision: result.session.revision };
    }
    const target = 'archive' in input ? (input.archive ? 'archived' : 'open') : 'tombstoned';
    if (!canTransitionSessionLifecycle(record.lifecycle, target))
      throw new RouteError(409, 'lifecycle_invalid', '当前会话状态不允许此操作。');
    const result = await ctx.store.setLifecycle(scope, sessionId, target, expectedRevision, now());
    if (result.outcome === 'revision_conflict') throw conflict();
    return { lifecycle: result.session.lifecycle, revision: result.session.revision };
  });
}

type Route = HostRoute<SessionManagementContext>;

export const sessionListRoute = {
  method: 'GET',
  path: '/api/v1/sessions',
  operation: 'session.list',
  handler: (ctx, { query }) => listSessionPage(ctx, query as Record<string, unknown>)
} satisfies Route;

export const sessionCreateRoute = {
  method: 'POST',
  path: '/api/v1/sessions',
  operation: 'session.create',
  body: sessionCreateRequestSchema,
  async handler(ctx, { body }) {
    const record = await createManagedSession(ctx, body);
    return new RouteReply(201, { sessionId: record.id });
  }
} satisfies HostRoute<
  SessionManagementContext,
  unknown,
  unknown,
  ReturnType<typeof sessionCreateRequestSchema.parse>
>;

export const sessionPatchRoute = {
  method: 'PATCH',
  path: '/api/v1/sessions/:sessionId',
  operation: 'session.edit',
  body: sessionPatchRequestSchema,
  handler: (ctx, { params, body }) =>
    editSession(ctx, (params as { sessionId: string }).sessionId, body)
} satisfies HostRoute<
  SessionManagementContext,
  unknown,
  unknown,
  ReturnType<typeof sessionPatchRequestSchema.parse>
>;

export const sessionDeleteRoute = {
  method: 'DELETE',
  path: '/api/v1/sessions/:sessionId',
  operation: 'session.edit',
  body: sessionDeleteRequestSchema,
  handler: (ctx, { params, body }) =>
    editSession(ctx, (params as { sessionId: string }).sessionId, body)
} satisfies HostRoute<
  SessionManagementContext,
  unknown,
  unknown,
  ReturnType<typeof sessionDeleteRequestSchema.parse>
>;

export const sessionManagementRoutes = [
  sessionListRoute,
  sessionCreateRoute,
  sessionPatchRoute,
  sessionDeleteRoute
];
