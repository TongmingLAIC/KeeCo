import {
  peerSessionActivity,
  type PeerSessionDirectoryGroup,
  type SessionItemView
} from '@keeco/contracts';
import { readingPositionOf } from '@keeco/plugins/sessions';
import { PluginUnavailableError } from './plugin-errors.js';
import { projectApplicationFailureOf } from './project-application-policy.js';
import type { SessionEventRouteOptions } from './session-events.js';
import type { SessionRouteOptions } from './sessions.js';

type Actor = { tenantId: string; userId: string };

function waitingForResponse(item: SessionItemView, stopEpoch: number) {
  const value = item.payload as {
    status?: string;
    answered?: boolean;
    blocking?: string;
    stopEpoch?: number;
    decision?: { providerKind?: string; status?: string };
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
      (!value.approval.expiresAt || Date.parse(value.approval.expiresAt) > Date.now())) ||
    (value?.decision?.providerKind === 'human' && value.decision.status === 'pending')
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

export async function peerSessionOverview(
  routes: SessionRouteOptions,
  events: SessionEventRouteOptions | undefined,
  actor: Actor,
  sessions: readonly { id: string; lifecycle: string }[],
  withProjectRead?: <T>(read: () => Promise<T>) => Promise<T>
) {
  type Row = PeerSessionDirectoryGroup['sessions'][number];
  const overview: Record<string, Pick<Row, 'liveRun' | 'project'>> = await peerSessionActivities(
    routes,
    events,
    actor,
    sessions.filter((session) => session.lifecycle === 'open').map((session) => session.id)
  );
  const projects = routes.projects;
  if (withProjectRead && projects && sessions.length) {
    try {
      const summaries = await withProjectRead(() =>
        projects.sessionProjectSummaries(
          actor,
          sessions.map((session) => session.id)
        )
      );
      for (const [id, project] of Object.entries(summaries))
        overview[id] = { ...overview[id], project };
    } catch (error) {
      if (!(error instanceof PluginUnavailableError) && !projectApplicationFailureOf(error))
        throw error;
    }
  }
  return overview;
}
