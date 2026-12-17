import { utf8ByteLength } from '@keeco/contracts/utf8';
/**
 * Prompt/context/Skills contributions through the native SystemPrompt
 * registry.
 *
 * Every system section, dynamic context, and variable registers through the
 * generation's `ctx.systemPrompt` — one assembly entry, one source taxonomy.
 * Retrieved memory text and other reference material registers as CONTEXT
 * (a durable user-role snapshot), never as a system section: only explicit
 * trusted instruction sources may raise privilege.
 */

import type { Context } from '@keeco/cordis';
import type { AssembleContext, SystemPrompt } from '@keeco/harness/runtime/context';
import type { AgentContextContributor, AgentReferenceRequest } from '@keeco/agent-context';
import { requireDefaultAgentRuntimeDeepEqual } from '@keeco/agent-runtime/portable';
const isDeepStrictEqual = (left: unknown, right: unknown) =>
  requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(left, right);
import {
  projectReferenceAssembly,
  readReferenceProjection,
  validateReferenceAdoption,
  referenceRequestFacts,
  sessionHistoryProjection,
  renderHistoryTranscript,
  historyContentDigest,
  ReferenceMaterialChangedError,
  type AgentReferenceAssembly,
  type AgentHistoryComposer,
  type RunSessionContext,
  type ModelToolSpec,
  type RunStore,
  type AgentReferenceComposer,
  type RunRecord,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import type { ContextModelCapacity } from '@keeco/agent-protocol';
import { visibleProjectOperations } from './project-operations.js';

/**
 * Advisory capacity resolver for native history projections (four-module
 * separation D-1/C-1): given the run's sealed model identity, resolve
 * neutral window/output facts for the projection request. Resolution
 * failures omit the field — dispatch re-checks the budget authoritatively.
 * The optional `signal` propagates cancellation into cooperative resolvers;
 * the caller additionally races every resolution against a total deadline.
 */
export type NativeCapacityResolver = (input: {
  identifier: string;
  modelCatalogId: string | null;
  principal: { tenantId: string; userId: string } | null;
  signal?: AbortSignal;
}) => Promise<ContextModelCapacity | null>;

/** The one planning answer to "how much input fits": the model window after
 * the output reservation, capped by the transport's request ceiling. Pressure
 * estimates count four serialized bytes per token, so bytes convert at that rate.
 * Without a published window the request ceiling stands in for it; with neither,
 * a conservative 32K window is assumed and reported as not measured. */
export function contextInputCapacity(
  capacity: Pick<
    ContextModelCapacity,
    'contextWindowTokens' | 'maxOutputTokens' | 'maxRequestBytes'
  > | null
): { windowTokens: number; availableInputTokens: number; measured: boolean } {
  const ceiling = capacity?.maxRequestBytes ? Math.floor(capacity.maxRequestBytes / 4) : undefined;
  const published = capacity?.contextWindowTokens || undefined;
  if (!published && ceiling)
    return { windowTokens: ceiling, availableInputTokens: ceiling, measured: true };
  const windowTokens = published ?? 32_768;
  const afterOutput = windowTokens - (capacity?.maxOutputTokens ?? Math.floor(windowTokens * 0.2));
  return {
    windowTokens,
    availableInputTokens: ceiling ? Math.min(afterOutput, ceiling) : afterOutput,
    measured: published !== undefined
  };
}

/** Total budget for one native advisory capacity resolution (review
 * 2026-10-09 #4): optional facts may be omitted on timeout, but must never
 * block assembly or outlive cancellation. */
const NATIVE_CAPACITY_TIMEOUT_MS = 5_000;

/**
 * One bounded, cancellable advisory capacity resolution. Timeout, cancel
 * and resolver failure all return null — the projection assembles without
 * the optional facts and dispatch re-checks the budget authoritatively.
 */
export async function resolveNativeCapacity(
  capacityOf: NativeCapacityResolver,
  input: {
    identifier: string;
    modelCatalogId: string | null;
    principal: { tenantId: string; userId: string } | null;
  },
  signal: AbortSignal | undefined
): Promise<ContextModelCapacity | null> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('native_capacity_timed_out')),
    NATIVE_CAPACITY_TIMEOUT_MS
  );
  timer.unref?.();
  const bounded = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      capacityOf({ ...input, signal: bounded }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () =>
          reject(
            bounded.reason instanceof Error
              ? bounded.reason
              : new Error('native_capacity_resolution_aborted')
          );
        bounded.addEventListener('abort', onAbort, { once: true });
        if (bounded.aborted) onAbort();
      })
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (onAbort) bounded.removeEventListener('abort', onAbort);
  }
}

