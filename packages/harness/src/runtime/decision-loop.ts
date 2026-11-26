import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { Context } from '@keeco/cordis';
import type { DecisionRecord } from './decision.js';
import { LlmDispatchBlockedError } from './models.js';
import type { Session } from './session.js';
import type { Agent } from './agent.js';
import { createUserMessage } from './types.js';
import { snapshotJsonValue, type JsonValue } from './values.js';
import { sealModelDispatchInput } from '../model-input.js';

import { AGENT_COMPLETION_DECISION, AGENT_RECOVERY_DECISION } from './decision-protocol.js';
export { AGENT_COMPLETION_DECISION, AGENT_RECOVERY_DECISION } from './decision-protocol.js';

// Completion/recovery identifiers remain only for receipts written before retirement.
export { toolDecisionPlugin as agentDecisionPlugin } from './tool-decision.js';

/** An enforced unavailable/uncertain decision cannot turn idle into successful input processing. */
export class DecisionBlockedError extends LlmDispatchBlockedError {
  constructor(
    readonly decisionId: string | null,
    reason: string,
    options?: ErrorOptions
  ) {
    super(`decision_blocked:${reason}`, options);
  }
}

/** A bounded evidence view with explicit omission counts, never privileged model-authored facts. */
export function loopDecisionEvidence(
  session: Session,
  turn: number,
  beforeSeq = Infinity
): JsonValue {
  const relevant = session
    .workingEvents()
    .filter(
      (event) =>
        event.seq < beforeSeq &&
        (event.type === 'user/message' ||
          ((event.type === 'assistant/message' || event.type === 'tool/result') &&
            event.data.turn === turn))
    );
  const selected = relevant.slice(-16);
  let bytes = 0;
  const evidence: JsonValue[] = [];
  for (const event of selected.toReversed()) {
    const size = utf8ByteLength(JSON.stringify(event.data));
    if (bytes + size > 64_000) continue;
    const value = snapshotJsonValue({ seq: event.seq, type: event.type, data: event.data });
    if (value !== undefined) {
      evidence.unshift(value);
      bytes += size;
    }
  }
  return {
    evidence,
    omittedEvents: relevant.length - evidence.length,
    repeatedFailureSteps: repeatedToolFailureSteps(session, turn, beforeSeq),
    unresolvedFailureSteps: unresolvedToolFailureSteps(session, turn, beforeSeq)
  };
}

/** Exact repeated failures are evidence of a loop, not proof that a different action cannot work.
 * Only complete all-failed steps with known original calls count. A user instruction,
 * successful result, incomplete call or different failure breaks the streak. */
export function repeatedToolFailureSteps(
  session: Session,
  turn: number,
  beforeSeq = Infinity
): number {
  const calls = new Map<string, { name: string; arguments: string }>();
  const steps = new Map<
    number,
    {
      calls: Set<string>;
      results: Map<
        string,
        { isError: boolean; content: unknown; authorizationCode?: string; denialBoundary?: string }
      >;
    }
  >();
  for (const event of session
    .workingEvents()
    .filter((e) => e.seq < beforeSeq)
    .slice(-512)) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      calls.clear();
      steps.clear();
    }
    if (event.type === 'assistant/message' && event.data.turn === turn) {
      for (const block of event.data.message.content) {
        if (block.type !== 'tool-call') continue;
        calls.set(block.id, { name: block.name, arguments: block.arguments });
        const step = steps.get(event.data.step) ?? { calls: new Set<string>(), results: new Map() };
        step.calls.add(block.id);
        steps.set(event.data.step, step);
      }
    }
    if (event.type === 'tool/result' && event.data.turn === turn) {
      const step = steps.get(event.data.step) ?? { calls: new Set<string>(), results: new Map() };
      const message = event.data.message;
      step.results.set(message.toolCallId, {
        isError: !!message.isError,
        content: message.content,
        ...(authorizationFailure(event.data.error)
          ? {
              authorizationCode: event.data.error!.code,
              ...(event.data.error!.denialBoundary
                ? { denialBoundary: event.data.error!.denialBoundary }
                : {})
            }
          : {})
      });
      steps.set(event.data.step, step);
    }
  }
  let last: string | undefined,
    count = 0;
  let scopedDenial = false;
  for (const [, step] of [...steps].sort(([a], [b]) => a - b)) {
    // A catalog lookup or receipt inspection cannot change a host permission.
    // A successful work step still breaks the streak, even after a denial.
    if (
      scopedDenial &&
      step.calls.size > 0 &&
      step.calls.size === step.results.size &&
      [...step.calls].every(
        (id) =>
          step.results.get(id)?.isError === false &&
          ['tools.load', 'agent.result'].includes(calls.get(id)?.name ?? '')
      )
    )
      continue;
    if (
      !step.calls.size ||
      step.calls.size !== step.results.size ||
      [...step.calls].some((id) => !calls.has(id) || !step.results.get(id)?.isError)
    ) {
      last = undefined;
      scopedDenial = false;
      count = 0;
      continue;
    }
    const signatures = [...step.calls]
      .map(
        (id) =>
          sealModelDispatchInput(
            step.results.get(id)?.authorizationCode
              ? {
                  boundary: step.results.get(id)!.denialBoundary ?? calls.get(id)!.name,
                  authorization: step.results.get(id)!.authorizationCode
                }
              : { call: calls.get(id), result: step.results.get(id) }
          ).requestDigest
      )
      .sort();
    scopedDenial = [...step.results.values()].every((result) => !!result.denialBoundary);
    const fingerprint = signatures.join(':');
    count = last === fingerprint ? count + 1 : 1;
    last = fingerprint;
  }
  return count;
}

