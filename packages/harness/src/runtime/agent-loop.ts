import { discardLegacyOutputContinuations } from './output-continuation.js';
import { planOutputRecovery } from '@keeco/contracts/language-protocol';
import { startHarnessTiming } from '../timings.js';
/**
 * Agent loop: the concrete driver factory — creates scoped loop agents,
 * publishes them through the agent/session registries, and owns their ordered
 * teardown; plus the loop machine itself (turn/step driving, durable inbox,
 * tool-call scheduling, assistant stream attempts, and the two loop-owned
 * surface projections).
 *
 * Adopted from deepseek-harness `dsh-agent-loop` (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see
 * docs/runtime/upstream-lock.json and docs/runtime/ADOPTION-MAP.md). KeeCo owns this
 * implementation; the phase machine (idle/maintenance/running with the
 * wake-latch and cancel-convergence protocol), the fused-ownership prepare()
 * with reverse memoized teardown, the interrupted-turn resume repair, the
 * inbox/tool-scheduler/stream semantics, and the config-driven startup loops
 * are preserved exactly.
 *
 * Recorded deviations (see ADOPTION-MAP):
 * - The upstream package's seven source files (index/agent/inbox/tool-calls/
 *   assistant-stream/runtime-context/constants) merge into this one module —
 *   the repo's single-declaration-point precedent (session.ts, agent.ts).
 * - The upstream `invariant.ts` companion is not absorbed (no invariants
 *   service is composed; the same deviation as agent.ts). The no-op
 *   `agent/status` transition check it provided is structurally guaranteed by
 *   the machine's single `setPhase` path comparing before emitting.
 * - zod projection validators become local `ProjectionSchema<T>` callables
 *   (the repo carries no zod; the session.ts recorded deviation).
 * - `Promise.withResolvers` becomes a hand-rolled deferred (repo TS lib is
 *   ES2023; the agent.ts deviation).
 * - `structuredClone` boundaries (resume's stored header, the request seed
 *   config) become `snapshotJsonValue` detachment (the models.ts/session.ts
 *   recorded deviation); the one `as unknown as` boundary cast follows the
 *   `snapshotSessionEvent` precedent.
 * - `using` declarations become explicit try/finally `Symbol.dispose()` calls
 *   (no `using` in the repo's runtime modules; identical synchronous
 *   idempotent disposal).
 * - Projection `init` is the local two-argument form `(header,
 *   inheritedEventCount)`; zero-argument implementations remain assignable.
 * - The `runtime-context` MessageSourceMap augmentation targets `./types.js`
 *   (single declaration point; upstream augmented the dsh-llm root).
 * - Persistent entity identities are minted by the trusted host via `@keeco/ids`.
 * - No default export: runtime modules are composed by the harness host, not
 *   loaded as loader plugins (the session.ts/agent.ts convention).
 */

import { Context, FiberState, Service } from '@keeco/cordis';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { Fiber } from '@keeco/cordis';
import type { Volatile } from '@keeco/cosmokit';
import z from '@keeco/schemastery';
import { agentEvents, assembleContextFor, hasFixedToolList } from './agent.js';
import { nativeModelBoundary } from '../model-input.js';
import { enforceToolFailureLimit } from './tool-failure-limit.js';
import type {
  Agent,
  AssistantStreamFrame,
  AgentEventDispatch,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  AgentStatus,
  CancelOptions,
  CreateAgentOptions,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
  PreStepDecision,
  RequestErrorAction,
  ResumeAgentOptions,
  SessionStartSource,
  TurnBoundaryProjection
} from './agent.js';
import {
  Session,
  SessionLogOffset,
  SessionPersistenceNotFoundError,
  SessionPreparation,
  canonicalHeader,
  headerEquals,
  interruptedTurnClosers,
  isReplacementSurfaceEvent
} from './session.js';
import type {
  EpochHeader,
  ProjectionDefinition,
  RequestContext,
  SessionEvent,
  SessionEventMap,
  SessionHandle,
  SessionHeader,
  SessionId,
  SessionPersistence,
  SessionProjectionRegistry,
  SessionSeq,
  SurfaceIntent,
  TurnEndReason
} from './session.js';
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  LlmError,
  LlmDispatchBlockedError,
  LlmInputRefreshRequired,
  LlmContextRecoveryRequired,
  modelResponseRoute,
  resolveRetryPolicy,
  markAgentLoopRequest
} from './models.js';
import type { AssistantStreamRecord, LlmCallConfig, PreparedLlmCall } from './models.js';
import {
  TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_RUNTIME_SCHEDULER,
  toolResultContext
} from './tools.js';
import type {
  ToolExecutionInput,
  ToolExecutionMode,
  ToolExecutionResult,
  ToolRunContext,
  ScheduledToolPreparation
} from './tools.js';
import {
  LlmAttemptId,
  ReasoningEffortId,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  errorChain,
  type SystemMessage,
  type UserMessage
} from './types.js';
import type {
  ContentBlock,
  ContextFormed,
  ContextSnapshotSection,
  FinishReason,
  GenerateOptions,
  Message,
  ReplayEnvelope,
  StreamChunk,
  TokenUsage,
  ToolCallBlock
} from './types.js';
import { joinContextSections, renderContextSections, renderPrompt } from './context.js';
import type { PromptAssembly } from './context.js';
import { createScope } from './scope.js';
import type { ScopeHandle } from './scope.js';
import { assertNever, brandString, deepFreeze, snapshotJsonValue } from './values.js';
import { newEntityId } from '@keeco/ids';

// ---------------------------------------------------------------------------
// Shared scheduler default
// ---------------------------------------------------------------------------

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10;

// ---------------------------------------------------------------------------
// Local replacements for the two ES2024/structuredClone boundaries
// ---------------------------------------------------------------------------

/** The `Promise.withResolvers` replacement (repo TS lib is ES2023). */
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Detach one lossless-JSON value for independent ownership (the
 * `structuredClone` boundary replacement; see `snapshotSessionEvent` for the
 * `as unknown as` precedent — a branded/interface target cannot be statically
 * proven from `JsonValue` even though the runtime guarantee holds).
 * @param value - the value to detach.
 * @param what - names the value in the refusal when it is not lossless JSON.
 * @returns the detached, unfrozen copy.
 */
function detachedJson<T>(value: T, what: string): T {
  const snapshot = snapshotJsonValue(value);
  if (snapshot === undefined) throw new Error(`${what} is not losslessly JSON-serializable`);
  return snapshot as unknown as T;
}

// ---------------------------------------------------------------------------
// Loop-owned session projections
// ---------------------------------------------------------------------------

/** Validate persisted turn-boundary state before it seeds a fold. */
function turnBoundaryProjectionSchema(value: unknown): TurnBoundaryProjection {
  if (value === null || typeof value !== 'object')
    throw new Error('turnBoundary state must be an object');
  const state = value as TurnBoundaryProjection;
  const seq = (label: string, candidate: unknown): void => {
    if (
      candidate !== null &&
      (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0)
    ) {
      throw new Error(`turnBoundary ${label} must be a nonnegative safe integer or null`);
    }
  };
  seq('openTurnStartSeq', state.openTurnStartSeq);
  seq('lastStepStartSeq', state.lastStepStartSeq);
  if (
    typeof state.lastTurn !== 'number' ||
    !Number.isSafeInteger(state.lastTurn) ||
    state.lastTurn < 0
  ) {
    throw new Error('turnBoundary lastTurn must be a nonnegative safe integer');
  }
  if (state.lastStepBoundary !== null) {
    if (state.lastStepBoundary === undefined || typeof state.lastStepBoundary !== 'object') {
      throw new Error('turnBoundary lastStepBoundary must be an object or null');
    }
    if (state.lastStepBoundary.kind !== 'start' && state.lastStepBoundary.kind !== 'end') {
      throw new Error('turnBoundary lastStepBoundary.kind must be "start" or "end"');
    }
    seq('lastStepBoundary.seq', state.lastStepBoundary.seq);
  }
  return state;
}

/** Host projection of agent turn and step boundaries. */
export const turnBoundaryProjectionDefinition = {
  key: 'turnBoundary',
  stateVersion: 2,
  stateSchema: turnBoundaryProjectionSchema,
  init: () => ({
    openTurnStartSeq: null,
    lastStepStartSeq: null,
    lastStepBoundary: null,
    lastTurn: 0
  }),
  apply: (state: TurnBoundaryProjection, event: SessionEvent): TurnBoundaryProjection => {
    switch (event.type) {
      case 'turn/start':
        return {
          ...state,
          openTurnStartSeq: event.seq,
          lastTurn: event.data.turn
        };
      case 'turn/end':
        return {
          ...state,
          openTurnStartSeq: null
        };
      case 'step/start':
        return {
          ...state,
          lastStepStartSeq: event.seq,
          lastStepBoundary: { kind: 'start', seq: event.seq }
        };
      case 'step/end':
        return {
          ...state,
          lastStepBoundary: { kind: 'end', seq: event.seq }
        };
      default:
        return state;
    }
  }
} satisfies ProjectionDefinition<'turnBoundary', TurnBoundaryProjection>;

/** Validate persisted inbox state before it seeds a fold (per-message shape is the fold's own guarantee). */
function inboxProjectionSchema(value: unknown): InboxState {
  if (value === null || typeof value !== 'object') throw new Error('inbox state must be an object');
  const state = value as Record<string, unknown>;
  for (const target of ['next-turn', 'next-step'] as const) {
    if (!Array.isArray(state[target])) throw new Error(`inbox "${target}" must be an array`);
  }
  return value as InboxState;
}

