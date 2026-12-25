import type {
  ReadRecordedToolActivity,
  SessionItemsQuery,
  SessionItemView
} from '@keeco/contracts';
import { withSessionActivity } from './activity.js';
import type { SessionEventAccess, SessionEventReader } from './events.js';
import type { SessionTenantScope } from './ports.js';
import {
  ITEM_PROJECTION_KIND,
  type SessionItemProjection,
  type SessionProjectionStore
} from './projection.js';

type ReadFailure = { status: number; code: string; message: string };
type Access = { access: SessionEventAccess; policyRevision: number };
interface SessionItemsOptions<Failure extends ReadFailure> {
  scope: SessionTenantScope;
  sessionId: string;
  query: SessionItemsQuery;
  store: SessionProjectionStore;
  reader: SessionEventReader;
  projection: SessionItemProjection;
  authorize(): Promise<Access | Failure>;
  reconcileMessages(): Promise<void>;
  refreshActivity(): Promise<void>;
  hydrateItems(items: SessionItemView[]): Promise<SessionItemView[]>;
  readActivity?: ReadRecordedToolActivity;
  measure?<T>(name: string, read: () => Promise<T>): Promise<T>;
  fitPage?<T>(
    read: (limit: number, extendToQuestion: boolean) => Promise<T>,
    limit: number,
    extendToQuestion: boolean
  ): Promise<T>;
}

export async function readSessionItems<Failure extends ReadFailure>(
  options: SessionItemsOptions<Failure>
) {
  const { scope, sessionId, query, store, reader, projection } = options;
  const measure = options.measure ?? ((_, read) => read());
  const initial = await measure('authorize', options.authorize);
  if ('status' in initial) return initial;
  const { before, after, conversation } = query;
  const offset =
    conversation && query.history && before != null && before < Number.MAX_SAFE_INTEGER
      ? await measure('projectionOffset', () =>
          store.projectionOffset(scope, sessionId, ITEM_PROJECTION_KIND)
        )
      : undefined;
  // A folded history prefix must not reinsert current approvals into an older round.
  const covered = offset !== undefined && before != null && offset >= before - 1;
  let through = offset ?? -1;
  if (!covered) {
    await Promise.all([
      measure('reconcile', options.reconcileMessages),
      measure('activity', options.refreshActivity)
    ]);
    through = (await measure('projection', () => projection.advance(scope, sessionId))).throughSeq;
  }
  const fitPage = options.fitPage ?? ((read, limit, extend) => read(limit, extend));
  const result = await fitPage(
    async (limit, extendToQuestion) => {
      const page = await measure('page', () =>
        reader.items(scope, sessionId, initial.access, store, {
          ...(after != null ? { afterSeq: after } : {}),
          ...(before != null ? { beforeSeq: before } : {}),
          ...(conversation && before === Number.MAX_SAFE_INTEGER
            ? { includeActivePlugins: true }
            : {}),
          ...(covered ? { includeActionable: false } : {}),
          ...(extendToQuestion ? { extendToQuestion: true } : {}),
          limit
        })
      );
      const items = await measure('hydrate', () => options.hydrateItems(page.items));
      const conversationEvents = conversation
        ? await measure('conversation', () =>
            reader.conversationWindow(
              scope,
              sessionId,
              initial.access,
              items,
              Math.max(through, ...items.map((item) => Number(item.throughCursor)))
            )
          )
        : undefined;
      return {
        ...page,
        ...(before != null ? { through: Math.max(page.through, through) } : {}),
        items: items.map((item) => withSessionActivity(item, options.readActivity)),
        ...(conversationEvents ? { conversationEvents } : {}),
        policyRevision: initial.policyRevision,
        cursor: await reader.cursorAt(scope, sessionId, initial.access, through)
      };
    },
    query.limit ?? 100,
    Boolean(before != null && conversation && query.roundBoundary)
  );

  // Recheck after all hydration and cursor reads, including any smaller transport pages.
  const current = await options.authorize();
  if ('status' in current) return current;
  if (
    current.policyRevision !== initial.policyRevision ||
    current.access.audience !== initial.access.audience ||
    current.access.historyFromInputSeq !== initial.access.historyFromInputSeq
  )
    return {
      status: 409,
      code: 'policy_changed',
      message: '会话权限已变化，请重新读取。'
    } as const;
  return result;
}
