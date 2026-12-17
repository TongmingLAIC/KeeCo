import { agendaApprovalDisplay } from '@keeco/plugins/agenda/client/approvalDisplay';
import type { ApprovalDisplay } from '@keeco/shared/pluginUI/approvalDisplay';
import type {
  ConnectionInteractionView,
  AgendaEvent,
  AgendaSnapshot,
  SessionAttentionDetail,
  SessionAttentionPage
} from '@keeco/contracts';
import { groupAgendaOccurrences } from '@keeco/plugins/agenda/occurrences';
import { pendingApprovals, type ApprovalRequest } from '../genui/approvalPresentation';
import { openQuestions } from '../session/sessionReducer';
import { apiGet } from '@keeco/shared/api';
import { record, decodeCallValue } from '../session/callPresentation';
import type { SessionItemView } from '../session/types';

export function upcomingHomeAgenda(snapshot: AgendaSnapshot, now: Date): AgendaEvent[] {
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const enabled = new Set(
    snapshot.sources.filter((source) => source.enabled).map((source) => source.id)
  );
  return groupAgendaOccurrences(snapshot.events, snapshot.sources)
    .map(({ event }) => event)
    .filter((event) => {
      if (event.status !== 'scheduled' || event.calendarMissing || !enabled.has(event.sourceId))
        return false;
      if (event.calendarDates) return event.calendarDates.end > today;
      if (!event.startsAt) return true;
      return Date.parse(event.endsAt ?? event.startsAt) >= now.getTime();
    })
    .sort((a, b) =>
      (a.calendarDates?.start ?? a.startsAt ?? '9999').localeCompare(
        b.calendarDates?.start ?? b.startsAt ?? '9999'
      )
    );
}

export interface HomeTodo {
  itemId: string;
  sessionId: string;
  sessionTitle: string;
  kind: 'question' | 'approval' | 'connection';
  connection?: ConnectionInteractionView;
  title: string;
  description?: string;
  sourceQuote?: string;
  approval?: ApprovalRequest;
  approvalInput?: string;
  question?: SessionItemView;
  questions?: SessionItemView[];
  display?: ApprovalDisplay;
}

/** The same pending interaction selectors as the session; never infer tasks from prose. */
export function homeTodos(detail: SessionAttentionDetail, items: SessionItemView[]): HomeTodo[] {
  if (detail.session.lifecycle !== 'open' || !['owner', 'editor'].includes(detail.role)) return [];
  const state = {
    inputs: [],
    session: detail.session,
    items: Object.fromEntries(items.map((item) => [item.itemId, item])),
    itemOrder: items.map((item) => item.itemId)
  };
  const base = { sessionId: detail.session.id, sessionTitle: detail.session.title };
  const questions = openQuestions(state).filter(
    (item) =>
      !['answered', 'cancelled', 'canceled', 'expired'].includes(
        String(record(item.payload)?.status)
      )
  );
  return [
    ...questions.map((item): HomeTodo => ({
      ...base,
      itemId: item.itemId,
      kind: 'question',
      question: item,
      questions: questions.filter((candidate) => {
        const active = record(item.payload);
        const other = record(candidate.payload);
        return (
          candidate.itemId === item.itemId ||
          (!!active?.askedByRun &&
            other?.askedByRun === active.askedByRun &&
            other?.sourceInputSeq === active.sourceInputSeq &&
            (other?.responseMode ?? 'continue') === (active.responseMode ?? 'continue'))
        );
      }),
      description:
        typeof record(item.payload)?.reason === 'string'
          ? String(record(item.payload)?.reason)
          : undefined,
      title:
        typeof (item.payload as Record<string, unknown> | null)?.question === 'string'
          ? String((item.payload as Record<string, unknown>).question)
          : ''
    })),
    ...pendingApprovals(items).map((approval): HomeTodo => {
      const item = items.find((entry) => entry.itemId === approval.itemId)!;
      const payload = record(item.payload);
      const input = decodeCallValue(payload?.input);
      const display = agendaApprovalDisplay(payload?.tool, input);
      return {
        ...base,
        itemId: approval.itemId,
        approval,
        approvalInput: JSON.stringify(input, null, 2),
        kind: 'approval',
        title: display?.title ?? [approval.action, approval.target].filter(Boolean).join(' · '),
        description: approval.reason,
        ...(display && { display, sourceQuote: display.sourceQuote })
      };
    })
  ];
}

/** Reads only pending interaction candidates; never downloads session history. */
export async function loadHomeTodos(
  cursor: string | undefined,
  signal: AbortSignal,
  sessionIds?: readonly string[]
) {
  const page = await apiGet<SessionAttentionPage>('/api/v1/session-attention', {
    signal,
    query: { cursor, ...(sessionIds ? { sessionIds: sessionIds.join(',') } : {}) }
  });
  const sessions = page.sessions;
  const todos: HomeTodo[] = [];
  // Session item projections can lag the approval receipt. Only the run owner
  // decides whether a projected request is still actionable.
  const approvalReads = new Map<string, Promise<Set<string>>>();
  const activeApprovals = (runId: string) => {
    let read = approvalReads.get(runId);
    if (!read) {
      read = apiGet<{
        approvals: { callId: string; requestDigest: string; actionable: boolean }[];
      }>(`/api/v1/runs/${encodeURIComponent(runId)}/approvals`, { signal }).then(
        ({ approvals }) =>
          new Set(
            approvals
              .filter((approval) => approval.actionable)
              .map((approval) => `${approval.callId}:${approval.requestDigest}`)
          )
      );
      approvalReads.set(runId, read);
    }
    return read;
  };
  let failed = page.failed;
  const truncated = false;
  for (let offset = 0; offset < sessions.length; offset += 3) {
    signal.throwIfAborted();
    await Promise.all(
      sessions.slice(offset, offset + 3).map(async ({ detail, items: entries, connections }) => {
        try {
          const session = detail.session;
          let nextTodos = homeTodos(detail, entries);
          for (const runId of new Set(
            nextTodos.flatMap((todo) => (todo.approval ? [todo.approval.runId] : []))
          )) {
            const active = await activeApprovals(runId);
            nextTodos = nextTodos.filter(
              ({ approval }) =>
                !approval ||
                approval.runId !== runId ||
                active.has(`${approval.callId}:${approval.requestDigest}`)
            );
          }
          const writable =
            detail.session.lifecycle === 'open' && ['owner', 'editor'].includes(detail.role);
          if (writable) {
            nextTodos.push(
              ...(connections ?? [])
                .filter(
                  (request) =>
                    ['pending', 'selected'].includes(request.status) &&
                    Date.parse(request.expiresAt) > Date.now()
                )
                .map((request): HomeTodo => ({
                  kind: 'connection',
                  itemId: request.id,
                  sessionId: session.id,
                  sessionTitle: session.title,
                  title: `${request.requirement.operationTitle} · ${request.requirement.providerTitle}`,
                  connection: request
                }))
            );
          }
          todos.push(...nextTodos);
        } catch {
          signal.throwIfAborted();
          failed++;
        }
      })
    );
  }
  signal.throwIfAborted();
  return { todos, failed, truncated, nextCursor: page.nextCursor };
}
