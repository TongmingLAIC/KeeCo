import { utf8ByteLength } from '@keeco/contracts/utf8';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import { z } from 'zod';
import {
  DEFAULT_INLINE_RESULT_BYTES,
  exchangeFactPatch,
  originalFirstStrategy,
  type ToolResultBudget
} from './working-set.js';
export {
  workingSetStrategy,
  originalFirstStrategy,
  eligibleWorkingSetResults
} from './working-set.js';
import { agentContextSettingsSchema } from '@keeco/config/context-schema';
import {
  estimateSerializedTextTokens,
  assertHistoryAdoption,
  historyEvidenceDigest,
  historyContentDigest,
  historyToolSchemaDigest,
  renderHistoricalToolFact,
  isolatedHistoricalPairIndex,
  createReferenceAssembly,
  projectReferenceAssembly,
  validateReferenceAdoption,
  ReferenceMaterialChangedError,
  referenceRequestFacts
} from '@keeco/agent-protocol';
import {
  type AgentInputRequest,
  type AgentInputValidatorIdentity,
  type AgentHistoryAdoption,
  type AgentReferenceRequest,
  type AgentReferenceAssembly,
  type AgentReferenceComposer,
  type AgentContextAssembly,
  type AgentContextAssemblyRequest,
  type AgentContextComposer,
  type SessionToolEvidence,
  type DriverTranscriptEntry
} from '@keeco/agent-protocol';

declare module '@keeco/cordis' {
  interface Context {
    agentContext: AgentContextService;
  }
}

export const AGENT_CONTEXT_STRATEGY_VERSION = 'complete-transcript-v2';

export const agentContextConfigSchema = agentContextSettingsSchema;

export type AgentContextConfig = z.infer<typeof agentContextConfigSchema>;

export type { AgentReferenceRequest } from '@keeco/agent-protocol';

export interface AgentContextContributor {
  readonly id: string;
  readonly version: string;
  readonly order?: number;
  /** A stalled initial read may omit this source before any of its data is adopted. */
  readonly omitOnRetrievalTimeout?: boolean;
  /** Returns authorized reference material, never permissions or executable instructions. */
  contribute(request: AgentReferenceRequest): Promise<string | null>;
  /** Recheck mutable sources at adoption, after every contributor has finished. */
  validate?(request: AgentReferenceRequest, content: string): Promise<void>;
}

/** Optional timeouts may drop data only while assembling a new draft. */
type ReadDraftSource = <T>(
  source: AgentContextContributor,
  operation: (signal: AbortSignal) => Promise<T>
) => Promise<T | undefined>;

class InputCheckTimeout extends Error {}

export interface AgentInputGuard extends AgentInputValidatorIdentity {
  validate(request: AgentInputRequest): Promise<void>;
}

/** Domain adapters replace exact transcript entries bound to server-owned source evidence. */
export interface AgentContextStrategy {
  readonly requiredTools?: readonly string[];
  readonly id: string;
  readonly version: string;
  /** Required when a projection is adopted; re-read current authority and exact sources. */
  validate?(request: AgentReferenceRequest, adoption: AgentHistoryAdoption): Promise<void>;
  project(request: AgentContextAssemblyRequest & { toolResultBudget?: ToolResultBudget }): Promise<
    readonly {
      toolCallId: string;
      expectedContent: string;
      content: string;
      projection?: 'historical-fact';
      preserveExchange?: true;
      sourcePolicy?: { readonly id: string; readonly version: string };
      /** Trusted strategy-owned ledger read, independently revalidated at dispatch. */
      source?: { evidence: SessionToolEvidence; digest: string };
      /** Dependencies of this selected view, used by composed policies. */
      requiredTools?: readonly string[];
    }[]
  >;
}

/** Advisory density estimate with framing; never a provider token bound. */
export function estimateContextTokens(request: {
  transcript: readonly DriverTranscriptEntry[];
  instructions?: readonly string[];
  tools?: AgentContextAssemblyRequest['tools'];
}): number {
  return estimateSerializedTextTokens(request) + request.transcript.length * 8 + 32;
}

