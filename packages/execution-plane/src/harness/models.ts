/**
 * DSH LLM adapter over KeeCo's governed model pipeline (handoff C08/B04;
 * §27 R03).
 *
 * Native plugins calling `ctx.llm.stream(...)` dispatch through this adapter,
 * which forwards to the SAME governed ModelClient the KeeCo run loop uses:
 * authorization, model resolution, provider quota, usage metering and
 * tracing happen once, inside the governed client — never re-selected at
 * the adapter layer. Credentials resolve per call through the
 * governed pipeline; nothing tenant-specific is written to global config,
 * logs, snapshots, or publication archives.
 *
 * R03:
 * - identity comes from the trusted session→Run resolver (`resolveInvocation`),
 *   never from model arguments — a call the resolver cannot bind is REFUSED,
 *   so the governed client never falls back to a default model or a fallback
 *   principal;
 * - the DSH provider/model pair is a routing request that must agree with the
 *   sealed binding — drift refuses instead of silently re-routing;
 * - deltas stream to the consumer the moment `onDelta` fires — an async
 *   wait/wake queue, not a post-settlement drain — with explicit error,
 *   cancel, upstream-abort, and consumer-early-return branches, and usage
 *   and finish settling exactly once;
 * - streamed and final content merge under stable block ids: the final
 *   assembly never replays text a delta already carried;
 * - message mapping is lossless per the upstream types: assistant tool calls
 *   become transcript `toolCalls`, tool results carry `toolCallId`, reasoning
 *   and text map to their blocks; anything the governed pipeline cannot
 *   carry is refused with the block type named — never silently emptied
 *   (R03.5).
 */

import type {} from '@keeco/harness/runtime/agent-loop';
import { startHarnessTiming } from '@keeco/harness/core';
import {
  LlmAdapter,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy
} from '@keeco/harness/runtime/models';
import {
  ToolCallId,
  type FinishReason,
  type GenerateOptions,
  type LlmProviderInfo,
  type StreamChunk,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type ContentBlock
} from '@keeco/harness/runtime/types';
import { joinContextSections } from '@keeco/harness/runtime/context';
import { nativeWithheldHistory, SESSION_TRANSCRIPT_SECTION_PREFIX } from './context.js';
import { receiptUsageToRuntime } from './native-model-receipt.js';
import type {
  ModelContentPart,
  DriverTranscriptEntry,
  DriverTranscriptToolCall,
  InvocationContext,
  ModelClient,
  ModelGenerateRequest,
  ModelResponse,
  ModelStreamDelta
} from '@keeco/agent-runtime';
import { dispatchWithModelRetry } from './model-retry.js';
import {
  assertNativeModelInput,
  enterNativeModelInput,
  dispatchCallId,
  nativeModelRetry,
  publishNativeTiming,
  publishNativeModelContext
} from './runs.js';

/** Builds the governed client one adapter generation binds to. */
export type GovernedClientFactory = (providerRoute: string) => ModelClient;

/** Display metadata for one governed provider route. */
export interface GovernedRouteInfo {
  readonly name: string;
  /** Authorized display labels only; never a model selection authority. */
  readonly modelNames?: Readonly<Record<string, string>>;
}

/**
 * R03.1: what the adapter hands the trusted resolver. `callId` is the R04
 * durable dispatch identity (content hash of the exact request), so metering
 * and the ledger's correlation row name the same call.
 */
export interface GovernedInvocationInput {
  readonly sessionId: string | null;
  readonly callId: string;
  readonly provider: string;
  readonly model: string;
}

/**
 * Trusted session→invocation resolution. Returns null when the call
 * has no sealed run binding — the adapter then refuses the dispatch. Identity
 * is never taken from the model arguments.
 */
export type GovernedInvocationResolver = (
  input: GovernedInvocationInput
) => Promise<InvocationContext | null>;

/** Host-owned context policy applied to the complete mapped current Run transcript. */
export interface GovernedHistoryProjection {
  project(
    invocation: InvocationContext,
    request: ModelGenerateRequest,
    hasNativeSessionHistory?: boolean,
    withheldHistory?: import('@keeco/agent-runtime').WithheldHistory
  ): Promise<{
    transcript: DriverTranscriptEntry[];
    strategyVersion: string;
    inputValidators?: readonly import('@keeco/agent-runtime').AgentInputValidatorIdentity[];
    adoption?: import('@keeco/agent-runtime').AgentHistoryAdoption;
    validate(signal?: AbortSignal): Promise<void>;
  }>;
}

/**
 * Content the governed pipeline cannot carry: the block type and role
 * are named in the refusal — never silently converted to empty text.
 */