/** A successful diagnostic call does not repair a failing action. Bound attempts
 * per tool operation even when arguments/errors change between attempts. Only
 * a successful call to that operation or a new user instruction resets it.
 * This is a recovery budget, not a claim that the task is impossible. */
export function unresolvedToolFailureSteps(
  session: Session,
  turn: number,
  beforeSeq = Infinity
): number {
  const calls = new Map<string, string>();
  const steps = new Map<number, Map<string, { failed: boolean; succeeded: boolean }>>();
  for (const event of session
    .workingEvents()
    .filter((e) => e.seq < beforeSeq)
    .slice(-512)) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      calls.clear();
      steps.clear();
    }
    if (event.type === 'assistant/message' && event.data.turn === turn) {
      for (const block of event.data.message.content) {
        if (block.type !== 'tool-call') continue;
        let operation = '';
        try {
          const args: unknown = JSON.parse(block.arguments);
          if (
            args &&
            typeof args === 'object' &&
            'operation' in args &&
            typeof args.operation === 'string'
          )
            operation = args.operation;
        } catch {
          /* Invalid arguments still consume the tool's recovery budget. */
        }
        calls.set(block.id, JSON.stringify([block.name, operation]));
      }
    }
    if (event.type !== 'tool/result' || event.data.turn !== turn) continue;
    const key = calls.get(event.data.message.toolCallId);
    if (!key) continue; // Never infer a tool identity from an orphan receipt.
    const step = steps.get(event.data.step) ?? new Map();
    const outcome = step.get(key) ?? { failed: false, succeeded: false };
    if (event.data.message.isError) outcome.failed = true;
    else outcome.succeeded = true;
    step.set(key, outcome);
    steps.set(event.data.step, step);
  }
  const counts = new Map<string, number>();
  for (const [, step] of [...steps].sort(([a], [b]) => a - b)) {
    for (const [key, outcome] of step) {
      if (outcome.succeeded) counts.delete(key);
      else if (outcome.failed) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return Math.max(0, ...counts.values());
}

function authorizationFailure(error: { name?: string; code: string } | undefined): boolean {
  // Owner adapters preserve specific denial codes (disabled, scope, identity,
  // task refusal). They share a trusted error class, not model-facing prose.
  return (
    error?.name === 'CapabilityPolicyError' ||
    error?.code === 'CAPABILITY_POLICY_DENIED' ||
    error?.code === 'TOOL_APPROVAL_REJECTED'
  );
}

/** Replaying a boundary uses its original evidence head. Later user inputs
 * belong to subsequent work and cannot rewrite an already recorded decision. */
export async function reviewAgentToolFailures(
  agent: Agent,
  _ctx: Context,
  position: { turn: number; step: number },
  signal: AbortSignal
): Promise<void> {
  const { turn, step } = position;
  const results = agent.session
    .workingEvents()
    .filter(
      (event) =>
        event.type === 'tool/result' && event.data.turn === turn && event.data.step === step
    );
  if (
    results.some(
      (event) => event.type === 'tool/result' && event.data.continuation?.concludesTurn
    ) ||
    !results.some((event) => event.type === 'tool/result' && event.data.message.isError)
  )
    return;
  const facts = loopDecisionEvidence(agent.session, turn);
  const repeated = (facts as { repeatedFailureSteps?: number }).repeatedFailureSteps ?? 0;
  const unresolved = (facts as { unresolvedFailureSteps?: number }).unresolvedFailureSteps ?? 0;
  // A refusal is not a transient execution failure. Let the model explain the
  // actual denial or take an independently authorized action; do not fabricate
  // an automatic recovery decision. Changing query text cannot reset its loop.
  if (
    results.every((event) => event.type === 'tool/result' && authorizationFailure(event.data.error))
  ) {
    if (repeated >= 3 || unresolved >= 6)
      throw new DecisionBlockedError(null, 'repeated_authorization_denial');
    return;
  }
  signal.throwIfAborted();
  if (repeated >= 3 || unresolved >= 6)
    throw new DecisionBlockedError(null, 'tool_recovery_exhausted');
}

export async function applyLoopDecision(
  ctx: Context,
  session: Session,
  record: DecisionRecord | undefined,
  choice: string
): Promise<void> {
  if (!record || record.applied) return;
  try {
    await ctx.get('decision')?.markApplied(session, record.id, choice, session.seq - 1);
  } catch (cause) {
    throw new DecisionBlockedError(record.id, 'application_not_durable', { cause });
  }
}

/** A durable human wait is idle without a success receipt. */
export class DecisionWaitingError extends DecisionBlockedError {
  constructor(id: string) {
    super(id, 'awaiting_human');
  }
}

export function waitingHumanDecision(agent: Agent): DecisionRecord | undefined {
  const records = agent.ctx.get('decision')?.records(agent.session) ?? [];
  return records.findLast(
    (record) =>
      record.providerKind === 'human' &&
      record.binding.policy.mode === 'enforce' &&
      !record.applied &&
      (!record.outcome ||
        record.outcome.status === 'pending' ||
        record.outcome.status === 'resolved') &&
      !agent.session
        .workingEvents()
        .some((event) => event.type === 'decision/settled' && event.data.id === record.id)
  );
}

/** Resume an exact saved boundary, without redispatching a committed tool or model result. */
export async function resumeHumanLoopDecision(
  agent: Agent,
  signal: AbortSignal
): Promise<{ turn: number; continuing: boolean; waiting: boolean } | undefined> {
  const service = agent.ctx.get('decision');
  const record = service
    ?.records(agent.session)
    .findLast(
      (item) =>
        item.providerKind === 'human' &&
        item.binding.policy.mode === 'enforce' &&
        [AGENT_COMPLETION_DECISION, AGENT_RECOVERY_DECISION].includes(item.request.point)
    );
  if (!service || !record) return;
  const { turn } = record.request;
  if (record.applied)
    return agent.inbox.nextStep.some(
      (message) => message.source.kind === 'decision' && message.source.decisionId === record.id
    )
      ? { turn, continuing: true, waiting: false }
      : undefined;
  if (
    agent.session
      .workingEvents()
      .some((event) => event.type === 'decision/settled' && event.data.id === record.id)
  )
    return;
  const end = agent.session
    .workingEvents()
    .findLast((event) => event.type === 'turn/end' && event.data.turn === turn);
  if (end?.type === 'turn/end' && ['completed', 'error', 'aborted'].includes(end.data.reason.kind))
    return;
  let resolved: DecisionRecord;
  try {
    resolved = await service.refreshHuman(agent.session, record.id, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error) || error.message !== 'decision_response_no_longer_valid')
      throw error;
    agent.session.append('decision/settled', {
      id: record.id,
      turn,
      outcome: 'error',
      reason: 'human_decision_stale'
    });
    return { turn, continuing: false, waiting: false };
  }
  if (resolved.outcome?.status === 'pending') return { turn, continuing: false, waiting: true };
  signal.throwIfAborted();
  const choice = resolved.outcome?.status === 'resolved' ? resolved.outcome.choice : undefined;
  let continuing = choice === 'continue' || choice === 'replan' || choice === 'retry';
  let failure = `human_decision_${choice ?? resolved.outcome?.status ?? 'unresolved'}`;
  if (continuing) {
    const prior = service
      .records(agent.session)
      .filter(
        (item) =>
          item.id !== record.id &&
          item.request.point === record.request.point &&
          item.applied &&
          ['continue', 'retry', 'replan'].includes(item.applied.choice)
      );
    if (prior.length >= resolved.binding.policy.maxContinuations) {
      continuing = false;
      failure = 'human_decision_continuation_limit';
    }
  }
  if (continuing) {
    agent.inbox.append(
      'next-step',
      createUserMessage({
        source: { kind: 'decision', decisionId: record.id },
        content: [
          {
            type: 'text',
            text:
              choice === 'retry'
                ? 'The authorized human selected a model retry. Continue from the saved failure; current permissions and retry budgets still apply.'
                : 'The authorized human requested further work. Review the saved results and unfinished requirements. Do not repeat completed external actions.'
          }
        ]
      })
    );
  }
  agent.session.append('decision/settled', {
    id: record.id,
    turn,
    outcome: continuing ? 'continued' : choice === 'complete' ? 'completed' : 'error',
    ...(!continuing && choice !== 'complete' ? { reason: failure } : {})
  });
  if (resolved.outcome?.status === 'resolved')
    await applyLoopDecision(agent.ctx, agent.session, resolved, resolved.outcome.choice);
  return { turn, continuing, waiting: false };
}
