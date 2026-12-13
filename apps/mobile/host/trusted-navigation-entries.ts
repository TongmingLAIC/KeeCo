import { mobileNavigationPayloads } from '@keeco/contracts/mobile-native-bridge';
import { RouteError } from '@keeco/contracts/host-route';
import {
  projectNavigationRoutes,
  projectRefusalStatus,
  type ProjectNavigationRouteContext
} from '@keeco/contracts/project-routes';
import { ProjectError } from '@keeco/session/portable';
import { z } from 'zod';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';
import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import { trustedRouteEntry } from './trusted-route-entry.js';

/** Reuses the desktop SQLite owners, with a live principal on every request. */
export function buildTrustedNavigationEntries(
  stores: () => TrustedSessionStores,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>
): Map<string, TrustedEntryHandler> {
  const entries = new Map<string, TrustedEntryHandler>();
  const actor = async () => {
    const localOwner = await resolveOwner();
    return localOwner?.scope
      ? { tenantId: localOwner.scope.tenantId, userId: localOwner.scope.userId }
      : null;
  };
  for (const route of projectNavigationRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<ProjectNavigationRouteContext>(route, {
        payload: {
          safeParse(raw) {
            const parsed = mobileNavigationPayloads[route.operation].safeParse(raw ?? null);
            return parsed.success ? { success: true, data: parsed.data ?? {} } : parsed;
          }
        },
        invalid: { ok: false, status: 400, code: 'project_invalid', message: '请检查请求内容。' },
        failure(error) {
          if (error instanceof z.ZodError)
            return { ok: false, status: 400, code: 'project_invalid', message: '请检查请求内容。' };
          if (!(error instanceof ProjectError)) throw error;
          return {
            ok: false,
            status: projectRefusalStatus(error.code),
            code: error.code,
            message: error.message
          };
        },
        async context() {
          const owner = await actor();
          if (!owner) throw new RouteError(401, 'authentication_required', '请先登录。');
          const { projects } = stores();
          return {
            admitted: (_permission, action) =>
              action({
                list: async () => ({
                  ...(await projects.list(owner)),
                  localFoldersAvailable: false
                }),
                create: (input) => projects.create(owner, input),
                get: (id) => projects.get(owner, id),
                sessions: (id) => projects.sessions(owner, id),
                sessionPages: (queries) => projects.sessionPages(owner, queries)
              })
          };
        }
      })
    );
  entries.set('session.search', async (raw) => {
    const parsed = mobileNavigationPayloads['session.search'].safeParse(raw ?? null);
    if (!parsed.success)
      throw new TrustedEntryFailure('trusted_payload_invalid', 'invalid navigation request');
    const owner = await actor();
    if (!owner)
      return { ok: false, status: 401, code: 'unauthenticated', message: '请重新打开 KeeCo。' };
    const { sessions } = stores();
    const input = parsed.data;
    const needle = input.query.toLocaleLowerCase();
    const items: {
      id: string;
      kind: string;
      category: string;
      title: string;
      excerpt: string;
      location: string;
      href: string;
      updatedAt: string;
      matchedField: string;
    }[] = [];
    let cursor: string | undefined;
    let matched = 0;
    // The existing owner enforces membership and paging for every read.
    do {
      const page = await sessions.listSessions(
        { tenantId: owner.tenantId, workspaceId: 'personal' },
        owner.userId,
        { limit: 100, ...(cursor ? { cursor } : {}) }
      );
      for (const session of page.sessions) {
        if (!session.title.toLocaleLowerCase().includes(needle)) continue;
        if (matched++ < input.offset) continue;
        items.push({
          id: session.id,
          kind: 'session',
          category: 'sessions',
          title: session.title,
          excerpt: '',
          location: '会话',
          href: `/session/${encodeURIComponent(session.id)}`,
          updatedAt: session.updatedAt.toISOString(),
          matchedField: 'title'
        });
        if (items.length > input.limit)
          return { items: items.slice(0, input.limit), unavailable: [], hasMore: true };
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return { items, unavailable: [], hasMore: false };
  });
  return entries;
}
