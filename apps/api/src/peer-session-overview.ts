import {
  PEER_SESSION_DIRECTORY_MAX_PROJECTS,
  peerSessionActivity,
  peerSessionScheduleSchema,
  type PeerSessionDirectoryGroup,
  type PeerSessionProject,
  type ProjectCatalogView,
  type SessionItemView
} from '@keeco/contracts';
import { readingPositionOf } from '@keeco/plugins/sessions';
import { PluginUnavailableError } from './plugin-errors.js';
import { projectApplicationFailureOf } from './project-application-policy.js';
import type { localPeerProjectNavigation } from './project-navigation.js';
import type { SessionEventRouteOptions } from './session-events.js';
import type { SessionRouteOptions } from './sessions.js';

type Actor = { tenantId: string; userId: string };

function waitingForResponse(item: SessionItemView, stopEpoch: number) {
  const value = item.payload as {
    status?: string;
    answered?: boolean;
    blocking?: string;
    stopEpoch?: number;
    approval?: { status?: string; expiresAt?: string };
  } | null;
  return (
    (item.kind === 'question' &&
      value?.blocking === 'run' &&
      !value.answered &&
      !['answered', 'resolved', 'cancelled', 'canceled', 'expired'].includes(value.status ?? '') &&
      (value.stopEpoch === undefined || value.stopEpoch === stopEpoch)) ||
    (item.kind === 'call' &&
      value?.approval?.status === 'pending' &&
      (!value.approval.expiresAt || Date.parse(value.approval.expiresAt) > Date.now()))
  );
}

export async function peerSessionActivities(
  routes: SessionRouteOptions,
  events: SessionEventRouteOptions | undefined,
  actor: Actor,
  ids: readonly string[]
) {
  const activity: Record<string, ReturnType<typeof peerSessionActivity>> = {};
  if (!ids.length) return activity;
  const candidates = events
    ? (
        await routes.store.listSessions(
          { tenantId: actor.tenantId, workspaceId: routes.workspaceId },
          actor.userId,
          { sessionIds: ids, attentionOnly: true, limit: ids.length }
        )
      ).sessions
    : [];
  const byId = new Map(candidates.map((session) => [session.id, session]));
  for (let offset = 0; offset < ids.length; offset += 4) {
    await Promise.all(
      ids.slice(offset, offset + 4).map(async (id) => {
        activity[id] = peerSessionActivity(await routes.admission.liveRootRun(actor, id));
        const session = byId.get(id);
        if (!session || !events) return;
        const position = readingPositionOf(
          session,
          await routes.store.listMemberships(actor, id),
          'human',
          actor.userId
        );
        if (!position) return;
        await events.refreshActivity?.(actor, id);
        await events.projection.advance(actor, id);
        let afterSeq = -1;
        for (;;) {
          const page = await events.reader.items(actor, id, position, events.store, {
            attentionOnly: true,
            afterSeq,
            limit: 64
          });
          const items =
            events.hydrateItems && page.items.length
              ? await events.hydrateItems(actor, page.items)
              : page.items;
          if (items.some((item) => waitingForResponse(item, session.stopEpoch))) {
            // A changed audience or history grant also changes which waits can be disclosed.
            const current = await routes.store.getSession(actor, id);
            if (
              current?.policyRevision === session.policyRevision &&
              current.stopEpoch === session.stopEpoch &&
              current.lifecycle === 'open'
            ) {
              activity[id] = { liveRun: { status: 'waiting' } };
            }
            return;
          }
          if (!page.hasMore) return;
          afterSeq = page.through;
        }
      })
    );
  }
  return activity;
}

function projectDirectory(
  rows: Record<string, Pick<PeerSessionProject, 'id' | 'name'>>,
  page: ProjectCatalogView,
  includeMetadata: boolean,
  includeProjects: boolean
) {
  const byId = new Map(page.projects.map((project) => [project.id, project]));
  const summary = (project: Pick<PeerSessionProject, 'id' | 'name'>): PeerSessionProject => {
    const groupId = byId.get(project.id)?.navigationGroupId;
    const entry = byId.get(groupId ?? project.id);
    const { id, name } = entry ?? project;
    return {
      id,
      name,
      ...(includeMetadata && entry?.appearance ? { appearance: entry.appearance } : {})
    };
  };
  const summaries = Object.fromEntries(
    Object.entries(rows).map(([sessionId, project]) => [sessionId, summary(project)])
  );
  if (!includeProjects || !page.available) return { summaries };
  const visible = new Map<string, PeerSessionProject>();
  for (const project of page.projects) {
    if (project.lifecycle !== 'active') continue;
    const entry = summary(project);
    visible.set(entry.id, entry);
    if (visible.size === PEER_SESSION_DIRECTORY_MAX_PROJECTS) break;
  }
  return { summaries, projects: [...visible.values()] };
}

export async function peerSessionOverview(
  routes: SessionRouteOptions,
  events: SessionEventRouteOptions | undefined,
  actor: Actor,
  sessions: readonly { id: string; lifecycle: string }[],
  options: {
    withProjectRead?: (<T>(read: () => Promise<T>) => Promise<T>) | undefined;
    projectNavigation?: ReturnType<typeof localPeerProjectNavigation> | undefined;
    includeMetadata?: boolean | undefined;
    includeProjects?: boolean;
  } = {}
) {
  const { withProjectRead, projectNavigation, includeMetadata } = options;
  const includeProjects = !!includeMetadata && !!options.includeProjects;
  const ids = sessions.map((session) => session.id);
  type Row = PeerSessionDirectoryGroup['sessions'][number];
  type Context = Partial<
    Pick<
      Row,
      | 'liveRun'
      | 'project'
      | 'title'
      | 'scheduledTask'
      | 'scheduledTaskId'
      | 'scheduledTaskName'
      | 'scheduledAt'
    >
  >;
  const overview: Record<string, Context> = await peerSessionActivities(
    routes,
    events,
    actor,
    sessions.filter((session) => session.lifecycle === 'open').map((session) => session.id)
  );
  if (includeMetadata && routes.automationSessions && ids.length) {
    const metadata = await routes.automationSessions(actor, ids);
    for (const id of ids) {
      const run = metadata[id];
      if (!run) continue;
      const { title, ...schedule } = run;
      const parsed = peerSessionScheduleSchema.safeParse(schedule);
      if (parsed.success)
        overview[id] = { ...overview[id], ...parsed.data, ...(title ? { title } : {}) };
    }
  }
  const projects = routes.projects;
  let directory: PeerSessionProject[] | undefined;
  if (withProjectRead && projects && (sessions.length || includeProjects)) {
    try {
      const result = await withProjectRead(async () => {
        const rows = ids.length ? await projects.sessionProjectSummaries(actor, ids) : {};
        if (
          !includeProjects &&
          (!Object.keys(rows).length || (!projectNavigation && !includeMetadata))
        )
          return { summaries: rows, projects: undefined };
        const page = projectNavigation
          ? await projectNavigation(actor)
          : await projects.list(actor);
        return projectDirectory(rows, page, !!includeMetadata, includeProjects);
      });
      directory = result.projects;
      for (const [id, project] of Object.entries(result.summaries))
        overview[id] = { ...overview[id], project };
    } catch (error) {
      if (!(error instanceof PluginUnavailableError) && !projectApplicationFailureOf(error))
        throw error;
    }
  }
  return { sessions: overview, projects: directory };
}
