import type { SessionStore } from '@keeco/session/portable';
import type { HistoryWithheldFacts } from './harness/context.js';

const MESSAGE_KEY = 'session-input:';

/** Tells the user, on the message being answered, that part of the history was left out. */
export function sessionHistoryWithheldEvents(store: Pick<SessionStore, 'appendEvents'>) {
  return async ({ run, sessionId, answeringInputSeq }: HistoryWithheldFacts): Promise<void> => {
    if (!run.idempotencyKey.startsWith(MESSAGE_KEY)) return;
    const inputId = run.idempotencyKey.slice(MESSAGE_KEY.length);
    const eventId = `context:${run.id}:history-withheld`;
    await store.appendEvents({ tenantId: run.tenantId }, sessionId, [
      {
        eventId,
        type: 'input.source_changed',
        source: { kind: 'session', id: sessionId, eventId },
        actor: { type: 'service', id: 'context-builder' },
        itemId: `input:${inputId}`,
        cause: { runId: run.id, inputId },
        payload: { historyWithheld: true, sourceInputSeq: answeringInputSeq },
        occurredAt: new Date()
      }
    ]);
  };
}
