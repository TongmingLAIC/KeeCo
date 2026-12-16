import type { Session } from './session.js';
import { LlmDispatchBlockedError } from './models.js';
import { sealModelDispatchInput } from '../model-input.js';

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
function unresolvedToolFailureSteps(session: Session, turn: number, beforeSeq = Infinity): number {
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

export function enforceToolFailureLimit(
  session: Session,
  position: { turn: number; step: number },
  signal: AbortSignal
): void {
  signal.throwIfAborted();
  const { turn, step } = position;
  const results = session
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
  const repeated = repeatedToolFailureSteps(session, turn);
  if (
    results.every((event) => event.type === 'tool/result' && authorizationFailure(event.data.error))
  ) {
    if (repeated >= 3 || unresolvedToolFailureSteps(session, turn) >= 6)
      throw new LlmDispatchBlockedError('repeated_authorization_denial');
    return;
  }
  if (repeated >= 3) throw new LlmDispatchBlockedError('tool_recovery_exhausted');
}