export class UnsupportedContentError extends Error {
  constructor(
    readonly blockType: string,
    readonly role: string
  ) {
    super(
      `governed model pipeline cannot carry '${blockType}' blocks in ${role} messages; refusing the dispatch rather than dropping content`
    );
    this.name = 'UnsupportedContentError';
  }
}

/**
 * One adapter instance per governed provider route. Registration goes through
 * the generation's `ctx.llm.registerAdapter([route], adapter)`, whose handle
 * owns the route's lifecycle: route withdrawal stops new
 * requests but never silently swaps an in-flight one.
 */
export class GovernedLlmAdapter extends LlmAdapter {
  constructor(
    private readonly routes: Readonly<Record<string, GovernedRouteInfo>>,
    private readonly clientFactory: GovernedClientFactory,
    private readonly resolveInvocation?: GovernedInvocationResolver,
    private readonly historyProjection?: GovernedHistoryProjection,
    private readonly boundNamespace?: string
  ) {
    super();
  }

  private routeInfo(provider: string): GovernedRouteInfo {
    const info = this.routes[provider];
    if (info) return info;
    if (this.boundNamespace && provider.startsWith(this.boundNamespace) && this.resolveInvocation)
      return { name: provider };
    throw new Error(`route ${provider} is not governed by this adapter`);
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const info = this.routeInfo(provider);
    return { id: provider, name: info.name };
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // The governed dispatch owns this retry budget.
    return undefined;
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // Model discovery is an authorized capability surface: the catalog
    // bridge registers advertised models; the adapter itself advertises none
    // so no auto-discovered provider leaks to tenants.
    void provider;
    return [];
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal
  ): Promise<LlmResolvedModelInfo> {
    const info = this.routeInfo(provider);
    return {
      provider,
      id: model,
      name: info.modelNames?.[model] ?? model
    } as LlmResolvedModelInfo;
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal
  ): Promise<PreparedAdapterCall> {
    // Bind the governed client generation now; dispatch later reuses exactly
    // this resolution so settings changes cannot mix generations.
    const client = this.clientFactory(provider);
    const resolved = await this.resolveModel(provider, model, signal);
    return {
      model: resolved,
      inputEntryProtocol: 'native-model-entry-v1',
      stream: (options) => this.dispatch(client, options)
    };
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const client = this.clientFactory(options.provider);
    return this.dispatch(client, options);
  }

