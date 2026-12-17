import type { JevDecisionProvider } from './decision.js';
import { decodeJev, encodeJev } from './jev.js';

export function createJevDecisionProvider(options: {
  id: string;
  version: string;
  model: string;
  invoke: (input: {
    body: Record<string, unknown>;
    sessionId: string;
    decisionId: string;
    signal: AbortSignal;
  }) => Promise<unknown>;
}): JevDecisionProvider {
  const { id, version, model, invoke } = options;
  return {
    id,
    version,
    kind: 'specialized',
    model: { revision: model, protocol: 'typesafe.system-one' },
    async evaluate({ request, sessionId, decisionId, signal }) {
      signal.throwIfAborted();
      const { questions, state } = request;
      if (!questions) return { status: 'abstained', reason: 'jev_missing_questions' };
      const body = encodeJev(model, state, questions);
      const raw = await invoke({ body, sessionId, decisionId, signal });
      signal.throwIfAborted();
      return { status: 'answered', answers: decodeJev(raw, questions) };
    }
  };
}
