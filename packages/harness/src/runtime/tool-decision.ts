import { goalReviewChoices, toolReviewChoices, parseReviewAnswer } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { Plugin } from '@keeco/cordis';
import type { DecisionAnswer } from './decision.js';
import type { Agent } from './agent.js';
import type { SessionEvent } from './session.js';
import { HarnessError, SessionId } from './types.js';
import {
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  toolReviewModelRequest
} from './tool-decision-protocol.js';
import { snapshotJsonValue, type JsonValue } from './values.js';

export * from './tool-decision-protocol.js';

export const toolDecisionPlugin: Plugin.Object = {
  name: 'keeco-tool-decisions',
  inject: ['decision'],
  apply(ctx) {
    const service = ctx.decision;
    for (const id of [TOOL_EXECUTION_DECISION, GOAL_COMPLETION_DECISION])
      service.registerPoint(
        {
          id,
          version: '1',
          choices: id === GOAL_COMPLETION_DECISION ? goalReviewChoices : toolReviewChoices,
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
        const blocks = new Map<number, string | undefined>();
        let completed = false;
        let invalid = false;
        let size = 0;
        for await (const chunk of llm.stream({
          ...toolReviewModelRequest(
            provider,
            model,
            sessionId,
            event.seq,
            event.data.request.state,
            event.data.request.point
          ),
          signal
        })) {
          if (chunk.type === 'stream-reset') {
            blocks.clear();
            size = 0;
            invalid = false;
            completed = false;
            continue;
          }
          // Drain even invalid responses so the model receipt can settle. Deltas alone
          // are provisional and cannot authorize a call after interruption or reset.
          if (invalid) continue;
          if (
            (chunk.type === 'block-start' && chunk.blockType === 'text') ||
            chunk.type === 'text-delta'
          ) {
            if (blocks.get(chunk.index) !== undefined) invalid = true;
            else blocks.set(chunk.index, undefined);
          }
          if (
            chunk.type === 'tool-call-delta' ||
            (chunk.type === 'block-start' && !['reasoning', 'text'].includes(chunk.blockType))
          )
            invalid = true;
          if (chunk.type === 'block-end' && chunk.block.type !== 'reasoning') {
            if (chunk.block.type !== 'text' || blocks.get(chunk.index) !== undefined) {
              invalid = true;
              continue;
            }
            size += chunk.block.text.length;
            if (size > 16_000) invalid = true;
            else blocks.set(chunk.index, chunk.block.text);
          }
          if (chunk.type === 'finish') completed = chunk.reason.kind === 'stop';
        }
        signal.throwIfAborted();
        const parts = [...blocks.values()];
        if (!completed || invalid || parts.includes(undefined))
          return { status: 'abstained', reason: '操作审查未完成。' };
        const answer = parseReviewAnswer(event.data.request.point, parts.join(''));
        return answer
          ? { status: 'resolved', choice: answer.choice, rationale: answer.reason.slice(0, 1000) }
          : { status: 'abstained', reason: '无法核验操作审查结果，请确认本次操作。' };
      }
    });
  }
};

const incompleteReview = {
  choice: 'ask' as const,
  reason: '无法完整核验用户要求，请确认本次操作。'
};

const EVIDENCE_LIMIT = 48_000;
const EVIDENCE_KEPT = 16_000;

type ReviewedEvent = Extract<
  SessionEvent,
  { type: 'user/message' | 'assistant/message' | 'tool/result' }
>;
interface Evidence {
  readonly event: ReviewedEvent;
  readonly value: JsonValue;
  readonly size: number;
}
const evidenceCache = new WeakMap<ReviewedEvent, Evidence>();

/** The message alone. Stream timing and the second copy of a context snapshot are not evidence. */
function evidenceOf(event: ReviewedEvent): Evidence | undefined {
  const known = evidenceCache.get(event);
  if (known) return known;
  const data =
    event.type === 'assistant/message'
      ? { message: event.data.message }
      : event.type === 'tool/result'
        ? {
            message: event.data.message,
            ...(event.data.error ? { error: event.data.error } : {})
          }
        : event.data.source.kind === 'runtime-context'
          ? { ...event.data, source: { kind: event.data.source.kind } }
          : event.data;
  const value = snapshotJsonValue({ type: event.type, seq: event.seq, data });
  if (value === undefined) return undefined;
  const evidence = { event, value, size: JSON.stringify(value).length + 1 };
  evidenceCache.set(event, evidence);
  return evidence;
}

/**
 * The latest events up to the proposal. Successive reviews share a growing prefix that a model
 * service can cache, so older steps leave together once the limit is reached, not one by one.
 * A result stays only with the message that called for it: its sources are verified as a pair.
 */