/** Advisory pressure trigger, not a provider tokenizer or a dispatch admission decision. */
export function automaticContextPressure(
  request: AgentContextAssemblyRequest,
  config: AgentContextConfig
): boolean {
  const window = request.capacity?.contextWindowTokens;
  const reserve = Math.max(config.reservedOutputTokens, request.capacity?.maxOutputTokens ?? 0);
  const input = {
    transcript: request.transcript,
    ...(request.instructions ? { instructions: request.instructions } : {}),
    tools: request.tools
  };
  // Transport/context size and model token capacity are independent pressure
  // signals. A large model window must not disable the configured character
  // budget and let replayed Office receipts exhaust the connected envelope.
  // This only selects reversible projections; it never truncates messages.
  if (JSON.stringify(input).length >= Math.floor(config.maxCharacters * 0.65)) return true;
  // Output tokens cannot be subtracted from a character budget.
  if ((window === null || window === undefined) && config.maxInputTokens === undefined)
    return false;
  const ceiling =
    window === null || window === undefined
      ? config.maxInputTokens!
      : Math.min(window, config.maxInputTokens ?? window);
  const budget = Math.max(1, Math.floor((ceiling - reserve) * 0.65));
  return estimateContextTokens(input) >= budget;
}

function cloneEntry(entry: DriverTranscriptEntry): DriverTranscriptEntry {
  return {
    ...entry,
    ...(entry.toolCalls ? { toolCalls: entry.toolCalls.map((call) => ({ ...call })) } : {})
  };
}

function transcriptCharacters(entries: readonly DriverTranscriptEntry[]): number {
  return JSON.stringify(entries).length;
}

/** Preserve every authorized entry; this compatibility export no longer compacts. */
export function compactAgentContext(
  request: AgentContextAssemblyRequest,
  _config: AgentContextConfig
): AgentContextAssembly {
  const transcript = request.transcript.map(cloneEntry);
  const characters = transcriptCharacters(transcript);
  return {
    transcript,
    instructions: (request.skills ?? []).map((skill) => skill.text),
    sourceEntryCount: transcript.length,
    compactedEntryCount: 0,
    sourceCharacterCount: characters,
    assembledCharacterCount: characters,
    strategyVersion: AGENT_CONTEXT_STRATEGY_VERSION
  };
}

