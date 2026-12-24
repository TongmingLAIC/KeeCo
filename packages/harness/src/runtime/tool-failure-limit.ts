import { nativeToolReceiptLocator, NO_RESULT_EVIDENCE } from '@keeco/contracts';
import type { Session, SessionEvent } from './session.js';
import type { ToolCallBlock } from './types.js';
import { LlmDispatchBlockedError } from './models.js';
import { sealModelDispatchInput } from '../model-input.js';

function resetsFailureWindow(event: SessionEvent) {
  return (
    (event.type === 'user/message' && event.data.source.kind === 'user') ||
    (event.type === 'tool/result' && event.data.error?.code === 'TOOL_INPUT_CHANGED') ||
    event.type === 'turn/start'
  );
}

// Dispatch parses JSON. Key order and insignificant whitespace cannot buy another attempt.
const signatures = new WeakMap<ToolCallBlock, string>();
function callSignature(call: ToolCallBlock): string {
  const cached = signatures.get(call);
  if (cached) return cached;
  try {
    const digest = sealModelDispatchInput({
      name: call.name,
      arguments: JSON.parse(call.arguments)
    }).requestDigest;
    if (Object.isFrozen(call)) signatures.set(call, digest);
    return digest;
  } catch {
    return JSON.stringify([call.name, call.arguments]);
  }
}

/** Exact repeated failures are evidence of a loop, not proof that a different action cannot work.
 * Only complete all-failed steps with known original calls count. A user instruction,
 * successful result, incomplete call or different failure breaks the streak. */