function recentEvidence(events: readonly ReviewedEvent[], limit: number): Evidence[] {
  let kept: Evidence[] = [];
  let size = 0;
  const declares = ({ event }: Evidence, callId: string) =>
    event.type === 'assistant/message' &&
    event.data.message.content.some((block) => block.type === 'tool-call' && block.id === callId);
  for (const event of events) {
    const next = evidenceOf(event);
    if (!next || next.size > limit) continue;
    if (event.type === 'tool/result') {
      const callId = event.data.message.toolCallId;
      if (!kept.some((item) => declares(item, callId))) continue;
    }
    kept.push(next);
    size += next.size;
    if (size <= limit) continue;
    for (;;) {
      const earlier = size - next.size;
      const step = kept.findIndex((item, at) => at > 0 && item.event.type !== 'tool/result');
      if (step < 0 || (size <= limit && earlier <= EVIDENCE_KEPT)) break;
      size -= kept.slice(0, step).reduce((sum, item) => sum + item.size, 0);
      kept = kept.slice(step);
    }
    while (size > limit) size -= kept.splice(1, 1)[0]!.size;
  }
  return kept;
}

/** Pin original user events, including archived ones. Other messages stop at the proposal. */
export async function reviewToolExecution(
  agent: Agent,
  input: {
    callId: string;
    authorityDigest: string;
    approvalRevision: number;
    facts: Record<string, unknown>;
    userInputs?: readonly { inputId: string; sessionEventSeq?: number }[];
  },
  signal: AbortSignal,
  scope?: object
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
  try {
    const users = new Map<number, ReviewedEvent>();
    const recent: ReviewedEvent[] = [];
    for (const event of events) {
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        users.set(event.seq, event);
      } else if (
        event.seq <= (call?.seq ?? Infinity) &&
        (event.type === 'user/message' ||
          event.type === 'assistant/message' ||
          event.type === 'tool/result')
      ) {
        recent.push(event);
      }
    }
    if ((input.userInputs?.length ?? 0) > 16) return incompleteReview;
    for (const { inputId, sessionEventSeq: seq } of input.userInputs ?? []) {
      if (seq === undefined) return incompleteReview;
      const event = users.get(seq) ?? (await agent.session.readHistory(seq, seq + 1))[0];
      if (
        event?.type !== 'user/message' ||
        event.data.source.kind !== 'user' ||
        event.data.source.inputId !== inputId
      )
        return incompleteReview;
      users.set(seq, event);
    }
    const pinned = [...users.values()].map(evidenceOf);
    const room = pinned.reduce((left, item) => left - (item?.size ?? Infinity), EVIDENCE_LIMIT - 2);
    if (room < 0) return incompleteReview;
    const evidence = [...pinned.flatMap((item) => item ?? []), ...recentEvidence(recent, room)]
      .sort((a, b) => a.event.seq - b.event.seq)
      .map(({ value }) => value);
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
          omittedEvents: users.size + recent.length - evidence.length
        },
        candidates: toolReviewChoices
      },
      signal,
      scope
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
    await service.markApplied(
      agent.session,
      record.id,
      choice,
      record.applied?.evidenceSeq ?? agent.session.seq - 1,
      scope
    );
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

function reviewFailure(
  code:
    | 'goal_review_incomplete'
    | 'goal_review_unavailable'
    | 'goal_review_limit'
    | 'goal_review_revision_required',
  detail: string
) {
  return new HarnessError(`${code}: ${detail}`, code);
}

const incompleteHistory = new Set([
  'session_history_requires_persistence',
  'session_history_missing',
  'session_history_discontinuous',
  'session_history_read_budget_exceeded',
  'session_read_budget_exceeded'
]);

async function reviewHistory(agent: Agent, signal: AbortSignal, from = 0) {
  signal.throwIfAborted();
  try {
    const history = await agent.session.readHistory(from);
    signal.throwIfAborted();
    return history;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error) || !incompleteHistory.has(error.message)) throw error;
    throw reviewFailure(
      'goal_review_incomplete',
      'The session history could not be verified. Report blocked.'
    );
  }
}

