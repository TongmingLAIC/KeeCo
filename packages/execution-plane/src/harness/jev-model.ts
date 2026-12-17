import {
  decodeNovitaJev,
  encodeNovitaJev,
  type JevDecisionProvider,
  type DecisionValue,
  type DecisionProvider
} from '@keeco/harness';
import type { NativeModelCall } from '@keeco/agent-protocol';

export const NOVITA_JEV = 'autotrust/jev-27b-vl';

type Invocation = Parameters<DecisionProvider['evaluate']>[0];
type Principal = Pick<
  Parameters<NativeModelCall>[0],
  'tenantId' | 'userId' | 'accountAuthentication'
>;

/** Each single-question call goes through the same metered, authorized model operation as other extensions. */
export function createNovitaJevDecisionProvider(options: {
  id: string;
  version: string;
  call: NativeModelCall;
  maxQuestions: number;
  evidence?(input: Invocation): string;
  authorize(input: Invocation): Promise<Principal>;
}): JevDecisionProvider {
  const { id, version, call, maxQuestions, authorize } = options;
  if (!Number.isSafeInteger(maxQuestions) || maxQuestions < 1 || maxQuestions > 32)
    throw new Error('decision_invalid_budget');
  return {
    id,
    version,
    kind: 'specialized',
    model: { protocol: 'novita.decision', revision: NOVITA_JEV },
    async evaluate(input) {
      const {
        signal,
        request: { questions, state, modelBinding }
      } = input;
      if (!modelBinding || !questions || Object.keys(questions).length > maxQuestions)
        return { status: 'abstained', reason: 'decision_missing_binding_or_budget' };
      const encoded = Object.entries(questions).map(([key, question]) => ({
        key,
        question,
        body: encodeNovitaJev(options.evidence?.(input) ?? state, question)
      }));
      const answers: Record<string, DecisionValue> = {};
      for (const { key, question, body } of encoded) {
        signal.throwIfAborted();
        const actor = await authorize(input);
        signal.throwIfAborted();
        const result = await call({
          ...actor,
          modelIdentifier: modelBinding,
          request: {
            protocol: 'model.extension',
            expectedModel: {
              catalogId: modelBinding,
              upstreamModelId: NOVITA_JEV,
              serviceId: 'Model/keeco/novita',
              endpoint: 'decision'
            },
            body: { operation: 'model.novita.decide', version: '1.0.0', input: body },
            signal,
            validateInput: async () => {
              signal.throwIfAborted();
              await authorize(input);
            }
          }
        });
        if (
          result.status < 200 ||
          result.status >= 300 ||
          !result.headers['content-type']?.includes('json')
        ) {
          await result.body.cancel();
          throw new Error('decision_invalid_response');
        }
        const raw: unknown = await new Response(result.body).json();
        signal.throwIfAborted();
        await authorize(input);
        answers[key] = decodeNovitaJev(raw, question);
      }
      return { status: 'answered', answers };
    }
  };
}