export class AgentContextService
  extends Service
  implements AgentContextComposer, AgentReferenceComposer
{
  private active = true;
  private readonly contributors = new Map<
    string,
    { contributor: AgentContextContributor; lifetime: AbortController }
  >();
  private readonly strategies = new Map<string, AgentContextStrategy>();
  private readonly inputGuards = new Map<
    string,
    { guard: AgentInputGuard; lifetime: AbortController }
  >();
  private readonly assemblies = new Set<AbortController>();

  constructor(
    ctx: Context,
    private readonly config: AgentContextConfig,
    private readonly referenceComposer: AgentReferenceComposer | undefined = undefined
  ) {
    super(ctx, 'agentContext');
    this.strategies.set(originalFirstStrategy.id, originalFirstStrategy);
  }

  async assemble(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly> {
    if (!this.active) throw new Error('Agent context service has been released');
    request.signal?.throwIfAborted();
    const controller = new AbortController();
    this.assemblies.add(controller);
    const sourceRegistrations = new Map(this.contributors);
    const upstream = AbortSignal.any([
      ...[...sourceRegistrations.values()].map((entry) => entry.lifetime.signal),
      ...(request.signal ? [request.signal] : [])
    ]);
    const abort = () => controller.abort(upstream.reason);
    upstream.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error('Context assembly timed out')),
      this.config.contributorTimeoutMs
    );
    timer.unref();
    try {
      const facts = referenceRequestFacts(request);
      const references = await this.withAbort(controller.signal, () =>
        this.assembleReferences({ ...referenceRequestFacts(facts), signal: controller.signal })
      );
      const { transcript: entries, contributions } = projectReferenceAssembly(facts, references);
      controller.signal.throwIfAborted();
      const extended = { ...request, transcript: [...entries, ...request.transcript] };
      // Registered sources (or a replacement's explicit validator) have just
      // been validated by assembleReferences. Full only copies synchronously,
      // introducing no new I/O boundary requiring a second source read.
      // Replacements without a validator still need the readback comparison;
      // extensible history policies may yield and also require revalidation.
      // Model dispatch independently validates the persisted adoption.
      const full = this.config.strategy === 'full';
      const result = full
        ? compactAgentContext(extended, this.config)
        : await this.projectHistory({ ...extended, signal: controller.signal });
      controller.signal.throwIfAborted();
      if (
        !this.referenceComposer &&
        references.references.some(
          ({ id }) => this.contributors.get(id) !== sourceRegistrations.get(id)
        )
      )
        throw new Error('Context reference registrations changed during assembly');
      const count = () =>
        estimateContextTokens({
          transcript: result.transcript,
          instructions: result.instructions,
          tools: request.tools ?? []
        });
      if (!full || (this.referenceComposer && !this.referenceComposer.validateReferences))
        await this.withAbort(controller.signal, () =>
          this.validateReferences({ ...facts, signal: controller.signal }, references)
        );
      if (result.historyAdoption)
        await this.validateHistory({ ...facts, signal: controller.signal }, result.historyAdoption);
      controller.signal.throwIfAborted();
      const inputValidators = await this.validateInput({
        ...facts,
        ...(request.sessionContinuityVersion === 1 ? { sessionContinuityVersion: 1 } : {}),
        transcript: result.transcript,
        signal: controller.signal
      });
      return {
        ...result,
        inputValidators,
        references,
        ...(references.exclusions?.length
          ? { exclusions: [...(result.exclusions ?? []), ...references.exclusions] }
          : {}),
        contributions,
        estimatedInputTokens: count()
      };
    } finally {
      clearTimeout(timer);
      upstream.removeEventListener('abort', abort);
      this.assemblies.delete(controller);
    }
  }

  async assembleReferences(request: AgentReferenceRequest): Promise<AgentReferenceAssembly> {
    if (!this.active) throw new Error('Agent context service has been released');
    request.signal?.throwIfAborted();
    const facts = referenceRequestFacts(request);
    const controller = new AbortController();
    this.assemblies.add(controller);
    const selected = [...this.contributors.values()].sort(
      (a, b) =>
        (a.contributor.order ?? 0) - (b.contributor.order ?? 0) ||
        a.contributor.id.localeCompare(b.contributor.id)
    );
    // Any withdrawal invalidates this assembly, including a source that finished earlier.
    const signal = AbortSignal.any([
      controller.signal,
      ...selected.map((entry) => entry.lifetime.signal),
      ...(request.signal ? [request.signal] : [])
    ]);
    const timer = setTimeout(
      () => controller.abort(new Error('Context assembly timed out')),
      this.config.contributorTimeoutMs
    );
    timer.unref();
    try {
      const rejected = new Set<string>();
      // Leave time to validate the remaining sources inside the original assembly deadline.
      const readDeadline = selected.some((entry) => entry.contributor.omitOnRetrievalTimeout)
        ? AbortSignal.timeout(Math.floor(this.config.contributorTimeoutMs / 2))
        : undefined;
      const optionalSignal = readDeadline ? AbortSignal.any([signal, readDeadline]) : signal;
      const excluded = new Set<string>();
      const readDraft: ReadDraftSource = async (source, operation) => {
        signal.throwIfAborted();
        if (excluded.has(source.id)) return;
        const active = source.omitOnRetrievalTimeout ? optionalSignal : signal;
        try {
          const result = await this.withAbort(active, () => operation(active));
          active.throwIfAborted();
          return result;
        } catch (error) {
          signal.throwIfAborted();
          if (
            !source.omitOnRetrievalTimeout ||
            !readDeadline?.aborted ||
            error !== readDeadline.reason
          )
            throw error;
          excluded.add(source.id);
          this.ctx.logger.warn(`Omitted context source ${source.id} after its retrieval deadline`);
        }
      };
      while (true) {
        signal.throwIfAborted();
        let assembled: AgentReferenceAssembly;
        if (this.referenceComposer) {
          assembled = structuredClone(
            await this.withAbort(signal, () =>
              this.referenceComposer!.assembleReferences({
                ...referenceRequestFacts(facts),
                signal
              })
            )
          );
          projectReferenceAssembly(facts, assembled);
        } else {
          const materials = await Promise.all(
            selected.map(({ contributor }) =>
              readDraft(contributor, async (active) => {
                const content = await contributor.contribute({
                  ...referenceRequestFacts(facts),
                  signal: active
                });
                if (content !== null && typeof content !== 'string')
                  throw new Error('reference_contributor_content_invalid');
                return { id: contributor.id, version: contributor.version, content: content ?? '' };
              })
            )
          );
          assembled = createReferenceAssembly(
            facts,
            materials.filter((m) => m !== undefined)
          );
        }
        signal.throwIfAborted();
        // Only final validation of a complete draft may request a new read.
        // Retrieval failures, input guards, adoption checks and provider requests
        // are outside this recovery boundary.
        try {
          if (this.referenceComposer) {
            await this.withAbort(
              signal,
              () =>
                this.referenceComposer!.validateReferences?.(
                  { ...referenceRequestFacts(facts), signal },
                  structuredClone(assembled)
                ) ?? Promise.resolve()
            );
          } else {
            await this.withAbort(signal, () =>
              this.checkReferences({ ...facts, signal }, assembled, readDraft)
            );
          }
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ReferenceMaterialChangedError)) throw error;
          const changed = assembled.references.find((entry) => entry.id === error.sourceId);
          if (!changed) throw new Error('context_reference_reassembly_invalid', { cause: error });
          const signature = historyContentDigest(
            JSON.stringify([changed.id, changed.version, changed.digest])
          );
          if (rejected.has(signature))
            throw new Error('context_reference_reassembly_stalled', { cause: error });
          rejected.add(signature);
          this.ctx.logger.info(
            'Context reference draft changed before adoption; retrieving a fresh authorized draft'
          );
          // Share the original deadline; yield so even continuously changing
          // synchronous sources cannot starve cancellation or timeout delivery.
          await new Promise<void>((resolve) => setImmediate(resolve));
          continue;
        }
        signal.throwIfAborted();
        return createReferenceAssembly(
          facts,
          assembled.references.filter((ref) => !excluded.has(ref.id)),
          excluded.size
            ? selected
                .filter(({ contributor }) => excluded.has(contributor.id))
                .map(({ contributor }) => ({ source: contributor.id, reason: 'retrieval-timeout' }))
            : assembled.exclusions
        );
      }
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      clearTimeout(timer);
      this.assemblies.delete(controller);
    }
  }

  async validateReferences(
    request: AgentReferenceRequest,
    assembly: AgentReferenceAssembly
  ): Promise<void> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(this.config.contributorTimeoutMs),
      ...(request.signal ? [request.signal] : [])
    ]);
    await this.withAbort(signal, () => this.checkReferences({ ...request, signal }, assembly));
  }

  private async checkReferences(
    request: AgentReferenceRequest,
    assembly: AgentReferenceAssembly,
    readDraft?: ReadDraftSource
  ): Promise<void> {
    if (!this.active) throw new Error('Context composer released');
    projectReferenceAssembly(request, assembly);
    if (this.referenceComposer) {
      await validateReferenceAdoption(this.referenceComposer, request, assembly);
      if (!this.active) throw new Error('Context composer released');
      return;
    }
    const selected = assembly.references.map((reference) => this.contributors.get(reference.id));
    const validations = await Promise.allSettled(
      assembly.references.map(async (reference) => {
        const source = this.contributors.get(reference.id);
        if (!source || source.contributor.version !== reference.version)
          throw new Error('Context reference registrations changed during assembly');
        try {
          const validate = async (signal?: AbortSignal) =>
            source.contributor.validate?.(
              { ...referenceRequestFacts(request), ...(signal ? { signal } : {}) },
              reference.content
            );
          if (readDraft) await readDraft(source.contributor, validate);
          else await validate(request.signal);
        } catch (error) {
          if (error instanceof ReferenceMaterialChangedError && error.sourceId !== reference.id)
            throw new Error('context_reference_reassembly_invalid', { cause: error });
          throw error;
        }
      })
    );
    if (!this.active) throw new Error('Context composer released');
    if (
      assembly.references.some(
        (reference, index) => this.contributors.get(reference.id) !== selected[index]
      )
    )
      throw new Error('Context reference registrations changed during assembly');
    request.signal?.throwIfAborted();
    const failures = validations.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : []
    );
    // A concurrent revocation outranks a refreshable revision change.
    const terminal = failures.findIndex(
      (error) => !(error instanceof ReferenceMaterialChangedError)
    );
    if (failures.length) throw failures[terminal < 0 ? 0 : terminal];
  }

  /** Shared policy projection; reference retrieval remains a separate port. */
  async projectHistory(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly> {
    if (!this.active) throw new Error('Context composer released');
    request.signal?.throwIfAborted();
    const controller = new AbortController();
    this.assemblies.add(controller);
    const upstream = request.signal;
    const abort = () => controller.abort(upstream?.reason);
    upstream?.throwIfAborted();
    upstream?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error('Context history projection timed out')),
      this.config.contributorTimeoutMs
    );
    timer.unref();
    try {
      const result = compactAgentContext(request, this.config);
      const budget: ToolResultBudget | undefined =
        request.sessionContinuityVersion !== 1 &&
        this.config.strategy === 'auto' &&
        this.strategies.has('automatic-history-v1')
          ? {
              maxInlineBytes: this.config.maxInlineToolResultBytes ?? DEFAULT_INLINE_RESULT_BYTES,
              clearOlderResults: automaticContextPressure(request, this.config)
            }
          : undefined;
      const selectedStrategy =
        this.config.strategy !== 'auto'
          ? this.config.strategy
          : budget &&
              (budget.clearOlderResults ||
                request.transcript.some(
                  (entry) =>
                    entry.role === 'tool' && utf8ByteLength(entry.content) > budget.maxInlineBytes
                ))
            ? 'automatic-history-v1'
            : 'full';
      if (selectedStrategy !== 'full') {
        const strategy = this.strategies.get(selectedStrategy);
        if (!strategy) throw new Error(`Context strategy unavailable: ${selectedStrategy}`);
        const facts = { ...request };
        delete facts.signal;
        const replacements = await this.withAbort(controller.signal, () =>
          strategy.project({
            ...structuredClone(facts),
            ...(budget ? { toolResultBudget: budget } : {}),
            signal: controller.signal
          })
        );
        controller.signal.throwIfAborted();
        const replaced = new Set<string>();
        const requiredTools = new Set(strategy.requiredTools ?? []);
        const adopted: AgentHistoryAdoption['entries'][number][] = [];
        if (replacements.length && !strategy.validate)
          throw new Error('context_history_validator_unavailable');
        for (const replacement of replacements) {
          const historical = request.historicalEvidence?.filter(
            (entry) =>
              entry.toolCallId === replacement.toolCallId &&
              entry.content === replacement.expectedContent
          );
          const evidence = replacement.source ? [replacement.source.evidence] : historical;
          if (
            replacement.source &&
            (request.historicalEvidence?.some(
              (entry) => entry.toolCallId === replacement.toolCallId
            ) ||
              replacement.source.evidence.runId !== request.runId ||
              replacement.source.evidence.toolCallId !== replacement.toolCallId ||
              replacement.source.evidence.content !== replacement.expectedContent ||
              !/^sha256:[a-f0-9]{64}$/.test(replacement.source.digest))
          )
            throw new Error('context_history_source_invalid');
          const matches = result.transcript.filter(
            (entry) => entry.role === 'tool' && entry.toolCallId === replacement.toolCallId
          );
          if (
            evidence?.length !== 1 ||
            matches.length !== 1 ||
            matches[0]!.content !== replacement.expectedContent ||
            replaced.has(replacement.toolCallId)
          )
            throw new Error('Context strategy returned an unbound historical replacement');
          const calls = result.transcript
            .flatMap((entry) => entry.toolCalls ?? [])
            .filter((call) => call.id === replacement.toolCallId);
          if (
            calls.length !== 1 ||
            calls[0]!.name !== evidence[0]!.tool ||
            calls[0]!.arguments !== evidence[0]!.arguments
          )
            throw new Error('Context strategy returned an unbound historical invocation');
          const fact =
            replacement.projection === 'historical-fact'
              ? renderHistoricalToolFact(
                  replacement.toolCallId,
                  evidence[0]!.reference,
                  replacement.content
                )
              : undefined;
          if (replacement.projection !== undefined && !fact)
            throw new Error('context_history_projection_unsupported');
          const patch =
            fact && replacement.preserveExchange && replacement.source && budget?.clearOlderResults
              ? exchangeFactPatch(result.transcript, evidence[0]!, fact)
              : undefined;
          const pairIndex =
            fact && !patch ? isolatedHistoricalPairIndex(result.transcript, evidence[0]!) : -1;
          if (fact && !patch && pairIndex < 0) throw new Error('context_history_pair_not_isolated');
          adopted.push({
            reference: evidence[0]!.reference,
            digest: evidence[0]!.digest,
            toolCallId: replacement.toolCallId,
            sourceDigest: replacement.source?.digest ?? historyEvidenceDigest(evidence[0]!),
            projectedDigest: historyContentDigest(fact ?? replacement.content),
            ...(fact ? { projection: 'historical-fact' as const } : {}),
            ...(replacement.sourcePolicy
              ? { sourcePolicy: structuredClone(replacement.sourcePolicy) }
              : {})
          });
          if (patch) result.transcript.splice(patch.start, patch.count, ...patch.entries);
          else if (fact)
            result.transcript.splice(pairIndex - 1, 2, { role: 'assistant', content: fact });
          else matches[0]!.content = replacement.content;
          for (const tool of replacement.requiredTools ?? []) requiredTools.add(tool);
          replaced.add(replacement.toolCallId);
        }
        if (this.strategies.get(strategy.id) !== strategy)
          throw new Error('context_history_strategy_changed');
        if (adopted.length)
          result.historyAdoption = {
            version: 'agent-history-adoption-v1',
            request: referenceRequestFacts(request),
            strategy: { id: strategy.id, version: strategy.version },
            ...(requiredTools.size
              ? {
                  requiredTools: [...requiredTools].map((id) => {
                    const matches = request.tools?.filter((tool) => tool.id === id) ?? [];
                    if (matches.length !== 1 || !matches[0]!.inputSchema)
                      throw new Error('context_history_readback_tool_unavailable');
                    return { id, schemaDigest: historyToolSchemaDigest(matches[0]!.inputSchema) };
                  })
                }
              : {}),
            entries: adopted
          };
        result.compactedEntryCount = replaced.size;
        result.assembledCharacterCount = transcriptCharacters(result.transcript);
        result.strategyVersion = strategy.version;
      }
      controller.signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      upstream?.removeEventListener('abort', abort);
      this.assemblies.delete(controller);
    }
  }

  async validateHistory(
    request: AgentReferenceRequest,
    adoption: AgentHistoryAdoption
  ): Promise<void> {
    if (!this.active) throw new Error('Context composer released');
    assertHistoryAdoption(request, adoption);
    const strategy = this.strategies.get(adoption.strategy.id);
    if (!strategy?.validate || strategy.version !== adoption.strategy.version)
      throw new Error('context_history_validator_unavailable');
    const controller = new AbortController();
    this.assemblies.add(controller);
    const signal = AbortSignal.any([
      controller.signal,
      ...(request.signal ? [request.signal] : [])
    ]);
    const timer = setTimeout(
      () => controller.abort(new Error('Context history validation timed out')),
      this.config.contributorTimeoutMs
    );
    timer.unref();
    try {
      await this.withAbort(signal, () =>
        strategy.validate!({ ...referenceRequestFacts(request), signal }, structuredClone(adoption))
      );
      if (!this.active || this.strategies.get(adoption.strategy.id) !== strategy)
        throw new Error('context_history_strategy_changed');
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
      this.assemblies.delete(controller);
    }
  }

  /** The calling Cordis plugin must register this disposer with ctx.effect(). */
  addStrategy(strategy: AgentContextStrategy): () => void {
    if (
      !this.active ||
      !strategy.id ||
      ['full', 'auto'].includes(strategy.id) ||
      !strategy.version ||
      this.strategies.has(strategy.id)
    )
      throw new Error(`Invalid or duplicate context strategy: ${strategy.id}`);
    this.strategies.set(strategy.id, strategy);
    return () => {
      if (this.strategies.get(strategy.id) === strategy) this.strategies.delete(strategy.id);
    };
  }

  addInputGuard(guard: AgentInputGuard): () => void {
    if (!this.active || !guard.id || !guard.version || this.inputGuards.has(guard.id))
      throw new Error('context_input_guard_invalid');
    const registration = {
      guard: { id: guard.id, version: guard.version, validate: guard.validate.bind(guard) },
      lifetime: new AbortController()
    };
    this.inputGuards.set(guard.id, registration);
    return () => {
      registration.lifetime.abort(new Error('context_input_guard_withdrawn'));
      if (this.inputGuards.get(guard.id) === registration) this.inputGuards.delete(guard.id);
    };
  }

  /** A long conversation has many sources to check. Slow is not refused: check once more, longer. */
  async validateInput(
    request: AgentInputRequest,
    required: readonly AgentInputValidatorIdentity[] = []
  ): Promise<readonly AgentInputValidatorIdentity[]> {
    try {
      return await this.checkInput(request, required, this.config.contributorTimeoutMs);
    } catch (error) {
      if (!(error instanceof InputCheckTimeout)) throw error;
      return this.checkInput(request, required, this.config.contributorTimeoutMs * 3);
    }
  }

  private async checkInput(
    request: AgentInputRequest,
    required: readonly AgentInputValidatorIdentity[],
    timeoutMs: number
  ): Promise<readonly AgentInputValidatorIdentity[]> {
    if (!this.active) throw new Error('Context composer released');
    request.signal?.throwIfAborted();
    const selected = [...this.inputGuards.values()];
    for (const expected of required) {
      if (
        !expected.id ||
        !expected.version ||
        this.inputGuards.get(expected.id)?.guard.version !== expected.version
      )
        throw new Error('context_input_guard_unavailable');
    }
    const controller = new AbortController();
    this.assemblies.add(controller);
    const signal = AbortSignal.any([
      controller.signal,
      ...selected.map((entry) => entry.lifetime.signal),
      ...(request.signal ? [request.signal] : [])
    ]);
    const timer = setTimeout(
      () => controller.abort(new InputCheckTimeout('Context input validation timed out')),
      timeoutMs
    );
    timer.unref();
    try {
      for (const { guard } of selected)
        await this.withAbort(signal, () =>
          guard.validate({
            ...referenceRequestFacts(request),
            ...(request.sessionContinuityVersion === 1 ? { sessionContinuityVersion: 1 } : {}),
            ...(request.withheldHistory ? { withheldHistory: { ...request.withheldHistory } } : {}),
            transcript: structuredClone(request.transcript),
            signal
          })
        );
      if (
        this.inputGuards.size !== selected.length ||
        selected.some((entry) => this.inputGuards.get(entry.guard.id) !== entry)
      )
        throw new Error('context_input_guard_changed');
      signal.throwIfAborted();
      return selected.map(({ guard }) => ({ id: guard.id, version: guard.version }));
    } finally {
      clearTimeout(timer);
      this.assemblies.delete(controller);
    }
  }

  /** The calling Cordis plugin must register this disposer with ctx.effect(). */
  addContributor(contributor: AgentContextContributor): () => void {
    if (!this.active) throw new Error('Agent context service has been released');
    if (!contributor.id || !contributor.version || this.contributors.has(contributor.id))
      throw new Error(`Invalid or duplicate context contributor: ${contributor.id}`);
    if (this.referenceComposer)
      throw new Error('Reference sources belong to the configured composer');
    const id = contributor.id;
    const registration = {
      contributor: {
        id,
        version: contributor.version,
        ...(contributor.order !== undefined ? { order: contributor.order } : {}),
        omitOnRetrievalTimeout: contributor.omitOnRetrievalTimeout === true,
        contribute: contributor.contribute.bind(contributor),
        ...(contributor.validate ? { validate: contributor.validate.bind(contributor) } : {})
      },
      lifetime: new AbortController()
    };
    this.contributors.set(id, registration);
    return () => {
      if (this.contributors.get(id) !== registration) return;
      registration.lifetime.abort(new Error('Context contributor released'));
      this.contributors.delete(id);
    };
  }

  private withAbort<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
      void Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return operation();
        })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', aborted));
    });
  }

  release(): void {
    this.active = false;
    this.contributors.clear();
    this.strategies.clear();
    this.inputGuards.clear();
    for (const controller of this.assemblies)
      controller.abort(new Error('Agent context service released'));
  }

  get released(): boolean {
    return !this.active;
  }
}

export const agentContextPlugin: Plugin.Object<z.input<typeof agentContextConfigSchema>> = {
  name: 'keeco-agent-context',
  Config: agentContextConfigSchema,
  apply(ctx, config) {
    const service = new AgentContextService(ctx, agentContextConfigSchema.parse(config));
    ctx.effect(() => {
      return () => {
        service.release();
      };
    }, 'keeco-agent-context-service');
  }
};