/** Standard fold that reconstructs pending input and rejects invalid durable splice history. */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxProjectionSchema,
  init: (): InboxState => ({ 'next-turn': [], 'next-step': [] }),
  apply(state: InboxState, event: SessionEvent): InboxState {
    if (event.type !== 'agent/inbox/spliced') return state;
    const splice = event.data;
    try {
      const inbox = state[splice.target];
      const removedCount = splice.removedCount ?? 0;
      if (
        !Number.isSafeInteger(splice.start) ||
        splice.start < 0 ||
        splice.start > inbox.length ||
        !Number.isSafeInteger(removedCount) ||
        removedCount < 0 ||
        splice.start + removedCount > inbox.length
      ) {
        throw new Error('invalid inbox splice');
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted);
      const ids = new Set<string>();
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);
        ids.add(message.id);
      }
      return splice.target === 'next-turn'
        ? { 'next-turn': next, 'next-step': state['next-step'] }
        : { 'next-turn': state['next-turn'], 'next-step': next };
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${String(event.seq)}`, {
        cause: error
      });
    }
  },
  wire: {
    // The wire value is the fold state itself: every pending message already
    // round-trips the session log as lossless JSON. Only the static type
    // narrows to the JSON-safe projection table entry (the recorded boundary
    // cast — UserMessage's source union cannot be statically proven JSON).
    viewSchema: inboxProjectionSchema as unknown as (value: unknown) => InboxWireState,
    view: (state: InboxState) => state as unknown as InboxWireState
  },
  stateVersion: 1
} satisfies ProjectionDefinition<'inbox', InboxState>;

// ---------------------------------------------------------------------------
// Runtime-context and system-prompt surface projections
// ---------------------------------------------------------------------------

declare module './types.js' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed;
    'runtime-notice': {
      kind: 'runtime-notice';
      version: 1;
      name: string;
      outputRecovery?: {
        afterMessageId: string;
        previousOutputTokens?: number;
        fromBoundarySeq?: number;
      };
    };
  }
}

const SOURCE = 'runtime-context';
const CLEARED = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.';

function isOwned(message: UserMessage): boolean {
  return message.source.kind === SOURCE;
}

function textOf(message: Message): string | undefined {
  const [block] = message.content;
  return message.content.length === 1 && block?.type === 'text' ? block.text : undefined;
}

/** One uncommitted system-prompt surface operation for request admission or reconciliation. */
export interface SystemPromptCommit {
  /** Rendered prompt or empty content: an empty head records no prompt; empty tails are dormant. */
  message: SystemMessage;
  /** `append` for a new system node, otherwise a replacement of one surviving system node. */
  intent: SurfaceIntent<'system/message'>;
}

/** The request-series facts one prompt decision is made under. */
export interface SystemPromptDecisionInput {
  /** Whether the prepared route for this attempt reads a later `system` message as the effective prompt. */
  inHistory: boolean;
  /**
   * Whether prompt admission must consolidate: a pre-step listener declared a
   * new series, the surface changed since the last request, or assembled tools
   * changed on a route without tool-update support.
   */
  startsSeries: boolean;
}

/** Committed events from the newest backward; the restore scans stop at the first match. */
function eventsNewestFirst(session: Session): readonly SessionEvent[] {
  return session.workingEvents().toReversed();
}

/**
 * Decides how a rendered system prompt reaches the surface without owning the
 * commit. The first prompt, even empty, reserves surface node 0.
 * A capable continuing series appends changed nonempty text after the
 * cached history. An incapable route, broken series, or cleared prompt instead
 * normalizes the first system node and empties later active nodes. Dormant empty
 * tails do not supply effective text or require repeated replacements.
 */
export class SystemPromptProjection {
  constructor(private readonly session: Session) {}

  /** The surviving `system/message` nodes in surface order. */
  private systemNodes(): { seq: SessionSeq; text: string | undefined }[] {
    const nodes: { seq: SessionSeq; text: string | undefined }[] = [];
    for (const seq of this.session.surface.nodes) {
      const event = this.session.eventAt(seq);
      if (event?.type !== 'system/message') continue;
      const content = event.data.message.content;
      const text = content.length === 0 ? '' : textOf(event.data.message);
      nodes.push({ seq, text });
    }
    return nodes;
  }

  /**
   * Reconcile effective text and retained nodes with the prepared route and series.
   * @param rendered - the fully rendered system prompt; `''` when none is active.
   * @param input - the route capability and series facts for this step.
   * @returns ordered per-node updates; an empty list means no update is needed.
   */
  project(rendered: string, input: SystemPromptDecisionInput): SystemPromptCommit[] {
    const nodes = this.systemNodes();
    const head = nodes[0];
    if (head === undefined) {
      return [{ message: createSystemMessage(rendered), intent: { surfaceOp: 'append' } }];
    }
    const latest = nodes.findLast((node) => node.text !== '') ?? head;
    if (!input.inHistory || input.startsSeries || rendered.length === 0) {
      const updates = nodes
        .slice(1)
        .filter((node) => node.text !== '')
        .map((node) => this.replace(node.seq, ''));
      if (head.text !== rendered) updates.push(this.replace(head.seq, rendered));
      return updates;
    }
    if (latest.text === rendered) return [];
    return [{ message: createSystemMessage(rendered), intent: { surfaceOp: 'append' } }];
  }

  private replace(seq: SessionSeq, text: string): SystemPromptCommit {
    return {
      message: createSystemMessage(text),
      intent: { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
    };
  }
}

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  private retained: { seq: SessionSeq; message: UserMessage } | null | undefined;

  /**
   * Restore projection state once, then follow authoritative session events.
   * @param ctx - agent-scoped event context.
   * @param session - session receiving projected messages.
   */
  constructor(ctx: Context, session: Session) {
    const surface = new Set(session.surface.nodes);
    for (const event of eventsNewestFirst(session)) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue;
      this.retained ??= null;
      if (surface.has(event.seq)) {
        this.retained = { seq: event.seq, message: event.data };
        break;
      }
    }

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return;
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, message: event.data };
      } else if (
        this.retained &&
        isReplacementSurfaceEvent(event) &&
        event.sourceEventSeqs?.includes(this.retained.seq) === true
      ) {
        this.retained = null;
      }
    });
  }

  /**
   * Create an uncommitted snapshot only when the retained value differs.
   * @param current - fully rendered dynamic context.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(current: string, sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    if (this.retained === undefined && current.length === 0) return;
    const snapshot = current.length === 0 ? CLEARED : current;
    const previous = this.retained?.message;
    if (previous && textOf(previous) === snapshot) {
      // Section identity can change the model roles even when the joined bytes match.
      const source = previous.source;
      const prior = source.kind === SOURCE && source.form === 'snapshot' ? source.sections : [];
      if (
        prior.length === sections.length &&
        prior.every(
          (section, i) => section.name === sections[i]!.name && section.text === sections[i]!.text
        )
      )
        return;
    }
    return createUserMessage({
      content: [{ type: 'text' as const, text: snapshot }],
      // The cleared marker has no contributions left to attribute.
      source:
        sections.length === 0 ? { kind: SOURCE } : { kind: SOURCE, form: 'snapshot', sections }
    });
  }
}

// ---------------------------------------------------------------------------
// Assistant stream attempts
// ---------------------------------------------------------------------------

/** Folds one model attempt into one compact stream plus ordered transient frames. */
export class AssistantStreamAttempt {
  private readonly accumulator = new AssistantStreamAccumulator();
  private readonly assembler = new BlockAssembler();
  private index = 0;
  private terminal = false;
  /** Attempt identity unique within this Agent lifecycle. */
  readonly attemptId: LlmAttemptId;

  /** Whether this started attempt has emitted its terminal frame. */
  get ended(): boolean {
    return this.terminal;
  }

  /**
   * @param sessionId - identity embedded only in the Agent-lifecycle-local attempt id.
   * @param attempt - attached-Session-local attempt counter.
   * @param nextRevision - allocates the next emitted frame revision.
   * @param turn - durable turn owning the request.
   * @param step - durable step owning the request.
   * @param emit - agent-scoped notification publisher.
   */
  constructor(
    sessionId: SessionId,
    attempt: number,
    private readonly nextRevision: () => number,
    readonly turn: number,
    readonly step: number,
    private readonly emit: (frame: AssistantStreamFrame) => void
  ) {
    this.attemptId = LlmAttemptId(`${sessionId}:${String(attempt)}`);
  }

  /** Publish the opening marker before the first delivered chunk. */
  start(): void {
    this.emit({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step
    });
  }

  /** Snapshot one chunk once, then feed durable compaction, assembly, and live publication. */
  push(chunk: StreamChunk): StreamChunk {
    const timed = this.accumulator.push({ time: Date.now(), chunk });
    this.assembler.push(timed.chunk);
    this.emit({
      type: 'chunk',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index++,
      time: timed.time,
      chunk: timed.chunk
    });
    return timed.chunk;
  }

  /**
   * Publish terminal settlement after the matching durable event commits.
   * @param eventType - durable settlement type.
   * @param append - synchronous durable append returning its committed seq.
   */
  settle(eventType: 'assistant/message' | 'assistant/attempt', append: () => SessionSeq): void {
    let seq: SessionSeq;
    try {
      seq = append();
    } catch (error: unknown) {
      this.abandon();
      throw error;
    }
    this.terminal = true;
    this.emit({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index,
      outcome: { kind: 'committed', eventType, seq }
    });
  }

  /** Publish abandonment when no durable attempt event can be committed. */
  abandon(): void {
    this.terminal = true;
    this.emit({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index,
      outcome: { kind: 'abandoned' }
    });
  }

  /** Exact compact stream for the final durable event. */
  get stream(): SessionEventMap['assistant/attempt']['stream'] {
    return [...this.accumulator.snapshot()] as AssistantStreamRecord[];
  }

  /** Canonical completed-message blocks from the same chunks. */
  blocks(): ContentBlock[] {
    return this.assembler.blocks();
  }

  /** Safe visible prefix when cancellation interrupts the attempt. */
  interruptedBlocks(): ContentBlock[] {
    return this.assembler.interruptedBlocks();
  }

  /** Latest adapter-reported usage in the stream. */
  get usage(): TokenUsage | undefined {
    return this.assembler.usage;
  }

  /** Terminal reason, defaulting to stop when the stream omitted one. */
  get finish(): FinishReason {
    return this.assembler.finish;
  }

  /** Replay state carried by the terminal finish record. */
  get replayState(): ReplayEnvelope | undefined {
    return this.assembler.replayState;
  }
}

// ---------------------------------------------------------------------------
// Tool-call scheduling
// ---------------------------------------------------------------------------

/** One tool call after argument parsing, ready to schedule. */
interface PlannedCall {
  block: ToolCallBlock;
  exec: ToolExecutionInput;
}

/** Settled dispatch awaiting model-order finalization. */
interface Slot {
  callSeq?: SessionSeq;
  exec: ToolRunContext;
  result: ToolExecutionResult;
  needsPost: boolean;
}

/** A stream may start a contiguous prefix of confirmed, non-interactive reads.
 * Admit in declaration order up to the existing parallel pool limit. At settlement the
 * ordinary scheduler takes the remaining batch, including its parallel pool.
 * Only dispatch is speculative. Result hooks, context, and session history
 * are consumed in model order after the authoritative model receipt. */
class StreamedToolReads {
  private readonly abort = new AbortController();
  private readonly confirmation = deferred<boolean>();
  private readonly signal: AbortSignal;
  private nextTool: number | undefined;
  private open = true;
  private blocked = false;
  private sawFinish = false;
  private readonly offered: ReadonlySet<string>;
  private readonly declarations: ToolCallBlock[] = [];
  private readonly jobs: Promise<Slot | undefined>[] = [];
  private admission = Promise.resolve(true);
  private admitted = 0;
  private failure?: { cause: unknown };

  constructor(
    private readonly ctx: Context,
    private readonly agent: Agent,
    request: GenerateOptions,
    signal: AbortSignal,
    private readonly recordCall: (block: ToolCallBlock) => SessionSeq
  ) {
    this.signal = AbortSignal.any([signal, this.abort.signal]);
    this.offered = new Set(request.tools?.map((tool) => tool.name));
  }

  observe(chunk: StreamChunk): void {
    if (chunk.type === 'finish') {
      this.sawFinish = true;
      this.open = false;
      return;
    }
    if (!this.open || this.blocked) return;
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      // Interleaved incomplete calls have no dispatchable ordered prefix.
      if (this.nextTool !== undefined) this.blocked = true;
      this.nextTool = chunk.index;
    }
    if (chunk.type !== 'block-end' || chunk.block.type !== 'tool-call') return;
    const block = chunk.block;
    if (
      this.nextTool !== chunk.index ||
      chunk.providerConfirmed !== true ||
      !this.offered.has(block.name) ||
      this.ctx.tools.get(block.name, this.agent)?.streamingRead !== true
    ) {
      this.blocked = true;
      return;
    }
    this.nextTool = undefined;
    if (this.declarations.some((prior) => prior.id === block.id))
      throw new Error('Model repeated a streamed tool call ID');
    const args = parseArguments(block.arguments);
    if (
      !block.arguments.trim() ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      this.jobs.length >= this.ctx.agentLoop.config.maxParallelToolCalls.get()
    ) {
      this.blocked = true;
      return;
    }
    this.declarations.push(block);
    const admission = deferred<boolean>();
    const job = this.admission
      .then(async (previousAllowed): Promise<Slot | undefined> => {
        if (!previousAllowed || !this.open || this.signal.aborted || this.failure) return;
        const read = await this.ctx.tools[TOOL_RUNTIME_SCHEDULER].streamRead(
          {
            agent: this.agent,
            callId: block.id,
            name: block.name,
            arguments: args,
            signal: this.signal
          },
          () => {
            this.admitted++;
            admission.resolve(true);
          },
          () => this.confirmation.promise
        );
        if (read)
          return {
            exec: read.exec,
            result: read.result.result,
            needsPost: read.result.kind === 'post-result'
          };
      })
      .catch((cause: unknown) => {
        this.failure ??= { cause };
        return undefined;
      })
      .finally(() => admission.resolve(false));
    this.jobs.push(job);
    this.admission = admission.promise;
  }

  async settle(calls: readonly ToolCallBlock[]): Promise<readonly Slot[]> {
    this.open = false;
    if (new Set(calls.map((block) => block.id)).size !== calls.length)
      throw new Error('Model repeated a tool call ID');
    if (
      this.declarations.length &&
      (!this.sawFinish ||
        this.declarations.some((block, index) => {
          const final = calls[index];
          return (
            final?.id !== block.id ||
            final.name !== block.name ||
            final.arguments !== block.arguments
          );
        }))
    )
      throw new Error('Final model response changed a streamed tool declaration');
    // Opening a later admission waits only for the earlier authorization gate,
    // never for its body. Record starts in declaration order before releasing
    // receipts; completion order may differ.
    await this.admission;
    this.checkFailure();
    const callSeqs = this.declarations.slice(0, this.admitted).map(this.recordCall);
    this.confirmation.resolve(true);
    const results = await Promise.all(this.jobs);
    this.checkFailure();
    return results.flatMap((slot, index) =>
      slot
        ? [{ ...slot, ...(callSeqs[index] !== undefined ? { callSeq: callSeqs[index] } : {}) }]
        : []
    );
  }

  private checkFailure(): void {
    if (this.failure) throw this.failure.cause;
  }

  async discard(): Promise<void> {
    this.open = false;
    this.abort.abort();
    this.confirmation.resolve(false);
    await Promise.all(this.jobs);
  }
}

/** One scheduler group outcome, including a drained cancellation. */
interface GroupOutcome {
  consumed: number;
  aborted: boolean;
  /** Whether any committed result carried `ToolExecutionResult.concludesTurn`. */
  concluded: boolean;
}

/**
 * Schedule one assistant step's tool calls by their live concurrency mode.
 * Ordinary completion and abort commit started-call results in order. Abort
 * drains them, records synthetic results for unstarted calls, and returns with
 * the signal still aborted after accepting started-call context through the
 * caller-supplied acceptor (the machine stages it in its next-step inbox for the
 * step boundary). An internal scheduler failure stops new dispatches, drains
 * already-started dispatches, and rejects with the first failure without
 * fabricating tool results. The committed step's AgentLoop driver boundary
 * supplies the initiating Agent that becomes each explicit
 * `ToolExecutionInput.agent`.
 *
 * @param ctx - loop context that owns the tool registry and carries the initiating Agent.
 * @param turn - current turn number.
 * @param step - current step number.
 * @param toolCalls - assistant calls in model order.
 * @param signal - abort signal shared by the step.
 * @param acceptContext - accepts committed result context for the next step boundary.
 */
export async function executeToolCalls(
  ctx: Context,
  turn: number,
  step: number,
  toolCalls: ToolCallBlock[],
  signal: AbortSignal,
  acceptContext: (context: UserMessage) => void,
  streamed: readonly Slot[] = []
): Promise<{ concluded: boolean }> {
  const agent = ctx.agents.requireInitiator();
  const { session } = agent;

  // Inputs are distinct because tools/execute wrappers may replace `exec.signal`.
  const planned: PlannedCall[] = toolCalls.map((block) => ({
    block,
    exec: {
      callId: block.id,
      name: block.name,
      arguments: parseArguments(block.arguments),
      agent,
      signal
    }
  }));

  let next = 0;
  let concluded = false;
  for (const slot of streamed) {
    const call = planned[next++]!;
    const seq = slot.callSeq ?? appendToolCall(session, turn, step, call.block);
    const result = await commitToolSlot(ctx, slot);
    appendToolResult(session, turn, step, call.block, result, seq);
    for (const context of result.additionalContexts ?? []) acceptContext(context);
    concluded ||= result.concludesTurn === true;
  }
  while (next < planned.length) {
    // Commit before classifying again so registry changes affect unstarted calls.
    const first = planned[next]!;
    const mode = ctx.tools.executionMode(first.exec).kind;
    const group = mode === 'parallel' ? planned.slice(next) : [first];
    const outcome = await runGroup(ctx, turn, step, group, mode, signal, acceptContext);
    next += outcome.consumed;
    concluded ||= outcome.concluded;
    if (outcome.aborted) {
      for (const call of planned.slice(next))
        appendSkippedToolCall(session, turn, step, call.block);
      return { concluded };
    }
  }
  return { concluded };
}

function commitToolSlot(ctx: Context, slot: Slot): Promise<ToolExecutionResult> {
  const scheduler = ctx.tools[TOOL_RUNTIME_SCHEDULER];
  return slot.needsPost
    ? scheduler.finalize(slot.exec, slot.result)
    : scheduler.finish(slot.exec, slot.result);
}

/** Parse model arguments, preserving invalid JSON as text and mapping empty input to `{}`. */
function parseArguments(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return raw;
  }
}

/**
 * Run one exclusive barrier or parallel pool. Later calls are reclassified
 * before start; an exclusive reclassification waits for the current pool to
 * drain and remains for the caller's next barrier. Results and contexts commit
 * in model order. Abort stops starts, drains and commits started calls, accepts
 * their contexts into the owning batch, records results for skipped calls, and
 * returns an aborted outcome. Scheduler failure drains dispatches without
 * committing synthetic recovery results.
 */
async function runGroup(
  ctx: Context,
  turn: number,
  step: number,
  group: PlannedCall[],
  mode: ToolExecutionMode['kind'],
  signal: AbortSignal,
  acceptContext: (context: UserMessage) => void
): Promise<GroupOutcome> {
  const { session } = ctx.agents.requireInitiator();
  const maxParallelToolCalls = ctx.agentLoop.config.maxParallelToolCalls.get();
  const slots: (Slot | undefined)[] = group.map(() => undefined);
  // Started slots retain their `tool/call` seq so the result can cite it.
  const callSeqs: Array<SessionSeq | undefined> = group.map(() => undefined);
  let nextToStart = 0;
  let committed = 0;
  let started = 0;
  let aborted: boolean = signal.aborted;
  let concluded = false;
  let schedulerFailure: { error: unknown } | undefined;
  const throwSchedulerFailure = (): void => {
    if (schedulerFailure !== undefined) throw schedulerFailure.error;
  };

  // `committed` advances only across contiguous model-order slots.
  const commitReady = async (): Promise<void> => {
    while (committed < group.length) {
      const slot = slots[committed];
      if (slot === undefined) break;
      const call = group[committed];
      const result = await commitToolSlot(ctx, slot);
      appendToolResult(session, turn, step, call!.block, result, callSeqs[committed]!);
      for (const context of result.additionalContexts ?? []) acceptContext(context);
      concluded ||= result.concludesTurn === true;
      committed++;
    }
  };

  const inFlight = new Map<number, Promise<number>>();
  // Questions reach the person one at a time, in model order.
  let questions: Promise<void> | undefined;
  const withdrawal = new AbortController();

  /** Resolves once the call is dispatched, settled, or waiting for a person's answer. */
  const startCall = async (index: number): Promise<void> => {
    const call = group[index]!;
    callSeqs[index] = appendToolCall(session, turn, step, call.block);
    started++;
    const asking = deferred<'asking'>();
    const answered = deferred<void>();
    const preparing = ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare(call.exec, {
      withdrawn: withdrawal.signal,
      async next() {
        const previous = questions;
        questions = answered.promise;
        asking.resolve('asking');
        await previous;
        return previous !== undefined;
      }
    });
    void preparing.then(
      () => answered.resolve(),
      () => answered.resolve()
    );
    const prepared = await Promise.race([preparing, asking.promise]);
    throwSchedulerFailure();
    if (prepared !== 'asking') return proceed(index, prepared);
    inFlight.set(
      index,
      preparing
        .then((decided) => {
          // Once another call has failed the group, nothing new may start.
          if (schedulerFailure !== undefined) return index;
          inFlight.delete(index);
          proceed(index, decided);
          return inFlight.get(index) ?? index;
        })
        .catch((error: unknown) => {
          schedulerFailure ??= { error };
          return index;
        })
    );
  };

  const proceed = (index: number, prepared: ScheduledToolPreparation): void => {
    switch (prepared.kind) {
      case 'dispatch': {
        const promise = ctx.tools[TOOL_RUNTIME_SCHEDULER].dispatch(prepared.exec).then(
          (outcome) => {
            slots[index] = {
              exec: prepared.exec,
              result: outcome.result,
              needsPost: outcome.kind === 'post-result'
            };
            return index;
          },
          (error: unknown) => {
            schedulerFailure ??= { error };
            return index;
          }
        );
        inFlight.set(index, promise);
        break;
      }
      case 'post-result':
        slots[index] = { exec: prepared.exec, result: prepared.result, needsPost: true };
        break;
      case 'final-result':
        slots[index] = { exec: prepared.exec, result: prepared.result, needsPost: false };
        break;
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(prepared, 'tool-call scheduler prepare result');
    }
  };

  const fillPool = async (): Promise<void> => {
    while (!aborted && nextToStart < group.length && inFlight.size < maxParallelToolCalls) {
      // Re-read later modes after ordered commits so registry changes can create a barrier.
      const nextCall = group[nextToStart]!;
      if (
        nextToStart > 0 &&
        mode === 'parallel' &&
        ctx.tools.executionMode(nextCall.exec).kind !== 'parallel'
      )
        break;
      await startCall(nextToStart);
      nextToStart++;
      throwSchedulerFailure();
      await commitReady();
      throwSchedulerFailure();
      // Abort may arrive while pre-execute awaits.
      if (signal.aborted) aborted = true;
    }
  };

  // Ordered pre-execute may await; only dispatch/body overlaps. A scheduler
  // failure stops new dispatches and reaches the turn boundary after every
  // already-started dispatch settles.
  try {
    await fillPool();
    while (inFlight.size > 0) {
      const settledIndex = await Promise.race(inFlight.values());
      inFlight.delete(settledIndex);
      throwSchedulerFailure();
      await commitReady();
      throwSchedulerFailure();
      // Abort may arrive while a tool or ordered commit awaits.
      if (signal.aborted) aborted = true;
      await fillPool();
    }
  } catch (error: unknown) {
    schedulerFailure ??= { error };
    withdrawal.abort(error);
    await Promise.allSettled(inFlight.values());
    throw schedulerFailure.error;
  }

  if (aborted) {
    // Started calls and accepted context settle first; every remaining model
    // call then receives an ordered synthetic result before the turn aborts.
    for (const call of group.slice(started)) appendSkippedToolCall(session, turn, step, call.block);
    return { consumed: group.length, aborted: true, concluded };
  }
  /* v8 ignore next -- unreachable: a non-aborted group commits every started call */
  if (committed !== started) throw new Error('tool-call scheduler: uncommitted settled calls');
  return { consumed: started, aborted: false, concluded };
}

/** Append the durable call/result pair for a model call skipped after cancellation. */
function appendSkippedToolCall(
  session: Session,
  turn: number,
  step: number,
  block: ToolCallBlock
): void {
  const callSeq = appendToolCall(session, turn, step, block);
  appendToolResult(
    session,
    turn,
    step,
    block,
    {
      content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
      isError: true,
      error: {
        message: 'tool call aborted before dispatch',
        info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH }
      }
    },
    callSeq
  );
}

/** Append a started call and return the event seq that its result must cite. */
function appendToolCall(
  session: Session,
  turn: number,
  step: number,
  block: ToolCallBlock
): SessionSeq {
  const event = session.append('tool/call', {
    turn,
    step,
    callId: block.id,
    name: block.name,
    arguments: block.arguments
  });
  return event.seq;
}

/** Append a model-ordered result linked to its call event. */
function appendToolResult(
  session: Session,
  turn: number,
  step: number,
  block: ToolCallBlock,
  result: ToolExecutionResult,
  callSeq: SessionSeq
): void {
  const message = createToolResultMessage({
    callId: block.id,
    content: toolResultContext(result),
    isError: result.isError
  });
  session.append(
    'tool/result',
    {
      turn,
      step,
      message,
      continuation: {
        version: 'native-tool-consumption-v1',
        contextIds: (result.additionalContexts ?? []).map((context) => context.id),
        concludesTurn: result.concludesTurn === true
      },
      ...(result.error?.info ? { error: result.error.info } : {}),
      // The tool's private presentation payload (e.g. a result-time diff),
      // persisted so a UI bridge reproduces the card on replay.
      ...(result.observation ? { observation: result.observation } : {}),
      ...(result.meta !== undefined ? { meta: result.meta } : {})
    },
    { surfaceOp: 'append', sourceEventSeqs: [callSeq] }
  );
}

// ---------------------------------------------------------------------------
// Driver-owned durable inbox
// ---------------------------------------------------------------------------

/**
 * Driver-owned durable Inbox implementation used by ReactLoopAgent and focused
 * provider tests.
 * @param projections - registry with the standard Inbox projection registered by AgentLoop.
 * @param session - session whose durable events store pending input.
 * @param dispatch - agent-scoped notifications for Inbox lifecycle events.
 */
export class ReactLoopInbox implements InboxContract {
  constructor(
    private readonly projections: SessionProjectionRegistry,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch
  ) {}

  /** Prompts awaiting individual turns. */
  get nextTurn(): readonly UserMessage[] {
    return this.current()['next-turn'];
  }

  /** Input awaiting the next step boundary. */
  get nextStep(): readonly UserMessage[] {
    return this.current()['next-step'];
  }

  /** Whether either pending-message list contains work. */
  get hasPending(): boolean {
    const state = this.current();
    return state['next-turn'].length > 0 || state['next-step'].length > 0;
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void {
    const continuations = [...this.nextStep, ...this.nextTurn].filter(
      (message) => message.source.kind === 'output-continuation'
    );
    if (continuations.length)
      this.session.append('surface/discarded', {
        messageIds: continuations.map((message) => message.id)
      });
    this.splice('next-step', 0, this.nextStep.length, []);
    this.splice('next-turn', 0, this.nextTurn.length, []);
  }

  /**
   * Remove and return the complete batch proposed for one step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false);
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false));
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn });
    return claimed;
  }

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.current()[target].length, 0, [message]);
  }

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   */
  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message]);
  }

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: import('./types.js').MessageId, newMessage: UserMessage): boolean {
    const location = this.locate(messageId);
    if (location === undefined) return false;
    this.splice(location.target, location.index, 1, [newMessage]);
    return true;
  }

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: import('./types.js').MessageId): boolean {
    const location = this.locate(messageId);
    if (location === undefined) return false;
    this.splice(location.target, location.index, 1, []);
    return true;
  }

  /**
   * Apply standard splice semantics and durably record the normalized result.
   * @param target - pending list to mutate.
   * @param start - splice position.
   * @param deleteCount - maximum number of messages to remove.
   * @param inserted - messages to insert at the resolved position.
   * @returns messages removed by the splice.
   */
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[]
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true);
  }

  /** Locate one pending identity across both owned lists. */
  private locate(
    messageId: import('./types.js').MessageId
  ): { target: InboxTarget; index: number } | undefined {
    const state = this.current();
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex((message) => message.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  }

  /** Read the current durable projection state. */
  private current(): InboxState {
    const state = this.projections.stateOf(this.session, 'inbox');
    if (state === undefined) {
      throw new Error(
        `agent "${this.session.id}" cannot read inbox state: its projection registration is not active`
      );
    }
    return state;
  }

  /** Commit one normalized mutation and publish its live events. */
  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean
  ): UserMessage[] {
    const state = this.current();
    const inbox = state[target];
    const truncatedStart = Math.trunc(start);
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart;
    const actualStart =
      offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length);
    const truncatedDeleteCount = Math.trunc(deleteCount);
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart
    );
    if (actualDeleteCount === 0 && inserted.length === 0) return [];
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted);
    const ids = new Set<string>();
    for (const message of target === 'next-turn'
      ? [...candidate, ...state['next-step']]
      : [...state['next-turn'], ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`);
      ids.add(message.id);
    }
    const outcome = discardRemoved && actualDeleteCount > 0 ? ('canceled' as const) : undefined;
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome })
    };
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount);
    const event = this.session.append('agent/inbox/spliced', splice);
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message });
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message });
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------
// The loop machine
// ---------------------------------------------------------------------------

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
      kind: 'maintenance';
      abort: AbortController;
      lastTurn: number;
      wakeRequested: boolean;
    }
  | {
      kind: 'running';
      abort: AbortController;
      turn: number;
      step: number;
      wakeRequested: boolean;
      initialTarget?: InboxTarget;
    };

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>;

