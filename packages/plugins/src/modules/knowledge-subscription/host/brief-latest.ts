import { pluginDeliveryDocumentSchema, type PluginDeliveryDocument } from '@keeco/contracts';
import { pluginHostEventKind, type SessionEventRow, type SessionStore } from '@keeco/session';
import { z } from 'zod';
import type { LocalActor } from '../../../composition/local-authority-contracts.js';

export type BriefLatestSessions = Pick<
  SessionStore,
  'listSessions' | 'listEvents' | 'getSession' | 'listMemberships'
>;

export interface PlanBrief {
  sessionId: string;
  itemId: string;
  installationId: string;
  artifactId: string;
  /** When the host recorded the delivery. */
  publishedAt: string;
  document: PluginDeliveryDocument;
}

const delivery = z.object({
  document: z.unknown(),
  pluginDelivery: z.object({
    packageKey: z.literal('knowledge-subscription'),
    installationId: z.string().min(1),
    operation: z.literal('knowledge.brief'),
    partial: z.literal(false),
    artifactId: z.uuidv7(),
    subscriptionPlanId: z.string().min(1)
  })
});

function readBrief(sessionId: string, row: SessionEventRow, planId: string): PlanBrief | undefined {
  if (row.type !== 'plugin.delivery' || row.audience !== 'members' || !row.itemId) return;
  if (pluginHostEventKind(row) !== 'delivery') return;
  const payload = delivery.safeParse(row.payload);
  if (!payload.success || payload.data.pluginDelivery.subscriptionPlanId !== planId) return;
  const document = pluginDeliveryDocumentSchema.safeParse(payload.data.document);
  if (!document.success || document.data.kind !== 'brief') return;
  return {
    sessionId,
    itemId: row.itemId,
    installationId: payload.data.pluginDelivery.installationId,
    artifactId: payload.data.pluginDelivery.artifactId,
    publishedAt: row.occurredAt.toISOString(),
    document: document.data
  };
}

const owned = (
  session: { tenantId: string; ownerType: string; ownerId: string },
  actor: LocalActor
) =>
  session.tenantId === actor.tenantId &&
  session.ownerType === 'human' &&
  session.ownerId === actor.userId;

/**
 * The newest brief a plan has delivered, from any session the owner can still
 * read. A scheduled run and a hand-made brief are the same delivery event, so
 * both are found. Only the owner's own sessions are searched.
 */
export async function latestPlanBrief(
  store: BriefLatestSessions,
  workspaceId: string,
  actor: LocalActor,
  planId: string,
  signal: AbortSignal
): Promise<PlanBrief | null> {
  const scope = { workspaceId, tenantId: actor.tenantId };
  let cursor: string | undefined;
  let newest: PlanBrief | undefined;
  // Sessions come newest first by last activity, and no event in a session is
  // newer than the session itself, so a session older than the best brief so
  // far cannot hold a newer one; neither can any later page.
  const older = (at: number) => newest !== undefined && at < Date.parse(newest.publishedAt);
  for (;;) {
    signal.throwIfAborted();
    const page = await store.listSessions(scope, actor.userId, {
      limit: 50,
      historyOnly: true,
      ...(cursor === undefined ? {} : { cursor })
    });
    for (const session of page.sessions) {
      if (!owned(session, actor) || older(session.updatedAt.getTime())) continue;
      let afterSeq = -1;
      for (;;) {
        signal.throwIfAborted();
        const batch = await store.listEvents(scope, session.id, { afterSeq, limit: 200 });
        for (const event of batch.events) {
          const brief = readBrief(session.id, event, planId);
          if (brief && (!newest || brief.publishedAt > newest.publishedAt)) newest = brief;
        }
        if (batch.events.length < 200) break;
        afterSeq = batch.lastSeq;
      }
    }
    const last = page.sessions.at(-1);
    if (!page.nextCursor || !last || older(last.updatedAt.getTime())) break;
    cursor = page.nextCursor;
  }
  if (!newest) return null;
  const [session, members] = await Promise.all([
    store.getSession(scope, newest.sessionId),
    store.listMemberships(scope, newest.sessionId)
  ]);
  const readable =
    !!session &&
    session.lifecycle !== 'tombstoned' &&
    owned(session, actor) &&
    members.some(
      (member) =>
        member.principalType === 'human' &&
        member.principalId === actor.userId &&
        member.status === 'active' &&
        member.historyGrant &&
        member.historyFromInputSeq === null
    );
  return readable ? newest : null;
}
