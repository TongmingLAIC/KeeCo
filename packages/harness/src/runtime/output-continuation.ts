import type { Agent } from './agent.js';
import type { MessageId } from './types.js';

/** Discard synthetic continuation prompts left pending by older runtimes. */
export function discardLegacyOutputContinuations(
  agent: Pick<Agent, 'session' | 'inbox'>,
  unconsumedIds: readonly MessageId[] = []
): void {
  const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(
    (message) => message.source.kind === 'output-continuation'
  );
  if (!pending.length && !unconsumedIds.length) return;
  const discarded = new Set(
    agent.session
      .workingEvents()
      .flatMap((event) => (event.type === 'surface/discarded' ? event.data.messageIds : []))
  );
  const ids = [...new Set([...unconsumedIds, ...pending.map((message) => message.id)])].filter(
    (id) => !discarded.has(id)
  );
  if (ids.length) agent.session.append('surface/discarded', { messageIds: ids });
  for (const message of pending) agent.inbox.remove(message.id);
}