type PreparedStep =
  | { kind: 'reject' }
  | {
      kind: 'enter';
      messages: UserMessage[];
      startsRequestSeries?: true;
      assembly: PromptAssembly;
      restoredSurfaceClaims?: ReadonlySet<string>;
    };

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config;
  const proposal = { ...header.config };
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort;
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens;
  return proposal;
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCauseLike | undefined {
  if (!signal.aborted) return undefined;
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCauseLike;
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind };
    case 'hook':
      return { kind: 'hook', reason: cause.reason };
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause);
  }
}

/** Local spelling of the session cancel-cause union (imported type alias). */
type AgentCancelCauseLike = import('./session.js').AgentCancelCause;

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly inbox: ReactLoopInbox;
  private phase: Phase;
  private activityDone: Promise<void> = Promise.resolve();
  /** A failed preparation must not acknowledge a restored durable claim. */
  private recoveringInputs = false;

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: ScopeHandle;
  readonly ctx: Context;

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch;

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false;
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number;
  private readonly runtimeContext: RuntimeContextProjection;
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0;
  private assistantAttemptCounter = 0;
  private readonly systemPrompt: SystemPromptProjection;
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>();
  private handoffWindow = false;
  private handoffTail: Promise<void> = Promise.resolve();
  private handoffActive = false;
  private readonly handoffWaiters = new Set<() => void>();
  private clearInboxAfterHandoff = false;

  async handoffInput<T>(
    task: () => Promise<T>,
    options?: { atBoundary: boolean; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<T> {
    const deadline = Date.now() + (options?.timeoutMs ?? 10_000);
    while (
      this.handoffActive ||
      (!options?.atBoundary && this.phase.kind !== 'idle' && !this.handoffWindow)
    ) {
      options?.signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('input_handoff_timeout');
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          this.handoffWaiters.delete(wake);
          options?.signal?.removeEventListener('abort', abort);
        };
        const wake = () => {
          cleanup();
          resolve();
        };
        const abort = () => {
          cleanup();
          reject(options?.signal?.reason);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('input_handoff_timeout'));
        }, remaining);
        this.handoffWaiters.add(wake);
        options?.signal?.addEventListener('abort', abort, { once: true });
        if (options?.signal?.aborted) abort();
      });
    }
    options?.signal?.throwIfAborted();
    this.handoffActive = true;
    const operation = Promise.resolve().then(task);
    const settled = (this.handoffTail = operation
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        this.handoffActive = false;
        if (this.clearInboxAfterHandoff) {
          this.clearInboxAfterHandoff = false;
          if (!this.session.writesBlocked) this.inbox.clear();
        }
        this.notifyHandoffs();
      }));
    try {
      return await operation;
    } finally {
      await settled;
    }
  }

  private notifyHandoffs(): void {
    for (const wake of this.handoffWaiters) wake();
    this.handoffWaiters.clear();
  }

  private async closeHandoffWindow(): Promise<void> {
    this.handoffWindow = false;
    await this.handoffTail;
  }

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration;
    this.dispatch = agentEvents(loopCtx, this);
    this.scope = createScope(loopCtx, this);
    this.ctx = this.scope.ctx;
    this.inbox = new ReactLoopInbox(this.ctx.sessionProjections, session, this.dispatch);
    /* v8 ignore next -- the loop registers its own turnBoundary unit, so the key is always present */
    const lastTurn =
      this.loopCtx.sessionProjections.stateOf(session, 'turnBoundary')?.lastTurn ?? 0;
    this.phase = { kind: 'idle', lastTurn };
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session);
    this.systemPrompt = new SystemPromptProjection(session);
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running';
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status;
    this.phase = next;
    if (next.kind === 'idle') this.notifyHandoffs();
    const status = this.status;
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status });
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort =
      wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted;
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target;
    this.inbox.splice(resolvedTarget, Infinity, 0, [message]);
    if (wakeup) this.wakeDriver(wakingAfterAbort);
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true);
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true);
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false);
  }

  cancel(cause: AgentCancelCauseLike, options: CancelOptions = {}): void {
    if (!options.keepInbox && !this.session.writesBlocked) {
      // Abort inference immediately, but do not race its durable closers or
      // queue deletion against an external accept transaction's reserved seq.
      if (this.handoffActive) this.clearInboxAfterHandoff = true;
      else this.inbox.clear();
      if (this.phase.kind !== 'idle') this.phase.wakeRequested = false;
    }
    if (this.phase.kind !== 'idle') this.phase.abort.abort(cause);
  }

  runMaintenance<T>(
    job: (signal: AbortSignal) => Promise<T>,
    options?: { readonly deferWake?: boolean }
  ): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`);
    const done = deferred<void>();
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false
    };
    this.setPhase(maintenance);
    this.activityDone = done.promise;
    return (async () => {
      try {
        return await job(maintenance.abort.signal);
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn });
        const cause = abortedCancelCause(maintenance.abort.signal);
        if (
          !options?.deferWake &&
          cause?.kind !== 'disposed' &&
          maintenance.wakeRequested &&
          this.inbox.hasPending
        )
          this.wakeDriver();
        done.resolve();
      }
    })();
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the `send` classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  resumePending(options?: { recoveringInputs?: boolean; nextStepOnly?: boolean }): void {
    if (options?.recoveringInputs) this.recoveringInputs = true;
    if (this.inbox.hasPending)
      this.wakeDriver(false, options?.nextStepOnly ? 'next-step' : 'next-turn');
  }

  private wakeDriver(wakeAfterAbort = false, initialTarget: InboxTarget = 'next-turn'): void {
    if (this.phase.kind !== 'idle') {
      // Latch live wakes too: turn() may already have checked an empty inbox
      // while kick() is still awaiting its final promise. At convergence only
      // a still-pending message can restart the driver, so work claimed by the
      // live driver cannot be executed twice. Disposal never latches.
      const reason = abortedCancelCause(this.phase.abort.signal);
      if (
        reason?.kind !== 'disposed' &&
        (reason === undefined || this.phase.kind === 'maintenance' || wakeAfterAbort)
      ) {
        this.phase.wakeRequested = true;
      }
      return;
    }
    const driver = deferred<void>();
    this.activityDone = driver.promise;
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      initialTarget,
      wakeRequested: false
    });
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject);
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>;
    let handoff: Promise<void>;
    do {
      await (activity = this.activityDone);
      await (handoff = this.handoffTail);
    } while (activity !== this.activityDone || handoff !== this.handoffTail);
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn;
    const step = this.phase.kind === 'running' ? this.phase.step : 0;
    this.dispatch.emit('agent/error', { turn, step, error });
    throw error;
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {
        /* advance the driver until it goes idle */
      }
    } catch {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase;
        const disposed = abortedCancelCause(this.phase.abort.signal)?.kind === 'disposed';
        this.setPhase({ kind: 'idle', lastTurn: turn });
        if (!disposed && wakeRequested && this.inbox.hasPending) this.wakeDriver();
      }
    }
  }

  private async preStep(
    target: InboxTarget,
    position: { turn: number; step: number }
  ): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running')
      throw new Error(`agent "${this.id}": pre-step outside running phase`);
    const signal = this.phase.abort.signal;
    const claimed = this.inbox.claim(target, position.turn);
    const end = startHarnessTiming('agent.preStep');
    try {
      // Reclaiming a durable input resumes its original execution position.
      // Moving it again would change sealed history after a tool or context
      // snapshot. Read canonical history so checkpoint eviction is harmless.
      const restoredSurfaceClaims = this.recoveringInputs
        ? new Set(
            (await this.session.readHistory()).flatMap((event) =>
              event.type === 'surface/claimed' ? event.data.messageIds : []
            )
          )
        : undefined;
      const revision = this.session.surface.replaceGeneration;
      let assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal));
      signal.throwIfAborted();
      const decision = await this.dispatch.waterfall(
        'agent/pre-step',
        { messages: claimed, ...position, signal },
        async (): Promise<PreStepDecision> => {
          // A checkpoint may have consumed a tool result that covered a reference fact.
          if (assembly.notices && this.session.surface.replaceGeneration !== revision) {
            assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal));
            signal.throwIfAborted();
          }
          const sections = renderContextSections(assembly);
          const context = this.runtimeContext.project(joinContextSections(sections), sections);
          return {
            kind: 'enter',
            messages: context === undefined ? claimed : [...claimed, context]
          };
        }
      );
      signal.throwIfAborted();
      if (decision.kind === 'reject') return decision;
      return { ...decision, assembly, ...(restoredSurfaceClaims ? { restoredSurfaceClaims } : {}) };
    } catch (cause) {
      if (this.recoveringInputs)
        throw new LlmDispatchBlockedError('recovered_input_preparation_failed', { cause });
      throw cause;
    } finally {
      this.recoveringInputs = false;
      end?.();
    }
  }

  /** Whether the assembled tool schemas differ from the logged request header's. */
  private toolsChanged(tools: PromptAssembly['tools']): boolean {
    const baseline = this.session.requestHeader();
    if (baseline === undefined) return false;
    return !headerEquals(baseline, canonicalHeader({ ...baseline, tools: [...tools] }));
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    await this.closeHandoffWindow();
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`));
    }
    const phase = this.phase;
    const { signal } = phase.abort;
    signal.throwIfAborted();
    const turn = phase.turn + 1;
    try {
      this.session.append('turn/start', { turn });
    } catch (error: unknown) {
      this.throwError(error);
    }
    phase.turn = turn;
    let turnEnds: TurnEndReason | null = null;
    let target: InboxTarget = phase.initialTarget ?? 'next-turn';
    delete phase.initialTarget;
    try {
      const block = await this.dispatch.serial('agent/turn-starting', { turn, signal });
      if (block) throw new LlmDispatchBlockedError(block.reason, { cause: block.cause });
      while (true) {
        signal.throwIfAborted();
        const step = phase.step + 1;
        const decision = await this.preStep(target, { turn, step });
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' };
          return false;
        }
        if (turnEnds && decision.messages.length === 0) break;
        // A removed waking message or an enter decision rewritten to empty
        // still owns the initial turn boundary, but it spends no model call.
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: 'completed' };
          return false;
        }
        signal.throwIfAborted();
        this.session.append('step/start', { turn, step });
        phase.step = step;
        try {
          turnEnds = await this.step(decision);
        } finally {
          this.session.append('step/end', { turn, step });
        }
        signal.throwIfAborted();
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal });
          signal.throwIfAborted();
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break;
        target = 'next-step';
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal);
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause };
        throw error;
      }
      // Every failure is structured: an `LlmError` keeps its facts, anything
      // else flattens to `errorChain` text under the `UNKNOWN` code.
      turnEnds =
        error instanceof LlmDispatchBlockedError
          ? { kind: 'blocked', reason: error.message }
          : {
              kind: 'error',
              error:
                error instanceof LlmError
                  ? error.failure
                  : { message: errorChain(error), code: 'UNKNOWN' }
            };
      this.throwError(error);
    } finally {
      // Only a normal completion may consume a wake latched while running.
      if (turnEnds?.kind !== 'completed') phase.wakeRequested = false;
      try {
        this.session.append('turn/end', { turn, reason: turnEnds! });
      } catch (error: unknown) {
        this.throwError(error);
      }
    }
    if (!this.inbox.hasPending) return false;
    phase.abort = new AbortController();
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false;
    phase.step = 0;
    return true;
  }

  private async step(
    decision: Extract<PreparedStep, { kind: 'enter' }>
  ): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running')
      throw new Error(`agent "${this.id}": step outside running phase`);
    const {
      turn,
      step,
      abort: { signal }
    } = this.phase;
    signal.throwIfAborted();

    let { assembly } = decision;
    let renderedPrompt = renderPrompt(assembly);
    let inputRefreshContinuation: object | undefined;
    let inputRefreshes = 0;
    let contextRecoveries = 0;
    let recoveryAttempt = 0;
    let firstAttempt = true;
    while (true) {
      const { config, preparedCall } = await this.prepareRequest(turn, step, signal);
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true;
      const commits = this.systemPrompt.project(renderedPrompt, {
        inHistory: preparedCall?.systemPromptUpdate === 'in-history',
        startsSeries:
          startsRequestSeries ||
          this.requestSurfaceGeneration !== this.session.surface.contentGeneration ||
          (preparedCall?.toolUpdate === undefined && this.toolsChanged(assembly.tools))
      });
      for (const { message, intent } of commits) {
        this.session.append('system/message', { turn, step, message }, intent);
      }
      if (firstAttempt) {
        const durableMessages = decision.messages.filter(
          (message) =>
            !decision.restoredSurfaceClaims?.has(message.id) &&
            ((message.source.kind === 'user' && message.source.inputId !== undefined) ||
              message.source.kind === 'host-recovery' ||
              message.source.kind === 'output-continuation')
        );
        if (durableMessages.length)
          this.session.append('surface/claimed', {
            messageIds: durableMessages.map((message) => message.id)
          });
        for (const message of decision.messages) {
          // P06 inputId-carrying inputs: the acceptRunInput transaction
          // already committed this message's `user/message` event (and the
          // bridge adopted it into the live log before splicing the inbox) —
          // appending here would duplicate it in the surface and the stored
          // log. Messages without a durable input identity keep the
          // append-at-step-commit shape.
          if (
            (message.source.kind === 'user' && message.source.inputId !== undefined) ||
            message.source.kind === 'host-recovery' ||
            message.source.kind === 'output-continuation'
          )
            continue;
          this.session.append('user/message', message, { surfaceOp: 'append' });
        }
      }
      firstAttempt = false;
      const request = this.buildRequest(
        config,
        preparedCall,
        assembly.tools,
        { turn, step },
        startsRequestSeries,
        signal,
        assembly,
        inputRefreshContinuation
      );
      inputRefreshContinuation = undefined;
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => {
          this.dispatch.emit('agent/assistant-stream', { frame });
        }
      );
      const streamReads = () =>
        new StreamedToolReads(this.loopCtx, this, request, signal, (block) =>
          appendToolCall(this.session, turn, step, block)
        );
      let streamed = streamReads();
      let started = false;
      let toolStarted = false;
      try {
        this.handoffWindow = true;
        this.notifyHandoffs();
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);
        signal.throwIfAborted();
        live.start();
        started = true;
        for await (const chunk of stream) {
          signal.throwIfAborted();
          if (chunk.type === 'stream-reset') {
            toolStarted = false;
            // Reads of the discarded response settle before a replacement can start its own.
            await streamed.discard();
            signal.throwIfAborted();
            streamed = streamReads();
          }
          if (
            chunk.type === 'tool-call-delta' ||
            (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
            (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
          )
            toolStarted = true;
          streamed.observe(live.push(chunk));
        }
        await this.closeHandoffWindow();
        signal.throwIfAborted();
      } catch (error: unknown) {
        await streamed.discard();
        await this.closeHandoffWindow();
        if (!started) throw error;
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks();
            if (content.length > 0) {
              live.settle(
                'assistant/message',
                () =>
                  this.session.append(
                    'assistant/message',
                    {
                      turn,
                      step,
                      message: createAssistantMessage({
                        content,
                        source: {
                          ...modelResponseRoute(request),
                          ...(live.replayState === undefined
                            ? {}
                            : { replayState: live.replayState })
                        }
                      }),
                      interrupted: true,
                      ...(live.usage === undefined ? {} : { usage: live.usage }),
                      stream: live.stream
                    },
                    { surfaceOp: 'append' }
                  ).seq
              );
            } else {
              live.settle(
                'assistant/attempt',
                () =>
                  this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq
              );
            }
          } else {
            live.settle(
              'assistant/attempt',
              () =>
                this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq
            );
          }
        } catch (settlementError: unknown) {
          /* eslint-disable preserve-caught-error -- the outer-scope stream failure is the root cause; the caught settlement failure is already carried in errors[]. */
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error }
          );
          /* eslint-enable preserve-caught-error */
        }
        let refresh = false;
        if (error instanceof LlmInputRefreshRequired && !signal.aborted && inputRefreshes < 2) {
          inputRefreshes++;
          inputRefreshContinuation = error.continuation;
          refresh = true;
        } else if (
          error instanceof LlmContextRecoveryRequired &&
          !signal.aborted &&
          contextRecoveries < 2
        ) {
          const before = this.session.surface.replaceGeneration;
          const reduced = await error.reduce(signal);
          signal.throwIfAborted();
          if (reduced && this.session.surface.replaceGeneration > before) {
            contextRecoveries++;
            refresh = true;
          }
        }
        if (refresh) {
          try {
            assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal));
            signal.throwIfAborted();
            const sections = renderContextSections(assembly);
            const context = this.runtimeContext.project(joinContextSections(sections), sections);
            if (context) this.session.append('user/message', context, { surfaceOp: 'append' });
            renderedPrompt = renderPrompt(assembly);
          } catch (cause) {
            throw new LlmDispatchBlockedError('model_input_refresh_assembly_failed', { cause });
          }
          continue;
        }
        throw error;
      }
      try {
        const finish = live.finish;
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          await streamed.discard();
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq
          );
          const action = await this.dispatch.waterfall(
            'agent/request-error',
            {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal
            },
            () => Promise.resolve<RequestErrorAction>(undefined)
          );
          signal.throwIfAborted();
          const retryPolicy =
            preparedCall?.retryPolicy ?? resolveRetryPolicy(undefined, 'agent/request-error');
          if (
            action?.kind !== 'retry' ||
            (retryPolicy.mode === 'normal' && recoveryAttempt >= retryPolicy.maxRetries)
          )
            throw new LlmError(finish.failure.message, finish.failure.code, finish.failure);
          recoveryAttempt++;
          continue;
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            ...modelResponseRoute(request),
            ...(live.replayState !== undefined ? { replayState: live.replayState } : {})
          }
        });
        live.settle(
          'assistant/message',
          () =>
            this.session.append(
              'assistant/message',
              {
                turn,
                step,
                message,
                ...(live.usage === undefined ? {} : { usage: live.usage }),
                stream: live.stream
              },
              { surfaceOp: 'append' }
            ).seq
        );
        if (finish.kind === 'max-tokens') {
          await streamed.discard();
          signal.throwIfAborted();
          if (this.inbox.nextStep.length || this.inbox.nextTurn.length)
            return { kind: 'max-tokens' };
          // Compaction can retire a reminder from the prompt, but cannot grant another retry.
          const events = this.session.workingEvents();
          const current = events.slice(
            events.findLastIndex(
              (event) => event.type === 'user/message' && event.data.source.kind === 'user'
            ) + 1
          );
          const partialText = message.content
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('');
          const recovery = planOutputRecovery({
            attempts: current
              .slice(
                current.findLastIndex(
                  (event) => event.type === 'tool/result' && !event.data.message.isError
                ) + 1
              )
              .filter(
                (event) =>
                  event.type === 'user/message' &&
                  event.data.source.kind === 'runtime-notice' &&
                  !!event.data.source.outputRecovery
              ).length,
            partialText,
            hasToolCall: toolStarted,
            // Reads leave nothing to repeat. Any other earlier call might have an effect.
            priorEffect: current.some(
              (event) =>
                event.type === 'tool/call' &&
                this.ctx.tools.get(event.data.name, this)?.sideEffect !== 'none'
            ),
            completionTokens: live.usage?.outputTokens
          });
          if (recovery) {
            const { instruction, ...budget } = recovery;
            this.session.append(
              'user/message',
              createUserMessage({
                source: {
                  kind: 'runtime-notice',
                  version: 1,
                  name: 'output-recovery',
                  outputRecovery: {
                    afterMessageId: message.id,
                    ...(partialText.trim() && !toolStarted && request.requestBoundary
                      ? { fromBoundarySeq: request.requestBoundary.seq }
                      : {}),
                    ...budget
                  }
                },
                content: [{ type: 'text', text: instruction }]
              }),
              { surfaceOp: 'append' }
            );
            return null;
          }
          return { kind: 'max-tokens' };
        }

        const toolCalls = message.content.filter((block) => block.type === 'tool-call');
        const reads = await streamed.settle(toolCalls);
        if (toolCalls.length === 0) return { kind: 'completed' };
        const { concluded } = await executeToolCalls(
          this.loopCtx,
          turn,
          step,
          toolCalls,
          signal,
          (context) => this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context]),
          reads
        );
        signal.throwIfAborted();
        if (!concluded) enforceToolFailureLimit(this.session, { turn, step }, signal);
        return concluded ? { kind: 'completed' } : null;
      } catch (error: unknown) {
        await streamed.discard();
        if (!live.ended) live.abandon();
        throw error;
      }
    }
  }

  /** Resolve request config and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    signal: AbortSignal
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }> {
    const { session } = this;

    // A loop instance starts from its declared route, restoring only an explicit
    // effort owned by that exact model. Later steps re-resolve marked defaults.
    const persistedHeader = session.requestHeader();
    const persistedConfig = persistedHeader?.config;
    const route = { provider: this.options.provider ?? '', model: this.options.model ?? '' };
    const persistedReasoningEffort =
      persistedConfig?.provider === route.provider &&
      persistedConfig.model === route.model &&
      persistedHeader?.adapterDefaults?.reasoningEffort !== true
        ? persistedConfig.reasoningEffort
        : undefined;
    const reasoningEffort = this.options.reasoningEffort ?? persistedReasoningEffort;
    const maxTokens = this.options.maxTokens;
    const seedConfig = deepFreeze(
      detachedJson(
        this.requestHeaderLogged
          ? requestProposal(persistedHeader!)
          : {
              ...route,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
              ...(maxTokens === undefined ? {} : { maxTokens })
            },
        'request seed config'
      )
    );
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request',
      { turn, step, signal },
      () => Promise.resolve(seedConfig)
    );
    signal.throwIfAborted();
    if (!proposedConfig.provider || !proposedConfig.model) {
      throw new Error(
        `agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`
      );
    }
    let config: LlmCallConfig;
    let preparedCall: PreparedLlmCall | undefined;
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(
        proposedConfig,
        signal,
        hasFixedToolList(this) ? { toolUpdate: 'in-history' } : {}
      );
      config = preparedCall.config;
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error;
      config = proposedConfig;
    }
    signal.throwIfAborted();
    return { config, ...(preparedCall === undefined ? {} : { preparedCall }) };
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
    assembly: PromptAssembly,
    inputRefreshContinuation?: object
  ): GenerateOptions {
    const { session } = this;
    const surfaceGeneration = session.surface.contentGeneration;
    const header = canonicalHeader({
      config,
      ...(preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults }),
      ...(tools.length > 0 ? { tools } : {})
    });
    const baseline = this.session.requestHeader();
    const startsSeries = startsRequestSeries || this.requestSurfaceGeneration !== surfaceGeneration;
    let headerSeq: SessionSeq | undefined;
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...(startsSeries ? { startsSeries: true } : {})
      }).seq;
      this.requestHeaderLogged = true;
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...(startsSeries ? { startsSeries: true } : {})
      }).seq;
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' });
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map((tool) => tool.name));
      const currentNames = new Set(tools.map((tool) => tool.name));
      const additions = tools
        .filter((tool) => !previousNames.has(tool.name))
        .map((tool) => ({ type: 'tool-addition' as const, toolName: tool.name }));
      const removals = (baseline.tools ?? [])
        .filter((tool) => !currentNames.has(tool.name))
        .map((tool) => ({ type: 'tool-removal' as const, toolName: tool.name }));
      if (additions.length > 0 || removals.length > 0) {
        session.append(
          'developer/message',
          {
            ...position,
            message: createDeveloperMessage({
              source: { kind: 'tool-registry' },
              content: [...additions, ...removals]
            }),
            ...(additions.length > 0 ? { headerSeq } : {})
          },
          { surfaceOp: 'append' }
        );
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration;

    const contextWindow = preparedCall?.context?.contextWindow;
    const systemPromptUpdate = preparedCall?.systemPromptUpdate;
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate })
    };
    const previousContext = session.requestContext();
    if (
      previousContext?.provider !== requestContext.provider ||
      previousContext.model !== requestContext.model ||
      previousContext.contextWindow !== requestContext.contextWindow ||
      previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate
    ) {
      session.append('request/context', requestContext);
    }
    signal.throwIfAborted();

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header);
    // Accepted durable messages enter the surface before their inbox claim.
    // A queued followup must not be executed by this step and again next turn.
    const pending = new Set(
      [...this.inbox.nextTurn, ...this.inbox.nextStep].map((message) => message.id)
    );
    const boundaryMessages = session.deriveMessages().filter((message) => !pending.has(message.id));
    const events = session.workingEvents();
    const boundary = nativeModelBoundary(
      events,
      new Set(boundaryMessages.map((message) => String(message.id)))
    );
    // Pre-step compaction may have removed a reminder since prompt assembly.
    if (assembly.notices) {
      for (const { name, text } of assembly.notices(boundaryMessages, events, boundary?.seq)) {
        const message = createUserMessage({
          source: { kind: 'runtime-notice', version: 1, name },
          content: [{ type: 'text', text }]
        });
        const event = session.append('user/message', message, { surfaceOp: 'append' });
        boundaryMessages.push(event.data);
      }
    }
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue;
      deepFreeze(message);
      this.frozenMessages.add(message);
    }
    Object.freeze(boundaryMessages);
    const request = markAgentLoopRequest(
      Object.freeze({
        ...header.config,
        messages: boundaryMessages,
        toolHistory: session.toolHistory(),
        ...(header.tools !== undefined ? { tools: header.tools } : {}),
        sessionId: this.session.id,
        ...(boundary ? { requestBoundary: boundary } : {}),
        ...(assembly.validate ? { beforeDispatch: assembly.validate } : {}),
        ...(assembly.evidence ? { contextEvidence: assembly.evidence } : {}),
        ...(inputRefreshContinuation ? { inputRefreshContinuation } : {}),
        signal
      })
    );
    return request;
  }
}

// ---------------------------------------------------------------------------
// Factory-level ownership and the AgentLoop service
// ---------------------------------------------------------------------------

/** Fiber states that cannot own or serve a new lifecycle. */
const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  FiberState.UNLOADING,
  FiberState.DISPOSED,
  FiberState.FAILED
]);