const previousReferenceValidators = new WeakMap<
  object,
  (previous: AgentReferenceAssembly, signal?: AbortSignal) => Promise<void>
>();

interface ReferenceInstructions {
  readonly name: string;
  readonly source: { id: string; version: string };
  readonly choices: Readonly<Record<string, string>>;
  select(content: string): string | undefined;
}

// Only host-registered text may be promoted. Never interpolate retrieved strings or replay a choice from a receipt.
const selectedInstructions = new WeakMap<AgentReferenceAssembly, { name: string; text: string }>();

export function nativeReferenceAssembly(
  contexts: readonly import('@keeco/harness/runtime/context').AssembledContext[],
  runId: string
) {
  const source = contexts.find((entry) => entry.name === 'keeco-context:references');
  if (!source?.validate || source.evidence?.kind !== 'keeco.references') return;
  const assembly = source.evidence.value as AgentReferenceAssembly;
  if (
    !previousReferenceValidators.has(assembly) ||
    assembly.request.runId !== runId ||
    !assembly.request.sessionId ||
    assembly.request.principal?.delegatedBy
  )
    return;
  return { assembly, validate: source.validate };
}

export function nativeReferenceInstructions(
  contexts: readonly import('@keeco/harness/runtime/context').AssembledContext[],
  runId: string
) {
  const source = nativeReferenceAssembly(contexts, runId);
  if (source) return selectedInstructions.get(source.assembly);
}

/** Only a live registered Composer may attest that an old source changed while
 * still authorized. Persisted receipts or caller-added properties grant nothing. */
export async function nativeReferenceRevisionSource(
  current: readonly { kind: string; value: unknown }[] | undefined,
  previous: unknown,
  signal?: AbortSignal
): Promise<string | null> {
  if (!current || !Array.isArray(previous)) return null;
  const selected = current.filter((entry) => entry.kind === 'keeco.references');
  const prior = previous.filter((entry) => entry?.kind === 'keeco.references');
  if (
    selected.length !== 1 ||
    prior.length !== 1 ||
    !selected[0]!.value ||
    typeof selected[0]!.value !== 'object'
  )
    return null;
  const validate = previousReferenceValidators.get(selected[0]!.value);
  if (!validate) return null;
  try {
    await validate(prior[0].value as AgentReferenceAssembly, signal);
  } catch (error) {
    if (error instanceof ReferenceMaterialChangedError) return error.sourceId;
    throw error;
  }
  return null;
}

export const SESSION_TRANSCRIPT_SECTION_PREFIX = 'keeco-session:transcript:';

