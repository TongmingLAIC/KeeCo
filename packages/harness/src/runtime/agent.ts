/**
 * Agent service: the live agent registry, the creation-factory seam the
 * agent loop plugs into, the process-local initiator scope, agent-subject
 * dispatch, consumed-work accounting, model selection, and the agent event
 * vocabulary. Concrete creation and driving belong to the loop (agent-loop.ts).
 *
 * Adopted from deepseek-harness `dsh-agent` (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see
 * docs/runtime/upstream-lock.json and docs/runtime/ADOPTION-MAP.md). KeeCo owns this
 * implementation; the registry publication lifecycle (enter/announce/detach
 * pairing), the initiator drain protocol, the fused scope-carrier dispatch,
 * and the consumed-work fold are preserved exactly.
 *
 * Recorded deviations (see ADOPTION-MAP):
 * - The upstream `typert` lookup/context registrations are not absorbed (no
 *   KeeCo composition registers a typert host; the same deviation as every
 *   prior runtime module).
 * - The upstream `dsh-workspace` archive-admission installer
 * (`installTurnArchiveAdmission` and the `SessionActivityKindMap` `turn`
 *   entry) is not absorbed: KeeCo has no workspace registry service. When a
 *   KeeCo surface needs "is this session's agent inside a turn", it reads
 *   `agents.get(id)?.status` directly.
 * - The upstream invariant companion (`dsh-agent/invariant`, requiring the
 *   `dsh-invariants` service) is not absorbed. The no-op `agent/status`
 *   transition check it provided is structurally guaranteed here: the loop
 *   sets status through the single `setStatus` path that compares before
 *   emitting (see agent-loop.ts).
 * - Upstream split `Agent` across a dependency-light `types.ts` (bare `id`)
 *   and a runtime augmentation; KeeCo declares the full interface at this one
 *   declaration site (the session.ts single-declaration precedent).
 * - `OptionalSessionSeq` (upstream `SessionSeq | null` alias) is spelled out
 *   inline in {@link TurnBoundaryProjection}; session.ts owns no such export.
 * - The initiator drain uses a hand-rolled deferred instead of
 *   `Promise.withResolvers` (repo TS lib is ES2023; no ES2024 reliance).
 */

import { Context, FiberState, Service, getTraceable, symbols } from '@keeco/cordis';
import type { Events, Fiber } from '@keeco/cordis';
import { runtimePlatform } from './platform.js';
import { scopeTarget } from './scope.js';
import type { Scoped } from './scope.js';
import type {
  AgentCancelCause,
  Session,
  SessionEvent,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  TurnEndReason
} from './session.js';
import type {
  LlmAttemptId,
  LlmFailure,
  MessageId,
  ReasoningEffortId,
  StreamChunk,
  UserMessage,
  ContextFormed
} from './types.js';
import { boundContextSummary, createUserMessage } from './types.js';
import type { LlmCallConfig, ResolvedRetryPolicy } from './models.js';
import type { AssembleContext } from './context.js';
import type { JsonValue } from './values.js';

const fixedToolLists = new WeakSet<object>();
/** Requests keep the tool list this agent started with. Later changes stay in its history. */
export function fixToolList(agent: Agent): void {
  fixedToolLists.add(agent);
}
export const hasFixedToolList = (agent: Agent): boolean => fixedToolLists.has(agent);

// ---------------------------------------------------------------------------
// Agent identity and pending-work vocabulary
// ---------------------------------------------------------------------------

/** Public live-agent handle; the loop (agent-loop.ts) provides the runtime face. */
export interface Agent {
  /** Session-backed Agent identity. */
  readonly id: SessionId;
  /** The provider route and model this agent's requests use. */
  readonly options: AgentOptions;
  /** The live session this agent drives; its log is the durable source of truth. */
  readonly session: Session;
  /** Agent-owned access to durable pending work. */
  readonly inbox: Inbox;
  /** The current lifecycle state, mirrored on every `agent/status` transition. */
  readonly status: AgentStatus;
  /** Agent-scoped context; its contributions are agent-local, unwind on disposal, and reject registration afterward. */
  readonly ctx: Context;

  /**
   * Clear queued and steering work — unless `keepInbox` — and abort the active
   * turn or between-turn task. The first cause wins for that activity. With no
   * active activity, cancellation is a no-op and does not arm later work.
   * @param cause - the stable caller intent carried by the active operation signal.
   * @param options - cancellation options; `keepInbox` preserves pending work.
   */
  cancel(cause: AgentCancelCause, options?: CancelOptions): void;

  /**
   * Resolve after the current whole-agent activity reaches quiescence. This
   * follows replacement work started before the observed driver retires,
   * but does not identify the settlement of any particular message.
   * @returns fulfillment after no active driver or maintenance task remains.
   */
  whenIdle(): Promise<void>;

