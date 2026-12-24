import { readSources } from '@keeco/plugins/composition/session-policy';
import { decisionScope } from './decision-principal.js';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import type { NativeModelCall } from '@keeco/agent-protocol';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { DecisionRequest } from '@keeco/harness';
import { createNovitaJevDecisionProvider } from './jev-model.js';

const point = 'session.read-sources';
// Replayed decisions compare ordered candidates independently of discovery priority.
const sources = readSources
  .flatMap(({ question }) => question ?? [])
  .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
const questions = new Map<string, { key: string; instructions: string }>();
const keys = new Set<string>();
for (const question of sources) {
  if (keys.has(question.key) || questions.has(question.tool))
    throw new Error('Duplicate read source: ' + question.key);
  keys.add(question.key);
  questions.set(question.tool, question);
}
const provider = { id: 'keeco.jev.read-sources', version: '1' };

export interface ReadSourceModel {
  call: NativeModelCall;
  /** Resolve the current owner preference. An absent binding forbids transmission. */
  resolve(principal: ExecutionPrincipal): Promise<string | undefined>;
}

declare module '@keeco/cordis' {
  interface Context {
    readSourceSelection: ReadSourceSelection;
  }
}

export function readSourceDecisionPlugin(options: ReadSourceModel): Plugin.Object {
  return {
    name: 'keeco-read-source-selection',
    inject: ['decision'],
    apply(ctx) {
      new ReadSourceSelection(ctx, options);
    }
  };
}

class ReadSourceSelection extends Service {
  private readonly pending = new Map<
    string,
    { principal: ExecutionPrincipal; request: DecisionRequest; scope: object }
  >();
  constructor(
    ctx: Context,
    private readonly options: ReadSourceModel
  ) {
    super(ctx, 'readSourceSelection');
    if (!questions.size) return;
    ctx.decision.registerPoint(
      {
        id: point,
        version: '1',
        choices: [...questions.keys()],
        validateState(state) {
          if (
            !state ||
            typeof state !== 'object' ||
            Array.isArray(state) ||
            Object.keys(state).length !== 1 ||
            !('request' in state) ||
            typeof state.request !== 'string' ||
            !state.request.trim() ||
            state.request.length > 4000
          )
            throw new Error('decision_source_invalid');
        },
        questionnaire: {
          questions({ candidates }) {
            return Object.fromEntries(
              candidates.map((name) => {
                const { key, instructions } = questions.get(name)!;
                return [key, { type: 'binary', instructions }];
              })
            );
          },
          suggest(answers, { candidates }) {
            return candidates.filter((name) => {
              const answer = answers[questions.get(name)!.key];
              return answer?.type === 'binary' && answer.probability >= 0.9;
            });
          }
        }
      },
      { version: '1', provider, mode: 'enforce', timeoutMs: 4000 }
    );
    ctx.decision.registerProvider(
      createNovitaJevDecisionProvider({
        ...provider,
        call: options.call,
        maxQuestions: questions.size,
        authorize: async ({ sessionId, request, signal }) => {
          const current = this.pending.get(sessionId);
          const principal = current?.principal;
          if (
            !current ||
            principal?.subject.kind !== 'user' ||
            request.point !== point ||
            request.occurrence !== current.request.occurrence ||
            request.modelBinding !== current.request.modelBinding ||
            JSON.stringify(request.state) !== JSON.stringify(current.request.state) ||
            JSON.stringify(request.candidates) !== JSON.stringify(current.request.candidates) ||
            !(await ctx.decision.enabled(current.scope)) ||
            (await options.resolve(principal)) !== request.modelBinding ||
            this.pending.get(sessionId) !== current
          )
            throw new Error('decision_source_revoked');
          signal.throwIfAborted();
          return {
            tenantId: principal.tenantId,
            userId: principal.subject.id,
            ...(principal.accountAuthentication
              ? { accountAuthentication: principal.accountAuthentication }
              : {})
          };
        }
      })
    );
    ctx.effect(() => () => this.pending.clear());
  }

  async select(
    agent: Agent,
    principal: ExecutionPrincipal,
    events: readonly SessionEvent[],
    signal: AbortSignal,
    visible: (names: string[]) => Promise<ReadonlySet<string>>
  ): Promise<readonly string[]> {
    if (!questions.size) return [];
    const session = agent.session;
    const service = agent.ctx.get('decision');
    const user = events.findLast((e) => e.type === 'user/message' && e.data.source.kind === 'user');
    const start = events.findLast((e) => e.type === 'turn/start');
    if (
      !service ||
      principal.subject.kind !== 'user' ||
      user?.type !== 'user/message' ||
      !start ||
      this.pending.has(session.id)
    )
      return [];
    const text = user.data.content
      .flatMap((p) => (p.type === 'text' ? [p.text] : []))
      .join(' ')
      .trim();
    if (
      !text ||
      text.length > 4000 ||
      !/(?:上回|上次|之前|前面|库里|内部资料|先前|原先|聊过|旧版|以往|earlier|last time|previous|our docs|internal docs)/iu.test(
        text
      ) ||
      /(?:不要|不用|禁止|无需|(?<!分)别|不得|不许|不能)(?!改|写|编辑|动|更新|覆盖|删除)|do not|don't|never|without/iu.test(
        text
      )
    )
      return [];
    const occurrence = 'input:' + user.seq;
    const existing = service
      .records(session)
      .find((r) => r.request.point === point && r.request.occurrence === occurrence);
    // Durable user inputs are committed before turn/start. Closed turns cannot supply fresh evidence.
    if (events.some((e) => e.type === 'turn/end' && e.seq > user.seq)) return [];
    try {
      const scope = decisionScope(principal);
      if (!(await service.enabled(scope))) return [];
      const modelBinding = await this.options.resolve(principal);
      if (!modelBinding || (existing && existing.request.modelBinding !== modelBinding)) return [];
      const allowed = await visible([...questions.keys()]);
      const candidates = [...questions.keys()].filter((k) => allowed.has(k));
      if (!candidates.length) return [];
      const request: DecisionRequest = {
        point,
        modelBinding,
        occurrence,
        turn: existing?.request.turn ?? start.data.turn,
        step: 1,
        candidates,
        state: { request: text }
      };
      if (this.pending.has(session.id)) return [];
      this.pending.set(session.id, { principal, request, scope });
      try {
        const proposal = await service.ask(session, request, signal, scope);
        if (!proposal || (await this.options.resolve(principal)) !== modelBinding) return [];
        const current = await visible([...proposal.suggestions]);
        const selected = proposal.suggestions.filter((k) => current.has(k));
        await service.consume(session, proposal.id, selected, user.seq, signal, scope);
        return selected;
      } finally {
        this.pending.delete(session.id);
      }
    } catch {
      signal.throwIfAborted();
      return [];
    }
  }
}
