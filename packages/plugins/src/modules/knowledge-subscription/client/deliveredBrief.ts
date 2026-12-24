import { pluginDeliveryDocumentSchema } from '@keeco/contracts';
import { z } from 'zod';
import { apiGet } from '@keeco/shared/api/client';

export interface Delivery {
  sessionId: string;
  installationId: string;
  artifactId: string;
  planId?: string | undefined;
  time?: string | undefined;
  archived: boolean;
}
interface DeliveredItem {
  sessionId: string;
  payload?: {
    lastEventType?: string;
    document?: unknown;
    conversation?: { endedAt?: string };
    pluginDelivery?: {
      operation?: string;
      subscriptionPlanId?: string;
      packageKey?: string;
      installationId?: string;
      artifactId?: string;
      mediaType?: string;
      partial?: boolean;
    };
  };
}

// The worker always consumes the last complete brief in this session. Older
// documents remain readable and downloadable, but must not target a newer one.
async function latestBrief(sessionId: string, signal?: AbortSignal) {
  let before = Number.MAX_SAFE_INTEGER;
  let revision: number | undefined;
  while (before > 0) {
    const page = await apiGet<{
      items: DeliveredItem[];
      before?: number;
      hasMore?: boolean;
      policyRevision?: number;
    }>('/api/v1/sessions/' + encodeURIComponent(sessionId) + '/items', {
      query: { before, conversation: '1', limit: 200, history: '1' },
      cache: 'no-store',
      inheritTenantScope: false,
      signal
    });
    if (revision !== undefined && page.policyRevision !== revision) return null;
    revision = page.policyRevision;
    for (let i = page.items.length - 1; i >= 0; i--) {
      const item = page.items[i]!;
      const media = item.payload?.pluginDelivery;
      if (
        item.sessionId === sessionId &&
        item.payload?.lastEventType === 'plugin.delivery' &&
        media?.operation === 'knowledge.brief' &&
        media.packageKey === 'knowledge-subscription' &&
        media.partial === false &&
        media.mediaType === 'text/markdown'
      ) {
        return { media, document: item.payload.document, time: item.payload.conversation?.endedAt };
      }
    }
    if (!page.hasMore || !page.before || page.before >= before) break;
    before = page.before;
  }
  return null;
}

export async function currentBrief(
  delivery: Pick<Delivery, 'sessionId' | 'installationId' | 'artifactId'>,
  signal?: AbortSignal
) {
  const result = await latestBrief(delivery.sessionId, signal);
  return (
    !!result &&
    result.media.installationId === delivery.installationId &&
    result.media.artifactId === delivery.artifactId
  );
}

export async function planPublication(
  sessionId: string,
  planId: string,
  artifactId?: string,
  signal?: AbortSignal
) {
  const latest = await latestBrief(sessionId, signal);
  if (
    !latest ||
    latest.media.subscriptionPlanId !== planId ||
    !latest.media.installationId ||
    !latest.media.artifactId ||
    (artifactId && latest.media.artifactId !== artifactId)
  )
    return null;
  const parsed = pluginDeliveryDocumentSchema.safeParse(latest.document);
  if (!parsed.success || parsed.data.kind !== 'brief') return null;
  return {
    sessionId,
    installationId: latest.media.installationId,
    artifactId: latest.media.artifactId,
    time: latest.time,
    document: parsed.data
  };
}

const latestPath = '/api/v1/knowledge-subscription/plans';
const latestSchema = z.object({
  sessionId: z.string().min(1),
  itemId: z.string().min(1),
  installationId: z.string().min(1),
  artifactId: z.string().min(1),
  publishedAt: z.string().min(1),
  document: pluginDeliveryDocumentSchema
});

/**
 * The newest brief a plan has delivered in any of the owner's sessions,
 * whether a scheduled run or a conversation made it. `null` when the plan has
 * never delivered one. Unlike `planPublication` this needs no session up front.
 */
export async function latestPlanPublication(planId: string, signal?: AbortSignal) {
  const response = await apiGet<unknown>(latestPath + '/' + encodeURIComponent(planId) + '/brief', {
    signal,
    cache: 'no-store',
    inheritTenantScope: false
  });
  if (response === null) return null;
  const parsed = latestSchema.safeParse(response);
  if (!parsed.success) return null;
  return {
    sessionId: parsed.data.sessionId,
    installationId: parsed.data.installationId,
    artifactId: parsed.data.artifactId,
    time: parsed.data.publishedAt,
    document: parsed.data.document
  };
}