export interface NativeSessionHistoryContext {
  readonly format?: 'transcript';
  compact?: import('./run-compaction.js').NativeRunCompaction;
  assemble(input: {
    runId: string;
    snapshot: RunSessionContext;
    tools: readonly ModelToolSpec[];
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    evidence?: { kind: string; value: unknown };
    validate(signal?: AbortSignal): Promise<void>;
  }>;
}

/** Host-owned bridge: one shared history policy, with native data-section encoding only. */
export function nativeSessionHistoryContext(
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  composer: AgentHistoryComposer,
  timeoutMs = 10_000,
  capacityOf?: NativeCapacityResolver,
  compact?: import('./run-compaction.js').NativeRunCompaction
): NativeSessionHistoryContext {
  async function bounded<T>(
    upstream: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ...(upstream ? [upstream] : [])]);
    signal.throwIfAborted();
    const timer = setTimeout(
      () => controller.abort(new Error('native_history_context_timed_out')),
      timeoutMs
    );
    timer.unref?.();
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        operation(signal),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        })
      ]);
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  return {
    format: 'transcript',
    ...(compact ? { compact } : {}),
    assemble: async (input) => {
      const assembly = await bounded(input.signal, async (signal) => {
        const snapshot = structuredClone(input.snapshot);
        // The sealed identity rides the return value instead of closure
        // assignment — control-flow analysis cannot narrow closure-written
        // locals at the use site (review 2026-10-09 #1).
        const current = async (active: AbortSignal) => {
          active.throwIfAborted();
          const run = await runs.getRun(input.runId);
          if (
            !run ||
            run.id !== input.runId ||
            run.status !== 'running' ||
            !run.input.principal ||
            !run.binding ||
            !isDeepStrictEqual(run.input.principal, run.binding.principal) ||
            run.input.principal.tenantId !== run.tenantId ||
            run.input.principal.workspaceId !== run.workspaceId ||
            !isDeepStrictEqual(run.input.sessionContext, snapshot) ||
            !(await runs.revalidateSessionRun?.(run.id))?.ok
          )
            throw new Error('native_history_context_unauthorized');
          active.throwIfAborted();
          return {
            facts: referenceRequestFacts({
              runId: run.id,
              principal: run.input.principal,
              scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
              sessionId: snapshot.sessionId,
              ...(run.input.context ? { reference: run.input.context } : {})
            }),
            model: run.binding.model ?? null,
            principal: run.input.principal as ExecutionPrincipal
          };
        };
        const sealed = await current(signal);
        const facts = sealed.facts;
        // D-1/C-1: advisory capacity facts from the sealed model identity,
        // bounded and cancellable (review 2026-10-09 #4) — an optional fact
        // never blocks the projection. Failure omits the field; dispatch
        // re-checks the budget itself.
        const capacity =
          capacityOf && sealed.model
            ? await resolveNativeCapacity(
                capacityOf,
                {
                  identifier: sealed.model.identifier,
                  modelCatalogId: sealed.model.modelCatalogId ?? null,
                  principal: sealed.principal
                    ? { tenantId: sealed.principal.tenantId, userId: sealed.principal.subject.id }
                    : null
                },
                signal
              )
            : null;
        const projected = await composer.projectHistory({
          ...facts,
          signal,
          iteration: 0,
          ...sessionHistoryProjection(snapshot.sections),
          tools: input.tools,
          ...(capacity ? { capacity } : {})
        });
        if (projected.compactedEntryCount && !projected.historyAdoption)
          throw new Error('native_history_adoption_unavailable');
        const text = renderHistoryTranscript(projected.transcript);
        const adoption = projected.historyAdoption
          ? { ...projected.historyAdoption, containerDigest: historyContentDigest(text) }
          : undefined;
        const inputValidators = await composer.validateInput?.({
          ...facts,
          transcript: projected.transcript,
          signal
        });
        const validate = (dispatchSignal?: AbortSignal) =>
          bounded(dispatchSignal, async (active) => {
            if (!isDeepStrictEqual((await current(active)).facts, facts))
              throw new Error('native_history_context_changed');
            if (adoption)
              await composer.validateHistory(
                { ...facts, signal: active },
                structuredClone(adoption)
              );
            await composer.validateInput?.(
              { ...facts, transcript: projected.transcript, signal: active },
              inputValidators
            );
            active.throwIfAborted();
          });
        return {
          text,
          validate,
          ...(adoption
            ? {
                evidence: {
                  kind: 'keeco.history',
                  value: {
                    strategyVersion: projected.strategyVersion,
                    adoption
                  }
                }
              }
            : {})
        };
      });
      // Projection and the final re-read each have a bounded, cancellable window.
      // A slow projection must not consume the deadline for rechecking live authority.
      await assembly.validate(input.signal);
      return assembly;
    }
  };
}

/** Trust classification every contribution must declare. */
export type PromptSourceTrust =
  'platform-trusted' | 'plugin-instruction' | 'sealed-skill' | 'authorized-reference';

export interface TrustedSectionInput {
  readonly name: string;
  readonly order: number;
  readonly trust: PromptSourceTrust;
  readonly text: string | ((context: { readonly signal?: AbortSignal }) => string);
}

/**
 * Register a system section. Only `platform-trusted`, `plugin-instruction`
 * and `sealed-skill` sources may enter; `authorized-reference` is refused —
 * reference material belongs in contexts via
 * {@link registerReferenceContributor}.
 */
