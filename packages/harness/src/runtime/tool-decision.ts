import type { Plugin } from '@keeco/cordis';
import type { DecisionAnswer } from './decision.js';
import type { Agent } from './agent.js';
import { SessionId } from './types.js';
import { TOOL_EXECUTION_DECISION, toolReviewModelRequest } from './tool-decision-protocol.js';
import { snapshotJsonValue, type JsonValue } from './values.js';

export * from './tool-decision-protocol.js';

/** One production decision point. A configured provider can replace the session-model reviewer. */
export const toolDecisionPlugin: Plugin.Object = {
  name: 'keeco-tool-decisions',
  inject: ['decision'],
  apply(ctx) {
    const service = ctx.decision;
    service.registerPoint(
      {
        id: TOOL_EXECUTION_DECISION,
        version: '1',
        choices: ['allow', 'ask', 'deny'],
        validateState(state) {
          if (!state || typeof state !== 'object' || Array.isArray(state) || !('facts' in state))
            throw new Error('tool_decision_facts_required');
        }
      },
      {
        version: '1',
        provider: { id: 'keeco.session-tool-review', version: '1' },
        mode: 'enforce',
        timeoutMs: 60_000
      }
    );
    service.registerProvider({
      id: 'keeco.session-tool-review',
      version: '1',
      kind: 'llm',
      model: { revision: 'session-binding-v1' },
      async evaluate({ decisionId, sessionId, signal }): Promise<DecisionAnswer> {
        const agent = ctx.get('agents')?.get(SessionId(sessionId));
        const provider = agent?.options.provider;
        const model = agent?.options.model;
        const llm = agent?.ctx.get('llm');
        if (!agent || !provider || !model || !llm)
          return { status: 'abstained', reason: '当前会话模型不可用，请确认本次操作。' };
        const event = agent.session
          .workingEvents()
          .findLast((entry) => entry.type === 'decision/requested' && entry.data.id === decisionId);
        if (event?.type !== 'decision/requested')
          return { status: 'abstained', reason: '无法核验本次操作的审查记录。' };
        const blocks = new Map<number, string>();
        let completed = false;
        for await (const chunk of llm.stream({
          ...toolReviewModelRequest(
            provider,
            model,
            sessionId,
            event.seq,
            event.data.request.state
          ),
          signal
        })) {
          if (chunk.type === 'stream-reset') blocks.clear();
          if (chunk.type === 'text-delta')
            blocks.set(chunk.index, (blocks.get(chunk.index) ?? '') + chunk.text);
          if (chunk.type === 'block-end' && chunk.block.type === 'text')
            blocks.set(chunk.index, chunk.block.text);
          if ([...blocks.values()].reduce((length, text) => length + text.length, 0) > 16_000)
            return { status: 'abstained', reason: '审查结果过长。' };
          if (chunk.type === 'finish') completed = chunk.reason.kind === 'stop';
        }
        signal.throwIfAborted();
        if (!completed) return { status: 'abstained', reason: '操作审查未完成。' };
        try {
          const text = [...blocks]
            .sort(([a], [b]) => a - b)
            .map(([, text]) => text)
            .join('');
          const answer: unknown = JSON.parse(text.trim());
          if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error();
          const { choice, reason } = answer as Record<string, unknown>;
          if (
            !['allow', 'ask', 'deny'].includes(String(choice)) ||
            typeof reason !== 'string' ||
            !reason.trim()
          )
            throw new Error();
          return { status: 'resolved', choice: String(choice), rationale: reason.slice(0, 1000) };
        } catch {
          return { status: 'abstained', reason: '无法核验操作审查结果，请确认本次操作。' };
        }
      }
    });
  }
};

/** Read facts up to this call, so the dispatch recheck does not re-review a changed transcript. */
export async function reviewToolExecution(
  agent: Agent,
  input: {
    callId: string;
    authorityDigest: string;
    approvalRevision: number;
    facts: Record<string, unknown>;
  },
  signal: AbortSignal
): Promise<{ choice: 'allow' | 'ask' | 'deny'; reason: string; decisionId?: string }> {
  const service = agent.ctx.get('decision');
  if (!service) return { choice: 'ask', reason: '操作审查暂不可用，请确认本次操作。' };
  const events = agent.session.workingEvents();
  const call = events.findLast(
    (event) =>
      event.type === 'assistant/message' &&
      event.data.message.content.some(
        (block) => block.type === 'tool-call' && String(block.id) === input.callId
      )
  );
  const relevant = events.filter(
    (event) =>
      event.seq <= (call?.seq ?? Infinity) &&
      ['user/message', 'assistant/message', 'tool/result'].includes(event.type)
  );
  const selected = relevant.slice(-16);
  const evidence: JsonValue[] = [];
  let size = 0;
  for (const event of selected) {
    const value = snapshotJsonValue({ type: event.type, seq: event.seq, data: event.data });
    const length = JSON.stringify(value).length;
    if (value !== undefined && size + length <= 48_000) {
      evidence.push(value);
      size += length;
    }
  }
  try {
    const record = await service.evaluate(
      agent.session,
      {
        point: TOOL_EXECUTION_DECISION,
        occurrence: `tool:${input.callId}:${input.approvalRevision}:${input.authorityDigest}`,
        turn: call?.type === 'assistant/message' ? call.data.turn : 0,
        step: call?.type === 'assistant/message' ? call.data.step : 0,
        state: {
          invocation: {
            callId: input.callId,
            authorityDigest: input.authorityDigest,
            approvalRevision: input.approvalRevision
          },
          facts: snapshotJsonValue(input.facts) ?? null,
          evidence,
          omittedEvents: relevant.length - evidence.length
        },
        candidates: ['allow', 'ask', 'deny']
      },
      signal
    );
    signal.throwIfAborted();
    const outcome = record.outcome;
    if (record.binding.policy.mode !== 'enforce' || outcome?.status !== 'resolved') {
      const reason = outcome && 'reason' in outcome ? outcome.reason : undefined;
      return {
        choice: 'ask',
        reason:
          reason === 'decision_timed_out'
            ? `自动审查超过 ${record.binding.policy.timeoutMs / 1000} 秒未完成，请确认本次操作。`
            : reason === 'decision_provider_failed' || reason === 'decision_provider_unloaded'
              ? '自动审查服务中断，未能完成判断，请确认本次操作。'
              : reason && !reason.startsWith('decision_')
                ? reason
                : '自动审查未得出可执行结论，请确认本次操作。'
      };
    }
    const choice = outcome.choice as 'allow' | 'ask' | 'deny';
    if (!record.applied)
      await service.markApplied(agent.session, record.id, choice, agent.session.seq - 1);
    return {
      choice,
      reason: outcome.rationale ?? '请确认本次操作的实际影响。',
      decisionId: record.id
    };
  } catch {
    signal.throwIfAborted();
    return { choice: 'ask', reason: '自动审查暂不可用，请确认本次操作。' };
  }
}