export function repeatedToolFailureSteps(
  session: Session,
  turn: number,
  beforeSeq = Infinity
): number {
  const calls = new Map<string, ToolCallBlock>();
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
    if (resetsFailureWindow(event)) {
      calls.clear();
      steps.clear();
      continue;
    }
    if (event.type === 'assistant/message' && event.data.turn === turn) {
      for (const block of event.data.message.content) {
        if (block.type !== 'tool-call') continue;
        calls.set(block.id, block);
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
              : { call: callSignature(calls.get(id)!), result: step.results.get(id) }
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
    if (resetsFailureWindow(event)) {
      calls.clear();
      steps.clear();
      continue;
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

interface ToolLoop {
  repeated: number;
  repeatedRequests: boolean;
  unchangedReads: number;
  emptySteps: number;
  /** Trailing steps in which every call failed, whatever the arguments, or a finish was voided again. */
  failed: number;
}

/** A finish voided for a second time while the write sent with it established nothing. */
export const REPEATED_VOID_FINISH = 'finish_condition_repeated';

/** Without a host observation, leave room for a tool that waits for change. */
const WAITING_STEP_MS = 5_000;
const REMIND = { repeatedFailure: 2, failed: 4, identical: 5, unchangedReads: 2 };
const STOP = { repeatedFailure: 6, failed: 12, identical: 20, emptySteps: 6 };
// Bound the lookback by read batches so parallel calls cannot crowd out a full streak.
const READ_WINDOW = 64;

// A changed result can represent real progress. Only a complete repeating
// sequence of calls AND results counts towards stopping the run.
function repeatingSteps(length: number, same: (a: number, b: number) => boolean) {
  let longest = 0;
  for (let period = 1; period <= 4 && period * 2 <= length; period++) {
    let count = period;
    while (count < length && same(count, count - period)) count++;
    if (count >= period * (period === 1 ? 2 : 3)) longest = Math.max(longest, count);
  }
  return longest;
}

/** Trailing complete tool steps since the last user instruction that show no progress. */
function toolLoop(events: readonly SessionEvent[]): ToolLoop {
  const steps: { calls: ToolCallBlock[]; response: () => string }[] = [];
  const reads: string[][] = [];
  let failed = 0;
  const results = new Map<string, SessionEvent<'tool/result'>>();
  let countingFailed = true;
  let quick = true;
  let observing = true;
  for (let i = events.length - 1; i >= 0 && (countingFailed || quick || observing); i--) {
    const event = events[i]!;
    if (resetsFailureWindow(event)) break;
    if (event.type === 'tool/result') {
      results.set(event.data.message.toolCallId, event);
      continue;
    }
    if (event.type !== 'assistant/message') continue;
    const calls = event.data.message.content.filter((block) => block.type === 'tool-call');
    const settled = calls
      .map((call) => results.get(call.id))
      .filter((result) => result !== undefined);
    results.clear();
    if (!calls.length || settled.length !== calls.length) break;
    if (
      countingFailed &&
      (settled.every(({ data }) => data.message.isError) ||
        settled.some(({ data }) => data.error?.code === REPEATED_VOID_FINISH))
    )
      failed++;
    else countingFailed = false;
    if (failed >= STOP.failed) break;
    // An observation identifies the full read even when its visible excerpt
    // stays the same. Failures add no evidence and cannot erase earlier reads.
    const successful = settled.flatMap(({ data }) =>
      data.message.isError ? [] : [data.observation]
    );
    if (successful.some(Boolean)) quick = false;
    if (observing && successful.length) {
      if (successful.every((value): value is string => !!value)) {
        reads.push(successful);
        observing = reads.length < READ_WINDOW;
      } else observing = false;
    }
    if (!quick) continue;
    quick = settled.every(({ time }) => time - event.time < WAITING_STEP_MS);
    if (!quick) continue;
    let response: string | undefined;
    steps.push({
      calls,
      response: () =>
        (response ??= JSON.stringify(
          settled.map(({ data: { message } }) => {
            const { content, toolCallId } = message;
            const tail = content.at(-1);
            const hasLocator =
              content.length > 1 &&
              tail?.type === 'text' &&
              tail.text === nativeToolReceiptLocator(toolCallId);
            return [!!message.isError, hasLocator ? content.slice(0, -1) : content];
          })
        ))
    });
    if (steps.length >= STOP.identical) break;
  }
  const same = (a: number, b: number) => {
    const left = steps[a]!.calls;
    const right = steps[b]!.calls;
    return (
      left.length === right.length &&
      left.every((call, index) => {
        const other = right[index]!;
        return (
          call.name === other.name &&
          (call.arguments === other.arguments || callSignature(call) === callSignature(other))
        );
      })
    );
  };
  const seen = new Set<string>();
  let unchangedReads = 0;
  let emptySteps = 0;
  for (const batch of reads.reverse()) {
    const before = seen.size;
    for (const observation of batch) if (observation !== NO_RESULT_EVIDENCE) seen.add(observation);
    if (seen.size > before) {
      unchangedReads = 1;
      emptySteps = 0;
    } else {
      if (batch.some((item) => item !== NO_RESULT_EVIDENCE)) unchangedReads++;
      if (batch.includes(NO_RESULT_EVIDENCE)) emptySteps++;
    }
  }
  return {
    failed,
    emptySteps,
    unchangedReads,
    repeated: repeatingSteps(
      steps.length,
      (a, b) => same(a, b) && steps[a]!.response() === steps[b]!.response()
    ),
    repeatedRequests: repeatingSteps(steps.length, same) >= REMIND.identical
  };
}

/** Tells the model that it is looping before the host has to stop the run. */
export function toolLoopReminder(events: readonly SessionEvent[]): string | null {
  const loop = toolLoop(events);
  const failing = loop.failed >= REMIND.repeatedFailure && loop.repeated >= REMIND.repeatedFailure;
  if (failing || loop.failed >= REMIND.failed)
    return 'Every recent tool step has failed. Do not send the same call again. Read the error, correct the arguments, choose another tool, or tell the user what is blocking the task. The host stops the run if nothing succeeds.';
  if (loop.emptySteps >= 3)
    return 'Several steps have added no resource evidence. Use a loaded operation on the authorized target now. If it is unavailable, report the specific blocker. Do not expand access or keep rephrasing searches.';
  if (loop.unchangedReads >= REMIND.unchangedReads)
    return 'These reads returned evidence you already have. Use it to continue or finish. If something is missing, identify the gap and read only that part. The host stops the run if the repetition continues.';
  if (loop.repeated >= REMIND.identical)
    return 'Recent tool calls repeat the same sequence and results. Use the evidence you have, take a different action, or finish. The host stops the run if the repetition continues.';
  if (loop.repeatedRequests)
    return 'Recent calls repeat the same requests. Check whether the changing results advance the task. If waiting, use a bounded wait. Otherwise change approach or finish.';
  return null;
}

export function enforceToolFailureLimit(
  session: Session,
  position: { turn: number; step: number },
  signal: AbortSignal
): void {
  signal.throwIfAborted();
  const { turn, step } = position;
  const events = session.workingEvents();
  const results = events.filter(
    (event) => event.type === 'tool/result' && event.data.turn === turn && event.data.step === step
  );
  if (
    !results.length ||
    results.some((event) => event.type === 'tool/result' && event.data.continuation?.concludesTurn)
  )
    return;
  if (results.some((event) => event.type === 'tool/result' && event.data.message.isError)) {
    const repeated = repeatedToolFailureSteps(session, turn);
    if (
      results.every(
        (event) => event.type === 'tool/result' && authorizationFailure(event.data.error)
      )
    ) {
      if (repeated >= 3 || unresolvedToolFailureSteps(session, turn) >= 6)
        throw new LlmDispatchBlockedError('repeated_authorization_denial');
      return;
    }
    if (repeated >= STOP.repeatedFailure)
      throw new LlmDispatchBlockedError('tool_recovery_exhausted');
  }
  const loop = toolLoop(events);
  if (loop.failed >= STOP.failed) throw new LlmDispatchBlockedError('tool_recovery_exhausted');
  if (
    loop.repeated >= STOP.identical ||
    loop.unchangedReads >= STOP.identical ||
    loop.emptySteps >= STOP.emptySteps
  )
    throw new LlmDispatchBlockedError('tool_loop_exhausted');
}
