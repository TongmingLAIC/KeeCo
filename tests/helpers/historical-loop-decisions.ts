/** Frozen pre-retirement receipt producer for upgrade/recovery tests only. */
import type { Context } from '@keeco/cordis';
import type { Agent } from '@keeco/harness/runtime/agent';
import {
  AGENT_COMPLETION_DECISION,
  AGENT_RECOVERY_DECISION,
  DecisionWaitingError
} from '@keeco/harness';

const installed = new WeakSet<Context>();
export function historicalLoopDecisions(ctx: Context) {
  if (installed.has(ctx)) return;
  installed.add(ctx);
  const policy = {
    version: '1',
    provider: { id: 'test.historical-rules', version: '1' },
    mode: 'enforce' as const,
    timeoutMs: 5000,
    maxContinuations: 2
  };
  ctx.decision.registerProvider({
    ...policy.provider,
    kind: 'rule',
    evaluate: async ({ request }) => ({
      status: 'resolved',
      choice: (request.state as { fallback: string }).fallback
    })
  });
  for (const [id, choices] of [
    [AGENT_COMPLETION_DECISION, ['complete', 'continue', 'block']],
    [AGENT_RECOVERY_DECISION, ['retry', 'replan', 'propagate', 'block']]
  ] as const)
    ctx.decision.registerPoint({ id, version: '1', choices, validateState() {} }, policy);
  const decide = async (
    agent: Agent,
    point: string,
    turn: number,
    step: number,
    choices: string[],
    fallback: string,
    signal: AbortSignal
  ) => {
    const occurrence = `historical:${point}:${turn}:${step}`;
    const prior = ctx.decision
      .records(agent.session)
      .find((record) => record.request.occurrence === occurrence);
    if (prior?.applied) return;
    const record = await ctx.decision.evaluate(
      agent.session,
      {
        point,
        occurrence,
        turn,
        step,
        candidates: choices,
        state: { fallback, facts: { evidence: [] } }
      },
      signal
    );
    if (record.providerKind === 'human') throw new DecisionWaitingError(record.id);
    if (record.outcome?.status === 'resolved')
      await ctx.decision.markApplied(
        agent.session,
        record.id,
        record.outcome.choice,
        agent.session.seq - 1
      );
  };
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const event = agent.session.workingEvents().findLast((item) => item.type === 'step/start');
    await decide(
      agent,
      AGENT_COMPLETION_DECISION,
      turn,
      event?.type === 'step/start' ? event.data.step : 1,
      ['complete', 'continue', 'block'],
      'complete',
      signal
    );
  });
  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const failure = agent.session.workingEvents().findLast((event) => event.type === 'tool/result');
    if (
      failure?.type === 'tool/result' &&
      failure.data.turn === turn &&
      failure.data.message.isError
    )
      await decide(
        agent,
        AGENT_RECOVERY_DECISION,
        turn,
        failure.data.step,
        ['replan', 'block'],
        'replan',
        signal
      );
    return next();
  });
  ctx.on('agent/request-error', async (input, next) => {
    const action = await next();
    if (action?.kind === 'retry') {
      await decide(
        input.agent,
        AGENT_RECOVERY_DECISION,
        input.turn,
        input.step,
        ['retry', 'propagate', 'block'],
        'retry',
        input.signal
      );
    }
    return action;
  });
}