  /** Serialize a host input's durable log append with loop log commits. Live
   * handoffs run while inference waits, or after the driver becomes idle.
   * atBoundary is reserved for recovery or a tool hook that already suspends
   * the loop; it must not be used to bypass the live admission window. */
  handoffInput<T>(
    task: () => Promise<T>,
    options?: { atBoundary: boolean; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<T>;

  /**
   * Run one non-turn maintenance task from the true idle phase. The task starts
   * synchronously after claiming that phase; later waking input remains in the
   * inbox until the task settles, while public status stays `idle`.
   * `whenIdle()` follows both the task and any waking work released behind it.
   * @param options.deferWake - keep staged input parked until an explicit resumePending (unpublished recovery).
   * @param task - operation whose fulfillment or rejection is preserved, with a signal aborted by {@link cancel}.
   * @throws synchronously when turn-driving or another maintenance task already owns the agent.
   * @returns the task promise.
   */
  runMaintenance<T>(
    task: (signal: AbortSignal) => Promise<T>,
    options?: { readonly deferWake?: boolean }
  ): Promise<T>;

  /**
   * Route identified input to an inbox boundary and optionally wake the driver.
   * Waking input submitted after active cancellation is queued for the next
   * turn and runs when the aborted activity converges to idle; a `disposed`
   * cancel leaves it parked. A wake submitted while already idle always opens
   * its turn boundary, even when its message is cleared before the driver
   * claims (the cancel-convergence wake latch).
   * @param message - identified content and the source that supplied it.
   * @param target - the preferred next-turn or next-step inbox boundary.
   * @param wakeup - whether delivery may wake the driver.
   */
  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void;

  /**
   * Queue an ordinary follow-up turn and wake the driver. The item becomes the
   * sole ordinary message of its own turn.
   * @param message - identified prompt content and the source that supplied it.
   */
  followup(message: UserMessage): void;
  /** Wake persisted pending work without replacing/canceling its messages.
   * recoveringInputs preserves restored claims if first-step preparation fails;
   * it grants no dispatch or replay authority. */
  resumePending(options?: {
    recoveringInputs?: boolean;
    /** Restore an exact prepared/replayed step before consuming queued followups. */
    nextStepOnly?: boolean;
  }): void;

  /**
   * Submit steering for the nearest step. An idle driver starts a turn;
   * a running driver consumes it at its next step boundary.
   * A rejected step leaves steering parked in the inbox until the next
   * wake; cancellation or disposal may discard pending steering.
   * @param message - identified steering content and the source that supplied it.
   */
  steer(message: UserMessage): void;

  /**
   * Queue model-facing context for the next pre-step without waking the
   * driver. A running driver claims it at the nearest later step boundary;
   * idle drivers leave it pending until follow-up or steering
   * wakes them. It may miss a request whose pre-step already claimed its
   * batch. Cancellation or disposal may discard pending context.
   * @param message - identified injected context and the source that supplied it.
   */
  inject(message: UserMessage): void;
}

/** One of the two ordered pending-message lists owned by an agent. */
export type InboxTarget = 'next-turn' | 'next-step';

/** Complete pending Inbox value reconstructed from durable splices. */
export interface InboxState {
  readonly 'next-turn': readonly UserMessage[];
  readonly 'next-step': readonly UserMessage[];
}

/**
 * Wire-JSON pending Inbox value. Each message round-trips the session log
 * losslessly; the typed projection table keeps this JSON-safe form because the
 * fold state's full `UserMessage` cannot cross a serialization boundary (its
 * source union carries an `unknown` replay field).
 */
export interface InboxWireState {
  readonly 'next-turn': readonly JsonValue[];
  readonly 'next-step': readonly JsonValue[];
}

/**
 * Turn and step boundaries folded from one agent session log.
 *
 * Reader contract: the key is registered by the agent loop and absent
 * otherwise. Without the loop no turn events exist, so readers treat an
 * absent key as "no open turn / no boundaries" — capability absence, not a
 * corrupt state. A reader whose behavior has no safe fallback for that
 * absence (the step-open decision, for example) may fail loud instead.
 */
export interface TurnBoundaryProjection {
  /** Seq of the open turn's `turn/start`, or null between turns. */
  readonly openTurnStartSeq: SessionSeq | null;
  /** Seq of the latest `step/start` event, or null before the first step. */
  readonly lastStepStartSeq: SessionSeq | null;
  /** The latest step boundary (`step/start` or `step/end`) and its seq, or null before the first step boundary. */
  readonly lastStepBoundary: { readonly kind: 'start' | 'end'; readonly seq: SessionSeq } | null;
  /** Turn number of the latest `turn/start`; 0 before the first turn. */
  readonly lastTurn: number;
}

declare module './session.js' {
  interface SessionEventMap {
    /**
     * One normalized mutation of an agent's durable pending-message lists.
     * The session-projection registry applies the committed event before
     * `Session.append()` returns; Inbox live notifications follow that commit.
     */
    'agent/inbox/spliced': {
      target: InboxTarget;
      start: number;
      removedCount?: number;
      inserted: UserMessage[];
      outcome?: 'canceled';
    };
  }
  interface SessionProjectionStateMap {
    /** Pending agent input reconstructed from durable inbox splices. */
    inbox: InboxState;
    /** The agent session's open/last turn and step boundary facts (whole value). */
    turnBoundary: TurnBoundaryProjection;
  }
  interface SessionProjectionMap {
    /** Pending agent input reconstructed from durable inbox splices. */
    inbox: InboxWireState;
  }
}

declare module './context.js' {
  interface AssembleContext {
    /** Agent for this assembly; absent on diagnostics. When present, `scope` must identify the same agent. */
    agent?: Agent;
  }
}

declare module './types.js' {
  interface MessageSourceMap {
    'model-selection': { kind: 'model-selection' } & ContextFormed;
  }
}

// ---------------------------------------------------------------------------
// Runtime types
// ---------------------------------------------------------------------------

/** Merge-extensible agent creation options. Persona belongs to system-prompt sections. */
export interface AgentOptions {
  /** Provider route (must have a registered adapter at call time). */
  provider?: string;
  /** Model id interpreted by the selected provider adapter. */
  model?: string;
  /** Adapter-owned reasoning effort for the selected provider/model route. */
  reasoningEffort?: ReasoningEffortId;
  /** Maximum output tokens for each conversation-model request. */
  maxTokens?: number;
}

/** Options for {@link Agent.cancel}. */
export interface CancelOptions {
  /**
   * Preserve queued and steering inbox items instead of discarding them. The
   * active turn is still aborted, but un-started and pending work survives for a
   * later turn and no canceled inbox splice is logged.
   */
  keepInbox?: boolean | undefined;
}

/** Agent-owned access to pending work; concrete storage belongs to the driver. */
export interface Inbox {
  /** Prompts awaiting individual turns. */
  readonly nextTurn: readonly UserMessage[];
  /** Input awaiting the next step boundary. */
  readonly nextStep: readonly UserMessage[];

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void;

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void;

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   */
  prepend(target: InboxTarget, message: UserMessage): void;

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: MessageId, newMessage: UserMessage): boolean;

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: MessageId): boolean;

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
  ): UserMessage[];
}

/**
 * An agent's lifecycle state, emitted on every transition as `agent/status`:
 * `idle` means no driver is active; `running` begins when waking input starts
 * cancellable pre-step processing and lasts while the driver drains,
 * closes, or checkpoints turns. Disposal removes the agent from its registry;
 * it is not a third observable status.
 */
export type AgentStatus = 'idle' | 'running';

export interface TurnStartBlock {
  readonly reason: string;
  readonly cause?: unknown;
}

/** Whether and with which messages the loop enters a proposed step. */
export type PreStepDecision =
  | { kind: 'reject' }
  | {
      kind: 'enter';
      messages: UserMessage[];
      /** Start a distinct model-message series before this step's admitted messages. */
      startsRequestSeries?: true;
    };

/** Action returned by a listener that owns model-request recovery. */
export type RequestErrorAction = { kind: 'retry' } | undefined;

/** Why a session lifecycle began; seeded creates are `startup`, while persisted loads are `resume`. */
export type SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact';

/** One process-local live assistant streaming publication. */
export type AssistantStreamFrame =
  | {
      readonly type: 'start';
      readonly attemptId: LlmAttemptId;
      /** Monotone within one attached Agent lifecycle; replacement restarts at 1. */
      readonly revision: number;
      readonly turn: number;
      readonly step: number;
    }
  | {
      readonly type: 'chunk';
      readonly attemptId: LlmAttemptId;
      readonly revision: number;
      /** Dense zero-based position within the attempt. */
      readonly index: number;
      /** Safe-integer timestamp reused by the durable embedded stream. */
      readonly time: number;
      readonly chunk: StreamChunk;
    }
  | {
      readonly type: 'end';
      readonly attemptId: LlmAttemptId;
      readonly revision: number;
      /** Number of chunk frames emitted by this attempt. */
      readonly index: number;
      /** Durable settlement committed before this notification, or live abandonment without one. */
      readonly outcome:
        | {
            readonly kind: 'committed';
            readonly eventType: 'assistant/message' | 'assistant/attempt';
            readonly seq: SessionSeq;
          }
        | { readonly kind: 'abandoned' };
    };