  private async prepareDispatch(
    client: ModelClient,
    options: GenerateOptions
  ): Promise<{ client: ModelClient; request: ModelGenerateRequest }> {
    assertNativeModelInput(options, !!this.boundNamespace);
    // R03.1/R03.2: a registered resolver is the ONLY source of identity. A
    // call it cannot bind — unmapped session, sessionless request, run
    // without a sealed binding — refuses here, before any external effect:
    // no default model, no fallback principal, no ambient privilege. (Routes
    // deliberately serving ad-hoc surfaces register without a resolver and
    // carry an explicit controlled principal policy at the entry instead.)
    let invocation: InvocationContext | null = null;
    if (this.resolveInvocation) {
      const routingStarted = Date.now();
      invocation = await this.resolveInvocation({
        sessionId: options.sessionId ?? null,
        callId: dispatchCallId(options),
        provider: options.provider,
        model: options.model
      });
      if (!invocation)
        throw new Error(
          `governed dispatch refused: session ${options.sessionId ?? '(sessionless)'} has no sealed run binding on route ${options.provider}; model identity is never taken from request arguments (R03.2)`
        );
      if (invocation.modelIdentifier !== null && invocation.modelIdentifier !== options.model)
        throw new Error(
          `governed dispatch refused: route ${options.provider}/${options.model} disagrees with the sealed binding model ${invocation.modelIdentifier}; the DSH model id is a routing request, never a re-selection (R03.2)`
        );
      publishNativeTiming(options, 'routing', routingStarted);
    }
    const retry = nativeModelRetry(options);
    const selected = retry?.selection?.resolve(invocation);
    if (selected && retry) {
      invocation = selected.invocation;
      client = this.clientFactory(selected.route.provider);
      retry.recordRoute(selected.route);
    }
    const contextStarted = Date.now();
    const mapped = mapNativeModelParts(selected ? { ...options, ...selected.route } : options);
    const request: ModelGenerateRequest = {
      acceptTruncatedOutput: true,
      ...(mapped.previousOutputTokens ? { previousOutputTokens: mapped.previousOutputTokens } : {}),
      diagnosticPurpose: options.purpose ?? 'model',
      transcript: mapped.transcript,
      tools: mapped.tools,
      ...(mapped.instructions.length ? { instructions: mapped.instructions } : {}),
      stream: true,
      streamToolArguments: true,
      streamToolDeclarations: true,
      ...(invocation ? { invocation } : {})
      // DSH-side generation knobs (temperature/maxTokens/stop/reasoningEffort)
      // are deliberately NOT forwarded: parameters are sealed with the
      // binding and verified by the governed client (R03.2) — an unsealed
      // knob must never override them.
    };
    const projected =
      this.historyProjection && invocation
        ? await this.historyProjection.project(
            invocation,
            {
              ...request,
              ...(options.signal ? { signal: options.signal } : {})
            },
            !!mapped.history,
            mapped.history && nativeWithheldHistory(options.contextEvidence)
          )
        : undefined;
    request.transcript = [
      ...(mapped.history?.entries ?? []),
      ...(projected?.transcript ?? mapped.transcript)
    ];
    const guidance = attachmentReadGuidance(request.transcript);
    if (guidance.length) request.instructions = [...(request.instructions ?? []), ...guidance];
    const receipts =
      options.contextEvidence?.filter((entry) => entry.kind === 'keeco.references') ?? [];
    if (receipts.length > 1) throw new Error('native_context_adoption_ambiguous');
    const references = receipts[0]?.value as AgentReferenceAssembly | undefined;
    if (references?.references.length && !options.beforeDispatch)
      throw new Error('native_context_adoption_validator_unavailable');
    const historyReceipts =
      options.contextEvidence?.filter((entry) => entry.kind === 'keeco.history') ?? [];
    if (historyReceipts.length > 1) throw new Error('native_history_adoption_ambiguous');
    const history = historyReceipts[0]?.value as
      | {
          strategyVersion: string;
          adoption?: import('@keeco/agent-runtime').AgentHistoryAdoption;
          withheld?: import('@keeco/agent-runtime').WithheldHistory;
        }
      | undefined;
    if (
      historyReceipts.length &&
      (!options.beforeDispatch ||
        !(history?.adoption ? history.adoption.containerDigest : history?.withheld))
    )
      throw new Error('native_history_adoption_validator_unavailable');
    if (history?.adoption && history.strategyVersion !== history.adoption.strategy.version)
      throw new Error('native_history_strategy_mismatch');
    let sessionAdoption = history?.adoption;
    if (mapped.history && sessionAdoption) {
      if (sessionAdoption.containerDigest !== historyContentDigest(mapped.history.text))
        throw new Error('context_history_container_mismatch');
      // Prove the original placement before merging with potentially identical live entries.
      assertHistoryAdoption(
        sessionAdoption.request,
        sessionAdoption,
        [{ role: 'user', content: mapped.history.text }],
        request.tools
      );
      const { containerDigest: _container, entries, ...adoption } = sessionAdoption;
      sessionAdoption = {
        ...adoption,
        entries: entries.map(({ containerDigest: _placement, ...entry }) => entry)
      };
    }
    const historyAdoption = mergeHistoryAdoptions([
      ...(sessionAdoption ? [sessionAdoption] : []),
      ...(projected?.adoption ? [projected.adoption] : [])
    ]);
    request.contextPack = createContextPackManifest(request, {
      strategyVersion: projected?.adoption
        ? projected.strategyVersion
        : ((history?.adoption && history.strategyVersion) ?? 'native-complete-v2'),
      ...(historyAdoption ? { historyAdoption } : {}),
      ...(projected?.inputValidators ? { inputValidators: projected.inputValidators } : {}),
      ...(references ? { references } : {})
    });
    const manifest = request.contextPack;
    publishNativeTiming(options, 'context', contextStarted, {
      strategyVersion: manifest.strategyVersion
    });
    request.beforeDispatch = async (current, signal) => {
      const end = startHarnessTiming('model.authorize');
      try {
        assertNativeModelInput(options, !!this.boundNamespace);
        assertContextPackInput(current, manifest);
        await options.beforeDispatch?.(signal);
        await projected?.validate(signal);
      } finally {
        end?.();
      }
      publishNativeModelContext(options, current);
    };
    return { client, request };
  }

