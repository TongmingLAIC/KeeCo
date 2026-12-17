import type {
  MonitorAgentProfile,
  SessionConversationEvent,
  SessionItemView
} from '@keeco/contracts';
import { apiQuery } from './client';

// Only return the linked conversation window. Hydrated messages never enter the Monitor cache.
export async function readConversationRun(
  sessionId: string,
  runId: string,
  itemId: string,
  signal: AbortSignal
) {
  let before = Number.MAX_SAFE_INTEGER;
  let revision: number | undefined;
  while (before > 0) {
    const page = await apiQuery<{
      items: SessionItemView[];
      conversationEvents?: SessionConversationEvent[];
      before?: number;
      hasMore?: boolean;
      policyRevision?: number;
    }>('/api/v1/sessions/' + encodeURIComponent(sessionId) + '/items', {
      query: { before, limit: 200, conversation: '1', roundBoundary: '1', history: '1' },
      cache: 'no-store',
      inheritTenantScope: false,
      signal
    });
    if (revision !== undefined && revision !== page.policyRevision) return;
    revision = page.policyRevision;
    const replies = new Set<string>();
    let agentProfile: MonitorAgentProfile | undefined;
    for (const item of page.items) {
      if (item.sessionId !== sessionId || item.kind !== 'agent_message') continue;
      const data = item.payload as Record<string, unknown> | undefined;
      if (data?.runId !== runId || data.externalActivity) continue;
      if (![data.text, data.summary].some((s) => typeof s === 'string' && s.trim())) continue;
      replies.add(item.itemId);
      if (item.itemId === itemId && item.contribution?.runId === runId) {
        const { agentId, revisionId, name } = item.contribution;
        agentProfile = { kind: 'installed', agentId, revisionId, name };
      }
    }
    if (replies.has(itemId)) {
      const events = page.conversationEvents?.filter(
        (e) =>
          e.process.runId === runId &&
          e.process.visibility !== 'trajectory' &&
          (e.process.kind !== 'assistant' || replies.has(e.itemId))
      );
      if (events?.some((e) => e.itemId === itemId && e.process.kind === 'assistant')) {
        return {
          events: events.sort((a, b) => Number(a.seq) - Number(b.seq)),
          ...(agentProfile && { agentProfile })
        };
      }
      return;
    }
    if (!page.hasMore || !page.before || page.before >= before) return;
    before = page.before;
  }
}
