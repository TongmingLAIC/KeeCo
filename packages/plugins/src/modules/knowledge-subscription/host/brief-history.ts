import {
  pluginDeliveryDocumentSchema,
  type BriefHistoryEntry,
  type BriefHistoryPage
} from '@keeco/contracts';
import { pluginHostEventKind, type SessionEventRow, type SessionStore } from '@keeco/session';
import { z } from 'zod';
import type { LocalActor } from '../../../composition/local-authority-contracts.js';

export type BriefHistorySessions = Pick<
  SessionStore,
  'listSessions' | 'listEvents' | 'getSession' | 'listMemberships'
>;

const beforeSchema = z.tuple([z.iso.datetime(), z.uuidv7()]);
export const briefHistoryQuery = z.object({
  day: z.iso.date(),
  before: z
    .string()
    .max(70)
    .transform((value) => value.split('|'))
    .pipe(beforeSchema)
    .optional(),
  /** Only briefs the host sealed to this plan. Any plan when absent. */
  planId: z.string().min(1).optional()
});
type BriefHistoryQuery = z.infer<typeof briefHistoryQuery>;

const delivery = z.object({
  title: z.string(),
  document: z.unknown().optional(),
  pluginDelivery: z.object({
    packageKey: z.literal('knowledge-subscription'),
    operation: z.literal('knowledge.brief'),
    partial: z.literal(false),
    artifactId: z.uuidv7(),
    evidenceId: z.uuidv7(),
    mediaType: z.literal('text/markdown').optional(),
    subscriptionPlanId: z.string().min(1).optional()
  })
});

function readIssue(sessionId: string, row: SessionEventRow): BriefHistoryEntry | undefined {
  if (row.type !== 'plugin.delivery' || row.audience !== 'members' || !row.itemId) return;
  if (pluginHostEventKind(row) !== 'delivery') return;
  const payload = delivery.safeParse(row.payload);
  if (!payload.success) return;
  const doc = pluginDeliveryDocumentSchema.safeParse(payload.data.document);
  const planId = payload.data.pluginDelivery.subscriptionPlanId;
  return {
    id: row.eventId,
    sessionId,
    itemId: row.itemId,
    artifactId: payload.data.pluginDelivery.artifactId,
    publishedAt: row.occurredAt.toISOString(),
    title: doc.success ? doc.data.title : payload.data.title,
    headlines: doc.success ? doc.data.items.map((item) => item.headline) : [],
    ...(planId ? { planId } : {})
  };
}

const pageSize = 20;
const dayMs = 86_400_000;

export async function listBriefHistory(
  store: BriefHistorySessions,
  workspaceId: string,
  actor: LocalActor,
  query: BriefHistoryQuery,
  signal: AbortSignal
): Promise<BriefHistoryPage> {
  const day = Date.parse(query.day + 'T00:00:00+08:00');
  const from = day - 6 * dayMs;
  const through = day + dayMs;
  const scope = { workspaceId, tenantId: actor.tenantId };
  let cursor: string | undefined;
  const issues = new Map<string, BriefHistoryEntry>();

  // An issue is already durable as the host's delivery event. Reuse it so
  // archive visibility and deletion follow the Session that owns the brief.
  for (;;) {
    signal.throwIfAborted();
    const page = await store.listSessions(scope, actor.userId, {
      limit: 50,
      ...(cursor === undefined ? {} : { cursor })
    });
    for (const session of page.sessions) {
      if (
        session.tenantId !== actor.tenantId ||
        session.ownerType !== 'human' ||
        session.ownerId !== actor.userId ||
        session.updatedAt.getTime() < from ||
        session.createdAt.getTime() >= through
      )
        continue;
      let afterSeq = -1;
      for (;;) {
        signal.throwIfAborted();
        const batch = await store.listEvents(scope, session.id, { afterSeq, limit: 200 });
        for (const event of batch.events) {
          const at = event.occurredAt.getTime();
          if (at < from || at >= through) continue;
          const issue = readIssue(session.id, event);
          // Filtered as collected, not paged first: the cursor must step over
          // other plans' briefs or a plan's page could come back empty.
          if (issue && (!query.planId || issue.planId === query.planId))
            issues.set(issue.artifactId, issue);
        }
        if (batch.events.length < 200) break;
        afterSeq = batch.lastSeq;
      }
    }
    if (!page.nextCursor || Number(page.sessions.at(-1)?.updatedAt) < from) break;
    cursor = page.nextCursor;
  }

  const before = query.before;
  const ordered = [...issues.values()]
    .filter(
      (issue) =>
        !before ||
        issue.publishedAt < before[0] ||
        (issue.publishedAt === before[0] && issue.id < before[1])
    )
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.id.localeCompare(a.id));
  const visible: BriefHistoryEntry[] = [];
  const readable = new Map<string, boolean>();
  for (const issue of ordered) {
    signal.throwIfAborted();
    if (!readable.has(issue.sessionId)) {
      const [session, members] = await Promise.all([
        store.getSession(scope, issue.sessionId),
        store.listMemberships(scope, issue.sessionId)
      ]);
      readable.set(
        issue.sessionId,
        !!session &&
          session.lifecycle !== 'tombstoned' &&
          session.ownerType === 'human' &&
          session.ownerId === actor.userId &&
          members.some(
            (member) =>
              member.principalType === 'human' &&
              member.principalId === actor.userId &&
              member.status === 'active' &&
              member.historyGrant &&
              member.historyFromInputSeq === null
          )
      );
    }
    if (readable.get(issue.sessionId)) visible.push(issue);
    if (visible.length > pageSize) break;
  }
  const last = visible[pageSize - 1];
  return {
    issues: visible.slice(0, pageSize),
    next: visible.length > pageSize && last ? last.publishedAt + '|' + last.id : null
  };
}