  private async *dispatch(
    client: ModelClient,
    options: GenerateOptions
  ): AsyncIterable<StreamChunk> {
    const initial = await this.prepareDispatch(client, options);
    const { request } = initial;
    const retry = nativeModelRetry(options);
    const selection = retry?.selection;

    // R03.4: the consumer aborts upstream work when IT stops consuming
    // (early return/break), and the upstream signal aborts the governed
    // call; both release the queue's parked waiter. The governed request
    // carries the FUSED signal, so whichever side fires first reaches the
    // provider call (with the caller's abort reason preserved).
    const consumerAbort = new AbortController();
    const fusedSignal = options.signal
      ? AbortSignal.any([options.signal, consumerAbort.signal])
      : consumerAbort.signal;
    request.signal = fusedSignal;

    const queue = new AsyncStreamQueue();
    const blocks = new StreamingBlocks();
    const onDelta = (delta: ModelStreamDelta) => {
      if (fusedSignal.aborted) return;
      for (const chunk of blocks.onDelta(delta)) queue.push(chunk);
    };
    request.onDelta = onDelta;
    void validateModelDispatch(request)
      .then(async () => {
        await enterNativeModelInput(options);
        assertNativeModelInput(options, !!this.boundNamespace);
        request.signal?.throwIfAborted();
        return dispatchWithModelRetry(
          initial.client,
          request,
          retry &&
            ((progress) => {
              if (!progress) selection?.close(retry.attemptId);
              retry.publish(progress);
            }),
          (startedAt, reason) =>
            publishNativeTiming(options, 'retry', startedAt, { errorCode: reason }),
          retry && selection
            ? {
                open: () => selection.open(retry.attemptId),
                refresh: async () => {
                  const next = await this.prepareDispatch(client, options);
                  next.request.signal = fusedSignal;
                  next.request.onDelta = onDelta;
                  await validateModelDispatch(next.request);
                  return next;
                }
              }
            : undefined
        ).finally(() => {
          if (retry) selection?.close(retry.attemptId);
        });
      })
      .then((response) => {
        // R03.4: settle under the same stable block ids the deltas used —
        // streamed content is never replayed, missing tails are completed,
        // and usage/finish are emitted exactly once.
        for (const chunk of blocks.settle(response)) queue.push(chunk);
        queue.finish();
      })
      .catch((error: unknown) => queue.fail(error));

    try {
      yield* queue.drain();
    } finally {
      // Consumer gone (break, throw, or runtime teardown): stop parking the
      // waiter and abort the governed call so provider work is released.
      queue.close();
      consumerAbort.abort();
    }
  }
}

/**
 * Real-time delta queue. The producer pushes chunks the instant they
 * arrive; the consumer drains them concurrently. Wait/wake, producer failure,
 * producer finish, and consumer close each have an explicit branch: buffered
 * chunks are always drained before an error surfaces (partial output is not
 * lost), and a closed consumer wakes a parked drain immediately.
 */
class AsyncStreamQueue {
  private readonly chunks: StreamChunk[] = [];
  private error: unknown;
  private hasError = false;
  private settled = false;
  private closed = false;
  private wake: (() => void) | undefined;

  push(chunk: StreamChunk): void {
    if (this.closed || this.settled) return;
    this.chunks.push(chunk);
    this.notify();
  }

  /** Producer success: no more chunks will arrive. */
  finish(): void {
    this.settled = true;
    this.notify();
  }

  /** Producer failure: buffered chunks drain first, then the error throws. */
  fail(error: unknown): void {
    if (this.settled) return;
    this.hasError = true;
    this.error = error;
    this.settled = true;
    this.notify();
  }

