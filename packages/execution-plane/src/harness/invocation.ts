/**
 * Trusted invocation binding.
 *
 * Call facts — actor, tenant, run, attempt, binding, generation — come from
 * the service-written execution ledger, never from model arguments. This
 * module binds those facts to a harness lease and composes the cancellation
 * chain: run cancellation, user cancellation, drain, and the call's own
 * deadline fuse into one effective signal that each layer may only tighten.
 */

import type { ExecutionLease } from '@keeco/harness';
import type { HarnessGeneration } from '@keeco/harness';
import type { InvocationContext } from '@keeco/agent-runtime';

/** Everything a bridged call needs, sealed before dispatch (I-04). */
export interface TrustedInvocation {
  readonly installation?: import('@keeco/agent-runtime').BoundPlugin | null;
  readonly invocation: InvocationContext;
  readonly attempt: { readonly attemptId: string; readonly leaseGeneration: number };
  readonly generation: HarnessGeneration;
  readonly lease: ExecutionLease;
  /** Single effective signal; additional sources may only restrict it. */
  readonly signal: AbortSignal;
  /** Exact-release hook; safe to call in finally regardless of outcome. */
  readonly release: () => Promise<void>;
}

export interface BindInvocationInput {
  readonly invocation: InvocationContext;
  readonly attemptId: string;
  readonly leaseGeneration: number;
  readonly publicationId: string;
  readonly bindingId: string;
  readonly kind: 'tool' | 'model' | 'agent' | 'background';
  /** Already-acquired lease; when omitted a new one is taken on the generation. */
  readonly lease?: ExecutionLease;
  readonly generationId?: string;
  /** Extra cancellation sources layered under run+drain. */
  readonly extraSignals?: readonly AbortSignal[];
  readonly deadlineMs?: number;
}

/** Fuse several abort sources and a deadline into one signal. */
export function composeSignals(
  sources: readonly (AbortSignal | undefined)[],
  deadlineMs?: number
): AbortSignal {
  const controller = new AbortController();
  const forward = (source: AbortSignal | undefined): void => {
    if (!source) return;
    if (source.aborted) {
      controller.abort(source.reason);
      return;
    }
    source.addEventListener('abort', () => controller.abort(source.reason), {
      once: true,
      signal: controller.signal
    });
  };
  for (const source of sources) forward(source);
  if (deadlineMs !== undefined) {
    const timer = setTimeout(() => controller.abort(new Error('调用超过时限。')), deadlineMs);
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }
  return controller.signal;
}

/**
 * Acquire (or reuse) a lease and seal the trusted invocation. The returned
 * release must run in a finally; release failures are recorded by the drain
 * controller without rewriting an already-settled business result (I-09, I-10).
 */
export async function bindTrustedInvocation(
  host: {
    acquire(request: {
      generationId?: string;
      publicationId: string;
      bindingId: string;
      kind: 'tool' | 'model' | 'agent' | 'background';
    }): Promise<ExecutionLease>;
  },
  generation: HarnessGeneration,
  input: BindInvocationInput
): Promise<TrustedInvocation> {
  const lease =
    input.lease ??
    (await host.acquire({
      ...(input.generationId !== undefined ? { generationId: input.generationId } : {}),
      publicationId: input.publicationId,
      bindingId: input.bindingId,
      kind: input.kind
    }));
  const signal = composeSignals(
    [lease.cancellation.signal, ...((input.extraSignals ?? []) as readonly AbortSignal[])],
    input.deadlineMs
  );
  return {
    invocation: input.invocation,
    attempt: { attemptId: input.attemptId, leaseGeneration: input.leaseGeneration },
    generation,
    lease,
    signal,
    release: () => lease.release()
  };
}