/** Factory-level ownership: live agent teardowns plus config startup work. */
class FactoryOwnership {
  private accepting = true;
  private readonly teardown = new AbortController();
  private readonly inactive = deferred<void>();
  private readonly liveAgents = new Set<() => Promise<void>>();
  private startupTasks = new Set<Promise<void>>();

  constructor(private readonly fiber: Fiber) {}

  /** Aborts (reason: `agent loop is not active` error) when factory teardown begins. */
  get signal(): AbortSignal {
    return this.teardown.signal;
  }

  isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state);
  }

  /** Track one live agent's shared teardown until it has run. */
  track(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose);
    return () => {
      this.liveAgents.delete(dispose);
    };
  }

  /** Join config startup work that begins before an agent exists. */
  trackStartup(job: Promise<void>): void {
    this.startupTasks.add(job);
    const forget = () => {
      this.startupTasks.delete(job);
    };
    void job.then(forget, forget);
  }

  /** Join one public create/resume continuation; factory dispose awaits its settlement. */
  trackWrapper(job: Promise<unknown>): void {
    this.trackStartup(
      job.then(
        () => undefined,
        () => undefined
      )
    );
  }

  /** Resolve `task`, or stop waiting when factory teardown begins. */
  async waitWhileActive(job: Promise<void>): Promise<void> {
    await Promise.race([job, this.inactive.promise]);
  }

  async dispose(): Promise<void> {
    this.accepting = false;
    this.teardown.abort(new Error('agent loop is not active'));
    this.inactive.resolve();
    await Promise.all([...[...this.liveAgents].map((dispose) => dispose()), ...this.startupTasks]);
  }
}