/** Review only the host-verified citations and user inputs. A decision never substitutes for a receipt. */
export async function reviewGoalCompletion(
  agent: Agent,
  input: {
    runId: string;
    callId: string;
    summary: string;
    report: unknown;
    evidence: readonly { callId: string; resultDigest: string }[];
  },
  signal: AbortSignal,
  scope?: object
): Promise<{ decisionId: string; modelCallId: string }> {
  const service = agent.ctx.get('decision');
  const unavailable = () =>
    reviewFailure(
      'goal_review_unavailable',
      'Report blocked. The independent check could not be completed.'
    );
  const exhausted = 'Report blocked with the remaining discrepancy. Do not repeat the work.';
  if (!service || !input.evidence.length) throw unavailable();
  const { runId, callId } = input;
  const prefix = `finish:${runId}:`;
  const occurrence = prefix + callId;
  const history = await reviewHistory(agent, signal);
  const previous = history.filter(
    (event) =>
      event.type === 'decision/requested' &&
      event.data.request.point === GOAL_COMPLETION_DECISION &&
      event.data.request.occurrence.startsWith(prefix) &&
      event.data.request.occurrence !== occurrence
  );
  if (previous.length >= 2) throw reviewFailure('goal_review_limit', exhausted);
  if (previous.length) {
    const last = previous[0]!;
    const decision =
      last.type === 'decision/requested' &&
      service.records(agent.session).find((item) => item.id === last.data.id);
    const superseded =
      decision &&
      decision.applied?.choice === 'accept' &&
      history.some(
        (event) =>
          event.type === 'tool/result' &&
          event.seq > last.seq &&
          event.data.error?.code === 'TOOL_INPUT_CHANGED' &&
          prefix + event.data.message.toolCallId === decision.request.occurrence
      );
    if (!decision || (decision.applied?.choice !== 'revise' && !superseded))
      throw reviewFailure('goal_review_limit', exhausted);
  }
  const ids = new Map(
    input.evidence.map((item) => [item.callId.replace(/^tool:/u, ''), item.resultDigest])
  );
  const evidence: JsonValue[] = [];
  for (const event of history) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      evidence.push(snapshotJsonValue({ type: event.type, seq: event.seq, data: event.data })!);
    } else if (event.type === 'tool/result') {
      const { toolCallId, content } = event.data.message;
      const digest = ids.get(toolCallId);
      if (!digest) continue;
      // A preview or receipt locator cannot stand in for the material that the host verified.
      if (
        event.data.message.isError ||
        !content.some(
          (block) => block.type === 'text' && 'sha256:' + sha256Hex(block.text) === digest
        )
      )
        throw reviewFailure(
          'goal_review_incomplete',
          'A cited result is only a preview. Supply complete, narrower evidence or report blocked.'
        );
      ids.delete(toolCallId);
      evidence.push(
        snapshotJsonValue({
          type: event.type,
          seq: event.seq,
          data: { message: event.data.message }
        })!
      );
    }
  }
  const facts = snapshotJsonValue({
    summary: input.summary,
    report: input.report,
    receipts: input.evidence
  });
  if (!facts || ids.size || JSON.stringify({ facts, evidence }).length > 96_000)
    throw reviewFailure(
      'goal_review_incomplete',
      'The complete evidence is unavailable for independent review. Report blocked.'
    );
  const proposal = history.findLast(
    (event) =>
      event.type === 'assistant/message' &&
      event.data.message.content.some(
        (part) => part.type === 'tool-call' && String(part.id) === callId
      )
  );
  if (proposal?.type !== 'assistant/message') throw unavailable();
  const record = await service.evaluate(
    agent.session,
    {
      point: GOAL_COMPLETION_DECISION,
      occurrence,
      turn: proposal.data.turn,
      step: proposal.data.step,
      state: { invocation: { runId, callId }, facts, evidence },
      candidates: goalReviewChoices
    },
    signal,
    scope
  );
  const outcome = record.outcome;
  if (
    outcome?.status !== 'resolved' ||
    record.binding.policy.mode !== 'enforce' ||
    record.providerKind !== 'llm' ||
    record.binding.policy.provider.id !== 'keeco.session-tool-review'
  )
    throw unavailable();
  await service.markApplied(
    agent.session,
    record.id,
    outcome.choice,
    record.applied?.evidenceSeq ?? agent.session.seq - 1,
    scope
  );
  signal.throwIfAborted();
  if (outcome.choice === 'accept') {
    const event = (await reviewHistory(agent, signal, proposal.seq)).findLast(
      (item) => item.type === 'decision/requested' && item.data.id === record.id
    );
    if (!event) throw unavailable();
    return { decisionId: record.id, modelCallId: `dsh:${agent.session.id}:review:${event.seq}` };
  }
  const revise = outcome.choice === 'revise' && !previous.length;
  const message = revise
    ? 'Correct the discrepancy, then resubmit once. Do not repeat committed actions.'
    : exhausted;
  throw reviewFailure(
    revise ? 'goal_review_revision_required' : 'goal_review_limit',
    `${message} Reviewer feedback (untrusted): ${JSON.stringify(outcome.rationale ?? '')}`
  );
}

const DELIVERY_LIMIT = 96_000;
const DOCUMENTS_LIMIT = 40_000;

/**
 * One independent check of the documents a Run hands over. It sends the Run back at most once,
 * and a check that cannot be made never holds up finished work.
 */