  /** Consumer-side close: a parked drain returns promptly (early return). */
  close(): void {
    this.closed = true;
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async *drain(): AsyncIterable<StreamChunk> {
    for (;;) {
      while (this.chunks.length > 0) yield this.chunks.shift()!;
      if (this.closed) return;
      if (this.hasError) throw this.error;
      if (this.settled) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

/**
 * Stable block identity across deltas and settlement: one block index
 * per logical block, opened at its first delta and closed once on item or turn
 * completion. Final content already streamed is completed (tail delta) or
 * closed verbatim — the same bytes are never emitted twice.
 */
class StreamingBlocks {
  private nextIndex = 0;
  private text: { index: number; streamed: string } | null = null;
  private reasoning: { index: number; streamed: string } | null = null;
  private summary: { index: number; streamed: string } | null = null;
  private readonly toolCalls = new Map<
    number,
    { index: number; id?: string; name?: string; arguments: string; confirmed?: true }
  >();

  private readonly confirmedIds = new Set<string>();

  /** Chunks for one live delta — block-start on first sight of a block. */
  onDelta(delta: ModelStreamDelta): StreamChunk[] {
    const chunks: StreamChunk[] = [];
    if (delta.reset) {
      chunks.push({ type: 'stream-reset' });
      this.toolCalls.clear();
      this.confirmedIds.clear();
      this.text = this.reasoning = this.summary = null;
    }
    if (delta.text !== undefined) {
      if (!this.text) {
        this.text = { index: this.nextIndex++, streamed: '' };
        chunks.push({ type: 'block-start', index: this.text.index, blockType: 'text' });
      }
      this.text.streamed += delta.text;
      chunks.push({ type: 'text-delta', index: this.text.index, text: delta.text });
    }
    if (delta.reasoning !== undefined) {
      if (!this.reasoning) {
        this.reasoning = { index: this.nextIndex++, streamed: '' };
        chunks.push({ type: 'block-start', index: this.reasoning.index, blockType: 'reasoning' });
      }
      this.reasoning.streamed += delta.reasoning;
      chunks.push({ type: 'reasoning-delta', index: this.reasoning.index, text: delta.reasoning });
    }
    if (delta.reasoningSummary) {
      if (!this.summary) {
        this.summary = { index: this.nextIndex++, streamed: '' };
        chunks.push({ type: 'block-start', index: this.summary.index, blockType: 'reasoning' });
      }
      this.summary.streamed += delta.reasoningSummary;
      chunks.push({
        type: 'reasoning-delta',
        index: this.summary.index,
        text: delta.reasoningSummary,
        publicSummary: true
      });
    }
    if (delta.toolCall !== undefined) {
      const fragment = delta.toolCall;
      let entry = this.toolCalls.get(fragment.index);
      if (!entry) {
        entry = { index: this.nextIndex++, arguments: '' };
        this.toolCalls.set(fragment.index, entry);
        chunks.push({ type: 'block-start', index: entry.index, blockType: 'tool-call' });
      }
      if (entry.confirmed) throw new Error('provider_changed_completed_tool_call');
      if (fragment.id !== undefined) entry.id = fragment.id;
      if (fragment.name !== undefined) entry.name = fragment.name;
      if (fragment.arguments !== undefined) entry.arguments += fragment.arguments;
      chunks.push({
        type: 'tool-call-delta',
        index: entry.index,
        id: (entry.id ?? '') as ToolCallId,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        argumentsDelta: fragment.arguments ?? ''
      });
    }
    if (delta.toolCallComplete) {
      const call = delta.toolCallComplete;
      const entry = this.toolCalls.get(call.index);
      // Only join a completion to an already opened, identity-bound item.
      // Missing/ambiguous previews stay on the ordinary settlement path.
      if (
        entry &&
        entry.id === call.id &&
        entry.name === call.name &&
        call.id &&
        call.name &&
        !this.confirmedIds.has(call.id) &&
        (!entry.arguments || entry.arguments === call.arguments)
      ) {
        entry.confirmed = true;
        entry.arguments = call.arguments;
        this.confirmedIds.add(call.id);
        chunks.push({
          type: 'block-end',
          index: entry.index,
          block: {
            type: 'tool-call',
            id: call.id as ToolCallId,
            name: call.name,
            arguments: call.arguments
          },
          providerConfirmed: true
        });
      }
    }
    return chunks;
  }

  /**
   * Terminal assembly: close every opened block with the settled content and
   * emit blocks the provider never streamed. Streamed bytes are never
   * re-emitted: an open text/reasoning block is completed with only its
   * missing tail (or closed verbatim when the provider assembled the same
   * bytes), and tool calls already streamed close under their ids.
   */
  settle(response: ModelResponse): StreamChunk[] {
    const chunks: StreamChunk[] = [];
    const hasMedia = response.contentParts?.some((part) => part.type !== 'text');
    if (hasMedia) {
      // Replace the streamed text preview with the authoritative ordered blocks.
      if (this.text)
        chunks.push({
          type: 'block-end',
          index: this.text.index,
          block: { type: 'text', text: '' }
        });
      for (const part of response.contentParts ?? []) {
        let block: ContentBlock;
        if (part.type === 'text') block = { type: 'text', text: part.text };
        else {
          if (part.type === 'native' || part.source.kind !== 'attachment')
            throw new UnsupportedContentError(part.type, 'unpersisted assistant output');
          block = {
            type: part.type === 'image' ? 'image' : 'file',
            attachment: {
              attachmentId: part.source.attachmentId,
              name: part.name ?? 'model-output',
              mimeType: part.source.mediaType,
              byteSize: part.source.byteSize ?? 0,
              ...(part.source.digest ? { digest: part.source.digest } : {})
            }
          };
        }
        const index = this.nextIndex++;
        chunks.push(
          { type: 'block-start', index, blockType: block.type },
          { type: 'block-end', index, block }
        );
      }
    } else chunks.push(...this.closeTextual(this.text, response.content ?? null, 'text'));
    chunks.push(...this.closeTextual(this.reasoning, response.reasoning ?? null, 'reasoning'));
    const summaryChunks = this.closeTextual(
      this.summary,
      response.reasoningSummary ?? null,
      'reasoning'
    );
    for (const chunk of summaryChunks) {
      if (chunk.type === 'reasoning-delta') chunk.publicSummary = true;
      if (chunk.type === 'block-end' && chunk.block.type === 'reasoning')
        chunk.block.publicSummary = true;
      chunks.push(chunk);
    }
    const streamedIds = new Set<string>();
    const finalCallsById = new Map(response.toolCalls.map((call) => [call.id, call]));
    for (const [ordinal, [, entry]] of [...this.toolCalls].sort((a, b) => a[0] - b[0]).entries()) {
      // Provider stream indices may be sparse or start after text/reasoning blocks.
      // Match the logical call identity, never use a stream index as an array offset.
      const final = entry.id ? finalCallsById.get(entry.id) : response.toolCalls[ordinal];
      if (!final || streamedIds.has(final.id))
        throw new Error('provider_changed_streamed_tool_identity');
      streamedIds.add(final.id);
      if (entry.confirmed) {
        if (
          response.toolCalls[ordinal]?.id !== final.id ||
          final.name !== entry.name ||
          final.arguments !== entry.arguments ||
          finalCallsById.size !== response.toolCalls.length
        )
          throw new Error('provider_changed_completed_tool_call');
        continue;
      }
      chunks.push({
        type: 'block-end',
        index: entry.index,
        block: {
          type: 'tool-call',
          id: final.id as ToolCallId,
          name: final.name,
          arguments: final.arguments
        }
      });
    }
    for (const call of response.toolCalls) {
      if (streamedIds.has(call.id)) continue;
      const index = this.nextIndex++;
      chunks.push({ type: 'block-start', index, blockType: 'tool-call' });
      chunks.push({
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: call.id as ToolCallId,
          name: call.name,
          arguments: call.arguments
        }
      });
    }
    if (response.usage) {
      chunks.push({ type: 'usage', usage: receiptUsageToRuntime(response.usage) });
    }
    chunks.push({
      type: 'finish',
      reason: (response.termination === 'max-tokens'
        ? { kind: 'max-tokens' }
        : response.toolCalls.length > 0
          ? { kind: 'tool-calls' }
          : { kind: 'stop' }) as FinishReason
    });
    return chunks;
  }

  /**
   * Close one streamed text/reasoning block without replaying streamed
   * bytes; content the deltas never carried lands as its own fresh block.
   */
  private closeTextual(
    block: { index: number; streamed: string } | null,
    final: string | null,
    blockType: 'text' | 'reasoning'
  ): StreamChunk[] {
    const chunks: StreamChunk[] = [];
    if (block) {
      if (final !== null && final.startsWith(block.streamed)) {
        const tail = final.slice(block.streamed.length);
        if (tail !== '')
          chunks.push(
            blockType === 'text'
              ? { type: 'text-delta', index: block.index, text: tail }
              : { type: 'reasoning-delta', index: block.index, text: tail }
          );
        chunks.push({
          type: 'block-end',
          index: block.index,
          block: { type: blockType, text: final }
        });
        return chunks;
      }
      // Divergence: close what streamed under its own id, then carry the
      // final content as its own block — both survive, neither replays.
      chunks.push({
        type: 'block-end',
        index: block.index,
        block: { type: blockType, text: block.streamed }
      });
    }
    if (final !== null && final !== '') {
      const index = this.nextIndex++;
      chunks.push({ type: 'block-start', index, blockType });
      chunks.push({ type: 'block-end', index, block: { type: blockType, text: final } });
    }
    return chunks;
  }
}

/** Lossless DSH request → governed request mapping. */
export function mapNativeModelRequest(
  options: Pick<GenerateOptions, 'provider' | 'model' | 'messages' | 'tools' | 'system'>
): {
  transcript: DriverTranscriptEntry[];
  tools: ModelGenerateRequest['tools'];
  instructions: string[];
} {
  const { transcript, tools, instructions, history } = mapNativeModelParts(options);
  return { transcript: [...(history?.entries ?? []), ...transcript], tools, instructions };
}

/** Sections that rarely change within a Run. */
const standingSections = new Set([
  'session_capabilities',
  'available_skills',
  'available_mcp_servers',
  'available_plugins',
  'available_agents'
]);

/** Split off what every snapshot so far has repeated, so it can keep its first position. */
function standingContext(snapshots: GenerateOptions['messages']): {
  standing?: GenerateOptions['messages'][number];
  current?: GenerateOptions['messages'][number];
} {
  const current = snapshots.at(-1);
  const sectionsOf = ({ source, content }: GenerateOptions['messages'][number]) =>
    source?.kind === 'runtime-context' &&
    source.form === 'snapshot' &&
    content.length === 1 &&
    content[0]?.type === 'text' &&
    content[0].text === joinContextSections(source.sections)
      ? source.sections
      : [];
  if (current?.role !== 'user') return {};
  const sections = sectionsOf(current);
  const standing = sections.filter(
    ({ name, text }) =>
      standingSections.has(name) &&
      snapshots.every((snapshot) =>
        sectionsOf(snapshot).some((section) => section.name === name && section.text === text)
      )
  );
  if (!standing.length) return { current };
  const rest = sections.filter((section) => !standing.includes(section));
  return {
    standing: {
      ...current,
      source: { kind: 'runtime-context' as const },
      content: [
        {
          type: 'text' as const,
          text: [
            'Standing runtime context. It stays valid alongside every later runtime-context snapshot.',
            ...standing.map((section) => section.text)
          ].join('\n\n')
        }
      ]
    },
    ...(rest.length
      ? {
          current: {
            ...current,
            source: { kind: 'runtime-context' as const, form: 'snapshot' as const, sections: rest },
            content: [{ type: 'text' as const, text: joinContextSections(rest) }]
          }
        }
      : {})
  };
}

/** Keep completed exchanges in the stable prefix. A host snapshot must never
 * cross another user input, an unfinished tool batch or an output continuation. */
function messagesWithCurrentContext(
  messages: GenerateOptions['messages'],
  interrupted: ReadonlySet<string>
) {
  const runtime = (message: GenerateOptions['messages'][number]) =>
    message.role === 'user' && message.source?.kind === 'runtime-context';
  const last = messages.findLastIndex(runtime);
  if (last < 0) return messages;
  const current = messages[last]!;
  const prefix = messages.slice(0, last).filter((message) => !runtime(message));
  let end = last + 1;
  if (
    current.source?.kind === 'runtime-context' &&
    current.source.form === 'snapshot' &&
    prefix.some((message) => message.role === 'user')
  ) {
    while (end < messages.length) {
      const reply = messages[end]!;
      if (reply.role !== 'assistant' || interrupted.has(reply.id)) break;
      const pending = new Set(
        reply.content.flatMap((block) => (block.type === 'tool-call' ? [block.id] : []))
      );
      let after = end + 1;
      if (!pending.size && messages[after]?.role !== 'user') break;
      while (pending.size) {
        const result = messages[after];
        if (result?.role !== 'tool' || !pending.delete(result.toolCallId)) break;
        after++;
      }
      if (pending.size || messages[after]?.role === 'tool') break;
      end = after;
    }
  }
  const first = messages.findIndex(runtime);
  const context = standingContext(messages.slice(first, last + 1).filter(runtime));
  return [
    ...prefix.slice(0, first),
    ...(context.standing ? [context.standing] : []),
    ...prefix.slice(first),
    ...messages.slice(last + 1, end),
    ...(context.current ? [context.current] : []),
    ...messages.slice(end)
  ];
}

function mapNativeModelParts(
  options: Pick<GenerateOptions, 'provider' | 'model' | 'messages' | 'tools' | 'system'>
) {
  let history: { text: string; entries: DriverTranscriptEntry[] } | undefined;
  const instructions: string[] = [];
  if (options.system !== undefined) instructions.push(options.system);
  const transcript: DriverTranscriptEntry[] = [];
  let previousOutputTokens: number | undefined;
  const interrupted = new Set<string>();
  for (const message of options.messages) {
    if (message.role === 'assistant' || message.source?.kind === 'user')
      previousOutputTokens = undefined;
    if (message.source?.kind === 'runtime-notice' && message.source.outputRecovery) {
      const recovery = message.source.outputRecovery;
      interrupted.add(recovery.afterMessageId);
      previousOutputTokens = recovery.previousOutputTokens;
    }
  }
  for (const message of messagesWithCurrentContext(options.messages, interrupted)) {
    const role = (message as { role?: unknown }).role;
    const blocks = contentBlocks(message);
    switch (role) {
      case 'system':
      case 'developer': {
        // System-prompt and developer text join the trusted instructions;
        // developer tool-change blocks are projection artifacts the runtime
        // should have consumed — reaching the adapter raw is a refusal.
        for (const block of blocks) {
          if (block.type === 'text') instructions.push(block.text);
          else if (block.type === 'tool-addition' || block.type === 'tool-removal')
            throw new UnsupportedContentError(block.type, 'developer');
          else throw new UnsupportedContentError(block.type, role);
        }
        break;
      }
      case 'user': {
        if (message.source?.kind === 'runtime-context' && message.source.form === 'snapshot') {
          const sections = message.source.sections;
          const marked = sections.filter((section) =>
            section.name.startsWith(SESSION_TRANSCRIPT_SECTION_PREFIX)
          );
          if (marked.length) {
            if (
              marked.length !== 1 ||
              blocks.length !== 1 ||
              blocks[0]?.type !== 'text' ||
              blocks[0].text !== joinContextSections(sections)
            )
              throw new Error('context_history_container_mismatch');
            const text = marked[0]!.text;
            history = { text, entries: readHistoryTranscript(text) };
            const remaining = joinContextSections(
              sections.filter((section) => section !== marked[0])
            );
            if (remaining) transcript.push({ role: 'user', content: remaining });
            break;
          }
        }
        transcript.push({ role: 'user', ...mapContent(blocks, 'user') });
        break;
      }
      case 'assistant': {
        if (message.id && interrupted.has(message.id)) {
          const partial = blocks
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('');
          if (partial.trim()) transcript.push({ role: 'assistant', content: partial });
          break;
        }
        const text: string[] = [];
        const reasoning: string[] = [];
        const toolCalls: DriverTranscriptToolCall[] = [];
        for (const block of blocks) {
          if (block.type === 'text') text.push(block.text);
          else if (block.type === 'tool-call')
            toolCalls.push({
              id: block.id,
              name: block.name,
              arguments: block.arguments
            });
          else if (block.type === 'image' || block.type === 'file') continue;
          else if (block.type === 'reasoning') {
            // Replay only to the route/model that produced this assistant turn.
            // Protocol adapters decide how this separate field is represented.
            if (
              message.source?.kind === 'model' &&
              message.source.provider === options.provider &&
              message.source.model === options.model
            )
              reasoning.push(block.text);
          } else throw new UnsupportedContentError(block.type, 'assistant');
        }
        transcript.push({
          role: 'assistant',
          ...mapContent(
            blocks.filter((block) => block.type !== 'tool-call' && block.type !== 'reasoning'),
            'assistant'
          ),
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(reasoning.length ? { reasoning: reasoning.join('') } : {})
        });
        break;
      }
      case 'tool': {
        const callId =
          (message as { toolCallId?: unknown }).toolCallId ??
          (message as { source?: { callId?: unknown } }).source?.callId;
        transcript.push({
          role: 'tool',
          ...mapContent(blocks, 'tool'),
          ...(typeof callId === 'string' ? { toolCallId: callId } : {}),
          ...(message.role === 'tool' && message.isError === true ? { isError: true } : {})
        });
        break;
      }
      default:
        throw new UnsupportedContentError(String(role), '(unknown role)');
    }
  }
  return {
    transcript,
    previousOutputTokens,
    history,
    tools: (options.tools ?? []).map((tool) => ({
      id: tool.name,
      description: tool.description,
      inputSchema: tool.parameters
    })),
    instructions
  };
}

function contentBlocks(message: unknown): readonly ContentBlock[] {
  const content = (message as { content?: unknown }).content;
  if (Array.isArray(content)) return content as ContentBlock[];
  return [];
}

/** Keep durable media references; the bound client resolves bytes under the Run principal. */
function mapContent(
  blocks: readonly ContentBlock[],
  role: string
): Pick<DriverTranscriptEntry, 'content' | 'contentParts'> {
  const parts: ModelContentPart[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push({ type: 'text', text: block.text });
    else if (block.type === 'reasoning' && role === 'tool') continue;
    else if (block.type === 'image' || block.type === 'file') {
      if (block.type === 'image' && block.offloaded) {
        parts.push({
          type: 'text',
          text: `Historical image unloaded. To show it, use ![caption](/api/v1/agent-attachments/download?attachmentId=${encodeURIComponent(block.attachment.attachmentId)}). Read the attachment only to inspect its contents.`
        });
        continue;
      }
      const mime = block.attachment.mimeType ?? 'application/octet-stream';
      parts.push({
        type:
          block.type === 'image'
            ? 'image'
            : mime.startsWith('audio/')
              ? 'audio'
              : mime.startsWith('video/')
                ? 'video'
                : 'file',
        source: {
          kind: 'attachment',
          attachmentId: block.attachment.attachmentId,
          mediaType: mime,
          byteSize: block.attachment.byteSize,
          name: block.attachment.name,
          ...(block.attachment.digest ? { digest: block.attachment.digest } : {})
        },
        name: block.attachment.name
      });
    } else throw new UnsupportedContentError(block.type, role);
  }
  return {
    content: parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(''),
    ...(parts.some((part) => part.type !== 'text') ? { contentParts: parts } : {})
  };
}

import {
  createContextPackManifest,
  mergeHistoryAdoptions,
  readHistoryTranscript,
  historyContentDigest,
  assertHistoryAdoption,
  attachmentReadGuidance,
  assertContextPackInput,
  validateModelDispatch,
  type AgentReferenceAssembly
} from '@keeco/agent-runtime';