/** Await `operation`, or throw the signal's reason as soon as it aborts. */
async function raceAbort<T>(
  operation: PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId
): Promise<T> {
  const toAbortError = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  if (signal.aborted) throw toAbortError();
  const aborted = deferred<never>();
  const listener = (): void => {
    aborted.reject(toAbortError());
  };
  signal.addEventListener('abort', listener, { once: true });
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}

/** Start an abortable operation and release a value that arrives after cancellation. */
async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned?: (value: T) => void
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  }
  const pending = Promise.resolve().then(operation);
  try {
    return await raceAbort(pending, signal, id);
  } catch (error: unknown) {
    if (signal.aborted && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined);
    }
    throw error;
  }
}

/** Reject an output-token cap that cannot be represented exactly on the request wire. */
function assertAgentOptions(options: AgentOptions): void {
  if (
    options.maxTokens !== undefined &&
    (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)
  ) {
    throw new TypeError('agent maxTokens must be a positive safe integer');
  }
}

/** One session's owned write handle plus the count of events already stored through it. */
interface StoredSession {
  readonly handle: SessionHandle;
  storedCount: number;
}

/** Prepared-but-unpublished agent resources sharing one memoized teardown. */
interface PreparedAgent {
  agent: ReactLoopAgent;
  /** Aborts when the factory unloads, the caller cancels, or teardown begins — ends any setup await. */
  signal: AbortSignal;
  /** Enter both registries and await creation listeners. */
  publish(source: SessionStartSource): Promise<AgentHandle>;
  /** Reverse teardown: stop the machine, unregister, unwind the scope. Memoized. */
  dispose(): Promise<void>;
}