declare module '@keeco/cordis' {
  interface Context {
    agents: AgentRegistry;
  }
  interface Events {
    // ---- lifecycle ----
    /**
     * An entered agent is ready for per-agent initialization after factory setup.
     * Listeners run in order and are awaited before creation resolves. The agent
     * loop holds queued input until all listeners finish. A throw or rejection
     * fails creation and skips later listeners. Disposal retains the scope and
     * session until dispatch settles; listeners must not await agent.whenIdle()
     * or their own owner's disposal.
     * @param payload.agent - the newly registered agent with its live session and completed setup.
     * @param payload.source - fresh creation, resume, clear, or compaction source.
     * @param payload.signal - factory initialization cancellation signal, when provided.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode serial
     */
    'agent/created'(
      this: Scoped<Agent>,
      payload: { agent: Agent; source: SessionStartSource; signal?: AbortSignal }
    ): undefined | Promise<undefined>;
    /**
     * An agent left the registry; the loop emits this after driver quiescence
     * and scoped-registration unwind, but before session detachment.
     * @param payload.agent - the exact agent removed from the registry.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/disposed'(this: Scoped<Agent>, payload: { agent: Agent }): void;
    /**
     * Agent status changed (`idle` ⇄ `running`). A waking delivery enters
     * `running` synchronously after reserving cancellation; `idle` means no
     * driver remains scheduled or active.
     * @param payload.agent - the agent whose status flipped.
     * @param payload.status - the status just entered (the transition's destination).
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/status'(this: Scoped<Agent>, payload: { agent: Agent; status: AgentStatus }): void;
    /**
     * One message entered the live inbox.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the inserted message.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/inserted'(
      this: Scoped<Agent>,
      payload: { agent: Agent; message: UserMessage }
    ): void;
    /**
     * One message left the inbox inside its open turn. If the proposed step
     * is rejected, the claimed message ends here: it is neither discarded nor
     * re-emitted as a user/message, and the turn closes without a step.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the claimed message.
     * @param payload.turn - the owning turn.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/claimed'(
      this: Scoped<Agent>,
      payload: { agent: Agent; message: UserMessage; turn: number }
    ): void;
    /**
     * One message was discarded from the live inbox.
     * @param payload.agent - the agent whose inbox changed.
     * @param payload.message - the discarded message.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/inbox/discarded'(
      this: Scoped<Agent>,
      payload: { agent: Agent; message: UserMessage }
    ): void;
    // ---- the machine's extension points ----
    /**
     * Reject a proposed step or replace the messages that enter it. Calling
     * `next()` preserves the current messages.
     * @param payload.agent - the agent proposing the step.
     * @param payload.messages - messages removed from the inbox for this step.
     * @param payload.turn - the turn that will own the step.
     * @param payload.step - the step proposed by the loop.
     * @param payload.signal - the current turn's cancellation signal.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode waterfall
     */
    'agent/pre-step'(
      this: Scoped<Agent>,
      payload: {
        agent: Agent;
        messages: UserMessage[];
        turn: number;
        step: number;
        signal: AbortSignal;
      },
      next: () => Promise<PreStepDecision>
    ): Promise<PreStepDecision>;
    /**
     * Replace the frozen call configuration. `await next()` yields the config
     * the machine would use (agent options on the first request, the logged
     * header afterwards); return a replacement to switch. On step admission,
     * this runs after assembly and `step/start`, before the system prompt and
     * accepted user batch are committed. Cancellation here or during subsequent
     * `prepareCall()` resolution commits neither. The prepared call capability
     * governs prompt admission. Model-visible content must use logged channels;
     * this waterfall cannot mutate messages.
     * @param payload.agent - the agent making the model call.
     * @param payload.turn - the open turn number.
     * @param payload.step - the step whose request this is.
     * @param payload.signal - the current turn's explicit abort signal.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode waterfall
     */
    'agent/request'(
      this: Scoped<Agent>,
      payload: { agent: Agent; turn: number; step: number; signal: AbortSignal },
      next: () => Promise<LlmCallConfig>
    ): Promise<LlmCallConfig>;
    /**
     * Handle one failed model-request attempt before the loop retries or closes
     * its step. A listener returns `{ kind: 'retry' }` without calling `next()`
     * when it owns recovery, within the route's retry limit, or calls `next()` to delegate. The default
     * `undefined` leaves the failure terminal.
     * @param payload.agent - the agent whose request failed.
     * @param payload.turn - the turn containing the failed request.
     * @param payload.step - the step containing the failed request attempt.
     * @param payload.provider - the provider selected for the failed request.
     * @param payload.failure - serializable facts normalized at the final adapter boundary.
     * @param payload.retryPolicy - the policy of the adapter registration that served the failed request.
     * @param payload.signal - the turn abort signal.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode waterfall
     */
    'agent/request-error'(
      this: Scoped<Agent>,
      payload: {
        agent: Agent;
        turn: number;
        step: number;
        provider: string;
        failure: LlmFailure;
        retryPolicy: ResolvedRetryPolicy | undefined;
        signal: AbortSignal;
      },
      next: () => Promise<RequestErrorAction>
    ): Promise<RequestErrorAction>;
    /**
     * Process-local assistant-stream publication. Chunk frames are transient;
     * the loop appends one final `assistant/message` or `assistant/attempt`
     * with the same stream before a committed end frame.
     * @param payload.agent - the agent whose attempt produced the frame.
     * @param payload.frame - one ordered start, chunk, or end publication.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/assistant-stream'(
      this: Scoped<Agent>,
      payload: { agent: Agent; frame: AssistantStreamFrame }
    ): void;
    /**
     * Plugins pin durable turn state before the first inbox claim.
     * @mode serial
     */
    'agent/turn-starting'(
      this: Scoped<Agent>,
      payload: { agent: Agent; turn: number; signal: AbortSignal }
    ): Promise<TurnStartBlock | void> | TurnStartBlock | void;
    /**
     * The turn is about to close: the model owes no response (no live tool
     * calls, no fresh steering). Awaited before the boundary commits — a
     * listener that objects steers (`agent.steer(...)`) and the machine
     * re-reads its inbox: fresh steering runs another step, none closes the
     * turn. Data decides, so listener order cannot change the outcome. The
     * inverse control (stop a tool loop early) is data too: a tool result
     * carrying `concludesTurn` ends the turn at its step. The conclusion
     * never short-circuits already-submitted next-step work: same-step
     * `additionalContexts` or racing steering still runs, and the turn
     * closes only when that inbox drains.
     * @param payload.agent - the agent whose turn is at its stop boundary.
     * @param payload.turn - the turn about to close.
     * @param payload.signal - the current turn's explicit abort signal.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode serial
     */
    'agent/turn-stopping'(
      this: Scoped<Agent>,
      payload: { agent: Agent; turn: number; signal: AbortSignal }
    ): Promise<void> | void;
    // ---- error notifications (emit) ----
    /**
     * A step or turn errored. The machine reports a failure here even when
     * the error has no in-turn position for a durable record.
     * @param payload.agent - the agent whose turn errored.
     * @param payload.turn - the turn in which the failure surfaced.
     * @param payload.step - the step at which the failure surfaced.
     * @param payload.error - the failure, verbatim.
     * Scope-filtered dispatch: agent-scoped listeners receive only that agent.
     * @mode emit
     */
    'agent/error'(
      this: Scoped<Agent>,
      payload: { agent: Agent; turn: number; step: number; error: unknown }
    ): void;
  }
}

// ---------------------------------------------------------------------------
// Consumed-work accounting
// ---------------------------------------------------------------------------

/** How one agent log accounts for the work it consumed. */
export interface ConsumedWork {
  /**
   * The latest closed turn that accounts for consumed work: one that entered a
   * model step, or one that claimed inbox input and then failed, was stopped,
   * or was rejected. Absent when no turn closed over any work.
   */
  readonly end?: SessionEvent<'turn/end'>;
  /**
   * Whether accepted work was cancelled out of the inbox, unrun, after that
   * turn. This is the only account of input a cancellation took before any turn
   * could open over it — no `turn/end` describes it.
   */
  readonly droppedUnrun: boolean;
}

/**
 * Whether a turn that consumed input but never reached a step ends in a way
 * that accounts for that input. Only a `completed` end does not: it had
 * nothing left to run once its claim was rewritten away. A `blocked` end is
 * that input's ending too — the pre-step rejection that produced it discarded
 * the claimed messages, so the work it took will never run.
 * @param reason - the turn's recorded ending.
 * @returns whether the ending accounts for the input the turn took.
 */
function accountsForClaim(reason: TurnEndReason): boolean {
  switch (reason.kind) {
    case 'completed':
      return false;
    case 'blocked':
    case 'aborted':
    case 'interrupted':
    case 'error':
      return true;
    /* v8 ignore next 5 -- unreachable: `max-tokens` requires a step and short-circuits
     * before this call; `forked` exists only in constructor seed history, while production
     * callers fold an operation-owned suffix. `TurnEndReasonMap` is merge-extensible, so a
     * backend-added variant cannot be listed; an unnameable ending over consumed input must
     * not read as success. */
    default:
      return true;
  }
}

/**
 * Fold one agent log, or an owned suffix of one, into its account of consumed
 * work. Single pass, and every input is the log itself: no caller has to sample
 * live state before cancelling, so a cancellation issued by anyone — the owner's
 * teardown, an ancestor's interrupt, an unloading plugin — reads the same.
 * @param events - the log, or an owned suffix, to fold.
 * @returns the accounting turn when one closed, and whether work was dropped unrun after it.
 */
