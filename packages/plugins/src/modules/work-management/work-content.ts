import type { SessionItemView } from '@keeco/contracts';
import {
  contentSourceInputSeq,
  contentVisible,
  type SessionEventAccess,
  type SessionProjectionStore,
  type SessionTenantScope
} from '@keeco/session';
import { projectSessionProcess } from '@keeco/session/process-projection';

const MAX_WORK_CONTENT = 16_000;

/** Visible work-management text, cut without splitting an emoji. */
export function boundedWorkContent(text: string): string {
  if (text.length <= MAX_WORK_CONTENT) return text;
  let end = MAX_WORK_CONTENT;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export type MessageHydrator = (
  scope: SessionTenantScope,
  items: SessionItemView[]
) => Promise<SessionItemView[]>;

const facts = (item: SessionItemView) => (item.payload ?? {}) as Record<string, unknown>;

export async function readWorkMessages(
  scope: SessionTenantScope,
  sessionId: string,
  position: SessionEventAccess,
  page: SessionItemView[],
  store: Pick<SessionProjectionStore, 'listItems'>,
  limit: number,
  hydrate?: MessageHydrator
) {
  const messages = page.filter((i) => i.kind === 'user_message' || i.kind === 'agent_message');
  // The settlement can be on a different page. Its link identifies the delivered reply.
  const runItems = new Set<string>();
  for (const item of messages) {
    const p = facts(item);
    if (
      item.kind === 'agent_message' &&
      typeof p.runId === 'string' &&
      typeof p.callId === 'string'
    )
      runItems.add('run:' + p.runId);
  }
  const results = new Map<string, string>();
  if (runItems.size) {
    for (const end of await store.listItems(scope, sessionId, {
      itemIds: [...runItems],
      limit: runItems.size
    })) {
      const p = facts(end);
      if (
        p.lastEventType === 'run.settled' &&
        p.status === 'succeeded' &&
        typeof p.resultItemId === 'string' &&
        contentVisible(position, end.audience, contentSourceInputSeq(p))
      )
        results.set(end.itemId, p.resultItemId);
    }
  }
  const selected: SessionItemView[] = [];
  for (const item of messages) {
    const p = facts(item);
    const process = projectSessionProcess(item);
    if (process.visibility === 'trajectory' || p.rejected || p.interrupted) continue;
    const input = item.kind === 'user_message';
    const receipt = !input && typeof p.runId === 'string' && typeof p.callId === 'string';
    if (receipt) {
      if (results.get('run:' + p.runId) !== item.itemId) continue;
    } else if (process.role !== (input ? 'input' : 'answer')) continue;
    // Never fall back to a stale body if a linked input or run is unavailable.
    const linked = receipt || item.itemId.startsWith('input:') || p.lastEventType === 'run.settled';
    selected.push(linked ? { ...item, payload: { ...p, text: undefined } } : item);
  }
  const window = selected.slice(0, limit);
  const hydrated = hydrate ? await hydrate(scope, window) : window;
  const items = hydrated.flatMap((item) => {
    const { text, status } = facts(item);
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      ['queued', 'withdrawn', 'canceled', 'rejected'].includes(String(status)) ||
      (item.kind === 'agent_message' && status && status !== 'succeeded')
    )
      return [];
    const content = boundedWorkContent(text);
    const timelineAt = (item.process ?? projectSessionProcess(item)).startedAt;
    return [
      {
        itemId: item.itemId,
        kind: item.kind,
        throughCursor: item.throughCursor,
        ...(timelineAt ? { timelineAt } : {}),
        content,
        truncated: content.length < text.length
      }
    ];
  });
  return {
    items,
    resumeAfter: window.length === limit ? Number(window.at(-1)!.throughCursor) : null
  };
}