declare module '@keeco/cordis' {
  interface Context {
    agentLoop: AgentLoop;
    /**
     * Launcher-owned exact session identities for configured agents, keyed by
     * the agent's config `id` and set with `ctx.provide()` before any Loader
     * entry mounts (see {@link CONFIGURED_AGENT_IDENTITIES_KEY}). A launcher
     * owns identity because only it knows whether the session already exists,
     * while the `cordis.yml` row keeps the model route as ordinary patchable
     * config. An entry with no matching key keeps its configured identity.
     */
    configuredAgentIdentities?: ConfiguredAgentIdentities;
  }
  interface Events {
    /**
     * A declarative agent entry failed before it could publish a live agent.
     * Consumers that buffer work for the configured identity use this
     * transient signal to reject that work instead of waiting forever. Normal
     * factory teardown suppresses failures from the cancelled startup attempt.
     * @param payload.sessionId - exact shared agent/session identity that failed startup.
     * @param payload.error - persistence, setup, or publication failure.
     * @mode emit
     */
    'agent-loop/config-start-failed'(payload: { sessionId: SessionId; error: unknown }): void;
  }
}

/**
 * One launcher-selected session identity for a configured agent. `resume`
 * distinguishes rehydrating existing persisted history from creating the
 * session fresh under that exact id, which the two config keys express as
 * `resumeSessionId` and `sessionId`.
 */
export interface LauncherAgentIdentity {
  /** Exact session id to create fresh or resume. */
  id: SessionId;
  /** Resume existing persisted history instead of creating the session fresh. */
  resume: boolean;
}

/** Launcher-selected identities keyed by the configured agent's `id`. */
export type ConfiguredAgentIdentities = Readonly<Record<string, LauncherAgentIdentity>>;

/**
 * Context key a launcher sets before any Loader entry mounts
 * (`ctx.provide(CONFIGURED_AGENT_IDENTITIES_KEY, identities)`) to fix
 * configured agents' session identities without a config key, so an overlay
 * repointing the row's model route cannot drop them.
 */
export const CONFIGURED_AGENT_IDENTITIES_KEY = 'configuredAgentIdentities';

/**
 * Apply launcher-owned identities over the configured agents, replacing both
 * identity keys for every entry the launcher named so a config-supplied
 * identity can never survive alongside a launcher-supplied one.
 * @param agents - the configured agent entries.
 * @param identities - launcher identities keyed by configured agent `id`, or `undefined`.
 * @returns the entries with launcher-owned identities applied.
 */
function applyLauncherIdentities(
  agents: Config['agents'],
  identities: ConfiguredAgentIdentities | undefined
): Config['agents'] {
  if (identities === undefined) return agents;
  return agents.map((agent) => {
    const identity = identities[agent.id];
    if (identity === undefined) return agent;
    const { sessionId: _sessionId, resumeSessionId: _resumeSessionId, ...rest } = agent;
    return identity.resume
      ? { ...rest, resumeSessionId: identity.id }
      : { ...rest, sessionId: identity.id };
  });
}

/** Agent-loop plugin configuration. */
export interface Config {
  /**
   * Maximum parallel-safe calls in flight per agent step. `1` is serial;
   * omission defaults to {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS}.
   */
  maxParallelToolCalls: Volatile<number>;
  /** Agents created or resumed at plugin startup. */
  agents: (AgentOptions & {
    /** Stable config label used in logs and as the fresh combined-id prefix. */
    id: string;
    /** Optional stable identity; remounts resume its materialized history, while first use creates it fresh. */
    sessionId?: SessionId;
    /** Optional workspace for a fresh session. */
    cwd?: string;
    /** Persisted session to resume instead of creating a fresh session. */
    resumeSessionId?: SessionId;
  })[];
}