export function foldConsumedWork(events: readonly SessionEvent[]): ConsumedWork {
  const stepped = new Set<number>();
  const claimed = new Set<number>();
  let open: number | undefined;
  let end: SessionEvent<'turn/end'> | undefined;
  let droppedUnrun = false;
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        open = event.data.turn;
        break;
      case 'step/start':
        stepped.add(event.data.turn);
        break;
      case 'agent/inbox/spliced': {
        const { removedCount, outcome, inserted } = event.data;
        if (removedCount === undefined) break;
        // A replacement keeps the work pending under a new identity, so only a
        // cancellation that leaves nothing behind drops it.
        if (outcome === 'canceled') droppedUnrun ||= inserted.length === 0;
        // Claims are the loop's own step-boundary reads, always inside a turn.
        else if (open !== undefined) claimed.add(open);
        break;
      }
      case 'turn/end': {
        const { turn, reason } = event.data;
        open = undefined;
        if (stepped.delete(turn) || (claimed.delete(turn) && accountsForClaim(reason))) {
          end = event;
          // Anything dropped before this turn closed is what its own ending
          // reports; only a later drop is still unaccounted for.
          droppedUnrun = false;
        }
        break;
      }
      default:
        break;
    }
  }
  return { ...(end === undefined ? {} : { end }), droppedUnrun };
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

/** Complete provider, model, and optional reasoning effort selected for one live Agent. */
export interface ModelSelection {
  /** Registered provider route. */
  provider: string;
  /** Provider-owned model id. */
  model: string;
  /** Adapter-owned reasoning effort, or provider/default behavior when absent. */
  reasoningEffort?: ReasoningEffortId;
}

/** Mutable model selection plus the value captured for the current step. */
export interface ModelSelectionRef {
  /** Model selected for the next step that enters prompt assembly. */
  current: ModelSelection | undefined;
  /** Selection captured when the current step entered prompt assembly. */
  assembled: ModelSelection | undefined;
}

function sameRoute(left: ModelSelection, right: ModelSelection): boolean {
  return left.provider === right.provider && left.model === right.model;
}

function routeLabel(route: ModelSelection, other: ModelSelection): string {
  return route.provider === other.provider ? route.model : `${route.provider}/${route.model}`;
}