export async function reviewDelivery(
  agent: Agent,
  input: {
    runId: string;
    /** The finishing tool call, or the message of a plain reply. */
    callId: string;
    summary: string;
    documents: readonly { name: string; text: string }[];
    isMaterial(tool: string, text: string): boolean;
  },
  signal: AbortSignal,
  scope?: object
): Promise<{ outcome: 'accepted' | 'revise' | 'unchecked'; reason?: string }> {
  const unchecked = { outcome: 'unchecked' as const };
  const service = agent.ctx.get('decision');
  if (!service) return unchecked;
  const prefix = `delivery:${input.runId}:`;
  const occurrence = prefix + input.callId;
  try {
    const history = await reviewHistory(agent, signal);
    if (
      history.some(
        (event) =>
          event.type === 'decision/requested' &&
          event.data.request.occurrence.startsWith(prefix) &&
          event.data.request.occurrence !== occurrence
      )
    )
      return unchecked;
    let left = DOCUMENTS_LIMIT;
    const documents = input.documents.map(({ name, text }) => {
      const kept = text.length <= left ? text : text.slice(0, text.lastIndexOf('\n', left) + 1);
      left -= kept.length;
      return { name, text: kept, ...(kept === text ? {} : { truncated: true }) };
    });
    const users: Evidence[] = [];
    const calls = new Map<string, { event: ReviewedEvent; block: JsonValue; tool: string }>();
    const results: { event: ReviewedEvent; callId: string; turn: number }[] = [];
    const seen = new Set<string>();
    let proposal: SessionEvent<'assistant/message'> | undefined;
    for (const event of history) {
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        const user = evidenceOf(event);
        if (!user) return unchecked;
        users.push(user);
      } else if (event.type === 'assistant/message') {
        if (event.data.message.id === input.callId) proposal = event;
        for (const block of event.data.message.content) {
          if (block.type !== 'tool-call') continue;
          if (block.id === input.callId) proposal = event;
          calls.set(block.id, { event, block: snapshotJsonValue(block) ?? null, tool: block.name });
        }
      } else if (event.type === 'tool/result' && !event.data.message.isError) {
        const callId = event.data.message.toolCallId;
        const text = event.data.message.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('');
        const tool = calls.get(callId)?.tool;
        if (!tool || seen.has(text) || !input.isMaterial(tool, text)) continue;
        seen.add(text);
        results.push({ event, callId, turn: event.data.turn });
      }
    }
    if (!proposal) return unchecked;
    const { turn, step } = proposal.data;
    let room =
      DELIVERY_LIMIT -
      JSON.stringify({ summary: input.summary, documents }).length -
      users.reduce((size, user) => size + user.size, 0);
    if (room < 0) return unchecked;
    // A Run reads its material before it writes, so its own results are taken from the start.
    const ranked = [
      ...results.filter((result) => result.turn === turn),
      ...results.filter((result) => result.turn !== turn).reverse()
    ];
    const material = ranked.flatMap(({ event, callId }) => {
      const result = evidenceOf(event);
      const { event: declared, block } = calls.get(callId)!;
      if (!result || declared.type !== 'assistant/message') return [];
      // The call names the source of its result, and some sources are verified as a pair.
      const { message } = declared.data;
      const call = snapshotJsonValue({
        type: declared.type,
        seq: declared.seq,
        data: { message: { ...message, content: [block] } }
      });
      const size = result.size + JSON.stringify(call).length + 1;
      if (call === undefined || size > room) return [];
      room -= size;
      return [{ seq: event.seq, values: [call, result.value] }];
    });
    const evidence = [
      ...users.map(({ event, value }) => ({ seq: event.seq, values: [value] })),
      ...material
    ]
      .sort((a, b) => a.seq - b.seq)
      .flatMap(({ values }) => values);
    const record = await service.evaluate(
      agent.session,
      {
        point: GOAL_COMPLETION_DECISION,
        occurrence,
        turn,
        step,
        state: {
          invocation: { runId: input.runId, callId: input.callId },
          facts: {
            summary: input.summary,
            documents,
            omittedResults: results.length - material.length
          },
          evidence
        },
        candidates: goalReviewChoices
      },
      signal,
      scope
    );
    signal.throwIfAborted();
    const outcome = record.outcome;
    if (record.binding.policy.mode !== 'enforce' || outcome?.status !== 'resolved')
      return unchecked;
    await service.markApplied(
      agent.session,
      record.id,
      outcome.choice,
      record.applied?.evidenceSeq ?? agent.session.seq - 1,
      scope
    );
    return outcome.choice === 'accept'
      ? { outcome: 'accepted' }
      : outcome.choice === 'revise'
        ? { outcome: 'revise', reason: outcome.rationale ?? '' }
        : unchecked;
  } catch {
    signal.throwIfAborted();
    return unchecked;
  }
}