export function registerTrustedSection(ctx: Context, input: TrustedSectionInput): () => void {
  if (input.trust === 'authorized-reference')
    throw new Error(
      `section ${input.name}: authorized reference material must register as context, not a system section`
    );
  return systemPrompt(ctx).section({
    name: input.name,
    order: input.order,
    text: (assembly) =>
      typeof input.text === 'string'
        ? input.text
        : input.text(assembly.signal === undefined ? {} : { signal: assembly.signal })
  });
}

/** Trusted host adapter; no identity is read from prompt text or model arguments. */
export type ReferenceRequestResolver = (
  context: AssembleContext,
  signal: AbortSignal
) => Promise<AgentReferenceRequest | null>;

export function nativeReferenceRequest(
  runFor: (input: { runtimeSessionId: string | null; signal: AbortSignal }) => Promise<RunRecord>
): ReferenceRequestResolver {
  return async (context, signal) => {
    signal.throwIfAborted();
    if (!context.agent || context.scope !== context.agent)
      throw new Error('native_context_agent_required');
    const run = await runFor({ runtimeSessionId: String(context.agent.id), signal });
    signal.throwIfAborted();
    if (
      !run.binding ||
      run.status !== 'running' ||
      !run.input.principal ||
      !isDeepStrictEqual(run.input.principal, run.binding.principal) ||
      run.input.principal.tenantId !== run.tenantId ||
      run.input.principal.workspaceId !== run.workspaceId
    )
      throw new Error('native_context_principal_required');
    if (run.binding.catalogConsultation) return null;
    const visible =
      run.binding.sessionContinuityVersion === 1 && run.input.sessionContext
        ? visibleProjectOperations(run.id, context.agent.session.deriveMessages())
        : undefined;
    return {
      runId: run.id,
      ...(visible ? { visibleProjectOperations: visible } : {}),
      principal: structuredClone(run.input.principal),
      scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
      ...(run.input.sessionContext ? { sessionId: run.input.sessionContext.sessionId } : {}),
      ...(run.input.context ? { reference: structuredClone(run.input.context) } : {}),
      signal
    };
  };
}

export interface ContributorOptions {
  readonly evidenceFor?: (
    request: AgentReferenceRequest,
    text: string
  ) => { kind: string; value: unknown };
  /** Required for retrieval; diagnostics without a Run never recall personal data. */
  readonly requestFor?: ReferenceRequestResolver;
  /** Cancellation and timeout for the retrieval. */
  readonly timeoutMs?: number;
  /** Whether assembly fails when this required contributor fails. */
  readonly required?: boolean;
}

/**
 * Adapt one AgentContextContributor to a native prompt context with a
 * deadline: a required contributor's failure fails the assembly; an optional
 * one contributes nothing and the failure is visible in diagnostics — never a
 * silent drop that pretends the contribution was empty.
 */