function modelSwitchNotice(previous: ModelSelection, selected: ModelSelection) {
  const from = routeLabel(previous, selected);
  const to = routeLabel(selected, previous);
  return createUserMessage({
    content: [
      {
        type: 'text' as const,
        text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`
      }
    ],
    source: {
      kind: 'model-selection',
      form: 'notice',
      summary: boundContextSummary(`${from} → ${to}`)
    }
  });
}

/**
 * Couple one mutable selection to Agent-scoped prompt assembly and request routing.
 * Prompt assembly snapshots the selected model before delegating, then applies
 * its provider/model pair and effort to request config so a
 * concurrent switch takes effect on a later step instead of splitting the two
 * surfaces. An absent selected effort clears any inherited effort, restoring
 * the selected model's provider/default behavior.
 *
 * A provider/model change appends a durable user-role notice to the next
 * admitted request. It compares the assembled selection with the latest
 * request header; effort-only changes and empty no-request decisions add no
 * notice. Failure before header persistence repeats the notice on the next
 * request.
 *
 * @param agentCtx - The selected Agent's scoped context.
 * @param selection - Mutable selection owned by the calling entry point.
 * @returns Disposer for all scoped waterfall listeners.
 */
export function installModelSelection(agentCtx: Context, selection: ModelSelectionRef): () => void {
  const disposeAssembly = agentCtx.on(
    'system-prompt/assemble',
    async (_assembly, _context, next) => {
      const selected = selection.current;
      const assembled = await next();
      selection.assembled = selected;
      if (selected === undefined) return assembled;
      return {
        ...assembled,
        variables: {
          ...assembled.variables,
          provider: selected.provider,
          model: selected.model
        }
      };
    }
  );
  const disposeRequest = agentCtx.on(
    'agent/request',
    async (_payload, next): Promise<LlmCallConfig> => {
      const resolved = await next();
      const selected = selection.assembled;
      if (selected === undefined) return resolved;
      const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved;
      return {
        ...withoutInheritedEffort,
        provider: selected.provider,
        model: selected.model,
        ...(selected.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selected.reasoningEffort })
      };
    }
  );
  const disposeNotice = agentCtx.on(
    'agent/pre-step',
    async ({ agent, messages, signal, step }, next): Promise<PreStepDecision> => {
      const decision = await next();
      if (decision.kind === 'reject' || signal.aborted) return decision;
      // The loop skips an empty first step and an emptied offered continuation.
      if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision;
      const selected = selection.assembled;
      const previous = agent.session.requestHeader()?.config;
      if (selected === undefined || previous === undefined || sameRoute(selected, previous))
        return decision;
      return {
        ...decision,
        messages: [...decision.messages, modelSwitchNotice(previous, selected)]
      };
    },
    { prepend: true }
  );
  return () => {
    disposeAssembly();
    disposeRequest();
    disposeNotice();
  };
}

// ---------------------------------------------------------------------------
// Agent-scoped dispatch
// ---------------------------------------------------------------------------

/** Extract the parameter tuple from an event handler type (its `this` is not part of the tuple). */
type Params<F> = F extends (...args: infer P) => unknown ? P : never;
/** Extract the return type from an event handler type. */
type Return<F> = F extends (...args: never[]) => infer R ? R : never;

/**
 * The event names whose subject is an agent: the handler's first parameter is
 * a payload object carrying the `agent` subject AND the handler declares a
 * `Scoped<Agent>` `this` (the scope-carrier contract). The `this` check keeps
 * accidental payload-happens-to-carry-an-Agent events (or zero-arg events,
 * whose parameter tuple would satisfy a bare rest-tuple check via callability)
 * out of the fused-dispatch surface.
 */
export type AgentSubjectEvent = {
  [K in keyof Events]: Events[K] extends (this: Scoped<Agent>, ...args: infer P) => unknown
    ? P extends [infer Payload, ...unknown[]]
      ? Payload extends { agent: Agent }
        ? K
        : never
      : never
    : never;
}[keyof Events];

/** The full payload object of one agent-subject event. */
type PayloadOf<K extends AgentSubjectEvent> =
  Params<Events[K]> extends [infer Payload, ...unknown[]] ? Payload : never;

/** The event arguments AFTER the payload: the waterfall `next` when present. */
type Tail<K extends AgentSubjectEvent> =
  Params<Events[K]> extends [unknown, ...infer R] ? R : never;

/**
 * The payload as emit-side callers pass it: the full payload minus the agent
 * field, which the fused dispatcher injects so subject and scope key cannot
 * diverge.
 */
type PayloadRest<K extends AgentSubjectEvent> = Omit<PayloadOf<K> & object, 'agent'>;

/**
 * The fused dispatcher {@link agentEvents} returns: each method dispatches the
 * named agent-subject event with the agent's scope carrier as `thisArg` and
 * the agent itself injected into the payload.
 */
export interface AgentEventDispatch {
  /**
   * Fire-and-forget notification in the agent's scope. Every listener is
   * invoked; synchronous throws and returned-promise rejections are logged and
   * contained per listener, so a notification cannot veto lifecycle progress
   * or starve a later observer.
   * @param name - the agent-subject event to emit.
   * @param payload - the event's payload fields; `agent` is injected.
   */
  emit<K extends AgentSubjectEvent>(name: K, payload: PayloadRest<K>): void;
  /**
   * Awaited in-order dispatch (Cordis `serial`) in the agent's scope.
   * @param name - the agent-subject event to dispatch.
   * @param payload - the event's payload fields; `agent` is injected.
   * @returns the serial chain's result (the first bail value, if any).
   */
  serial<K extends AgentSubjectEvent>(
    name: K,
    payload: PayloadRest<K>
  ): Promise<Awaited<Return<Events[K]>>>;
  /**
   * Around-middleware dispatch (Cordis `waterfall`) in the agent's scope. The
   * declared event parameters already end with the `next` callback, so `rest`
   * is exactly the event's arguments after the payload — the final element
   * being the innermost `next` (the default the listener chain wraps).
   * @param name - the agent-subject event to dispatch.
   * @param payload - the event's payload fields; `agent` is injected.
   * @param rest - the event's arguments after the payload (the `next` callback).
   * @returns the waterfall's composed result.
   */
  waterfall<K extends AgentSubjectEvent>(
    name: K,
    payload: PayloadRest<K>,
    ...rest: Tail<K>
  ): Return<Events[K]>;
}

/**
 * Build the fused scope carrier for one agent subject.
 *
 * The carrier is a stateless routing object. {@link agentEvents} accepts an
 * existing carrier, so callers that dispatch repeatedly for the same agent
 * (the loop driver) build it once in the agent's constructor and reuse it,
 * keeping hot-path dispatches allocation-free.
 * @param agent - the subject agent and scope key.
 * @returns the carrier passed as the event dispatcher `this` value.
 */
export function agentCarrier(agent: Agent): Scoped<Agent> {
  return scopeTarget(agent, agent);
}

/**
 * Build a dispatcher that couples the agent subject to its scope carrier.
 * @param ctx - the context to dispatch through (any context of the app).
 * @param agent - the subject agent; also the scope-carrier key.
 * @param carrier - the scope carrier to dispatch through; defaults to
 * {@link agentCarrier} for the agent. Pass a constructor-built carrier to
 * avoid rebuilding it for every dispatch.
 * @returns the fused dispatcher.
 */
export function agentEvents(
  ctx: Context,
  agent: Agent,
  carrier: Scoped<Agent> = agentCarrier(agent)
): AgentEventDispatch {
  // The ordinary dispatch methods forward through Cordis' variadic mixins. The
  // fused (carrier, name, payload, ...rest) tuple is provably a valid argument
  // list for the matching thisArg overload, but TypeScript cannot relate the
  // generic Tail<K> spread back to that overload's conditional parameter
  // tuple — hence one contained, shape-preserving cast per method.
  const fused = <K extends AgentSubjectEvent>(payload: PayloadRest<K>): PayloadOf<K> =>
    // The dispatcher owns the subject injection; callers pass PayloadRest, so
    // the fused record is exactly the declared payload. The spread comes
    // first, so a structurally acceptable payload that happens to carry an
    // `agent` field can never override the injected subject.
    ({ ...payload, agent }) as PayloadOf<K>;
  return {
    emit(name, payload) {
      ctx.events.emitSafe(carrier, name, fused(payload));
    },
    async serial(name, payload) {
      // The events mixin accessor returns a pre-bound function; the variadic
      // thisArg overload cannot be related to the generic name/payload pair.
      const serial = ctx.serial as (
        thisArg: Scoped<Agent>,
        name: string,
        ...args: unknown[]
      ) => Promise<never>;
      return await serial(carrier, name, fused(payload));
    },
    waterfall(name, payload, ...rest) {
      const waterfall = ctx.waterfall as (
        thisArg: Scoped<Agent>,
        name: string,
        ...args: unknown[]
      ) => never;
      return waterfall(carrier, name, fused(payload), ...rest);
    }
  };
}

/**
 * Emit one contained agent notification without allocating a retained dispatcher.
 * @param ctx - the context to dispatch through.
 * @param agent - the subject agent and scope key.
 * @param name - the agent-subject event to emit.
 * @param payload - the event's payload fields; `agent` is injected.
 */
export function emitAgentEvent<K extends AgentSubjectEvent>(
  ctx: Context,
  agent: Agent,
  name: K,
  payload: PayloadRest<K>
): void {
  agentEvents(ctx, agent).emit(name, payload);
}

/**
 * Build the prompt assembly context with agent and scope set together, so
 * agent-scoped prompt and tool contributions cannot be silently omitted.
 * @param agent - the agent the assembly is for.
 * @param signal - the current turn's explicit control signal, when assembly belongs to a turn.
 * @returns the context to pass to `assemble()`.
 */
export function assembleContextFor(agent: Agent, signal?: AbortSignal): AssembleContext {
  return { agent, scope: agent, ...(signal === undefined ? {} : { signal }) };
}

// ---------------------------------------------------------------------------
// The agent registry
// ---------------------------------------------------------------------------

/**
 * Synchronous finalizer returned by unpublished Agent setup when its
 * contributions need validation at the exact publication commit point.
 */
export interface AgentSetupCommit {
  /**
   * Validate and commit the prepared setup immediately before publication.
   * @throws when publication must roll the unpublished Agent back.
   */
  commit(): void;
}

/**
 * Compose an unpublished Agent scope and optionally return its publication commit.
 * @param agentCtx - unpublished Agent scope.
 * @param agent - unpublished Agent being composed.
 * @returns an optional synchronous commit invoked after setup awaits settle and immediately before publication.
 */
export type AgentSetup = (
  agentCtx: Context,
  agent: Agent
) => AgentSetupCommit | Promise<AgentSetupCommit | void> | void;

/**
 * Options for programmatically creating an agent through the registry factory
 * ({@link AgentRegistry.create}). The caller supplies the single live
 * `sessionId` shared by the agent registry and session log (e.g. an
 * ACP-generated id), plus optional session metadata (the validated `cwd`, fork
 * lineage); the factory creates the session and agent under that identity.
 */
export interface CreateAgentOptions {
  /** The live agent/session identity. */
  readonly sessionId: SessionId;
  /** Live parent Agent for runtime ownership; omit for a root Agent. */
  readonly parentAgent?: Agent;
  /**
   * Session creation metadata: validated absolute `cwd`, `parentSession`
   * fork lineage, the `isSeeded` fork marker, the coarse `origin`
   * classification, and the `delegationDepth` recursion budget. Mirrors the
   * `cwd`/`parentSession`/`isSeeded`/`origin`/`delegationDepth` fields of
   * `CreateSessionOptions.meta` in session.ts (the internal-only
   * `createdAt`, used when reconstructing a persisted session, is deliberately
   * excluded — a factory caller never sets it). This is durable session data,
   * so the session boundary validates and snapshots it before asynchronous
   * setup begins.
   */
  readonly meta?: {
    readonly cwd?: string;
    readonly parentSession?: SessionId;
    readonly isSeeded?: boolean;
    readonly origin?: 'subagent';
    readonly delegationDepth?: number;
    readonly agentPreset?: string;
  };
  /** Exact fork-inherited prefix length when the session metadata sets `isSeeded`. */
  readonly inheritedEventCount?: SessionLogOffset;
  /**
   * Initial replay/fork history, contiguous from seq 0 with lossless-JSON data.
   * A fork supplies an exact parent prefix, its inherited marker, and closers
   * for the open tail. Previously closed steps and turns remain unchanged.
   * The factory validates and snapshots the seed before publication.
   */
  readonly seed?: readonly SessionEvent[];
  /** Per-agent options (model, …). */
  readonly agentOptions?: AgentOptions;
  /** Optional creation-only cancellation signal; detached before the returned handle becomes visible. */
  readonly signal?: AbortSignal;
  /**
   * Creation-time composition of the agent's scoped world. The factory awaits
   * setup after minting `agentCtx` but BEFORE inserting or announcing either
   * the session or agent, so observers can never see a partially configured
   * world. Setup may return an {@link AgentSetupCommit}; the factory invokes its
   * synchronous `commit()` after every setup await settles and immediately
   * before registry publication. This lets mutable provisioning revalidate at
   * the exact publication boundary. Everything registered through `agentCtx`
   * (scoped tools, prompt sections/variables, `restrict()`, listeners, awaited
   * child plugins) exists before `session/created`, `agent/created`,
   * and the first prompt assembly. A setup
   * throw/rejection, commit throw, or owner disposal rolls the scope back
   * without publishing either id.
   *
   * **Setup composes, it never drives**: the callback is trusted same-process
   * code and receives the full scoped context, so this is a contract rather
   * than a runtime restriction. Drive the agent only after creation resolves.
   */
  readonly setup?: AgentSetup;
}

/**
 * Options for resuming an agent on a persisted session
 * ({@link AgentRegistry.resume}).
 */
export interface ResumeAgentOptions {
  /** The persisted session id to load and use as the live agent/session identity. */
  readonly resumeSessionId: SessionId;
  /** Live parent Agent for runtime ownership; omit for a root Agent. */
  readonly parentAgent?: Agent;
  /** Per-agent options (model, …). */
  readonly agentOptions?: AgentOptions;
  /** Optional creation-only cancellation signal for persistence load/setup; detached before return. */
  readonly signal?: AbortSignal;
  /**
   * Resume-time composition of the agent's fresh scoped world. Persistence is
   * loaded first; the factory then mints `agentCtx` and awaits setup while the
   * reconstructed session and agent remain unpublished. The callback has the
   * same trusted composition-only contract and optional synchronous
   * publication commit as {@link CreateAgentOptions.setup}: all registrations
   * exist before either creation announcement, and rejection, commit failure,
   * or owner disposal rolls the transaction back without publishing either id.
   */
  readonly setup?: AgentSetup;
  /** Trusted host recovery after scoped setup, before publication or synthetic
   * interrupted-turn closers. May append proven results to the owned session;
   * must not drive the loop. Wake requests remain parked until resumePending.
   * Decision checkpoints can persist a proven repair suffix and decision intent
   * before invoking a provider; failure retains those facts for the next recovery. */
  readonly recover?: (
    agent: Agent,
    signal: AbortSignal
  ) => Promise<void | { readonly deferTurnClose?: boolean }>;
}

/**
 * An owned agent plus its disposer, returned by {@link AgentRegistry.create} /
 * {@link AgentRegistry.resume}. The disposer is a CAPABILITY: among consumers,
 * only the holder can tear this agent down. The registered factory provider is
 * also a structural owner because the scoped agent depends on that provider's
 * service API; provider unload stops and drains every live handle it made.
 * `dispose()` stops the loop, awaits its exit, unregisters the agent, removes
 * its session from the store, and finally unwinds its scoped world.
 *
 * `ctx.agents.get(id)` still returns a bare {@link Agent} — the handle is
 * exposed only to the consumer owner that created it; the structural provider
 * reaches the same teardown internally. Config-created agents (the loop's own
 * startup) are owned by the loop fiber and never need a handle.
 */
export interface AgentHandle {
  agent: Agent;
  dispose(): Promise<void>;
}

/**
 * The agent-creation factory the loop implementation provides to the registry
 * via {@link AgentRegistry.setFactory}. Kept on the agent interface so
 * consumers (e.g. the ACP bridge) program against `ctx.agents` without
 * depending on the concrete agent-loop module.
 */
export interface AgentFactory {
  /**
   * Create a new agent on a caller-supplied session id. Async because creation
   * awaits unpublished setup, invokes its optional synchronous commit, inserts
   * both session and agent, announces session creation, and awaits serial
   * `agent/created` listeners before releasing queued work. The sequence is
   * rollback-covered, but notifications delivered before a later listener
   * failure remain observable; every agent or session creation announcement
   * that began is paired by `agent/disposed` or `session/disposed` during
   * rollback. The owner disposes the resolved handle to stop/drain,
   * unregister, remove the session, and unwind the scope.
   * The registry passes a context carrying the `create()` caller's fiber and
   * scope as `ownerCtx`. The implementation attaches the unpublished
   * transaction and resulting lifecycle to that owner; it must not infer
   * ownership from the factory object's registration context.
   * @param ownerCtx - caller-bound context that owns the transaction and live handle.
   * @param options - agent/session identity, configuration, optional live parent, and setup.
   * @returns the owned handle after setup and both creation announcements complete.
   */
  createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle>;
  /**
   * Resume an agent on a persisted session. Async because it opens the
   * persisted session for write, reads and repairs the log, publishes it, and
   * awaits the optional unpublished setup transaction; must be called after
   * `ctx.sessionPersistence` exists (consumers inject `sessionPersistence`).
   * Publication follows the same setup-commit and ordered boundary as
   * {@link createAgent}.
   * @param ownerCtx - caller-bound context that owns load, setup, and the live handle.
   * @param options - persisted identity, configuration, optional live parent, and setup.
   * @returns the owned handle after setup, both announcements, and loop start complete.
   */
  resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle>;
}

/** Thrown when create/resume is called before an agent factory is registered. */
const NO_FACTORY_MESSAGE = 'no agent factory registered (load an agent-loop plugin)';
const NO_INITIATOR_MESSAGE = 'no initiating agent is active';
const DISPOSED_INITIATOR_MESSAGE = 'agent initiator scope is disposed';

/** All mutable lifecycle state for one exact registry entry. */
interface AgentEntry {
  readonly id: SessionId;
  readonly agent: Agent;
  /** Runtime creator-agent ownership; independent of durable session lineage. */
  readonly owner: Agent | undefined;
  readonly carrier: Scoped<Agent>;
  announced: boolean;
  announcing: boolean;
  detachRequested: boolean;
}

/** One tracked boundary plus its inherited nesting chain. */
interface InitiatorRun {
  active: boolean;
  readonly parent: InitiatorRun | undefined;
}

/** Plain holder prevents Cordis from tracing the factory field before the caller context is known. */
interface FactorySlot {
  readonly target: AgentFactory;
}

/**
 * Agent service (`ctx.agents`): tracks live agents and carries the initiating
 * Agent through one process-local asynchronous driver chain. Agent *creation*
 * is provided by whichever plugin implements the {@link AgentFactory}
 * (the agent loop), registered via {@link AgentRegistry.setFactory}.
 *
 * Initiator methods provide same-process causal attribution only. Ambient
 * presence is neither liveness proof nor authorization; subjects and owners
 * remain explicit, as does identity at worker, process, persistence, and wire
 * boundaries. Returned Promise boundaries drain during teardown, except a
 * nested lineage that starts an owning-fiber unload is excluded from its own drain.
 */
export class AgentRegistry extends Service {
  private store = new Map<SessionId, AgentEntry>();
  private factory: FactorySlot | undefined;
  private readonly initiators = runtimePlatform().asyncContext<Agent | undefined>();
  private readonly initiatorRuns = runtimePlatform().asyncContext<InitiatorRun>();
  private initiatorState: 'active' | 'closing' | 'disposed' = 'active';
  private activeInitiatorRuns = 0;
  private initiatorDrain: { promise: Promise<void>; resolve: () => void } | undefined;
  private initiatorDisposal: Promise<void> | undefined;

  constructor(ctx: Context) {
    super(ctx, 'agents');
    // KeeCo deviation: the upstream constructor also registered typert
    // lookups for `agent`; no KeeCo composition registers a typert host.
    ctx.on('internal/status', (fiber) => {
      if (fiber.state === FiberState.UNLOADING && this.hasLifecycleAncestor(fiber)) {
        this.closeInitiators();
      }
    });
    ctx.effect(
      function* (this: AgentRegistry) {
        yield () => this.disposeInitiators();
        yield () => {
          this.closeInitiators();
        };
      }.bind(this),
      'agents.initiatorLifecycle()'
    );
    // KeeCo deviation: the upstream constructor also installed the
    // dsh-workspace archive-admission listeners (`turn` activity family and
    // session-stop cancellation); KeeCo composes no workspace registry.
  }

  /**
   * Read the Agent that initiated the inherited asynchronous driver chain.
   * Use this optional form for logging, tracing, metrics, or host attribution
   * that also supports agentless calls. When a parent creates a child, setup
   * reports the causal parent while the setup callback's Agent parameter
   * identifies the child.
   * @returns the inherited Agent, or `undefined` outside an initiator boundary
   *   and inside an explicit clearing boundary.
   * @throws when this service instance has been disposed.
   */
  currentInitiator(): Agent | undefined {
    this.assertInitiatorsReadable();
    return this.initiators.getStore();
  }

  /**
   * Read the initiating Agent and fail when no initiator boundary is active.
   * Use this for private helpers contractually below a driver, or for a
   * deployment-owned outbound request whose contract forbids agentless calls.
   * Generic or direct-call paths use optional lookup or explicit request fields.
   * @returns the inherited Agent.
   * @throws when no initiator is active or this service instance has been disposed.
   */
  requireInitiator(): Agent {
    const agent = this.currentInitiator();
    if (agent === undefined) throw new Error(NO_INITIATOR_MESSAGE);
    return agent;
  }

  /**
   * Run an operation with one exact Agent as its process-local initiator. The
   * exact synchronous value or Promise returned by the operation is preserved.
   * Custom drivers and test harnesses wrap their complete returned foreground
   * lifetime.
   * A queue or wire receiver may establish this boundary only after validating
   * explicit identity and resolving the exact live Agent; this method does neither.
   * Detached work remains owned by the subsystem that starts it.
   * @param agent - initiating Agent to inherit; presence is neither liveness proof nor authorization.
   * @param operation - synchronous or asynchronous operation to invoke.
   * @returns the exact value returned by `operation`.
   * @throws when the initiator scope is closing/disposed, or when `operation` throws.
   */
  withInitiator<T>(agent: Agent, operation: () => T): T {
    return this.runWithInitiator(agent, operation);
  }

  /**
   * Run an operation inside a boundary that hides any inherited initiating
   * Agent. The exact synchronous value or Promise is preserved.
   * Use this while creating lazy shared timers, queue pumps, pool maintenance,
   * watchers, or exporters so they do not inherit the first Agent that happens
   * to initialize them. It clears only initiator attribution, not explicit
   * fields, and does not own or drain detached resources.
   * @param operation - synchronous or asynchronous operation to invoke without an initiator.
   * @returns the exact value returned by `operation`.
   * @throws when the initiator scope is closing/disposed, or when `operation` throws.
   */
  withoutInitiator<T>(operation: () => T): T {
    return this.runWithInitiator(undefined, operation);
  }

  /**
   * Register the agent-creation factory (the loop calls this on construction,
   * effect-scoped). A traced Cordis service is canonicalized to its concrete
   * target; each create/resume call is then traced through that caller's
   * context so ownership follows the caller without stacking proxy layers.
   * Throws if a factory is already registered. Returns the disposer; on
   * dispose the factory slot is cleared.
   * @param factory - the loop-owned factory {@link create}/{@link resume} delegate to.
   * @returns the disposer that clears the factory slot. The exact
   *   Cordis effect disposer (single-shot): composite (generator) effects may
   *   yield it directly — exact identity nests the teardown in order.
   */
  setFactory(factory: AgentFactory): () => void {
    const dispose = this.ctx.effect(() => {
      if (this.factory !== undefined) throw new Error('an agent factory is already registered');
      // Avoid stacking two Cordis shadow layers when a caller passes a Service
      // already read through a context. Calls are re-traced through their
      // actual owner context below.
      const target =
        (factory as AgentFactory & { [symbols.original]?: AgentFactory })[symbols.original] ??
        factory;
      this.factory = { target };
      return () => {
        this.factory = undefined;
      };
    }, 'agents.setFactory()');
    // The exact cordis effect disposer (the agents.register() convention): a
    // caller's composite effect can yield it for in-order teardown; the
    // loop's constructor effect returns it directly, identity-nesting the
    // registration under that effect.
    return dispose;
  }

  /** Return the active creation factory. */
  private requireFactory(): FactorySlot {
    if (this.factory === undefined) throw new Error(NO_FACTORY_MESSAGE);
    return this.factory;
  }

  /**
   * Create and publish a new agent through the registered factory.
   * Distinct from {@link register} (which records an already-constructed
   * agent): this constructs the agent and its session. Rejects if no factory is
   * registered or creation/setup fails. The resolved {@link AgentHandle} lets
   * the owner tear down exactly this agent.
   * @param options - shared identity, optional live parent, session seed/metadata, and agent options.
   * @returns the handle after setup, rollback-covered publication, and loop start complete.
   */
  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    const ownerCtx = this.ctx;
    // Re-trace a Service-backed factory through the accessing context
    // explicitly. This preserves the loop's dependency origin while binding
    // its effects to ownerCtx; plain factories receive ownerCtx as an explicit
    // capability and need no Cordis tracker magic.
    const { target } = this.requireFactory();
    const receiver = getTraceable(ownerCtx, target);
    // Reflect.apply intentionally supplies the caller-traced receiver.
    return Reflect.apply(target.createAgent, receiver, [ownerCtx, options]);
  }

  /**
   * Load a persisted session and resume an agent on it through the registered
   * factory. Rejects if no factory is registered; the factory rejects if
   * session persistence is not configured or persistence/setup fails.
   * @param options - persisted identity, optional live parent, configuration, and setup.
   * @returns the handle after setup, rollback-covered publication, and loop start complete.
   */
  async resume(options: ResumeAgentOptions): Promise<AgentHandle> {
    const ownerCtx = this.ctx;
    const { target } = this.requireFactory();
    const receiver = getTraceable(ownerCtx, target);
    return Reflect.apply(target.resume, receiver, [ownerCtx, options]);
  }

  /**
   * Register a live agent with source `startup`. Rejects if the id is already registered or a
   * serial `agent/created` listener fails. Emits `agent/disposed`
   * when the calling fiber is disposed — both with the agent's scope carrier
   * (`scopeTarget(agent, agent)`): the subject is the agent in hand, so the
   * emits are scope-filtered regardless of which context invoked `register`
   * (calling through `agent.ctx` scopes EFFECTS; dispatch scoping always
   * requires passing the carrier). The entry is a runtime root; factory-backed
   * creation uses `options.parentAgent` for child ownership. Await the registration before using the agent.
   * @param agent - the already-constructed agent to record in the store.
   * @returns the awaitable Cordis effect disposer (single-shot; a repeat call
   *   returns undefined without awaiting an in-flight teardown). Exact
   *   identity is load-bearing: a composite (generator) effect that owns a
   *   teardown ORDER — the agent factory's lifecycle chain — must yield THIS
   *   function so Cordis nests the unregistration at that yield position;
   *   yielding a wrapper would leave it disposing as a concurrent sibling on
   *   owner unload, unregistering the agent (and emitting `agent/disposed`)
   *   while its final turn is still draining.
   */
  register(agent: Agent): ReturnType<Context['effect']> {
    return this.ctx.effect(
      async function* (this: AgentRegistry) {
        yield this.enter(agent, undefined);
        await this.announce(agent, 'startup');
      }.bind(this),
      'agents.register()'
    );
  }

  /**
   * Insert an already-constructed agent without announcing it. This is the
   * advanced ordered-lifecycle primitive used by the async agent factory: it
   * first completes setup while the agent is unpublished, then assigns the
   * returned detach closure into its pre-installed composite teardown before
   * calling {@link announce}. Ordinary callers use {@link register}.
   * @param agent - the prepared, unpublished agent.
   * @param owner - explicitly supplied live runtime owner, or
   *   undefined for a top-level runtime root. This is runtime ownership, not
   *   the resumed session's durable parent lineage.
   * @returns an idempotent closure that removes this exact entry and emits
   *   `agent/disposed` with listener failures contained. When called from a
   *   `agent/created` listener, removal and disposal wait until the serial
   *   creation dispatch settles.
   */
  enter(agent: Agent, owner: Agent | undefined): () => void {
    const id = agent.id;
    if (id !== agent.session.id) {
      throw new Error(`agent id "${id}" does not match session id "${agent.session.id}"`);
    }
    const carrier = scopeTarget(agent, agent);
    // This is the authoritative collision boundary. Concurrent create/resume
    // operations may both prepare, but only one exact entry can publish.
    if (this.store.has(id)) throw new Error(`agent "${id}" is already registered`);
    const entry: AgentEntry = {
      id,
      agent,
      owner,
      carrier,
      announced: false,
      announcing: false,
      detachRequested: false
    };
    this.store.set(id, entry);
    let entered = true;
    const detach = (): void => {
      if (!entered) return;
      entered = false;
      // Every callback reached by this creation dispatch must observe the same
      // live entry, and disposal must follow creation. A listener may own
      // the advanced detach capability, so make that ordering structural:
      // visibility and the paired disposal are deferred until announce()'s
      // serial dispatch has settled.
      if (entry.announcing) {
        entry.detachRequested = true;
        return;
      }
      this.detachEntered(entry);
    };
    return detach;
  }

  /** Remove one exact entered agent and emit its paired disposal when announced. */
  private detachEntered(entry: AgentEntry): void {
    entry.detachRequested = false;
    // A stale capability can never delete a later same-id lifecycle. The
    // captured entry identity is the final boundary.
    /* v8 ignore next -- enter() rejects replacement while this single-shot detach capability is live. */
    if (this.store.get(entry.id) !== entry) return;
    this.store.delete(entry.id);
    // An insertion rolled back before announce was never externally created,
    // so emitting disposed would invent an impossible lifecycle edge. Marking
    // happens before the created emit: if a later created listener throws,
    // earlier listeners may already have observed it and must see disposal.
    if (!entry.announced) return;
    this.emitDisposed(entry);
  }

  /** Emit the paired disposal edge through the entry's stable carrier. */
  private emitDisposed(entry: AgentEntry): void {
    const args: unknown[] = [entry.carrier, 'agent/disposed', { agent: entry.agent }];
    for (const callback of this.ctx.events.dispatch('emit', args)) {
      try {
        const returned: unknown = callback(...args);
        void Promise.resolve(returned).catch((error: unknown) => {
          this.ctx.logger.warn(
            `agent "${entry.id}": agent/disposed listener rejected: ${String(error)}`
          );
        });
      } catch (error: unknown) {
        this.ctx.logger.warn(
          `agent "${entry.id}": agent/disposed listener threw: ${String(error)}`
        );
      }
    }
  }

  /**
   * Announce an agent previously inserted with {@link enter}.
   * @param agent - the live inserted agent to announce.
   * @param source - fresh creation, resume, clear, or compaction source.
   * @param signal - optional factory initialization cancellation signal passed to listeners.
   * @returns completion of the serial creation listeners; a listener failure rejects.
   * @throws if `agent` is not the exact live registry entry for its id, or its
   *   creation announcement already began (including a reentrant call from a
   *   creation listener).
   */
  async announce(agent: Agent, source: SessionStartSource, signal?: AbortSignal): Promise<void> {
    const entry = this.store.get(agent.id);
    if (entry === undefined || entry.agent !== agent) {
      throw new Error(`agent "${agent.id}" is not live in this registry`);
    }
    if (entry.announced || entry.announcing) {
      throw new Error(`agent "${entry.id}" was already announced`);
    }
    // Mark before dispatch so a listener cannot recursively create a second
    // lifecycle edge; detach still pairs a partially delivered first edge.
    entry.announcing = true;
    entry.announced = true;
    try {
      await this.ctx.serial(entry.carrier, 'agent/created', {
        agent: entry.agent,
        source,
        ...(signal === undefined ? {} : { signal })
      });
    } finally {
      entry.announcing = false;
      if (entry.detachRequested) this.detachEntered(entry);
    }
  }

  /**
   * Look up a live agent.
   * @param id - the shared agent/session id to look up.
   * @returns the agent, or undefined when no live agent has that id.
   */
  get(id: SessionId): Agent | undefined {
    return this.store.get(id)?.agent;
  }

  /**
   * Test whether a live agent was created through one exact parent agent's
   * scoped context. Runtime ownership is independent of durable session
   * lineage and remains unambiguous when unrelated providers reuse an id.
   * @param id - the candidate child agent's shared agent/session id.
   * @param owner - the expected runtime creator agent.
   * @returns true only while the exact child entry is live under that owner.
   */
  isOwnedBy(id: SessionId, owner: Agent): boolean {
    return this.store.get(id)?.owner === owner;
  }

  /**
   * All live agents, in registration order.
   * @returns a fresh array; mutating it does not affect the registry.
   */
  list(): Agent[] {
    return [...this.store.values()].map((entry) => entry.agent);
  }

  /**
   * All live top-level agents in registration order. A top-level agent was
   * created without an owning agent context; durable session lineage does
   * not affect this runtime relation, so a resumed fork may still be a root.
   * @returns a fresh array; mutating it does not affect the registry.
   */
  roots(): Agent[] {
    return [...this.store.values()]
      .filter((entry) => entry.owner === undefined)
      .map((entry) => entry.agent);
  }

  /** Reject new initiator boundaries while inherited continuations drain. */
  private closeInitiators(): void {
    if (this.initiatorState === 'active') this.initiatorState = 'closing';
  }

  /** Wait for returned-Promise boundaries, then invalidate retained references. */
  private disposeInitiators(): Promise<void> {
    return (this.initiatorDisposal ??= (async () => {
      this.closeInitiators();
      this.releaseReentrantInitiatorRuns();
      if (this.activeInitiatorRuns !== 0) {
        this.initiatorDrain ??= (() => {
          let resolve!: () => void;
          const promise = new Promise<void>((res) => {
            resolve = res;
          });
          return { promise, resolve };
        })();
        await this.initiatorDrain.promise;
      }
      this.initiatorState = 'disposed';
      this.initiators.disable();
      this.initiatorRuns.disable();
    })());
  }

  /** Establish one tracked initiator or clearing boundary. */
  private runWithInitiator<T>(agent: Agent | undefined, operation: () => T): T {
    if (this.initiatorState !== 'active') throw new Error(DISPOSED_INITIATOR_MESSAGE);
    const run: InitiatorRun = {
      active: true,
      parent: this.initiatorRuns.getStore()
    };
    this.activeInitiatorRuns += 1;
    let result: T;
    try {
      result = this.initiatorRuns.run(run, () => this.initiators.run(agent, operation));
    } catch (error: unknown) {
      this.releaseInitiatorRun(run);
      throw error;
    }
    if (runtimePlatform().isPromise(result)) {
      try {
        void Promise.prototype.then.call(
          result,
          () => {
            this.releaseInitiatorRun(run);
          },
          () => {
            this.releaseInitiatorRun(run);
          }
        );
      } catch {
        // A branded Promise may expose a failing @@species. Observer setup did
        // not attach, so preserve the exact return without leaking the run.
        this.releaseInitiatorRun(run);
      }
    } else {
      this.releaseInitiatorRun(run);
    }
    return result;
  }

  /** Whether one unloading fiber owns this service's lifecycle. */
  private hasLifecycleAncestor(candidate: Fiber): boolean {
    let fiber = this.ctx.fiber;
    while (true) {
      if (fiber === candidate) return true;
      const parent = fiber.parent.fiber;
      if (parent === fiber) return false;
      fiber = parent;
    }
  }

  private assertInitiatorsReadable(): void {
    if (this.initiatorState === 'disposed') throw new Error(DISPOSED_INITIATOR_MESSAGE);
  }

  /** Exclude the boundary chain that initiated this teardown from its own drain. */
  private releaseReentrantInitiatorRuns(): void {
    let run = this.initiatorRuns.getStore();
    while (run !== undefined) {
      this.releaseInitiatorRun(run);
      run = run.parent;
    }
  }

  private releaseInitiatorRun(run: InitiatorRun): void {
    if (!run.active) return;
    run.active = false;
    this.activeInitiatorRuns -= 1;
    if (this.activeInitiatorRuns !== 0) return;
    this.initiatorDrain?.resolve();
    this.initiatorDrain = undefined;
  }
}