/** Reject self-contained identity conflicts before any configured agent starts. */
function validateConfiguredAgents(agents: Config['agents']): void {
  const exactIdentities = new Map<SessionId, string>();
  for (const { id, sessionId, resumeSessionId } of agents) {
    const hasResumeId = resumeSessionId !== undefined && resumeSessionId !== '';
    if (sessionId !== undefined && hasResumeId) {
      throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`);
    }
    const exactIdentity = hasResumeId ? resumeSessionId : sessionId;
    if (exactIdentity === undefined) continue;
    const firstId = exactIdentities.get(exactIdentity);
    if (firstId !== undefined) {
      throw new Error(
        `agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`
      );
    }
    exactIdentities.set(exactIdentity, id);
  }
}

/** Concrete agent factory and driver service. */
export class AgentLoop extends Service implements AgentFactory {
  private coldRestores = 0;
  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections'];

  /** Runtime schema for declarative agents. */
  static Config: z<{ agents?: Config['agents']; maxParallelToolCalls?: number }, Config> = z.object(
    {
      maxParallelToolCalls: z
        .number()
        .step(1)
        .min(1)
        .default(DEFAULT_MAX_PARALLEL_TOOL_CALLS)
        .volatile(),
      agents: z
        .array(
          z.object({
            id: z.string().required(),
            sessionId: z.string().min(1),
            provider: z.string(),
            model: z.string(),
            reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
            maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
            cwd: z.string(),
            resumeSessionId: z.string()
          })
        )
        .default([])
    }
  ) as z<{ agents?: Config['agents']; maxParallelToolCalls?: number }, Config>;

  /** Validated configuration owned by the agent-loop service. */
  readonly config: Config;
  private readonly ownership: FactoryOwnership;
  /** Plain holder prevents Cordis from re-tracing the factory's dependency context through a caller shadow. */
  private readonly runtime: { ctx: Context };

  constructor(ctx: Context, config: Config) {
    super(ctx, 'agentLoop');

    this.config = {
      agents: applyLauncherIdentities(config.agents, ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),
      maxParallelToolCalls: config.maxParallelToolCalls
    };
    validateConfiguredAgents(this.config.agents);
    // Register only after every config validation above has passed, so a
    // rejected constructor leaves no projection unit behind.
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition);
    ctx.sessionProjections.register(inboxProjectionDefinition);
    this.ownership = new FactoryOwnership(ctx.fiber);
    this.runtime = { ctx };
    ctx.effect(() => () => this.ownership.dispose(), 'agentLoop.transactions()');
    ctx.effect(() => ctx.agents.setFactory(this), 'agentLoop.setFactory()');
    ctx.systemPrompt.variable('provider', (context) => context.agent?.options.provider);
    ctx.systemPrompt.variable('model', (context) => context.agent?.options.model);
    ctx.systemPrompt.variable('cwd', (context) => context.agent?.session.header.cwd);

    for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {
      const meta = cwd === undefined ? {} : { cwd };
      if (resumeSessionId === undefined || resumeSessionId === '') {
        const configuredId = sessionId ?? brandString<SessionId>(newEntityId());
        const persistence = sessionId === undefined ? undefined : ctx.get('sessionPersistence');
        if (persistence === undefined) {
          const startup = this.create(configuredId, options, meta).then(
            () => undefined,
            (error: unknown) => {
              this.reportConfiguredStartupFailure(id, 'restore', configuredId, error);
            }
          );
          this.ownership.trackStartup(startup);
        } else {
          const startup = this.restoreOrCreateConfigured(
            ctx,
            persistence,
            configuredId,
            options,
            meta
          ).catch((error: unknown) => {
            this.reportConfiguredStartupFailure(id, 'restore', configuredId, error);
          });
          this.ownership.trackStartup(startup);
        }
        continue;
      }
      ctx.effect(() => {
        const fiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
          void this.resumeWith(ctx, childCtx.sessionPersistence, {
            resumeSessionId,
            agentOptions: options
          }).catch((error: unknown) => {
            this.reportConfiguredStartupFailure(id, 'resume', resumeSessionId, error);
          });
        });
        return fiber.dispose;
      }, `agentLoop.resume(${id})`);
    }
  }

  /** Report a contained declarative-start failure to identity-bound consumers. */
  private reportConfiguredStartupFailure(
    configId: string,
    action: 'restore' | 'resume',
    sessionId: SessionId,
    error: unknown
  ): void {
    if (!this.ownership.isActive()) return;
    this.ctx.logger.warn(
      `agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`
    );
    const args: unknown[] = ['agent-loop/config-start-failed', { sessionId, error }];
    for (const callback of this.ctx.events.dispatch('emit', args)) {
      try {
        const returned: unknown = callback(...args);
        void Promise.resolve(returned).catch((listenerError: unknown) => {
          this.ctx.logger.warn(
            `agent "${configId}": config-start-failed listener rejected: ${errorChain(listenerError)}`
          );
        });
      } catch (listenerError: unknown) {
        this.ctx.logger.warn(
          `agent "${configId}": config-start-failed listener threw: ${errorChain(listenerError)}`
        );
      }
    }
  }

  /** Restore a materialized exact config identity on remount, or create it on first use. */
  private async restoreOrCreateConfigured(
    ownerCtx: Context,
    persistence: SessionPersistence,
    sessionId: SessionId,
    agentOptions: AgentOptions,
    meta: Pick<SessionHeader, 'cwd'>
  ): Promise<void> {
    await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId);
    if (!this.ownership.isActive()) return;
    try {
      await this.resumeWith(ownerCtx, persistence, { resumeSessionId: sessionId, agentOptions });
      return;
    } catch (error: unknown) {
      if (!this.ownership.isActive()) return;
      // Only a genuinely absent stored session falls back to first creation;
      // corruption, ownership conflicts, and backend failures stay loud.
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error;
    }
    await this.create(sessionId, agentOptions, meta);
  }

  /** Wait for a draining same-id lifecycle to finish registry teardown. */
  private async waitForDrainingConfiguredIdentity(
    ownerCtx: Context,
    sessionId: SessionId
  ): Promise<void> {
    // Only an id still occupying a registry needs waiting for; a live healthy
    // occupant is a collision the create/resume below will surface itself.
    if (
      ownerCtx.agents.get(sessionId) === undefined &&
      ownerCtx.sessions.get(sessionId) === undefined
    )
      return;

    const released = deferred<void>();
    const checkReleased = (): void => {
      if (
        ownerCtx.agents.get(sessionId) === undefined &&
        ownerCtx.sessions.get(sessionId) === undefined
      ) {
        released.resolve();
      }
    };
    const disposeAgentListener = ownerCtx.on('agent/disposed', () => {
      checkReleased();
    });
    const disposeSessionListener = ownerCtx.on('session/disposed', checkReleased);
    try {
      checkReleased();
      await this.ownership.waitWhileActive(released.promise);
    } finally {
      disposeAgentListener();
      disposeSessionListener();
    }
  }

  /**
   * Construct the driver, scope, and one memoized reverse teardown for a new
   * agent. The teardown is registered with the factory and the owner fiber
   * BEFORE publication, so a mid-setup unload rolls everything back; `signal`
   * fuses caller cancellation with lifecycle teardown for setup awaits.
   */
  private prepare(
    ownerCtx: Context,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    callerSignal?: AbortSignal,
    handle?: SessionHandle,
    parentAgent?: Agent
  ): PreparedAgent {
    assertAgentOptions(options);
    ownerCtx.fiber.assertActive();
    // Every caller reaches prepare() synchronously from a service method
    // whose Cordis dispatch already requires the live factory fiber, or
    // re-checks ownership itself after its awaits (resume's load barrier).
    /* v8 ignore next -- unreachable backstop, see above */
    if (!this.ownership.isActive()) throw new Error('agent loop is not active');
    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason });
    }
    const loopCtx = this.runtime.ctx;

    // Deactivation fuses three owners, each with its own reason: the caller's
    // cancellation signal, the owner fiber's unload, and factory teardown.
    // It is registered BEFORE any resource exists, over mutable slots, so an
    // unload arriving while the scope is still minting finds a working
    // disposer instead of a leak.
    const abort = new AbortController();
    const onCallerAbort = (): void => {
      abort.abort(
        callerSignal?.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason })
      );
    };
    const onFactoryTeardown = (): void => {
      abort.abort(this.ownership.signal.reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true });

    let machine: ReactLoopAgent | undefined;
    let detachSession: (() => void) | undefined;
    let detachAgent: (() => void) | undefined;
    let disposing: Promise<void> | undefined;
    let publication: Deferred<void> | undefined;
    const machineReady = deferred<void>();
    let stopped = false;
    let closed = false;
    let left = false;
    // Reverse teardown, memoized so every racing owner awaits one quiescence:
    // stop the machine, drain and close the session's write path, leave the
    // registries, unwind the scope, release bookkeeping. After a failure the
    // next call repeats only the steps that did not finish.
    const dispose = (ownerTriggered = false): Promise<void> =>
      (disposing ??= (async () => {
        abort.abort(new Error(`agent "${id}" lifecycle disposed`));
        callerSignal?.removeEventListener('abort', onCallerAbort);
        this.ownership.signal.removeEventListener('abort', onFactoryTeardown);
        // Teardown failures are collected, never swallowed: registry, scope,
        // and ownership cleanup always run to quiescence, then the memoized
        // disposal rejects with what failed so every racing owner observes it.
        const failures: unknown[] = [];
        try {
          // Creation listeners retain the session and scope through their awaits.
          if (publication !== undefined) await publication.promise;
          // Disposal IS a disposed-cause cancel followed by quiescence. New work
          // sent after this point is the sender's bug — the registries are about
          // to drop the agent, so nothing should still hold it.
          /* v8 ignore next -- Cordis effect teardown waits for synchronous setup before observing the machine slot. */
          if (machine === undefined) await machineReady.promise;
          /* v8 ignore next -- setup failure untracks this disposer before resolving without a machine. */
          if (machine !== undefined && !stopped) {
            machine.cancel({ kind: 'disposed' });
            await machine.whenIdle();
            await machine.scope.dispose();
          }
          stopped = true;
        } catch (error: unknown) {
          failures.push(error);
        }
        // The loop above committed its closing events synchronously into the
        // session; handle close drains them durably before releasing the write
        // path. The close drain can be the first operation that surfaces a
        // durability failure, so its error is retained, not logged away.
        try {
          if (!closed) await handle?.close();
          closed = true;
        } catch (error: unknown) {
          failures.push(error);
        }
        if (!left) {
          left = true;
          try {
            detachAgent?.();
            detachSession?.();
          } finally {
            untrack();
            if (!ownerTriggered) await unfollowOwner();
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
          throw new AggregateError(failures, `agent "${id}" disposal failed`);
        }
      })().catch((error: unknown) => {
        disposing = undefined;
        throw error;
      }));
    const untrack = this.ownership.track(dispose);
    let unfollowOwner: () => Promise<void> | void;
    try {
      unfollowOwner = ownerCtx.effect(function* () {
        machine = new ReactLoopAgent(loopCtx, id, options, session);
        machineReady.resolve();
        yield machine.scope.rawDispose;
        yield () => {
          // Owner disposal owns the same quiescence boundary. Its teardown skips
          // unregistering this already-running owner effect from inside itself.
          if (disposing !== undefined) return;
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`));
          return dispose(true);
        };
      }, `agentLoop.lifecycle(${id})`);
      /* v8 ignore start -- ctx.effect throws only on an inactive fiber, which assertActive() above already rejected */
    } catch (error: unknown) {
      machineReady.resolve();
      untrack();
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown);
      throw error;
    }
    /* v8 ignore stop */

    const assertLive = (): void => {
      if (!abort.signal.aborted) return;
      // Every fused abort source carries an Error reason: onCallerAbort and
      // raceAbort wrap non-Error caller reasons, and the factory/lifecycle
      // owners abort with constructed Errors.
      /* v8 ignore next -- unreachable String() arm, see above */
      throw abort.signal.reason instanceof Error
        ? abort.signal.reason
        : new Error(String(abort.signal.reason));
    };
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (machine === undefined)
        throw new Error(`agent "${id}" lifecycle did not construct its driver`);
      const agent = machine;
      assertLive();

      return {
        agent,
        signal: abort.signal,
        publish: async (source) => {
          publication = deferred<void>();
          try {
            assertLive();
            detachSession = agent.ctx.sessions.enter(session);
            // The mounted backend routes announced live events into the active
            // write handle by session id; the loop only owns the handle itself.
            detachAgent = loopCtx.agents.enter(agent, parentAgent);
            agent.ctx.sessions.announce(session);
            assertLive();
            await loopCtx.agents.announce(agent, source, abort.signal);
            assertLive();
            return { agent, dispose };
          } finally {
            publication.resolve();
            publication = undefined;
          }
        },
        dispose
      };
    } catch (error: unknown) {
      machineReady.resolve();
      // Rollback swallows a disposal rejection: the setup failure is primary.
      void dispose().catch(() => {});
      throw error;
    }
  }

  /**
   * Create an agent and session under one caller-supplied identity, owned by
   * the accessing fiber. Constructor-driven config calls mint a fresh combined
   * id before entering this boundary. When a persistence backend is mounted,
   * the session's durable identity and any seed are stored before publication.
   * @param id - shared agent/session identity.
   * @param options - concrete loop options.
   * @param meta - optional fresh-session workspace metadata.
   * @returns the published running agent.
   */
  async create(
    id: SessionId,
    options: AgentOptions = {},
    meta: Pick<SessionHeader, 'cwd'> = {}
  ): Promise<Agent> {
    const preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(id, { meta }));
    try {
      const stored = await this.createStoredSession(preparation.session);
      let prepared: PreparedAgent;
      try {
        prepared = this.prepare(
          this.ctx,
          id,
          options,
          preparation.session,
          undefined,
          stored?.handle
        );
      } catch (error: unknown) {
        await stored?.handle.close().catch(() => {});
        throw error;
      }
      return (
        await this.initializeAgent(prepared, async () => {
          await this.appendUnstoredSuffix(stored, preparation.session);
          return await prepared.publish('startup');
        })
      ).agent;
    } finally {
      preparation[Symbol.dispose]();
    }
  }

  /**
   * Take a fresh session's write ownership when persistence is mounted.
   * Nothing is appended here: the constructor seed (which never re-emits
   * through `session/event`) is stored by `appendUnstoredSuffix` at the
   * publication commit point, so a failed or cancelled validation or setup
   * closes an unmaterialized handle and leaves no stored residue — the same
   * id can be created again.
   * @param session - the unpublished session to store.
   * @param signal - optional cancellation forwarded to the backend create.
   * @returns the owned handle and stored cursor, or `undefined` without a backend.
   */
  private async createStoredSession(
    session: Session,
    signal?: AbortSignal
  ): Promise<StoredSession | undefined> {
    const persistence = this.runtime.ctx.get('sessionPersistence');
    if (persistence === undefined) return undefined;
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(signal === undefined ? {} : { signal })
    });
    return { handle, storedCount: 0 };
  }

  /**
   * Durably store the session events appended since the last stored cursor.
   * Pre-publication appends (constructor seed markers, setup-window events
   * such as delegation policy records) never re-emit through `session/event`,
   * so publication must flush them through the handle before live events
   * start routing into it.
   * @param stored - the session's owned handle and stored cursor, if any.
   * @param session - the unpublished session whose suffix is stored.
   */
  private async appendUnstoredSuffix(
    stored: StoredSession | undefined,
    session: Session
  ): Promise<void> {
    if (stored === undefined) return;
    const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount));
    if (suffix.length > 0) await stored.handle.append(suffix);
    // Advance by what was stored, not to `session.seq`: an event appended
    // during the await must stay unstored for the next flush.
    stored.storedCount += suffix.length;
  }

  /**
   * Create an owned agent on a caller-supplied session id.
   * @param ownerCtx - caller context that structurally owns the lifecycle.
   * @param options - identities, optional live parent, session seed/metadata, loop options, setup, and cancellation.
   * @returns the published handle.
   */
  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const preparation = SessionPreparation.create(
      this.runtime.ctx.sessions.prepare(options.sessionId, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.meta === undefined ? {} : { meta: options.meta }),
        ...(options.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: options.inheritedEventCount })
      })
    );
    const published = (async () => {
      try {
        // raceAbortCall normalizes a pre-aborted or mid-create abort and
        // closes a handle that finishes creating after abandonment.
        const stored =
          options.signal === undefined
            ? await this.createStoredSession(preparation.session)
            : await raceAbortCall(
                () => this.createStoredSession(preparation.session, options.signal),
                options.signal,
                options.sessionId,
                (abandoned) => {
                  void abandoned?.handle.close().catch(() => {});
                }
              );
        return await this.setupAndPublish(
          ownerCtx,
          options.sessionId,
          preparation,
          options.agentOptions ?? {},
          options.setup,
          options.signal,
          'startup',
          stored,
          options.parentAgent
        );
      } catch (error: unknown) {
        preparation[Symbol.dispose]();
        throw error;
      }
    })();
    this.ownership.trackWrapper(published);
    return published;
  }

  /** Prepare one Agent around an acquired Session, run setup, and publish it. */
  private async setupAndPublish(
    ownerCtx: Context,
    id: SessionId,
    preparation: SessionPreparation,
    agentOptions: AgentOptions,
    setup: AgentSetup | undefined,
    signal: AbortSignal | undefined,
    source: SessionStartSource,
    stored?: StoredSession,
    parentAgent?: Agent,
    recover?: ResumeAgentOptions['recover']
  ): Promise<AgentHandle> {
    try {
      const session = preparation.session;
      if (stored) {
        const archive = stored.handle;
        session.setArchiveReader(
          async (offset, limit) => (await archive.read(offset, limit)).events
        );
      }
      let prepared: PreparedAgent;
      try {
        prepared = this.prepare(
          ownerCtx,
          id,
          agentOptions,
          session,
          signal,
          stored?.handle,
          parentAgent
        );
      } catch (error: unknown) {
        await stored?.handle.close().catch(() => {});
        throw error;
      }
      return await this.initializeAgent(
        prepared,
        async () => {
          const setupCommit = await raceAbort(
            setup?.(prepared.agent.ctx, prepared.agent),
            prepared.signal,
            id
          );
          setupCommit?.commit();
          if (recover) {
            const recovered = await raceAbort(
              this.runtime.ctx.sessions.withRecoveryCheckpoint(
                session,
                async () => {
                  await this.appendUnstoredSuffix(stored, session);
                  await stored?.handle.flush();
                },
                () => recover(prepared.agent, prepared.signal)
              ),
              prepared.signal,
              id
            );
            prepared.signal.throwIfAborted();
            if (!recovered?.deferTurnClose) {
              for (const event of interruptedTurnClosers(session.workingEvents())) {
                if (event.type === 'tool/result')
                  session.append(event.type, event.data, {
                    surfaceOp: 'append',
                    ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs } : {})
                  });
                else if (event.type === 'step/end' || event.type === 'turn/end')
                  session.append(event.type, event.data);
              }
            }
          }
          if (source === 'resume') discardLegacyOutputContinuations(prepared.agent);
          await this.appendUnstoredSuffix(stored, session);
          return await prepared.publish(source);
        },
        recover !== undefined
      );
    } finally {
      preparation[Symbol.dispose]();
    }
  }

  private async initializeAgent(
    prepared: PreparedAgent,
    initialize: () => Promise<AgentHandle>,
    deferWake = false
  ): Promise<AgentHandle> {
    try {
      return await prepared.agent.runMaintenance(
        async () => {
          try {
            return await initialize();
          } catch (error: unknown) {
            // Teardown owns inbox cleanup and may already have removed its projection.
            prepared.agent.cancel({ kind: 'disposed' }, { keepInbox: true });
            throw error;
          }
        },
        { deferWake }
      );
    } catch (error: unknown) {
      // Rollback swallows a disposal rejection (a failing final handle close):
      // the setup failure is the primary error the caller must see.
      await prepared.dispose().catch(() => {});
      throw error;
    }
  }

  /**
   * Resume an owned agent from the configured persistence service.
   * @param ownerCtx - caller context that owns load, setup, and the live lifecycle.
   * @param options - persisted identity, optional live parent, loop options, setup, and cancellation.
   * @returns the published handle.
   */
  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.runtime.ctx.get('sessionPersistence');
    if (persistence === undefined) {
      throw new Error(
        'cannot resume: session persistence is not configured (load a session persistence backend)'
      );
    }
    return this.resumeWith(ownerCtx, persistence, options);
  }

  /** Resume through an explicit persistence handle used by the deferred config path. */
  private resumeWith(
    ownerCtx: Context,
    persistence: SessionPersistence,
    options: ResumeAgentOptions
  ): Promise<AgentHandle> {
    if (this.coldRestores >= 4)
      return Promise.reject(new Error('session_restore_capacity_exceeded'));
    this.coldRestores++;
    const id = options.resumeSessionId;
    const published = (async () => {
      // The open and read may outlive their owner: race them against caller
      // cancellation, owner-fiber unload, and factory teardown so a
      // never-settling backend cannot pin the identity.
      const ownerAbort = new AbortController();
      const unfollowOwner = ownerCtx.effect(
        () => () => {
          ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`));
        },
        `agentLoop.resume-load(${id})`
      );
      const fused = AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(options.signal === undefined ? [] : [options.signal]),
        ownerAbort.signal,
        this.ownership.signal
      ]);
      let handle: SessionHandle | undefined;
      let stored: StoredSession | undefined;
      let preparation: SessionPreparation | undefined;
      try {
        try {
          // Taking write ownership FIRST excludes a concurrent resume of the
          // same id (in this process, a live agent's handle holds the claim).
          handle = await raceAbortCall(
            () => persistence.open(id, 'write', { signal: fused }),
            fused,
            id,
            (abandoned) => {
              void abandoned.close();
            }
          );
          // Semantic crash repair is the agent layer's job: persistence hands
          // back the physically valid log; an interrupted final turn receives
          // synthetic closers (missing tool errors, step/end, turn/end) that
          // are appended through the same handle as an ordinary batch.
          let restored: Session | undefined;
          let offset = 0;
          const checkpoint = await raceAbortCall(
            () => handle!.readCheckpoint?.() ?? Promise.resolve(null),
            fused,
            id
          );
          if (checkpoint) {
            try {
              restored = Session.fromCheckpoint(
                id,
                checkpoint.data,
                handle.header,
                handle.inheritedEventCount,
                this.runtime.ctx.sessionProjections,
                [],
                this.runtime.ctx.sessions.messageProjections
              );
              // Constructor end-seed is an in-process suffix, not persisted yet.
              if (restored.firstLiveSeq !== checkpoint.seq)
                throw new Error('checkpoint_cursor_mismatch');
              offset = checkpoint.seq;
            } catch {
              restored = undefined;
            }
          }
          const persisted: SessionEvent[] = [];
          const replay = restored
            ? undefined
            : Session.beginRestore(
                id,
                handle.header,
                handle.inheritedEventCount,
                this.runtime.ctx.sessions.messageProjections
              );
          const recoveryFloor = await handle.recoveryFloor?.();
          let replayed = 0;
          let bytes = 0;
          for (;;) {
            const page = await raceAbortCall(
              () => handle!.read(offset + replayed, 256, { signal: fused }),
              fused,
              id
            );
            fused.throwIfAborted();
            bytes = (replay ? 0 : bytes) + utf8ByteLength(JSON.stringify(page.events));
            if (replayed + page.events.length > 1_000_000 || bytes > 16 * 1024 * 1024)
              throw new Error('session_restore_budget_exceeded');
            replayed += page.events.length;
            if (replay) {
              for (const event of page.events) replay.adoptPersistedEvent(event);
              const state = replay.checkpoint(
                this.runtime.ctx.sessionProjections.checkpoint(replay),
                recoveryFloor
              );
              replay.releaseCheckpointHistory(state);
            } else persisted.push(...structuredClone(page.events));
            if (page.events.length < 256) break;
          }
          fused.throwIfAborted();
          if (replay) {
            restored = Session.fromCheckpoint(
              id,
              replay.checkpoint(
                this.runtime.ctx.sessionProjections.checkpoint(replay),
                recoveryFloor
              ),
              handle.header,
              handle.inheritedEventCount,
              this.runtime.ctx.sessionProjections,
              [],
              this.runtime.ctx.sessions.messageProjections
            );
          }
          if (!replay && restored && persisted.length) {
            // Recreate without a constructor marker before adopting stored suffix.
            restored = Session.fromCheckpoint(
              id,
              checkpoint!.data,
              handle.header,
              handle.inheritedEventCount,
              this.runtime.ctx.sessionProjections,
              persisted,
              this.runtime.ctx.sessions.messageProjections
            );
          }
          const history = restored?.workingEvents() ?? persisted;
          const closers = options.recover ? [] : interruptedTurnClosers(history);
          if (closers.length > 0) await handle.append(closers);
          if (restored) {
            for (const event of closers) restored.adoptPersistedEvent(event);
            if (restored.workingEvents().at(-1)?.type !== 'session/end-seed')
              restored.append('session/end-seed', {});
            preparation = SessionPreparation.create(restored);
          } else
            preparation = SessionPreparation.create(
              this.runtime.ctx.sessions.prepare(id, {
                seed: [...persisted, ...closers],
                meta: detachedJson(handle.header, `stored header of session "${id}"`),
                inheritedEventCount: handle.inheritedEventCount,
                eventState: 'detached'
              })
            );
          stored = { handle, storedCount: offset + replayed + closers.length };
          await this.appendUnstoredSuffix(stored, preparation.session);
        } finally {
          await unfollowOwner();
        }
        ownerCtx.fiber.assertActive();
        if (!this.ownership.isActive()) throw new Error('agent loop is not active');
        const owned = stored;
        handle = undefined; // ownership passes to setupAndPublish/prepare
        return await this.setupAndPublish(
          ownerCtx,
          id,
          preparation,
          options.agentOptions ?? {},
          options.setup,
          options.signal,
          'resume',
          owned,
          options.parentAgent,
          options.recover
        );
      } finally {
        preparation?.[Symbol.dispose]();
        await handle?.close().catch(() => {});
      }
    })();
    const bounded = published.finally(() => {
      this.coldRestores--;
    });
    this.ownership.trackWrapper(bounded);
    return bounded;
  }
}