export function registerReferenceContributor(
  ctx: Context,
  contributor: AgentContextContributor,
  options: ContributorOptions = {}
): () => void {
  const lifetime = new AbortController();
  const dispose = systemPrompt(ctx).context({
    name: `keeco-context:${contributor.id}`,
    order: contributor.order ?? 5000,
    interpolate: false,
    text: async (assembly) => {
      const deadline = new AbortController();
      const signal = AbortSignal.any([
        lifetime.signal,
        deadline.signal,
        ...(assembly.signal ? [assembly.signal] : [])
      ]);
      const timer = setTimeout(
        () => deadline.abort(new Error('Context retrieval timed out')),
        options.timeoutMs ?? 10_000
      );
      let onAbort: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        const cancelled = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return await Promise.race([
          cancelled,
          (async () => {
            if (!options.requestFor) throw new Error('native_context_request_resolver_required');
            const request = await options.requestFor(assembly, signal);
            signal.throwIfAborted();
            if (!request) return { text: '' };
            const activeRequest = { ...request, signal };
            const text = await contributor.contribute(activeRequest);
            signal.throwIfAborted();
            const content = text ?? '';
            return {
              text: content,
              ...(options.evidenceFor
                ? { evidence: options.evidenceFor(activeRequest, content) }
                : {}),
              validate: async (dispatchSignal?: AbortSignal) => {
                lifetime.signal.throwIfAborted();
                const active = AbortSignal.any([
                  lifetime.signal,
                  ...(dispatchSignal ? [dispatchSignal] : [])
                ]);
                await contributor.validate?.({ ...request, signal: active }, content);
                active.throwIfAborted();
              }
            };
          })()
        ]);
      } catch (error) {
        // Cancellation/disposal ends this assembly even for optional sources.
        assembly.signal?.throwIfAborted();
        lifetime.signal.throwIfAborted();
        const reason =
          error instanceof Error && error.message
            ? error.message.slice(0, 200)
            : 'context contributor failed';
        ctx.logger.warn(
          `context contributor ${contributor.id} (v${contributor.version}) failed; ${options.required ? 'required assembly refused' : 'reference skipped'}`
        );
        if (options.required)
          throw new Error(`required context contributor ${contributor.id} failed`, {
            cause: error
          });
        // C-2: an optional skip is never a silent empty contribution — the
        // exclusion rides the assembly evidence alongside the diagnostics.
        return {
          text: '',
          evidence: {
            kind: 'keeco.context-exclusions',
            value: { source: contributor.id, reason }
          }
        };
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    }
  });
  return ctx.effect(
    () => () => {
      lifetime.abort(new Error('Context contributor released'));
      dispose();
    },
    `context-retrieval:${contributor.id}`
  );
}

/** One native registration consumes the same retrieval port as ordinary execution. */
export function registerReferenceComposer(
  ctx: Context,
  composer: AgentReferenceComposer,
  options: ContributorOptions & { instructions?: ReferenceInstructions } = {}
): () => void {
  // Each assembly has its own signal. Keep diagnostics on its evidence, outside model text.
  const skipped = new WeakMap<AbortSignal, NonNullable<AgentReferenceAssembly['exclusions']>>();
  const instructions = options.instructions;
  const choices = new Map(Object.entries(instructions?.choices ?? {}));
  return registerReferenceContributor(
    ctx,
    {
      id: 'references',
      version: 'agent-references-v1',
      order: -100,
      contribute: async (request) => {
        const facts = referenceRequestFacts(request);
        const assembled = await composer.assembleReferences({
          ...referenceRequestFacts(facts),
          ...(request.signal ? { signal: request.signal } : {})
        });
        if (request.signal && assembled.exclusions?.length)
          skipped.set(request.signal, assembled.exclusions);
        return projectReferenceAssembly(facts, assembled)
          .transcript.map((entry) => entry.content)
          .join('\n\n');
      },
      validate: async (request, content) => {
        await validateReferenceAdoption(
          composer,
          request,
          readReferenceProjection(request, content)
        );
      }
    },
    {
      ...options,
      evidenceFor: (request, content) => {
        const projected = readReferenceProjection(request, content);
        const exclusions = request.signal && skipped.get(request.signal);
        const value = exclusions ? { ...projected, exclusions } : projected;
        if (instructions && request.sessionId && !request.principal?.delegatedBy) {
          const source = value.references.find(
            (entry) =>
              entry.id === instructions.source.id && entry.version === instructions.source.version
          );
          const key = source?.content && instructions.select(source.content);
          const text = key && choices.get(key);
          if (text) selectedInstructions.set(value, { name: instructions.name, text });
        }
        previousReferenceValidators.set(value, async (previous, signal) => {
          const active = AbortSignal.any([
            AbortSignal.timeout(options.timeoutMs ?? 10_000),
            ...(request.signal ? [request.signal] : []),
            ...(signal ? [signal] : [])
          ]);
          active.throwIfAborted();
          let abort: (() => void) | undefined;
          try {
            await Promise.race([
              validateReferenceAdoption(
                composer,
                { ...referenceRequestFacts(request), signal: active },
                previous
              ),
              new Promise<never>((_resolve, reject) => {
                abort = () => reject(active.reason);
                active.addEventListener('abort', abort, { once: true });
                if (active.aborted) abort();
              })
            ]);
            active.throwIfAborted();
          } finally {
            if (abort) active.removeEventListener('abort', abort);
          }
        });
        return { kind: 'keeco.references', value };
      }
    }
  );
}

/** Register a native variable projection (e.g. run identity fields). */
export function registerVariable(
  ctx: Context,
  name: string,
  provider: (context: { readonly signal?: AbortSignal }) => string | undefined
): () => void {
  return systemPrompt(ctx).variable(name, (assembly) =>
    provider(assembly.signal === undefined ? {} : { signal: assembly.signal })
  );
}

/**
 * Budget facts for one assembly: every consumer of an assembly
 * records selected text/schema UTF-8 bytes. Excludes framing, tool names and
 * provider encoding; not actual token usage.
 */
export interface AssemblyBudgetFacts {
  readonly sectionsBytes: number;
  readonly contextsBytes: number;
  readonly toolsBytes: number;
  readonly totalBytes: number;
}

export function measureAssembly(assembly: {
  readonly sections: readonly { readonly text: string }[];
  readonly contexts: readonly { readonly text: string }[];
  readonly tools: readonly {
    readonly parameters: Record<string, unknown>;
    readonly description: string;
  }[];
}): AssemblyBudgetFacts {
  const sectionsBytes = assembly.sections.reduce(
    (sum, section) => sum + utf8ByteLength(section.text),
    0
  );
  const contextsBytes = assembly.contexts.reduce(
    (sum, context) => sum + utf8ByteLength(context.text),
    0
  );
  const toolsBytes = assembly.tools.reduce(
    (sum, tool) =>
      sum +
      utf8ByteLength(tool.description) +
      utf8ByteLength(JSON.stringify(tool.parameters ?? {})),
    0
  );
  return {
    sectionsBytes,
    contextsBytes,
    toolsBytes,
    totalBytes: sectionsBytes + contextsBytes + toolsBytes
  };
}

function systemPrompt(ctx: Context): SystemPrompt {
  const systemPrompt = ctx.get('systemPrompt') as SystemPrompt | undefined;
  if (!systemPrompt) throw new Error('generation has no live system prompt registry');
  return systemPrompt;
}

/** One process-level context contribution registered onto a generation. */
export type GenerationContextEntry =
  | {
      readonly kind: 'references';
      readonly composer: AgentReferenceComposer;
      readonly instructions?: ReferenceInstructions;
      readonly requestFor: ReferenceRequestResolver;
      readonly timeoutMs?: number;
      readonly required?: boolean;
    }
  | {
      readonly kind: 'trusted-section';
      readonly name: string;
      readonly order: number;
      readonly trust: 'platform-trusted' | 'plugin-instruction' | 'sealed-skill';
      readonly text: string | ((context: { readonly signal?: AbortSignal }) => string);
    }
  | {
      readonly kind: 'reference';
      readonly contributor: AgentContextContributor;
      readonly requestFor?: ReferenceRequestResolver;
      readonly timeoutMs?: number;
      readonly required?: boolean;
    };

/**
 * B07: apply process-level context entries onto a mounted generation's
 * SystemPrompt — trusted sections through {@link registerTrustedSection},
 * reference material (memory, retrieval output) through
 * {@link registerReferenceContributor} with timeout and required policies.
 * Registration ownership follows the generation's owner fiber: generation
 * disposal withdraws every entry (scope retraction, C09.9). Run-scoped
 * facts — sealed skill pins above all — stay with the run assembly, never
 * this process-level surface.
 */
export function registerGenerationContextEntries(
  ctx: Context,
  entries: readonly GenerationContextEntry[]
): () => void {
  return ctx.effect(function* () {
    for (const entry of entries) {
      if (entry.kind === 'trusted-section') {
        yield registerTrustedSection(ctx, {
          name: entry.name,
          order: entry.order,
          trust: entry.trust,
          text: entry.text
        });
      } else if (entry.kind === 'references') {
        yield registerReferenceComposer(ctx, entry.composer, {
          ...(entry.instructions && { instructions: entry.instructions }),
          requestFor: entry.requestFor,
          ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
          ...(entry.required !== undefined ? { required: entry.required } : {})
        });
      } else {
        yield registerReferenceContributor(ctx, entry.contributor, {
          ...(entry.requestFor ? { requestFor: entry.requestFor } : {}),
          ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
          ...(entry.required !== undefined ? { required: entry.required } : {})
        });
      }
    }
  }, 'generation context entries');
}
