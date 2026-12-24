/**
 * Event-sourced session service: the append-only session log, the
 * in-memory store, the derived LLM message surface, request-header and
 * tool-history folds, crash/fork repair, fork seeds, the durable-persistence
 * contract, and the projection registry.
 *
 * Adopted from deepseek-harness `dsh-session`, `dsh-session-persistence`, and
 * `dsh-session-projection` (commit 477b4f420553e8a52c2fbccc464d7561b239c443,
 * MIT; see docs/runtime/upstream-lock.json and docs/runtime/ADOPTION-MAP.md). KeeCo owns
 * this implementation; the log semantics — contiguous seqs, the surface
 * contract (markers, source references, positional replacement), fold caches,
 * store publication lifecycle, fork seeds, storage validation, and the
 * projection drive — are preserved exactly.
 *
 * Recorded deviations (see ADOPTION-MAP):
 * - The upstream `typert` lookup registration in the SessionStore constructor
 *   is not absorbed: no KeeCo composition registers a typert host, and the
 *   service does not exist locally.
 * - KNOWN_SESSION_EVENT_TYPES is regenerated for the KeeCo vocabulary: 55
 *   entries (the four DeepSeek-branded/PTC entries of the upstream 59-entry
 *   catalog are dropped). Logs written by the currently-composed upstream
 *   chain stay readable; unknown types still fail closed unless `ignorable`.
 * - `structuredClone` boundaries use the shared `snapshotJsonValue` detachment
 *   (repo convention, same lossless-JSON guarantee): `snapshotSessionEvent`
 *   and the projection `checkpoint`.
 * - The projection validators are local callable `ProjectionSchema<T>` values
 *   (the @keeco/schemastery instance contract — one call validates and
 *   normalizes) instead of zod `ZodType<T>` with `.parse`: the repo
 *   standardizes on @keeco/schemastery and carries no zod dependency. Wire
 *   keys are correspondingly plain strings where the upstream used
 *   `Extract<keyof SessionProjectionMap, string>`, which collapses to `never`
 *   until a consumer merges keys into the table.
 * - The upstream optional `invariant` companion (which required a
 *   `dsh-invariants` service, not composed anywhere in KeeCo) is replaced by
 *   the same relational validation inlined: a module-private trace per Session
 *   validated at every seed event and every append, always on.
 * - SessionEventMap is declared with the fourteen core event types at this
 *   single site (cross-file interface merging is unavailable in-package; the
 *   types.ts MessageSourceMap precedent). Extended vocabulary lives only in
 *   the KNOWN catalog; P06 extends the map here if the local agent loop
 *   emits more.
 */

import { ResidentEventLog } from './resident-log.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { runtimePlatform } from './platform.js';

import { Context, Service } from '@keeco/cordis';
import {
  assertNever,
  brandNumber,
  brandString,
  deepEqualJson,
  deepFreeze,
  snapshotJsonValue,
  type JsonValue
} from './values.js';
import {
  HarnessError,
  SessionId,
  ToolCallId,
  type AssistantMessage,
  type DeveloperMessage,
  type LlmFailure,
  type Message,
  type MessageId,
  type SystemMessage,
  type SystemPromptUpdate,
  type TokenUsage,
  type ToolHistory,
  type ToolResultMessage,
  type ToolSchema,
  type UserMessage
} from './types.js';
import {
  callConfigEquals,
  type AssistantStreamRecord,
  type LlmCallConfig,
  type LlmCallConfigAdapterDefaults
} from './models.js';
import { type Scoped, scopeOf, scopeTarget } from './scope.js';

export { SessionId };

declare module '@keeco/cordis' {
  interface Context {
    sessions: SessionStore;
    sessionPersistence: SessionPersistence;
    sessionProjections: SessionProjectionRegistry;
  }
  interface Events {
    /**
     * Emitted once when an announced session enters the store (after
     * `SessionStore.announce`). Listener failures are logged and contained.
     * Scope-filtered dispatch reuses the owner scope captured at `enter`.
     * @param session - the session that became live in the store.
     * @mode emit
     */
    'session/created'(this: Scoped<Session>, session: Session): void;
    /**
     * Emitted once when an announced session leaves the store, including
     * publication rollback, but never for an entry whose creation announcement
     * did not begin. Listener failures are logged and contained.
     * @param session - the session that is no longer live in the store.
     * @mode emit
     */
    'session/disposed'(this: Scoped<Session>, session: Session): void;
    /**
     * Post-commit, fire-and-forget append feed. The listener snapshot resolves
     * before the log push, but callbacks run after it; observer failures are
     * logged and contained without making the committed append fail.
     * Scope-filtered dispatch reuses the session's owner scope.
     * @param session - the session whose log grew.
     * @param event - the appended event, exactly as recorded.
     * @mode emit
     */
    'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void;
    /**
     * Awaited parallel durability checkpoint: every listener runs and the
     * caller awaits all of them, with no waterfall veto. Scope-filtered
     * dispatch reuses the session's owner scope.
     * @param session - the session whose buffered events must reach durable storage.
     * @mode parallel
     */
    'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void;
  }
}

// ---------------------------------------------------------------------------
// Sequence brands and format version
// ---------------------------------------------------------------------------

/**
 * Admit a numeric value as an existing Session event position.
 * @param value - non-negative safe integer admitted by the owning log operation.
 * @returns the same number with the Session-sequence brand.
 */
export function SessionSeq(value: number): SessionSeq {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw new TypeError(`SessionSeq must be a non-negative safe integer, got ${String(value)}`);
  return brandNumber(value);
}

/**
 * Admit a numeric value as a Session log offset.
 * @param value - non-negative safe integer used as a gap or prefix length.
 * @returns the same number with the Session-log-offset brand.
 */
export function SessionLogOffset(value: number): SessionLogOffset {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw new TypeError(
      `SessionLogOffset must be a non-negative safe integer, got ${String(value)}`
    );
  return brandNumber(value);
}

/** Sequence number of one existing event in a Session log. */
export type SessionSeq = number & { readonly __keecoSessionSeq: unique symbol };
/** A Session log gap, prefix length, or read offset, which may equal the event count. */
export type SessionLogOffset = number & { readonly __keecoSessionLogOffset: unique symbol };
/** Inclusive Session event watermark, or `-1` before any event exists. */
export type SessionSeqCursor = SessionSeq | -1;

/**
 * Current logical Session format version, stamped into every newly written
 * {@link SessionHeader}. Current Session and persistence code accept only this
 * value; header-only readers classify supported historical formats, while an
 * event-body read composes the build-static adjacent chain and publishes only
 * this final generation before constructing a Session.
 *
 * The version is a single monotonic integer with no major/minor split. Whether
 * a bump is needed is decided by what the WRITER emits, never by what a newer
 * reader can accept: bump exactly when an older runtime could no longer handle
 * a new log with full semantic correctness ("parses without error" is not
 * correctness — silently skipping content that shapes reconstruction is a
 * wrong read). Only structural changes reach that bar: the header shape, the
 * {@link SessionEvent} envelope, core event semantics, or the surface
 * mechanism (the {@link SurfaceEventType} set and {@link SurfaceOp} variants).
 * Adding an ordinary event type does not bump — the per-event
 * {@link SessionEvent.ignorable} guard covers vocabulary growth instead. When
 * in doubt, bump: a near-identity upgrade step is almost free, a missed bump
 * makes older runtimes read new logs wrong silently.
 */
export const SESSION_FORMAT_VERSION = 4;

// ---------------------------------------------------------------------------
// Event vocabulary catalog
// ---------------------------------------------------------------------------

/**
 * Every `SessionEventMap` member plus the readable extended vocabulary this
 * build understands — the event catalog for the persistence read path. A log
 * containing a type outside this set is refused unless the event carries the
 * envelope's `ignorable` marker (see `SessionEvent.ignorable`): such a log was
 * likely written by a newer harness, and silently skipping a required event
 * would reconstruct a wrong session. The persisted `ignorable` marker is the
 * compatibility mechanism; event-name registration was rejected because it
 * does not classify omission safety and would make reads composition-dependent.
 *
 * Regenerated for KeeCo from the upstream 59-entry catalog (recorded
 * deviation): the four DeepSeek-branded/PTC entries are dropped.
 */
const KNOWN_SESSION_EVENT_TYPES = new Set([
  'agent-preset/selected',
  'agent/inbox/spliced',
  'surface/claimed',
  'surface/discarded',
  'approval/asked',
  'approval/decided',
  'approval/policy',
  'assistant/attempt',
  'assistant/message',
  'command/done',
  'command/run',
  'compaction/end',
  'compaction/result',
  'compaction/prune',
  'compaction/start',
  'compaction/summary',
  'context-policy/bound',
  'deliverables/presented',
  'decision/bound',
  'decision/requested',
  'decision/resolved',
  'decision/applied',
  'decision/consumed',
  'decision/settled',
  'developer/message',
  'feedback/message-delete',
  'feedback/message-put',
  'feedback/record',
  'goal/change',
  'hook/invoked',
  'hook/result',
  'image/offload',
  'llm/retry',
  'llm/retry-started',
  'model/selection',
  'permission/preset',
  'plan/mode',
  'request/context',
  'request/header',
  'sandbox/mode',
  'schedule/change',
  'session/end-seed',
  'session/title',
  'session/title-llm-request',
  'step/end',
  'step/start',
  'subagent/catalog',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'system/message',
  'team/member',
  'team/message/delivered',
  'team/message/queued',
  'team/task',
  'todo/write',
  'tool-workflow/agent-end',
  'tool-workflow/agent-start',
  'tool-workflow/run-end',
  'tool-workflow/run-start',
  'tool/call',
  'tool/result',
  'turn/end',
  'turn/start',
  'user/message',
  'workspace/changes'
]);

/** Event types whose model-visible effects require an explicit pure interpreter. */
const MESSAGE_PROJECTION_EVENT_TYPES = new Set(['image/offload']);

// ---------------------------------------------------------------------------
// Core event data shapes
// ---------------------------------------------------------------------------

/** Why an active agent driver was cancelled. */
export type AgentCancelCause =
  | { readonly kind: 'user' }
  | { readonly kind: 'parent' }
  | { readonly kind: 'hook'; readonly reason: string }
  | { readonly kind: 'disposed' };

/** Durable cancellation cause, including imports whose original coarse record carried no cause. */
export type TurnEndCancelCause = AgentCancelCause | { readonly kind: 'legacy' };

/** Why a turn ended. Merge-extensible sum type. */
export interface TurnEndReasonMap {
  completed: { kind: 'completed' };
  /** A cancellation request interrupted the live turn. */
  aborted: { kind: 'aborted'; reason: TurnEndCancelCause };
  blocked: { kind: 'blocked'; reason?: string };
  'waiting-decision': { kind: 'waiting-decision'; decisionId: string };
  /**
   * The turn failed. `error` is always a structured failure: the `LlmError`
   * facts verbatim, or `{ message: errorChain(error), code: 'UNKNOWN' }`
   * flattened from any other error.
   */
  error: { kind: 'error'; error: LlmFailure };
  /** At least one step reached its output-token ceiling, even if a plugin continued the turn. */
  'max-tokens': { kind: 'max-tokens' };
  /**
   * A crash-orphaned turn was closed after the fact: agent-loop resume appends
   * this closer for a stored log whose last turn never ended, and session-query
   * synthesizes it on cold reads. The loop never emits this marker live, and
   * the events recorded before the crash remain intact.
   */
  interrupted: { kind: 'interrupted' };
  /**
   * Fork-seed construction closed a turn that was still open at the fork
   * boundary in the source session. Only fork seeds carry this marker — the
   * loop never emits it — and the source events before the boundary remain
   * intact in the child.
   */
  forked: { kind: 'forked' };
}

/** The union over {@link TurnEndReasonMap} — why a turn ended. */
export type TurnEndReason = TurnEndReasonMap[keyof TurnEndReasonMap];

/**
 * Logged request state outside derived history: call config and tools. The
 * system prompt is derived history — surface node 0, a `system/message` event.
 * The latest full `request/header` snapshot reconstructs the header; canonical
 * empty optional fields are absent.
 */
export interface EpochHeader {
  /** The conversation's call configuration (provider, model, reasoning effort, and sampling scalars). */
  config: LlmCallConfig;
  /** Effective config fields materialized from the exact adapter rather than proposed by a caller. */
  adapterDefaults?: LlmCallConfigAdapterDefaults;
  /** Assembled tool schemas; absent for a tool-less request. */
  tools?: ToolSchema[];
  /** Retired request text; system prompts belong to system/message events. */
  system?: never;
}

/** Registration-bound metadata for one resolved model route. */
export interface RequestContext {
  /** Registered provider route the metadata belongs to. */
  provider: string;
  /** Provider-owned model id the metadata belongs to. */
  model: string;
  /** Maximum combined request and response context in tokens, when advertised. */
  contextWindow?: number;
  /** `'in-history'` when the route reads the latest `system` message at any position as the effective system prompt. */
  systemPromptUpdate?: SystemPromptUpdate;
}

/**
 * Why a `request/header` snapshot was appended: `'initial'` — the log's first
 * header (a new conversation); `'resume'` — a loop instance's first request
 * over a log that already has header events (process restart, fork seed);
 * `'change'` — a later request used a different header; `'series'` — an unchanged
 * header began an explicitly distinct message series or followed a surface
 * replacement. Other reasons carry `startsSeries` when a new series coincides.
 */
export type RequestHeaderReason = 'initial' | 'resume' | 'change' | 'series';

/**
 * The merge-extensible, append-only source of truth for an agent interaction.
 * Message history is derived from this log. Every event is lossless JSON and
 * sequence numbers stay contiguous. Assistant attempt events embed their exact
 * compact raw streams so persistence stores one durable settlement per attempt.
 *
 * KeeCo declaration site (recorded deviation): the fourteen core types live
 * here and only here; the readable extended vocabulary lives in
 * {@link KNOWN_SESSION_EVENT_TYPES}.
 */
export interface SessionEventMap {
  /** Durable inputs join execution order when claimed, after prior replies. */
  'surface/claimed': { messageIds: string[] };
  'surface/discarded': { messageIds: string[] };
  /**
   * Opens turn `turn` before the loop claims queued input or runs pre-step.
   * Rejection, empty input, cancellation, or failure may close it with no
   * step; otherwise the following identified `user/message` event or batch
   * records the messages entering the step.
   */
  'turn/start': { turn: number };
  /**
   * Closes turn `turn` with the {@link TurnEndReason} that ended it. A turn
   * with no entered step has no `step/start` or `step/end`. The loop does not
   * await a flush at turn boundaries: the checkpoint policy owns the
   * per-request durability checkpoint, and consumers that read storage after
   * `whenIdle()` flush themselves.
   */
  'turn/end': { turn: number; reason: TurnEndReason };
  /** Opens step `step` of turn `turn` — one model call plus the tool executions it requested. */
  'step/start': { turn: number; step: number };
  /** Closes step `step` of turn `turn`. */
  'step/end': { turn: number; step: number };
  /**
   * A user-role message on the model-visible surface: a direct human prompt
   * (the queued message claimed for this turn), a synthetic `agent.inject()`
   * context (file-change notices, skill content, schedule notifications, …),
   * or an entered goal continuation round. All three project their `content`
   * verbatim; `source` tells them apart.
   */
  'user/message': UserMessage;
  /** An incremental agent session change admitted at the named turn and step. */
  'developer/message': {
    turn: number;
    step: number;
    message: DeveloperMessage;
    /** Earlier request/header defining every tool addition; required exactly when additions are present. */
    headerSeq?: SessionSeq;
  };
  /**
   * The rendered system prompt on the model-visible surface. The loop appends
   * the first one as surface node 0 before the step's first `user/message`.
   * A prepared in-history route can append nonempty changes in a continuing
   * series. An incapable route or new series normalizes text to the first system
   * node. Normalization empties nonempty later nodes, then rewrites the head if
   * needed, through logged per-node replacements. An empty rendering always
   * clears all active system nodes, leaving no older instructions model-visible.
   * Empty later nodes are dormant and project to no message; an empty head with
   * no active later node records "no system prompt".
   */
  'system/message': { turn: number; step: number; message: SystemMessage };
  /**
   * Assembled assistant message for one step (derived history uses this).
   * Carries the step's `usage` when the adapter reported token accounting, so
   * the model output and its accounting travel together (there is no separate
   * usage record). `usage` is absent when the adapter reported none. A turn
   * cancelled mid-stream finalizes its delivered text/reasoning prefix as this
   * event with `interrupted: true`; undispatched tool calls are absent. The
   * marker distinguishes that prefix without re-deriving interruption from turn
   * boundaries. An aborted turn with no such event streamed no visible content.
   */
  'assistant/message': {
    turn: number;
    step: number;
    message: AssistantMessage;
    /** Exact timed model stream, compacted without joining delta boundaries. */
    stream: AssistantStreamRecord[];
    /** Reconstructed from a committed response, not a new upstream stream. */
    receiptRecovery?: {
      version: 'native-model-receipt-v1';
      callId: string;
      requestDigest: string;
    };
    usage?: TokenUsage;
    interrupted?: true;
  };
  /**
   * One model attempt that committed no surface message. The embedded stream
   * preserves a failed, retried, cancelled, or stream-error attempt that
   * reached settlement without fabricating model-visible history.
   */
  'assistant/attempt': { turn: number; step: number; stream: AssistantStreamRecord[] };
  /**
   * The model requested one tool invocation: `name` with the raw `arguments`
   * JSON string exactly as the model produced it (unparsed). `callId` pairs the
   * call with its `tool/result`.
   */
  'tool/call': { turn: number; step: number; callId: ToolCallId; name: string; arguments: string };
  /**
   * A completed tool call's model-facing result, optional internal failure
   * identity and user-facing reason, and optional tool-private `meta`
   * presentation payload. The reason remains outside the model-facing message.
   * `meta` is opaque to the core (the producing tool owns its shape and reads
   * it back in `presentResult`) but MUST be JSON-serializable: `Session.append`
   * runtime-validates all event data with `isJsonValue`, so a non-serializable
   * `meta` is rejected at the source, and the durable log reproduces the
   * identical card on replay.
   */
  'tool/result': {
    turn: number;
    step: number;
    message: ToolResultMessage;
    /**
     * Optional failure identity and raw user-facing reason, outside model content;
     * allowed only when the message has `isError: true`.
     */
    error?: { name: string; code: string; reason?: string; denialBoundary?: string };
    observation?: string;
    meta?: JsonValue;
    /** Final policy outcome, outside model content. A continuation is safe only
     * after all listed contexts have also reached the durable inbox/history. */
    continuation?: {
      version: 'native-tool-consumption-v1';
      contextIds: MessageId[];
      concludesTurn: boolean;
    };
    /** Fenced recovery proved no durable dispatch for this model declaration.
     * This records non-execution, never a successful effect or tool receipt. */
    notDispatched?: {
      version: 'native-unstarted-tool-v1';
      modelCallId: string;
      requestDigest: string;
    };
  };
  /**
   * Full header for the next request, appended inside its step before dispatch.
   * It is log-only; the latest snapshot reconstructs the request header.
   */
  'request/header': {
    header: EpochHeader;
    reason: RequestHeaderReason;
    /** This request begins a distinct model-message series, independently of the header reason. */
    startsSeries?: true;
  };
  /**
   * Route metadata for the next request, logged only when the route, capacity,
   * or system prompt update mode changes. It does not participate in request
   * reconstruction or header equality. Prompt admission uses the bound prepared
   * call's capability, not this snapshot from an earlier request.
   */
  'request/context': RequestContext;
  /**
   * Separates inherited or restored history from later lifecycle-owned work.
   * This log-only marker need not be at {@link Session.firstLiveSeq}: a fork
   * seed can already contain its tagged marker and child-owned synthetic
   * closers before construction.
   *
   * A fresh fork child owns one `{ inherited: true }` marker at its exact
   * inherited-prefix cut, even when that prefix ends in an ancestor marker.
   * `buildForkSeed` appends that marker before any synthetic closers; the
   * `Session` constructor supplies it when given only the inherited prefix.
   * The last tagged marker is the current Session's cut; untagged markers
   * keep ordinary restore and replay lifecycle boundaries.
   *
   * Only the `Session` constructor and `buildForkSeed` may create this marker.
   * The inlined relational invariant deliberately constrains nothing here, so
   * a plugin appending one would silently classify every live bracket before
   * it as seed history.
   *
   * An owner of a standalone open/close bracket (`compaction/start` …
   * `compaction/end`) reads it because seed history and live work are otherwise
   * byte-identical: an unmatched opening marker before this event belongs to
   * an ended lifecycle, whatever ended it. NOT a liveness signal about other
   * writers — a concurrently live session holds its own boundary elsewhere,
   * so tolerating concurrent writers needs a signal beyond the log.
   */
  'session/end-seed': { inherited?: true };
}

/** Every event type whose data shape is declared in {@link SessionEventMap}. */
export type SessionEventType = keyof SessionEventMap;

/** The message-producing event types that can join the model-visible surface. */
export type SurfaceEventType =
  'system/message' | 'developer/message' | 'user/message' | 'assistant/message' | 'tool/result';

/** A message-producing event carrying its required surface operation. */
export type SurfaceEvent = SessionEvent<SurfaceEventType>;

/**
 * How a session event entered the ordered surface. Only valid on
 * {@link SurfaceEventType} events.
 *
 * - `'append'`: added to the tail — normal path for user/assistant/tool
 *   messages.
 * - `{ op: 'replace', startSeq, endSeq }`: replaces surface nodes from `startSeq`
 *   (inclusive) through `endSeq` (inclusive) with this node. Both must exist as
 *   surface nodes in the current surface. `startSeq === endSeq` replaces a single
 *   node. The node's {@link SessionEvent.sourceEventSeqs} must include every
 *   shadowed surface node. Used by compaction; any surface-replacing producer
 *   may use it.
 */
export type SurfaceOp = 'append' | { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq };

/** Surface metadata accepted by `Session.append` for one surface-eligible event. */
export type SurfaceIntent<T extends SurfaceEventType = SurfaceEventType> = {
  surfaceOp: SurfaceOp;
} & (T extends 'assistant/message'
  ? {
      /** Assistant messages embed their provider stream instead of citing source events. */
      sourceEventSeqs?: never;
    }
  : {
      /** Complete non-empty set of known earlier source-event seqs. */
      sourceEventSeqs?: SessionSeq[];
    });

/**
 * One immutable entry in the session log.
 *
 * A proper discriminated union over `type` (not independent `type`/`data`
 * unions), so `switch (event.type)` narrows `event.data` without casts.
 *
 * The `sourceEventSeqs` and `surfaceOp` fields are conditional: they only
 * exist on {@link SurfaceEventType} variants. Non-surface events (boundary
 * markers, attempts, errors) never carry surface metadata — the compiler
 * enforces this at `Session.append()` call sites.
 */
export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    type: K;
    /** Monotonic sequence number within the session. */
    seq: SessionSeq;
    /** Unix epoch milliseconds. */
    time: number;
    data: SessionEventMap[K];
    /**
     * Marks an event a reader may safely skip when it does not recognize
     * `type`. Absent means required: a reader meeting an unrecognized type
     * without this marker MUST refuse to reconstruct the session instead of
     * silently dropping the event, because an unrecognized required event may
     * change how the rest of the log is interpreted. A writer sets `true` only
     * on purely informational records whose loss cannot affect reconstruction;
     * defaulting to required means a forgotten marker over-refuses (an
     * inconvenience) rather than silently resuming a gutted session.
     */
    ignorable?: true;
  } & (K extends SurfaceEventType
    ? SurfaceIntent<K>
    : { surfaceOp?: never; sourceEventSeqs?: never });
}[T];

// ---------------------------------------------------------------------------
// Creation options and header
// ---------------------------------------------------------------------------

/**
 * Immutable validated storage metadata, kept outside the conversation event log.
 */
export interface SessionHeader {
  /** Current logical format version, stamped from {@link SESSION_FORMAT_VERSION}. */
  readonly version: typeof SESSION_FORMAT_VERSION;
  /** The session's id (mirrors the {@link Session}'s id). */
  readonly id: SessionId;
  /** Non-negative safe-integer Unix epoch milliseconds when the session was created. */
  readonly createdAt: number;
  /** Absolute working directory the session was created in (if any). */
  readonly cwd?: string;
  /** The session this one was forked from (seed lineage), if any. */
  readonly parentSession?: SessionId;
  /**
   * Whether this Session contains a fork-inherited event prefix. The exact prefix
   * length is Session state rather than ordinary header metadata.
   */
  readonly isSeeded: boolean;
  /**
   * Coarse product classification for a session created as a subagent child.
   * This is presentation metadata, not proof that the child is continuable.
   */
  readonly origin?: 'subagent';
  /**
   * Delegation depth: absent (zero) for a top-level session, parent depth + 1
   * for a subagent child. Persisted so a recursion budget survives restart and
   * resume — a runtime-only depth would reset a resumed child to top-level.
   */
  readonly delegationDepth?: number;
  /**
   * Id of the agent preset this session's agent was composed from, when the
   * deployment composes per session. Durable because the preset decides the
   * session's tools and prompt: a resume that restored a different composition
   * would replay history the model can no longer act on.
   */
  readonly agentPreset?: string;
}

/**
 * Options for creating a {@link Session} via the store. `seed` replays/forks
 * an existing event log; `meta` carries the caller-supplied storage fields the
 * store folds into a {@link SessionHeader}.
 */
export interface CreateSessionOptions {
  /** Initial replay or fork history supplied at construction. */
  readonly seed?: readonly SessionEvent[];
  /**
   * Exact fork-inherited prefix length when `meta.isSeeded` is true. The
   * constructor appends the child-owned tagged marker at the cut unless
   * the seed already includes it followed by child-owned fork closers.
   */
  readonly inheritedEventCount?: SessionLogOffset;
  /**
   * Storage metadata read once before publication. `isSeeded` marks fork
   * lineage; supplying replay history alone does not make it inherited.
   */
  readonly meta?: {
    readonly cwd?: string;
    readonly parentSession?: SessionId;
    readonly createdAt?: number;
    readonly isSeeded?: boolean;
    readonly origin?: 'subagent';
    readonly delegationDepth?: number;
    readonly agentPreset?: string;
  };
}

/**
 * Aliasing state of an adoptable Session seed. `shared-frozen` permits deeply
 * frozen aliases plus independently owned unfrozen values in the same seed.
 */
export type SessionSeedEventState = 'detached' | 'shared-frozen';

/**
 * Adoptable storage values transferred to `SessionStore.prepare` without
 * another copy or freeze pass.
 */
export interface RestoredSessionOptions {
  /** Events that are independently owned or already deeply frozen. */
  readonly seed: SessionEvent[];
  /** Independently owned storage metadata to validate and freeze in place. */
  readonly meta: SessionHeader;
  /** Exact number of fork-inherited leading events decoded from storage. */
  readonly inheritedEventCount: SessionLogOffset;
  /** Aliasing state carried from the operation that produced the seed. */
  readonly eventState: SessionSeedEventState;
}

/** Inputs accepted while constructing an unpublished Session. */
export type PrepareSessionOptions =
  (CreateSessionOptions & { readonly eventState?: undefined }) | RestoredSessionOptions;

// ---------------------------------------------------------------------------
// Surface layer
// ---------------------------------------------------------------------------

const SURFACE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result'
]);

/**
 * Whether an event type can join the model-visible surface.
 * @param type - event type to test.
 * @returns true for one of the message-producing event types.
 */
export function isSurfaceEligibleType(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type);
}

/**
 * Narrow an event to a surface-eligible event carrying its required marker.
 * @param event - event to test.
 * @returns true when both the type and marker identify a surface event.
 */
export function isSurfaceEvent(event: SessionEvent): event is SurfaceEvent {
  if (!SURFACE_EVENT_TYPES.has(event.type)) return false;
  return event.surfaceOp !== undefined;
}

/**
 * Narrow an event to an append-origin surface event: one that entered the
 * surface at its own log position and was never itself a replacement copy.
 *
 * The model-visible surface deliberately shadows replaced ranges, so it is the
 * wrong source for a human transcript — a landed replacement would erase
 * conversation the user already saw. Append-origin events are that transcript's
 * durable source material; replacement copies stay model-only.
 * @param event - event to test.
 * @returns true when the event appended to the surface tail.
 */
export function isAppendSurfaceEvent(
  event: SessionEvent
): event is SurfaceEvent & { surfaceOp: 'append' } {
  return isSurfaceEvent(event) && event.surfaceOp === 'append';
}

/**
 * Narrow an event to a surface replacement: a node that shadowed an existing
 * surface range instead of appending to the tail. The counterpart of
 * {@link isAppendSurfaceEvent} over the two {@link SurfaceOp} variants.
 * @param event - event to test.
 * @returns true when the event replaced a surface range.
 */
export function isReplacementSurfaceEvent(event: SessionEvent): event is SurfaceEvent & {
  surfaceOp: { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq };
} {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append';
}

/** Readonly history immediately before a message-projection event. */
export interface SessionMessageProjectionContext {
  /** Current message-producing event sequences in model-visible order. */
  nodes: readonly SessionSeq[];
  /** Contiguous event window; entries at or beyond the candidate seq are not committed inputs. */
  events: readonly SessionEvent[];
  /** Absolute sequence of the window's first event. */
  baseSeq: SessionLogOffset;
  /** Previously projected messages keyed by their original event sequences. */
  messages: ReadonlyMap<SessionSeq, Message>;
}

/** Pure interpretation of one plugin-owned event that changes existing message content. */
export interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  /** Event interpreted by this definition; declare it with `@messageProjection` in SessionEventMap. */
  type: T;
  /**
   * Validate the complete durable decision before returning any updates. Preserve
   * message identities and publish immutable copies without mutating the input.
   * @param event - candidate event, not yet applied to the supplied history.
   * @param context - history preceding this decision.
   * @returns changed current messages keyed by their original sequences.
   * @throws when the durable decision cannot be applied to this history.
   */
  project(
    event: SessionEvent<T>,
    context: SessionMessageProjectionContext
  ): ReadonlyMap<SessionSeq, Message>;
}

/**
 * Project a single event into the LLM message it derives to, or null when it
 * produces none — a non-surface event (attempt, boundary, log-only record) or an
 * empty-content system, developer, or assistant message. A caller
 * reconstructing model input supplies the same prefix's `projectedMessages`
 * from {@link foldSurface}; without that map this function reads original
 * event content. Session instance methods apply the live projection. Messages
 * are immutable and unchanged content retains its durable identity.
 * @param event - the event to project.
 * @param projectedMessages - message projections from the same log prefix's surface fold.
 * @returns the derived message, or null when the event produces none.
 */
export function deriveEventMessage(
  event: SessionEvent,
  projectedMessages?: ReadonlyMap<SessionSeq, Message>
): Message | null {
  const projected = projectedMessages?.get(event.seq);
  if (projected !== undefined) return projected;
  switch (event.type) {
    case 'user/message':
      return event.data;
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
      if (event.data.message.content.length === 0) return null;
      return event.data.message;
    case 'tool/result':
      return event.data.message;
    default:
      return null;
  }
}

/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runtime shape any validated event satisfies at the data-boundary checks. */
type EventDataLike = { readonly type: string; readonly data?: unknown };

/**
 * Reject noncanonical request-header fields, developer roles/content, and contradictory tool failure metadata.
 * This does not validate complete event payloads or embedded provider streams.
 * @param event - event whose locally related payload fields are inspected.
 * @param subject - event location to include in validation errors.
 * @throws when request-header fields, developer roles/content, or tool failure metadata are invalid.
 */
function validateSessionEventData(event: EventDataLike, subject: string): void {
  if (event.type === 'context-policy/bound') {
    const data = event.data;
    const pin = (value: unknown) =>
      isRecord(value) &&
      Object.keys(value).length === 2 &&
      ['id', 'version'].every(
        (key) =>
          typeof value[key] === 'string' &&
          (value[key] as string).trim().length > 0 &&
          (value[key] as string).length <= 256
      );
    if (
      !isRecord(data) ||
      Object.keys(data).length !== 2 ||
      !pin(data['selection']) ||
      !pin(data['reduction'])
    )
      throw new Error(`${subject}: invalid context policy binding`);
  }
  const data = event.data;
  if (SURFACE_EVENT_TYPES.has(event.type) && isRecord(data)) {
    const message = event.type === 'user/message' ? data : data['message'];
    if (isRecord(message)) {
      if ((event.type === 'developer/message') !== (message['role'] === 'developer'))
        throw new Error(`${subject} developer/message and developer role must occur together`);
      if (
        message['role'] !== 'developer' &&
        Array.isArray(message['content']) &&
        message['content'].some(
          (block) =>
            isRecord(block) &&
            (block['type'] === 'tool-addition' || block['type'] === 'tool-removal')
        )
      )
        throw new Error(`${subject} tool-change blocks require developer role`);
      if (event.type === 'developer/message' && Array.isArray(message['content'])) {
        let hasAdditions = false;
        for (const block of message['content']) {
          if (
            !isRecord(block) ||
            (block['type'] !== 'tool-addition' && block['type'] !== 'tool-removal')
          )
            continue;
          if (typeof block['toolName'] !== 'string' || block['toolName'].length === 0)
            throw new Error(`${subject} ${String(block['type'])} requires a nonempty toolName`);
          if (block['type'] === 'tool-addition') {
            hasAdditions = true;
            if (Object.hasOwn(block, 'tool'))
              throw new Error(`${subject} tool-addition must omit inline tool definitions`);
          }
        }
        if (hasAdditions ? !isEventSeq(data['headerSeq']) : Object.hasOwn(data, 'headerSeq'))
          throw new Error(`${subject} requires headerSeq exactly when tool additions are present`);
      }
    }
  }
  if (
    event.type === 'assistant/message' &&
    isRecord(data) &&
    data['receiptRecovery'] !== undefined
  ) {
    const recovery = data['receiptRecovery'];
    if (
      !isRecord(recovery) ||
      recovery['version'] !== 'native-model-receipt-v1' ||
      typeof recovery['callId'] !== 'string' ||
      !recovery['callId'] ||
      typeof recovery['requestDigest'] !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(recovery['requestDigest'])
    )
      throw new Error(`${subject} has invalid model receipt recovery metadata`);
  }
  if (event.type === 'request/header') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`);
    const header = data['header'];
    if (!isRecord(header)) throw new Error(`${subject} header must be an object`);
    if (Object.hasOwn(header, 'system'))
      throw new Error(`${subject} must omit header.system; use system/message`);
    if (Array.isArray(header['tools']) && header['tools'].length === 0)
      throw new Error(`${subject} must omit empty tools`);
    const defaults = header['adapterDefaults'];
    if (isRecord(defaults) && Object.keys(defaults).length === 0)
      throw new Error(`${subject} must omit empty adapterDefaults`);
  } else if (event.type === 'tool/result') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`);
    const continuation = data['continuation'];
    const notDispatched = data['notDispatched'];
    if (notDispatched !== undefined) {
      const message = data['message'];
      const error = data['error'];
      if (
        !isRecord(notDispatched) ||
        notDispatched['version'] !== 'native-unstarted-tool-v1' ||
        typeof notDispatched['modelCallId'] !== 'string' ||
        !notDispatched['modelCallId'] ||
        typeof notDispatched['requestDigest'] !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(notDispatched['requestDigest']) ||
        !isRecord(message) ||
        message['isError'] !== true ||
        !isRecord(error) ||
        error['code'] !== 'TOOL_NOT_STARTED' ||
        !isRecord(continuation) ||
        continuation['concludesTurn'] !== false ||
        !Array.isArray(continuation['contextIds']) ||
        continuation['contextIds'].length !== 0
      )
        throw new Error(`${subject} has invalid non-dispatch evidence`);
    }
    if (continuation !== undefined) {
      const message = data['message'];
      if (
        !isRecord(continuation) ||
        continuation['version'] !== 'native-tool-consumption-v1' ||
        typeof continuation['concludesTurn'] !== 'boolean' ||
        !Array.isArray(continuation['contextIds']) ||
        !continuation['contextIds'].every((id) => typeof id === 'string' && id.length > 0) ||
        (continuation['concludesTurn'] && (!isRecord(message) || message['isError'] !== false))
      )
        throw new Error(`${subject} has invalid tool continuation metadata`);
    }
    if (data['error'] === undefined) return;
    const message = data['message'];
    if (!isRecord(message) || message['isError'] !== true)
      throw new Error(`${subject} error requires message.isError === true`);
  }
}

/** Mutable state behind one surface fold. */
interface FoldState {
  nodes: SessionSeq[];
  replaceGeneration: number;
  contentGeneration: number;
  projectedMessages: Map<SessionSeq, Message>;
  projections: Set<SessionMessageProjection>;
}

/** Create an empty surface fold state. */
function createFoldState(): FoldState {
  return {
    nodes: [],
    replaceGeneration: 0,
    contentGeneration: 0,
    projectedMessages: new Map(),
    projections: new Set()
  };
}

/** Whether a runtime value is a non-negative safe event sequence. */
function isEventSeq(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
  );
}

/** Whether a runtime value is the exact positional-replacement shape. */
function isReplaceOp(
  value: object
): value is { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq } {
  const op = value as Record<string, unknown>;
  return (
    Object.keys(op).length === 3 &&
    Object.hasOwn(op, 'op') &&
    Object.hasOwn(op, 'startSeq') &&
    Object.hasOwn(op, 'endSeq') &&
    op['op'] === 'replace' &&
    isEventSeq(op['startSeq']) &&
    isEventSeq(op['endSeq'])
  );
}

/** Validate event-local surface eligibility and return its operation. */
function surfaceOpOf(event: SessionEvent): SurfaceOp | undefined {
  // Capture the type before the eligibility predicate starts narrowing
  // the union: property narrowing prunes members below, and a later
  // `event.type` read in this block would collapse toward `never`.
  const type = event.type;
  if (!isSurfaceEligibleType(type)) {
    if (!KNOWN_SESSION_EVENT_TYPES.has(type) && event.ignorable === true) return undefined;
    if (event.surfaceOp !== undefined)
      throw new Error(`session event "${type}" is not surface-eligible and cannot carry surfaceOp`);
    if (event.sourceEventSeqs !== undefined)
      throw new Error(
        `session event "${type}" is not surface-eligible and cannot carry sourceEventSeqs`
      );
    return undefined;
  }
  const op = event.surfaceOp;
  if (op === undefined)
    throw new Error(
      `session event "${event.type}" is surface-eligible and requires a surfaceOp marker`
    );
  if (op === 'append') return op;
  if (op === null || typeof op !== 'object' || Array.isArray(op))
    throw new Error(`session event "${event.type}" carries an invalid surfaceOp`);
  if (!isReplaceOp(op))
    throw new Error(`session event "${event.type}" carries an invalid replace surfaceOp`);
  return op;
}

/** Validate cited source-event seqs against prior log entries and the replacement range. */
function assertSourceEventReferences(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[]
): void {
  const raw = event.sourceEventSeqs;
  if (event.type === 'assistant/message' && raw !== undefined)
    throw new Error('assistant/message embeds its source stream and cannot carry sourceEventSeqs');
  const sources = new Set<number>();
  if (raw !== undefined) {
    if (!Array.isArray(raw))
      throw new Error(
        `sourceEventSeqs on event at seq ${String(event.seq)} must be an array when present`
      );
    if (raw.length === 0) throw new Error('sourceEventSeqs must not be empty');
    let nonEarlierSource: number | undefined;
    for (const source of raw) {
      if (!isEventSeq(source))
        throw new Error(
          `session event "${event.type}" sourceEventSeqs must densely contain non-negative safe integers`
        );
      sources.add(source);
      if (nonEarlierSource === undefined && source >= event.seq) nonEarlierSource = source;
    }
    if (sources.size !== raw.length) throw new Error('sourceEventSeqs must not contain duplicates');
    if (nonEarlierSource !== undefined)
      throw new Error(
        `sourceEventSeqs must reference earlier events: ${String(nonEarlierSource)} >= current seq ${String(event.seq)}`
      );
  }
  const missing = shadowedSeqs.filter((seq) => !sources.has(seq));
  if (missing.length > 0)
    throw new Error(
      `surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.map(String).join(', ')}`
    );
}

/** Resolve tool additions against their immutable historical request header. */
function assertDeveloperHeader(
  event: SessionEvent,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset
): void {
  if (event.type !== 'developer/message') return;
  validateSessionEventData(event, `developer/message at seq ${String(event.seq)}`);
  if (event.data.headerSeq === undefined) return;
  const headerSeq = event.data.headerSeq;
  const headerEvent = events[headerSeq - baseSeq];
  if (headerSeq >= event.seq || headerEvent?.type !== 'request/header')
    throw new Error('developer/message headerSeq must reference an earlier request/header');
  for (const block of event.data.message.content) {
    if (block.type !== 'tool-addition') continue;
    const definitions =
      headerEvent.data.header.tools?.filter((tool) => tool.name === block.toolName) ?? [];
    if (definitions.length !== 1)
      throw new Error(
        `developer/message tool-addition "${block.toolName}" must name exactly one tool in headerSeq ${String(headerSeq)}`
      );
    const definition = definitions[0]!;
    if (typeof definition.description !== 'string' || !isRecord(definition.parameters))
      throw new Error(
        `developer/message tool-addition "${block.toolName}" requires a complete tool definition in headerSeq ${String(headerSeq)}`
      );
    if (Object.hasOwn(definition, 'deferLoading') && definition.deferLoading !== true)
      throw new Error('developer/message referenced tool deferLoading must be true when present');
  }
}

/**
 * Validate one event's surface metadata without checking membership in a log or surface.
 * @param event - event whose marker and source sequence values are inspected.
 *   Unknown ignorable records retain opaque metadata and never change the surface.
 * @returns the validated operation, or undefined for a log-only or unknown ignorable event.
 * @throws when metadata violates event-local eligibility, marker, or source-sequence rules.
 */
export function validateSurfaceMetadata(event: SessionEvent): SurfaceOp | undefined {
  const op = surfaceOpOf(event);
  if (op !== undefined && op !== 'append' && (op.startSeq >= event.seq || op.endSeq >= event.seq))
    throw new Error(
      `surface replace at seq ${String(event.seq)}: startSeq and endSeq must reference earlier events`
    );
  if (op !== undefined) assertSourceEventReferences(event, []);
  return op;
}

/** One located positional replacement inside the current fold state. */
interface SurfaceReplacementRange {
  startIdx: number;
  endIdx: number;
  shadowedSeqs: SessionSeq[];
}

/** Locate one replacement range without mutating the current fold state. */
function replacementRange(
  state: FoldState,
  op: { startSeq: SessionSeq; endSeq: SessionSeq }
): SurfaceReplacementRange {
  const startIdx = state.nodes.indexOf(op.startSeq);
  if (startIdx === -1)
    throw new Error(`surface replace: start seq ${String(op.startSeq)} not found in surface`);
  const endIdx = state.nodes.indexOf(op.endSeq);
  if (endIdx === -1)
    throw new Error(`surface replace: end seq ${String(op.endSeq)} not found in surface`);
  if (startIdx > endIdx)
    throw new Error(
      `surface replace: start seq ${String(op.startSeq)} (index ${String(startIdx)}) is after end seq ${String(op.endSeq)} (index ${String(endIdx)})`
    );
  return {
    startIdx,
    endIdx,
    shadowedSeqs: state.nodes.slice(startIdx, endIdx + 1)
  };
}

/** Restrict a tool-result replacement to one current result's content. */
function assertToolResultRewrite(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[],
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset
): void {
  if (event.type !== 'tool/result') return;
  if (shadowedSeqs.length !== 1)
    throw new Error('tool/result surface replacement must rewrite exactly one current node');
  for (const originalSeq of shadowedSeqs) {
    const original = events[originalSeq - baseSeq];
    if (original?.type !== 'tool/result')
      throw new Error('tool/result surface replacement must target a current tool/result');
    const originalRest: Record<string, unknown> = { ...original.data };
    const replacementRest: Record<string, unknown> = { ...event.data };
    originalRest['message'] = { ...original.data.message, content: null };
    replacementRest['message'] = { ...event.data.message, content: null };
    if (!deepEqualJson(originalRest, replacementRest))
      throw new Error('tool/result surface replacement may change only content');
  }
}

/**
 * Protect the system prompt at surface node 0. A replacement covering node 0
 * while that node is a `system/message` must itself be a `system/message` over
 * exactly that node; later system nodes carry no protection and a compaction
 * range may shadow them.
 */
function assertSystemHeadRewrite(
  event: SessionEvent,
  state: FoldState,
  startIdx: number,
  shadowedSeqs: readonly SessionSeq[],
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset
): void {
  if (startIdx !== 0) return;
  const headSeq = state.nodes[0];
  if (headSeq === undefined || events[headSeq - baseSeq]?.type !== 'system/message') return;
  if (event.type !== 'system/message' || shadowedSeqs.length !== 1)
    throw new Error(
      'surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node'
    );
}

/** One validated surface transition, prepared before any state mutates. */
type SurfacePlan =
  | { kind: 'move'; nodes: SessionSeq[] }
  | {
      kind: 'project';
      projection: SessionMessageProjection;
      messages: ReadonlyMap<SessionSeq, Message>;
    }
  | { kind: 'append'; seq: SessionSeq }
  | {
      kind: 'replace';
      seq: SessionSeq;
      start: SessionSeq;
      end: SessionSeq;
      startIdx: number;
      endIdx: number;
      shadowedSeqs: SessionSeq[];
    };

/** Commit metadata for one landed positional replacement. */
export interface SurfaceFoldReplacement {
  /** Sequence of the replacement event. */
  seq: SessionSeq;
  /** Replacement range start, inclusive. */
  start: SessionSeq;
  /** Replacement range end, inclusive. */
  end: SessionSeq;
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: SessionSeq[];
}

/** Validate one event at its replay boundary and prepare its atomic fold transition. */
function planSurfaceEvent(
  state: FoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
  projections: readonly SessionMessageProjection[]
): SurfacePlan | undefined {
  if (event.seq !== expectedSeq)
    throw new Error(
      `session event seq ${String(event.seq)} is not contiguous; expected ${String(expectedSeq)}`
    );
  const surfaceOp = validateSurfaceMetadata(event);
  assertDeveloperHeader(event, events, baseSeq);
  if (event.type === 'surface/claimed' || event.type === 'surface/discarded') {
    if (
      !Array.isArray(event.data.messageIds) ||
      event.data.messageIds.some((id) => typeof id !== 'string')
    )
      throw new Error('surface_claim_invalid');
    const ids = new Set(event.data.messageIds);
    const moved = state.nodes.filter((seq) => {
      const source = events[seq - baseSeq];
      return source?.type === 'user/message' && ids.has(source.data.id);
    });
    const selected = new Set(moved);
    return {
      kind: 'move',
      nodes: [
        ...state.nodes.filter((seq) => !selected.has(seq)),
        ...(event.type === 'surface/claimed' ? moved : [])
      ]
    };
  }
  const projection = projections.find((item) => item.type === event.type);
  if (projection !== undefined)
    return {
      kind: 'project',
      projection,
      messages: projection.project(event, {
        nodes: state.nodes,
        events,
        baseSeq,
        messages: state.projectedMessages
      })
    };
  if (MESSAGE_PROJECTION_EVENT_TYPES.has(event.type))
    throw new Error(
      `session event "${event.type}" requires a message projection; load its owning plugin or supply its projection definition`
    );
  if (surfaceOp === undefined) return undefined;
  if (surfaceOp === 'append')
    return {
      kind: 'append',
      seq: event.seq
    };
  const range = replacementRange(state, surfaceOp);
  assertSourceEventReferences(event, range.shadowedSeqs);
  assertToolResultRewrite(event, range.shadowedSeqs, events, baseSeq);
  assertSystemHeadRewrite(event, state, range.startIdx, range.shadowedSeqs, events, baseSeq);
  return {
    kind: 'replace',
    seq: event.seq,
    start: surfaceOp.startSeq,
    end: surfaceOp.endSeq,
    ...range
  };
}

/** Apply one event and return replacement metadata only when one occurred. */
function applySurfaceEvent(
  state: FoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
  projections: readonly SessionMessageProjection[]
): SurfaceFoldReplacement | undefined {
  return applySurfacePlan(
    state,
    planSurfaceEvent(state, event, expectedSeq, events, baseSeq, projections)
  );
}

/** Commit one previously validated surface transition. */
function applySurfacePlan(
  state: FoldState,
  plan: SurfacePlan | undefined
): SurfaceFoldReplacement | undefined {
  if (plan?.kind === 'append') state.nodes.push(plan.seq);
  else if (plan?.kind === 'move') {
    state.nodes = plan.nodes;
    state.contentGeneration += 1;
  } else if (plan?.kind === 'replace') {
    state.nodes.splice(plan.startIdx, plan.endIdx - plan.startIdx + 1, plan.seq);
    state.replaceGeneration += 1;
    state.contentGeneration += 1;
  } else if (plan?.kind === 'project') {
    for (const [seq, message] of plan.messages) state.projectedMessages.set(seq, message);
    state.projections.add(plan.projection);
    state.contentGeneration += 1;
  }
  if (plan?.kind !== 'replace') return undefined;
  return {
    seq: plan.seq,
    start: plan.start,
    end: plan.end,
    shadowedSeqs: plan.shadowedSeqs
  };
}

/** Complete result of replaying the surface operations in a session log. */
export interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: SessionSeq[];
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[];
  /** Immutable projected messages, keyed by their original event sequences. */
  projectedMessages: ReadonlyMap<SessionSeq, Message>;
}

/**
 * Replay a complete session log through the canonical surface fold.
 * @param events - session events in contiguous seq order.
 * @param projections - pure interpreters for plugin-owned message changes; required definitions must be supplied.
 * @returns detached current sequences and replacement history.
 * @throws when an interpreter is missing or an event violates its projection, surface metadata, source attribution, or replacement rules.
 */
export function foldSurface(
  events: readonly SessionEvent[],
  projections: readonly SessionMessageProjection[] = []
): SurfaceFoldResult {
  const state = createFoldState();
  const replacements: SurfaceFoldReplacement[] = [];
  for (const [index, event] of events.entries()) {
    const replacement = applySurfaceEvent(
      state,
      event,
      SessionSeq(index),
      events,
      SessionLogOffset(0),
      projections
    );
    if (replacement !== undefined) replacements.push(replacement);
  }
  return {
    nodes: [...state.nodes],
    replacements,
    projectedMessages: new Map(state.projectedMessages)
  };
}

/** Readonly live projection of the message-producing session events. */
export interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[];
  /** Monotonic count of folded positional replacements. */
  readonly replaceGeneration: number;
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number;
}

/** One candidate validated ahead of its exact log admission. */
interface PendingSurfacePlan {
  event: SessionEvent;
  expectedSeq: SessionSeq;
  plan: SurfacePlan | undefined;
}

/** Incremental ordered surface view and append-boundary validator. */
export class SurfaceManager implements SessionSurface {
  private readonly log: readonly SessionEvent[];
  private readonly baseSeq: SessionLogOffset;
  private readonly projections: readonly SessionMessageProjection[];
  /** Shared transition state; replacement history is not retained. */
  private _state = createFoldState();
  /** Last processed absolute seq. */
  private _lastProcessedSeq: SessionSeqCursor;
  /** Candidate already validated by `validateNext`, pending exact log admission. */
  private _pendingPlan: PendingSurfacePlan | undefined;

  /**
   * @param log - Contiguous complete log or loaded event window.
   * @param baseSeq - Absolute sequence of the window's first event.
   * @param projections - live borrowed definitions; removing a used definition invalidates further reads.
   */
  constructor(
    log: readonly SessionEvent[],
    baseSeq: SessionLogOffset = SessionLogOffset(0),
    projections: readonly SessionMessageProjection[] = []
  ) {
    this.log = log;
    this.baseSeq = baseSeq;
    this.projections = projections;
    this._lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1);
  }

  /**
   * Validate the next candidate without mutating the committed surface.
   * @param event - candidate event that has not entered the log yet.
   */
  validateNext(event: SessionEvent): void {
    this.assertProjections();
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this.processDelta();
    const expectedSeq = SessionSeq(this.baseSeq + this.log.length);
    this._pendingPlan = {
      event,
      expectedSeq,
      plan: planSurfaceEvent(
        this._state,
        event,
        expectedSeq,
        this.log,
        this.baseSeq,
        this.projections
      )
    };
  }

  checkpointState() {
    this.processDelta();
    return {
      ...this._state,
      projections: new Set<SessionMessageProjection>(),
      projectionTypes: [...this._state.projections].map((projection) => projection.type),
      lastProcessedSeq: this._lastProcessedSeq
    };
  }
  restoreState(state: ReturnType<SurfaceManager['checkpointState']>): void {
    const required = state.projectionTypes ?? [];
    const restored = required.map((type) => {
      const projection = this.projections.find((candidate) => candidate.type === type);
      if (!projection) throw new Error(`session_checkpoint_projection_missing:${type}`);
      return projection;
    });
    this._state = { ...state, projections: new Set(restored) };
    this._lastProcessedSeq = state.lastProcessedSeq;
    this._pendingPlan = undefined;
  }

  /** Monotonic count of folded positional replacements. */
  get replaceGeneration(): number {
    this.assertProjections();
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this.processDelta();
    return this._state.replaceGeneration;
  }

  /** Monotonic count of committed changes to existing model-visible content. */
  get contentGeneration(): number {
    this.assertProjections();
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this.processDelta();
    return this._state.contentGeneration;
  }

  /**
   * Project one message with every committed message projection applied.
   * @param event - message-producing or log-only event.
   * @returns its immutable projected message, or null when it produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    this.assertProjections();
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this.processDelta();
    return deriveEventMessage(event, this._state.projectedMessages);
  }

  /** Surface event sequences in model-visible order. */
  get nodes(): readonly SessionSeq[] {
    this.assertProjections();
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this.processDelta();
    return this._state.nodes;
  }

  /** Fold events appended since the previous access. */
  private processDelta(): void {
    const tailSeq = this.baseSeq + this.log.length - 1;
    for (let seq = this._lastProcessedSeq + 1; seq <= tailSeq; seq += 1) {
      const index = seq - this.baseSeq;
      const event = this.log[index];
      const pending = this._pendingPlan;
      if (event !== undefined && pending?.event === event && pending.expectedSeq === seq)
        applySurfacePlan(this._state, pending.plan);
      else if (event !== undefined)
        applySurfaceEvent(
          this._state,
          event,
          SessionSeq(seq),
          this.log,
          this.baseSeq,
          this.projections
        );
      if (pending !== undefined && pending.expectedSeq <= seq) this._pendingPlan = undefined;
      this._lastProcessedSeq = SessionSeq(seq);
    }
  }

  /** Cached messages cannot outlive the definitions that interpreted their log. */
  private assertProjections(): void {
    const candidate = this._pendingPlan;
    const pending =
      candidate !== undefined &&
      candidate.expectedSeq - this.baseSeq < this.log.length &&
      this.log[candidate.expectedSeq - this.baseSeq] === candidate.event
        ? candidate.plan
        : undefined;
    const required =
      pending?.kind === 'project'
        ? [...this._state.projections, pending.projection]
        : this._state.projections;
    for (const projection of required)
      if (!this.projections.includes(projection))
        throw new Error(
          `session message projection "${projection.type}" was removed or replaced; restore the session with its owning plugin`
        );
  }
}

// ---------------------------------------------------------------------------
// Request-header reconstruction
// ---------------------------------------------------------------------------

/**
 * Normalize a header to canonical form: an empty tool list becomes an absent
 * field, matching how requests are built. Logging, folding, and comparison use
 * this one representation.
 * @param header - the header to normalize (not mutated).
 * @returns the canonical header.
 */
export function canonicalHeader(header: EpochHeader): EpochHeader {
  const adapterDefaults = header.adapterDefaults;
  return {
    config: header.config,
    ...(adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true
      ? { adapterDefaults }
      : {}),
    ...(header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {})
  };
}

/** Canonical JSON equality for tool schemas assembled through the same path. */
function sameSchema(a: ToolSchema, b: ToolSchema): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Field-wise equality over canonical headers. Tool schemas compare in order.
 * @param a - one canonical header.
 * @param b - the other.
 * @returns whether config, adapter defaults, and tools all match.
 */
export function headerEquals(a: EpochHeader, b: EpochHeader): boolean {
  if (
    !callConfigEquals(a.config, b.config) ||
    a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort ||
    a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens
  )
    return false;
  const at = a.tools ?? [];
  const bt = b.tools ?? [];
  return at.length === bt.length && at.every((tool, index) => sameSchema(tool, bt[index]!));
}

/**
 * Fold the header events of a log (or any prefix) into the
 * {@link EpochHeader} in force after the last snapshot. Non-header events are
 * skipped. This is the pure offline reconstruction path; the live session
 * tracks the same fold incrementally.
 * @param events - session events in log order.
 * @param from - a previously folded state to continue from.
 * @returns the latest canonical header, or undefined when none exists yet.
 */
export function foldRequestHeader(
  events: readonly SessionEvent[],
  from?: EpochHeader
): EpochHeader | undefined {
  let state = from;
  for (const event of events)
    if (event.type === 'request/header') state = canonicalHeader(event.data.header);
  return state;
}

// ---------------------------------------------------------------------------
// Tool-history reconstruction
// ---------------------------------------------------------------------------

/** Stateful reconstruction of historical tool definitions for request projection. */
class ToolHistoryProjection {
  checkpointState() {
    return {
      headers: this.headers,
      declared: this.declared,
      active: this.active,
      available: this.available,
      baselineSeq: this.baselineSeq,
      history: this.history
    };
  }
  restoreState(state: ReturnType<ToolHistoryProjection['checkpointState']>): void {
    this.headers = new Map([...state.headers].map(([seq, tools]) => [seq, deepFreeze(tools)]));
    this.declared = new Map([...state.declared].map(([name, tool]) => [name, deepFreeze(tool)]));
    this.active = deepFreeze(state.active);
    this.available = state.available;
    this.baselineSeq = state.baselineSeq;
    this.history = deepFreeze(state.history);
  }

  /** Historical declarations indexed by the header sequence referenced by additions. */
  private headers = new Map<SessionSeq, readonly ToolSchema[]>();
  /** Definitions retained in the current declaration series, including removed tools. */
  private declared = new Map<string, ToolSchema>();
  /** Active definitions from the latest request header. */
  private active: readonly ToolSchema[] = [];
  /** Active names reconstructed from the baseline and recorded updates. */
  private available = new Set<string>();
  /** Header that starts the current declaration series; absent before the first header. */
  private baselineSeq: SessionSeq | undefined;
  /** Immutable request snapshot of the current baseline and resolved updates. */
  private history: ToolHistory = deepFreeze({
    tools: [],
    updates: []
  });

  /**
   * Consume the next committed event in log order.
   * @param event - a session event, including inherited events during restoration.
   */
  apply(event: SessionEvent): void {
    if (event.type === 'request/header') {
      const tools = event.data.header.tools ?? [];
      this.headers.set(event.seq, tools);
      const redeclared = tools.some((tool) => {
        const before = this.declared.get(tool.name);
        return before !== undefined && JSON.stringify(before) !== JSON.stringify(tool);
      });
      if (
        this.baselineSeq === undefined ||
        event.data.reason === 'series' ||
        event.data.startsSeries === true ||
        redeclared
      ) {
        this.baselineSeq = event.seq;
        this.declared = new Map(tools.map((tool) => [tool.name, tool]));
        this.history = deepFreeze({
          tools,
          updates: []
        });
        this.available = new Set(tools.map((tool) => tool.name));
      }
      this.active = tools;
    } else if (event.type === 'developer/message') {
      const { message, headerSeq } = event.data;
      const definitions = headerSeq === undefined ? undefined : this.headers.get(headerSeq);
      const additions = message.content.flatMap((block) => {
        if (block.type !== 'tool-addition') return [];
        const tool = definitions?.find((candidate) => candidate.name === block.toolName);
        if (tool === undefined)
          throw new Error(`tool history: missing definition for ${block.toolName}`);
        return [tool];
      });
      for (const tool of additions) this.declared.set(tool.name, tool);
      for (const block of message.content) {
        if (block.type === 'tool-addition') this.available.add(block.toolName);
        else if (block.type === 'tool-removal') this.available.delete(block.toolName);
      }
      this.history = deepFreeze({
        tools: this.history.tools,
        updates: [
          ...this.history.updates,
          {
            messageId: message.id,
            additions
          }
        ]
      });
    }
  }

  /**
   * Read an immutable snapshot; subsequent events do not mutate it.
   * @returns initial declarations and historically resolved additions for the current series.
   */
  snapshot(): ToolHistory {
    if (
      this.active.length !== this.available.size ||
      this.active.some((tool) => !this.available.has(tool.name))
    )
      return deepFreeze({
        tools: this.active,
        updates: []
      });
    return this.history;
  }
}

// ---------------------------------------------------------------------------
// Crash and fork repair
// ---------------------------------------------------------------------------

/** Recovery code for an assistant tool request that never reached a recorded call start. */
export const TOOL_NOT_STARTED = 'TOOL_NOT_STARTED';
/** Recovery code for a recorded tool call whose completed outcome was not durably recorded. */
export const TOOL_OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN';

/** Model-visible wording of the synthetic error tool results, keyed by cause. */
const CLOSER_TEXT = {
  interrupted: {
    started:
      'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted:
      'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.'
  },
  forked: {
    started:
      'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
    notStarted:
      'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
  }
} as const;

/**
 * Return deterministic synthetic events that close an open tail turn. Unmatched
 * calls in its open step receive error results, followed by `step/end` and a
 * `turn/end` carrying the cause's reason. Calls in closed steps remain unchanged.
 * Sequences continue the log and timestamps reuse the last real event. A balanced or empty log returns no
 * events.
 *
 * Package-internal: each cause has exactly one owner, so external callers go
 * through {@link interruptedTurnClosers} (persistence crash recovery) or
 * `buildForkSeed` (fork seeds) instead of selecting a cause.
 *
 * @param events - the log to scan: a valid committed prefix, possibly ending
 *   inside an open turn (a crash tail or a mid-turn fork cut).
 * @param cause - why the turn is being closed; selects the `turn/end` reason
 *   and the model-visible wording of synthetic error tool results.
 * @returns the synthetic closer events to append after `events`, in order; empty when the log is already balanced.
 */
function openTurnClosers(
  events: readonly SessionEvent[],
  cause: { kind: 'interrupted' } | { kind: 'forked' }
): SessionEvent[] {
  let openTurn: number | null = null;
  let openStep: number | null = null;
  const pendingCalls = new Map<ToolCallId, { step: number; callSeq?: SessionSeq }>();
  for (const event of events)
    switch (event.type) {
      case 'turn/start':
        openTurn = event.data.turn;
        openStep = null;
        pendingCalls.clear();
        break;
      case 'turn/end':
        openTurn = null;
        openStep = null;
        pendingCalls.clear();
        break;
      case 'step/start':
        openStep = event.data.step;
        break;
      case 'step/end':
        pendingCalls.clear();
        openStep = null;
        break;
      case 'assistant/message':
        for (const block of event.data.message.content)
          if (block.type === 'tool-call') pendingCalls.set(block.id, { step: event.data.step });
        break;
      case 'tool/call': {
        const entry = pendingCalls.get(event.data.callId);
        if (entry) entry.callSeq = event.seq;
        break;
      }
      case 'tool/result':
        pendingCalls.delete(event.data.message.source.callId);
        break;
      default:
        break;
    }
  const last = events.at(-1);
  if (openTurn === null || last === undefined) return [];
  let seq = last.seq + 1;
  const time = last.time;
  const closers: SessionEvent[] = [];
  const text = CLOSER_TEXT[cause.kind];
  for (const [callId, { step, callSeq }] of pendingCalls) {
    const started = callSeq !== undefined;
    const message = deepFreeze({
      id: brandString(`${cause.kind}-tool-result-${callId}-${String(seq)}`),
      role: 'tool',
      toolCallId: callId,
      isError: true,
      source: {
        kind: 'tool',
        callId
      },
      content: [
        {
          type: 'text',
          text: started ? text.started : text.notStarted
        }
      ]
    }) as ToolResultMessage;
    closers.push({
      type: 'tool/result',
      seq: SessionSeq(seq++),
      time,
      data: {
        turn: openTurn,
        step,
        message,
        error: started
          ? {
              name: 'ToolOutcomeUnknownError',
              code: TOOL_OUTCOME_UNKNOWN
            }
          : {
              name: 'ToolNotStartedError',
              code: TOOL_NOT_STARTED
            }
      },
      surfaceOp: 'append',
      ...(started ? { sourceEventSeqs: [callSeq] } : {})
    });
  }
  if (openStep !== null)
    closers.push({
      type: 'step/end',
      seq: SessionSeq(seq++),
      time,
      data: {
        turn: openTurn,
        step: openStep
      }
    });
  closers.push({
    type: 'turn/end',
    // The final closer: nothing reads `seq` afterwards, so the increment
    // would be dead (no-useless-assignment).
    seq: SessionSeq(seq),
    time,
    data: {
      turn: openTurn,
      reason: { kind: cause.kind }
    }
  });
  return closers;
}

/**
 * Crash-recovery entry point: synthetic closers that balance a persisted log
 * whose tail turn was interrupted. Used by crash-recovery callers; fork
 * seeds receive their `forked`-cause closers through `buildForkSeed`,
 * and cause selection stays internal to those two owners.
 *
 * @param events - the persisted log to scan, possibly ending inside an open turn.
 * @returns the synthetic `interrupted` closer events to append after `events`; empty when the log is already balanced.
 */
export function interruptedTurnClosers(events: readonly SessionEvent[]): SessionEvent[] {
  return openTurnClosers(events, { kind: 'interrupted' });
}

// ---------------------------------------------------------------------------
// Fork seed construction
// ---------------------------------------------------------------------------

/**
 * Copy an inclusive event prefix, mark its inherited cut, and close its open tail with forked results
 * and step/turn endings. Closed steps and turns are preserved unchanged.
 * The caller validates that the boundary is an existing contiguous event seq;
 * Session construction snapshots the borrowed events before publication.
 *
 * @param events - source log with contiguous seqs from zero.
 * @param boundary - inclusive source event seq the child inherits through.
 * @returns a new array retaining the source event objects, followed by synthetic
 *   closers outside the inherited prefix counted by `inheritedEventCount`.
 */
export function buildForkSeed(
  events: readonly SessionEvent[],
  boundary: SessionSeq
): SessionEvent[] {
  const prefix = events.slice(0, boundary + 1);
  const boundaryEvent = events[boundary];
  /* v8 ignore next -- the caller validates the boundary against the source log. */
  if (boundaryEvent === undefined)
    throw new Error(`fork boundary ${String(boundary)} does not exist in the source log`);
  prefix.push({
    type: 'session/end-seed',
    seq: SessionSeq(boundary + 1),
    time: boundaryEvent.time,
    data: { inherited: true }
  });
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }));
}

// ---------------------------------------------------------------------------
// Preparation ownership
// ---------------------------------------------------------------------------

/** Provider release behavior for one unpublished Session. */
export interface SessionPreparationOptions {
  /**
   * Release provider state once when this preparation leaves its caller.
   * Publication may consume that state before disposal, making the callback a no-op.
   */
  release?(): void;
}

/**
 * One exact unpublished Session and the provider state that keeps it usable.
 * Disposal is synchronous and idempotent. Providers decide whether release
 * returns the Session to a cache or discards it; publication may consume that
 * state before disposal, making the callback a no-op.
 */
export class SessionPreparation {
  private readonly options: SessionPreparationOptions;
  private released = false;
  /** The exact Session to use for setup and publication. */
  readonly session: Session;

  private constructor(session: Session, options: SessionPreparationOptions) {
    this.options = options;
    this.session = session;
  }

  /**
   * Wrap an unpublished Session in one preparation lifetime.
   * @param session - exact unpublished Session.
   * @param options - optional provider release behavior.
   * @returns a preparation disposed after publication or rollback.
   */
  static create(session: Session, options?: SessionPreparationOptions): SessionPreparation {
    return new SessionPreparation(session, options ?? {});
  }

  /** Release provider state once when this preparation leaves its caller. */
  [Symbol.dispose](): void {
    if (this.released) return;
    this.released = true;
    this.options.release?.();
  }
}

// ---------------------------------------------------------------------------
// Lossless seq-range encoding for sourceEventSeqs storage
// ---------------------------------------------------------------------------

/** Whether the values ascend without repetition. */
function isStrictlyIncreasing(values: readonly number[]): boolean {
  return values.every((value, index) => index === 0 || value > values[index - 1]!);
}

/**
 * Replace profitable consecutive runs with inclusive pairs.
 * @param values - validated in-memory source sequences.
 * @returns a lossless JSON storage form.
 */
export function encodeSeqRanges(values: readonly SessionSeq[]): (number | [number, number])[] {
  if (!isStrictlyIncreasing(values)) return [...values];
  const encoded: (number | [number, number])[] = [];
  for (let start = 0; start < values.length;) {
    let end = start;
    while (end + 1 < values.length && values[end + 1] === values[end]! + 1) end += 1;
    if (end - start >= 2) encoded.push([values[start]!, values[end]!]);
    else for (let index = start; index <= end; index += 1) encoded.push(values[index]!);
    start = end + 1;
  }
  return encoded;
}

/**
 * Expand a JSON storage-form source sequence array.
 * @param value - parsed storage value.
 * @param maxEntries - largest list permitted by the owning event.
 * @returns the in-memory source sequences.
 */
export function decodeSeqRanges(
  value: unknown,
  maxEntries: number = Number.MAX_SAFE_INTEGER
): SessionSeq[] {
  if (!Array.isArray(value)) throw new TypeError('sourceEventSeqs must be an array');
  const decoded: SessionSeq[] = [];
  let hasRange = false;
  for (const entry of value) {
    if (typeof entry === 'number') {
      assertSeq(entry);
      if (decoded.length >= maxEntries)
        throw new TypeError('sourceEventSeqs exceeds its event sequence');
      decoded.push(SessionSeq(entry));
      continue;
    }
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new TypeError('sourceEventSeqs range entries must be [start, end] pairs');
    const start = entry[0]!;
    const end = entry[1]!;
    assertSeq(start);
    assertSeq(end);
    if (end < start) throw new TypeError('sourceEventSeqs ranges require start <= end');
    if (end - start + 1 > maxEntries - decoded.length)
      throw new TypeError('sourceEventSeqs range exceeds its event sequence');
    for (let seq = start; seq <= end; seq += 1) decoded.push(SessionSeq(seq));
    hasRange = true;
  }
  if (hasRange && !isStrictlyIncreasing(decoded))
    throw new TypeError('sourceEventSeqs ranges must be strictly increasing');
  return decoded;
}

/** Require one non-negative safe event sequence. */
function assertSeq(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError('sourceEventSeqs must contain non-negative safe integers');
}

// ---------------------------------------------------------------------------
// Header validation and snapshotting
// ---------------------------------------------------------------------------

/** Validate and freeze one detached creation header in place. */
function validateSessionHeader(id: SessionId, input: unknown): SessionHeader {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new Error('session header is not a plain JSON record');
  const record = input as Record<string, unknown>;
  if (Object.hasOwn(record, 'seedLength'))
    throw new Error('session header has invalid field "seedLength"');
  if (record['version'] !== SESSION_FORMAT_VERSION)
    throw new Error(
      `session header version must be ${String(SESSION_FORMAT_VERSION)}, got ${String(record['version'])}`
    );
  if (record['id'] !== id)
    throw new Error(
      `session header id "${String(record['id'])}" does not match session id "${id}"`
    );
  if (
    typeof record['createdAt'] !== 'number' ||
    !Number.isSafeInteger(record['createdAt']) ||
    record['createdAt'] < 0
  )
    throw new Error('session header createdAt must be a non-negative safe integer');
  if (record['cwd'] !== undefined) {
    if (typeof record['cwd'] !== 'string') throw new Error('session header cwd must be a string');
    if (!runtimePlatform().isAbsolutePath(record['cwd']))
      throw new Error(`session header cwd must be an absolute path, got "${record['cwd']}"`);
  }
  if (record['parentSession'] !== undefined && typeof record['parentSession'] !== 'string')
    throw new Error('session header parentSession must be a string');
  if (typeof record['isSeeded'] !== 'boolean')
    throw new Error('session header isSeeded must be a boolean');
  if (record['origin'] !== undefined && record['origin'] !== 'subagent')
    throw new Error('session header origin must be "subagent"');
  if (
    record['delegationDepth'] !== undefined &&
    (typeof record['delegationDepth'] !== 'number' ||
      !Number.isSafeInteger(record['delegationDepth']) ||
      record['delegationDepth'] < 0)
  )
    throw new Error('session header delegationDepth must be a non-negative safe integer');
  if (record['agentPreset'] !== undefined && typeof record['agentPreset'] !== 'string')
    throw new Error('session header agentPreset must be a string');
  return deepFreeze(record) as unknown as SessionHeader;
}

/** Validate and freeze one exclusively owned persistence header in place. */
function validateRestoredSessionHeader(id: SessionId, input: unknown): SessionHeader {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const prototype = Reflect.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error('session header is not a plain JSON record');
  }
  return validateSessionHeader(id, input);
}

/** Detach, validate, and freeze the creation metadata published by a session. */
function snapshotSessionHeader(id: SessionId, source?: SessionHeader): SessionHeader {
  const snapshot = snapshotJsonValue(
    source === undefined
      ? {
          version: SESSION_FORMAT_VERSION,
          id,
          createdAt: Date.now(),
          isSeeded: false
        }
      : source
  );
  if (snapshot === undefined) throw new Error('session header is not losslessly JSON-serializable');
  return validateSessionHeader(id, snapshot);
}

// ---------------------------------------------------------------------------
// Event adoption and load-boundary validation
// ---------------------------------------------------------------------------

/**
 * Validate an exclusively owned event and deeply freeze its identified message
 * without copying the event. The caller transfers an object graph that no
 * producer retains and that shares no mutable children with another event.
 * Use {@link snapshotSessionEvent} when exclusive ownership is not guaranteed.
 * @param event - exclusively owned event imported across a trusted boundary.
 * @returns the same event object with a validated, deeply frozen message.
 * @throws when event-local surface metadata, request-header fields, or message invariants are invalid; history relations are not checked.
 */
export function adoptSessionEvent<T extends SessionEvent>(event: T): T {
  validateSessionEventData(event, `session event at seq ${String(event.seq)}`);
  validateSurfaceMetadata(event);
  assertMessageEventShape(event, `session event at seq ${String(event.seq)}`);
  switch (event.type) {
    case 'user/message':
      deepFreeze(event.data);
      break;
    case 'developer/message':
    case 'system/message':
    case 'assistant/message':
    case 'tool/result':
      deepFreeze(event.data.message);
      break;
    default:
      break;
  }
  return event;
}

/**
 * Detach one event while preserving deep immutability for its identified message.
 * @param event - event imported across a query or persistence boundary.
 * @returns a detached event snapshot with a validated, deeply frozen message.
 */
export function snapshotSessionEvent<T extends SessionEvent>(event: T): T {
  const snapshot = snapshotJsonValue(event);
  if (snapshot === undefined) throw new Error('session event is not losslessly JSON-serializable');
  return adoptSessionEvent(snapshot as unknown as T);
}

/** Validate the fixed event envelope after one-pass JSON materialization. */
function assertSessionEventEnvelope(value: unknown, index: number): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`seed event at index ${String(index)} has an invalid event envelope`);
  const event = value as Record<string, unknown>;
  for (const key in event)
    switch (key) {
      case 'type':
      case 'seq':
      case 'time':
      case 'data':
      case 'surfaceOp':
      case 'sourceEventSeqs':
      case 'ignorable':
        break;
      default:
        throw new Error(`seed event at index ${String(index)} has an invalid event envelope`);
    }
  const type = event['type'];
  const seq = event['seq'];
  const time = event['time'];
  if (
    typeof type !== 'string' ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    Object.is(seq, -0) ||
    typeof time !== 'number' ||
    !Number.isSafeInteger(time) ||
    event['data'] === undefined ||
    (event['ignorable'] !== undefined && event['ignorable'] !== true)
  )
    throw new Error(`seed event at index ${String(index)} has an invalid event envelope`);
  const candidate: EventDataLike = { type, data: event['data'] };
  validateSessionEventData(candidate, `seed ${type} at index ${String(index)}`);
  switch (type) {
    case 'request/header':
    case 'developer/message':
    case 'system/message':
    case 'user/message':
    case 'assistant/attempt':
    case 'assistant/message':
    case 'tool/result':
      assertCurrentLlmShape(candidate, index);
      break;
    default:
      break;
  }
}

/** Reject obsolete request headers and malformed messages at the seed/load boundary. */
function assertCurrentLlmShape(event: EventDataLike, index: number): void {
  const data = event.data;
  const record = isRecord(data) ? data : undefined;
  if (event.type === 'request/header') {
    const headerRecord = record?.['header'];
    const config = isRecord(headerRecord) ? headerRecord['config'] : undefined;
    if (!hasProviderModel(config))
      throw new Error(`seed request/header at index ${String(index)} lacks provider/model`);
    const configRecord = config;
    const reasoningEffort = configRecord['reasoningEffort'];
    if (
      reasoningEffort !== undefined &&
      (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)
    )
      throw new Error(
        `seed request/header at index ${String(index)} has an invalid reasoningEffort`
      );
    assertAdapterDefaults(
      isRecord(headerRecord) ? headerRecord['adapterDefaults'] : undefined,
      configRecord,
      index
    );
    const reason = record?.['reason'];
    if (reason !== 'initial' && reason !== 'resume' && reason !== 'change' && reason !== 'series')
      throw new Error(`seed request/header at index ${String(index)} has an invalid reason`);
    if (record?.['startsSeries'] !== undefined && record['startsSeries'] !== true)
      throw new Error(
        `seed request/header at index ${String(index)} has an invalid startsSeries marker`
      );
  }
  const type = event.type;
  if (type === 'assistant/attempt') {
    assertAssistantSettlementShape(record, type, index);
    return;
  }
  if (!isMessageEventType(type)) return;
  assertMessageEventShape(event, `seed ${type} at index ${String(index)}`);
  if (type === 'assistant/message') assertAssistantSettlementShape(record, type, index);
}

/** Validate fields used directly by restored Session lifecycle logic without replaying the embedded stream. */
function assertAssistantSettlementShape(data: unknown, type: string, index: number): void {
  const record = isRecord(data) ? data : undefined;
  const turn = record?.['turn'];
  const step = record?.['step'];
  if (
    typeof turn !== 'number' ||
    !Number.isSafeInteger(turn) ||
    turn < 0 ||
    Object.is(turn, -0) ||
    typeof step !== 'number' ||
    !Number.isSafeInteger(step) ||
    step < 0 ||
    Object.is(step, -0) ||
    !Array.isArray(record?.['stream'])
  )
    throw new Error(`seed ${type} at index ${String(index)} has invalid settlement fields`);
}

const allowedAdapterKeys = new Set(['reasoningEffort', 'maxTokens']);

/** Validate adapter-default markers imported from a durable request header. */
function assertAdapterDefaults(
  value: unknown,
  config: Record<string, unknown>,
  index: number
): void {
  if (value === undefined) return;
  if (!isRecord(value))
    throw new Error(`seed request/header at index ${String(index)} has invalid adapterDefaults`);
  if (
    Object.keys(value).some((key) => !allowedAdapterKeys.has(key)) ||
    Object.values(value).some((marker) => marker !== true) ||
    (value['reasoningEffort'] === true && config['reasoningEffort'] === undefined) ||
    (value['maxTokens'] === true && config['maxTokens'] === undefined)
  )
    throw new Error(`seed request/header at index ${String(index)} has invalid adapterDefaults`);
}

/** The surface event types whose payload carries an identified message. */
function isMessageEventType(type: string): type is SurfaceEventType {
  return (
    type === 'developer/message' ||
    type === 'system/message' ||
    type === 'user/message' ||
    type === 'assistant/message' ||
    type === 'tool/result'
  );
}

const MESSAGE_ROLE_BY_TYPE: Readonly<Record<string, string>> = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool'
};

/** Validate only the event-specific invariants needed to safely replay a message. */
function assertMessageEventShape(event: EventDataLike, subject: string): void {
  const type = event.type;
  if (!isMessageEventType(type)) return;
  const data = event.data;
  const record = isRecord(data) ? data : undefined;
  const message =
    type === 'user/message'
      ? record
      : isRecord(record?.['message'])
        ? record['message']
        : undefined;
  if (!isRecord(message) || typeof message['id'] !== 'string' || message['id'] === '')
    throw new Error(`${subject} lacks an identified message`);
  const expectedRole = MESSAGE_ROLE_BY_TYPE[type];
  if (message['role'] !== expectedRole)
    throw new Error(`${subject} message must have role "${expectedRole}"`);
  const source = message['source'];
  if (!isRecord(source) || typeof source['kind'] !== 'string' || source['kind'] === '')
    throw new Error(`${subject} message has invalid source`);
  if (!Array.isArray(message['content'])) throw new Error(`${subject} message has invalid content`);
  if (type === 'system/message') {
    if (source['kind'] !== 'system-prompt')
      throw new Error(`${subject} message must have system-prompt source`);
    return;
  }
  if (type === 'assistant/message') {
    if (source['kind'] !== 'model' || !hasProviderModel(source))
      throw new Error(`${subject} message must have model source`);
    return;
  }
  if (type !== 'tool/result') return;
  if (source['kind'] !== 'tool' || typeof source['callId'] !== 'string' || source['callId'] === '')
    throw new Error(`${subject} message must have tool source`);
  if (message['toolCallId'] !== source['callId'])
    throw new Error(`${subject} message has mismatched tool call ids`);
}

/** Whether an unknown value carries the current provider/model pair. */
function hasProviderModel(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const provider = value['provider'];
  const model = value['model'];
  return (
    typeof provider === 'string' &&
    provider.length > 0 &&
    typeof model === 'string' &&
    model.length > 0
  );
}

// ---------------------------------------------------------------------------
// Inlined relational invariant (upstream dsh-session `invariant` companion)
// ---------------------------------------------------------------------------

/**
 * Committed relational state of one Session's log. The upstream companion
 * (which lived behind a `dsh-invariants` service never composed in KeeCo) kept
 * one trace per live session in a WeakMap; the inlined form is a private
 * Session field validated at every seed event and every append, always on —
 * including detached Sessions the companion never covered.
 */
interface SessionTrace {
  lastSeq: SessionSeqCursor;
  openTurn: number | null;
  openStep: number | null;
  nextTurn: number;
  nextStep: number;
  pendingCalls: Set<ToolCallId>;
}

/** Pending-call-set change staged by one validated transition. */
type PendingCallTransition =
  | { kind: 'none' }
  | { kind: 'add'; callId: ToolCallId }
  | { kind: 'delete'; callId: ToolCallId }
  | { kind: 'clear' };

/** One pure, validated trace transition (scalars plus a staged set change). */
interface SessionTraceTransition {
  scalars: {
    lastSeq: SessionSeq;
    openTurn: number | null;
    openStep: number | null;
    nextTurn: number;
    nextStep: number;
  };
  pendingCalls: PendingCallTransition;
}

/** The initial trace of an empty log. */
function freshSessionTrace(): SessionTrace {
  return {
    lastSeq: -1,
    openTurn: null,
    openStep: null,
    nextTurn: 1,
    nextStep: 1,
    pendingCalls: new Set()
  };
}

/** Fail one invariant violation as a routable harness error. */
function failSessionInvariant(message: string): never {
  throw new HarnessError(`session invariant: ${message}`, 'INVARIANT');
}

/** Assert that a step-scoped event names the currently open turn and step. */
function requireOpenStep(
  trace: SessionTrace,
  kind: string,
  turn: number,
  step: number,
  fail: (message: string) => void
): void {
  if (trace.openTurn !== turn || trace.openStep !== step)
    fail(
      `${kind} names turn ${String(turn)}/step ${String(step)} but open is turn ${String(trace.openTurn)}/step ${String(trace.openStep)}`
    );
}

/** Validate one candidate event without mutating the committed trace. */
function validateTraceEvent(
  trace: SessionTrace,
  event: SessionEvent,
  fail: (message: string) => void
): SessionTraceTransition {
  if (event.seq <= trace.lastSeq)
    fail(`seq must strictly increase: saw ${String(event.seq)} after ${String(trace.lastSeq)}`);
  let openTurn = trace.openTurn;
  let openStep = trace.openStep;
  let nextTurn = trace.nextTurn;
  let nextStep = trace.nextStep;
  let pendingCalls: PendingCallTransition = { kind: 'none' };
  // Context and plugin-owned log-only events may be appended between model
  // executions. Core execution events retain their explicit turn relations.
  switch (event.type) {
    case 'turn/start': {
      if (trace.openTurn !== null)
        fail(
          `turn/start ${String(event.data.turn)} while turn ${String(trace.openTurn)} is still open`
        );
      if (event.data.turn !== trace.nextTurn)
        fail(`turn/start expected turn ${String(trace.nextTurn)}, got ${String(event.data.turn)}`);
      openTurn = event.data.turn;
      nextStep = 1;
      break;
    }
    case 'turn/end': {
      if (trace.openTurn !== event.data.turn)
        fail(
          `turn/end ${String(event.data.turn)} does not match open turn ${String(trace.openTurn)}`
        );
      if (trace.openStep !== null)
        fail(
          `turn/end ${String(event.data.turn)} while step ${String(trace.openStep)} is still open`
        );
      openTurn = null;
      nextTurn += 1;
      break;
    }
    case 'step/start': {
      if (trace.openTurn !== event.data.turn)
        fail(
          `step/start in turn ${String(event.data.turn)} but open turn is ${String(trace.openTurn)}`
        );
      if (trace.openStep !== null)
        fail(
          `step/start ${String(event.data.step)} while step ${String(trace.openStep)} is still open`
        );
      if (event.data.step !== trace.nextStep)
        fail(
          `step/start expected step ${String(trace.nextStep)} in turn ${String(event.data.turn)}, got ${String(event.data.step)}`
        );
      openStep = event.data.step;
      break;
    }
    case 'developer/message': {
      requireOpenStep(trace, 'developer/message', event.data.turn, event.data.step, fail);
      break;
    }
    case 'step/end': {
      requireOpenStep(trace, 'step/end', event.data.turn, event.data.step, fail);
      pendingCalls = { kind: 'clear' };
      openStep = null;
      nextStep += 1;
      break;
    }
    case 'assistant/attempt': {
      requireOpenStep(trace, 'assistant/attempt', event.data.turn, event.data.step, fail);
      break;
    }
    case 'assistant/message': {
      requireOpenStep(trace, 'assistant/message', event.data.turn, event.data.step, fail);
      break;
    }
    case 'tool/call': {
      requireOpenStep(trace, 'tool/call', event.data.turn, event.data.step, fail);
      pendingCalls = { kind: 'add', callId: event.data.callId };
      break;
    }
    case 'tool/result': {
      // Session has already validated a content rewrite that cites its replaced event.
      // It is durable turn work, not a second execution of the original call.
      if (event.surfaceOp !== 'append') {
        if (trace.openTurn === null)
          fail('tool/result surface replacement appended outside any open turn');
        break;
      }
      requireOpenStep(trace, 'tool/result', event.data.turn, event.data.step, fail);
      const callId = event.data.message.source.callId;
      const syntheticNotStarted =
        event.data.message.isError === true && event.data.error?.code === TOOL_NOT_STARTED;
      if (!trace.pendingCalls.has(callId) && !syntheticNotStarted)
        fail(`tool/result for ${callId} with no prior tool/call in this step`);
      pendingCalls = { kind: 'delete', callId };
      break;
    }
    case 'system/message': {
      requireOpenStep(trace, 'system/message', event.data.turn, event.data.step, fail);
      break;
    }
    case 'user/message':
      break;
    case 'session/end-seed':
      // Unconstrained: an unbalanced seed legally puts it inside an open turn.
      break;
    case 'request/header':
    case 'request/context': {
      if (trace.openTurn === null)
        fail(
          `${event.type} appended outside any open turn (core execution events must be turn-enclosed)`
        );
      break;
    }
    default:
      // Merge-extensible event relations belong to their owning plugin.
      break;
  }
  return {
    scalars: { lastSeq: event.seq, openTurn, openStep, nextTurn, nextStep },
    pendingCalls
  };
}

/** Apply one already-validated transition after its event commits. */
function applyTraceTransition(trace: SessionTrace, transition: SessionTraceTransition): void {
  Object.assign(trace, transition.scalars);
  switch (transition.pendingCalls.kind) {
    case 'none':
      break;
    case 'add':
      trace.pendingCalls.add(transition.pendingCalls.callId);
      break;
    case 'delete':
      trace.pendingCalls.delete(transition.pendingCalls.callId);
      break;
    case 'clear':
      trace.pendingCalls.clear();
      break;
    /* v8 ignore next -- validateTraceEvent produces this closed transition union */
    default:
      assertNever(transition.pendingCalls, 'session trace pending-call transition');
  }
}

// ---------------------------------------------------------------------------
// Contained publication helpers
// ---------------------------------------------------------------------------

/** One resolved observe-only listener callback, bound to its dispatch `this`. */
type SessionObserver = (...args: unknown[]) => unknown;

/** Resolve one listener snapshot, including Cordis's internal dispatch checks. */
function collectSessionCallbacks(ctx: Context, args: unknown[]): SessionObserver[] {
  return [...(ctx.events.dispatch('emit', args) as SessionObserver[])];
}

/** Invoke one resolved observe-only listener snapshot with per-listener containment. */
function invokeContainedSessionObservers(
  ctx: Context,
  name: string,
  id: SessionId,
  args: unknown[],
  callbacks: readonly SessionObserver[]
): void {
  ctx.events.invokeSafe(callbacks, args, `session "${id}": ${name} listener failed`);
}

/** The store's live attachment to one Session; module-private to keep Session store-agnostic publicly. */
interface StoreAttachment {
  readonly id: SessionId;
  readonly session: Session;
  /** Scoped-dispatch carrier captured at `enter`. */
  readonly carrier: Scoped<Session>;
  readonly emitCtx: Context;
  announced: boolean;
  announcing: boolean;
  appending: boolean;
  detachRequested: boolean;
  detach(): void;
}

/** Store attachment for the append path; module-private to keep Session store-agnostic publicly. */
const attachments = new WeakMap<Session, StoreAttachment>();

/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s.
 *
 * Plain class (not a Service) — create live instances via
 * `ctx.sessions.create()` and detached instances via {@link create}.
 * Seeding with an existing event log replays/forks a session.
 */
interface FullSessionCheckpoint {
  version: 'keeco-session-state-v2';
  eventCount: number;
  eventBytes: number;
  header: SessionHeader;
  inherited: SessionLogOffset;
  events: SessionEvent[];
  trace: SessionTrace;
  surface: ReturnType<SurfaceManager['checkpointState']>;
  tools: ReturnType<ToolHistoryProjection['checkpointState']>;
  headerFold: EpochHeader | undefined;
  contextFold: RequestContext | undefined;
  projections: ProjectionCheckpoint;
}

export class Session {
  private writeFailure: Error | undefined;

  /** Quarantine this live log after an external commit cannot be confirmed.
   * A fresh owner must reload durable truth; this instance cannot be unblocked. */
  blockWrites(cause: Error): void {
    this.writeFailure ??= cause;
  }

  get writesBlocked(): boolean {
    return this.writeFailure !== undefined;
  }
  private eventBytes = 0;
  private countEvent(event: SessionEvent): void {
    const next = this.eventBytes + utf8ByteLength(JSON.stringify(event));
    const control = ['turn/end', 'step/end', 'session/end-seed'].includes(event.type);
    if (next > (control ? 16 : 15) * 1024 * 1024)
      throw new Error('session_event_memory_budget_exceeded');
    this.eventBytes = next;
  }
  private log = new ResidentEventLog();
  private archiveReader:
    ((offset: number, limit: number) => Promise<readonly SessionEvent[]>) | undefined;
  /** Single incremental owner of surface acceptance and projection state. */
  private readonly surfaceManager: SurfaceManager;
  /** Relational invariant state (inlined upstream companion; always on). */
  private readonly trace: SessionTrace = freshSessionTrace();
  /** Cached immutable full snapshot of the private append-only log. */
  private eventsSnapshot: readonly SessionEvent[] | undefined;
  /** Cached fold of the request-header events — see {@link requestHeader}. */
  private headerFold: EpochHeader | undefined;
  /** Log position (events consumed) the header fold has reached. */
  private headerFoldSeq = 0;
  /** Cached fold of `request/context` events. */
  private contextFold: RequestContext | undefined;
  private contextFoldSeq = 0;
  /** Cached historical tool definitions and updates for request projection. */
  private readonly toolHistoryProjection = new ToolHistoryProjection();
  /** Index of the next committed event not yet consumed by the tool-history fold. */
  private toolHistorySeq = 0;
  /** The derived-message cache: frozen projections, extended per unseen node. */
  private derived: Message[] = [];
  /** Surface position (nodes projected) the cache has reached. */
  private derivedNodes = 0;
  /** {@link SessionSurface.contentGeneration} the cache was built under. */
  private derivedGeneration = 0;

  /** Single incremental owner of surface acceptance and projection state. */
  get surface(): SessionSurface {
    return this.surfaceManager;
  }

  /**
   * Detached, deep-frozen creation metadata (format version, cwd, lineage,
   * and whether fork history exists). Supplied by the store via `ctx.sessions.create()`. When a
   * `Session` is created without a store-owned header, a minimal header is
   * synthesized (stamped with the current format version) so
   * `session.header` is always present. Kept out of the event log — it is a
   * storage concern, not replayable conversation state.
   */
  readonly header: SessionHeader;
  /** Number of leading events inherited from this Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset;
  /** The session identity, derived from its durable header's single copy. */
  get id(): SessionId {
    return this.header.id;
  }
  /**
   * The constructor seed length (0 without one), before any marker appended
   * during construction. Seed events never publish on `session/event`. A
   * marker appended before the store attaches occupies this seq without
   * publishing either; otherwise this seq is available for the next append.
   *
   * This in-process offset is not persisted. A fork seed can already contain
   * the child's inherited marker and synthetic closers, so its child-owned
   * history starts at {@link inheritedEventCount}, before this offset. A
   * resumed Session's seed contains its full stored log, while its inherited
   * count keeps the durable fork cut. Consumers needing complete canonical
   * history start at seq 0.
   */
  readonly firstLiveSeq: SessionLogOffset;
  /**
   * First event produced for this object lifecycle. A new fork includes its
   * child-owned seed marker and closers; a restored Session starts after its
   * complete stored prefix. This in-process capture offset is not persisted.
   */
  readonly firstLifecycleSeq: SessionLogOffset;

  /**
   * Create a detached session by validating and snapshotting borrowed seed
   * events and storage metadata.
   * @param id - session identity.
   * @param seed - optional borrowed replay or fork events.
   * @param header - optional borrowed storage metadata.
   * @param inheritedEventCount - exact fork-inherited prefix length for a seeded header.
   * @param projections - pure interpreters for plugin-owned message changes.
   * @returns a detached session.
   * @throws when a seed event requires a missing message interpreter or fails validation.
   */
  /** Versioned full runtime state. History stays exact for synchronous fork and
   * recovery consumers; the byte budget is explicit, never silent truncation. */
  checkpoint(projections: ProjectionCheckpoint = {}, durableFloor?: number): Uint8Array {
    this.requestHeader();
    this.requestContext();
    this.toolHistory();
    const resident = this.log.resident();
    const lastTurn = resident.findLast((event) => event.type === 'turn/start')?.seq ?? this.seq;
    // Without a ledger proof retain the inbox's full causal prefix. A PG owner
    // supplies the oldest input not yet acknowledged in its durable ledger.
    const inboxFloor =
      durableFloor ??
      resident.find((event) => event.type === 'agent/inbox/spliced')?.seq ??
      this.seq;
    const floor = Math.min(lastTurn, inboxFloor);
    const keep = new Set<number>(this.surface.nodes);
    for (const event of resident) if (event.seq >= floor) keep.add(event.seq);
    if (this.seq) keep.add(this.seq - 1);
    const latestHeader = resident.findLast((event) => event.type === 'request/header');
    if (latestHeader) keep.add(latestHeader.seq);
    const lastFailedSummary = resident.findLast(
      (event) => event.type === 'compaction/result' && event.data.failedAttemptDigest
    );
    if (lastFailedSummary) keep.add(lastFailedSummary.seq);
    for (const event of resident)
      if (
        keep.has(event.seq) &&
        event.type === 'developer/message' &&
        event.data.headerSeq !== undefined
      )
        keep.add(event.data.headerSeq);
    const events = resident.filter((event) => keep.has(event.seq));
    const surface = this.surfaceManager.checkpointState();
    surface.projectedMessages = new Map(
      [...surface.projectedMessages].filter(([seq]) => keep.has(seq))
    );
    const tools = this.toolHistoryProjection.checkpointState();
    tools.headers = new Map([...tools.headers].filter(([seq]) => keep.has(seq)));
    const state: FullSessionCheckpoint = {
      version: 'keeco-session-state-v2',
      eventCount: this.seq,
      eventBytes: events.reduce((total, event) => total + utf8ByteLength(JSON.stringify(event)), 0),
      header: this.header,
      inherited: this.inheritedEventCount,
      events,
      trace: this.trace,
      surface,
      tools,
      headerFold: this.headerFold,
      contextFold: this.contextFold,
      projections
    };
    const bytes = runtimePlatform().checkpoint.serialize(state);
    if (bytes.byteLength > 16 * 1024 * 1024) throw new Error('session_checkpoint_budget_exceeded');
    return bytes;
  }

  /** The persistence owner verifies the digest and fence before this cache is
   * trusted. Invalid/old caches fall back to authoritative event replay. */
  static fromCheckpoint(
    id: SessionId,
    bytes: Uint8Array,
    header: SessionHeader,
    inherited: SessionLogOffset,
    registry?: SessionProjectionRegistry,
    suffix: readonly SessionEvent[] = [],
    messageProjections: readonly SessionMessageProjection[] = []
  ): Session {
    if (bytes.byteLength > 16 * 1024 * 1024) throw new Error('session_checkpoint_budget_exceeded');
    const state = runtimePlatform().checkpoint.deserialize(bytes) as FullSessionCheckpoint;
    if (
      state.version !== 'keeco-session-state-v2' ||
      !Number.isSafeInteger(state.eventCount) ||
      state.eventCount < 0 ||
      !deepEqualJson(state.header, header) ||
      state.inherited !== inherited ||
      !Number.isSafeInteger(state.eventBytes) ||
      state.eventBytes < 0 ||
      state.eventBytes > 16 * 1024 * 1024 ||
      !Array.isArray(state.events) ||
      state.trace.lastSeq !== state.eventCount - 1 ||
      state.surface.lastProcessedSeq !== state.trace.lastSeq ||
      !(state.trace.pendingCalls instanceof Set) ||
      !(state.tools.headers instanceof Map) ||
      !(state.surface.projectedMessages instanceof Map) ||
      state.surface.projections.size !== 0 ||
      state.events.some(
        (event, index) =>
          !Number.isSafeInteger(event.seq) ||
          event.seq < 0 ||
          event.seq >= state.eventCount ||
          (index > 0 && event.seq <= state.events[index - 1]!.seq)
      ) ||
      state.surface.nodes.some((seq) => !state.events.some((event) => event.seq === seq))
    )
      throw new Error('session_checkpoint_invalid');
    const session = new Session(
      id,
      state.events,
      header,
      'detached',
      inherited,
      messageProjections,
      state,
      suffix
    );
    if (registry) {
      const floor = registry.restoreFloor(state.projections);
      if (floor !== undefined)
        registry.hydrate(session, state.projections, session.snapshotEvents(floor), floor);
    }
    return session;
  }

  /** Explicit working set for current execution, never a canonical history API. */
  workingEvents(): readonly SessionEvent[] {
    return Object.freeze(this.log.resident());
  }

  setArchiveReader(
    reader: (offset: number, limit: number) => Promise<readonly SessionEvent[]>
  ): void {
    this.archiveReader = reader;
  }

  /** On-demand historical reads/forks retain canonical sequence and byte bounds. */
  async readHistory(from = 0, to: number = this.seq): Promise<readonly SessionEvent[]> {
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      to < from ||
      to > this.seq
    )
      throw new Error('session_history_range_invalid');
    try {
      return this.snapshotEvents(SessionLogOffset(from), SessionLogOffset(to));
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== 'session_history_requires_persistence' ||
        !this.archiveReader
      )
        throw error;
    }
    const events: SessionEvent[] = [];
    let bytes = 0;
    while (from + events.length < to) {
      const offset = from + events.length;
      // The archive may lag behind the live tail. Read resident events when
      // available and bound archive pages at the next resident sequence.
      const resident = this.log.resident().filter((event) => event.seq >= offset && event.seq < to);
      // Checkpoints retain sparse anchors as well as a contiguous live tail.
      const gap = resident.findIndex((event, index) => event.seq !== offset + index);
      const page =
        resident[0]?.seq === offset
          ? resident.slice(0, Math.min(256, gap < 0 ? resident.length : gap))
          : await this.archiveReader(offset, Math.min(256, (resident[0]?.seq ?? to) - offset));
      if (!page.length) throw new Error('session_history_missing');
      for (const event of page) {
        if (event.seq !== from + events.length || event.seq >= to)
          throw new Error('session_history_discontinuous');
        bytes += utf8ByteLength(JSON.stringify(event));
        if (bytes > 16 * 1024 * 1024) throw new Error('session_history_read_budget_exceeded');
        events.push(deepFreeze(event));
      }
    }
    return Object.freeze(events);
  }

  /** Evict only after this checkpoint has been durably published. New appends stay. */
  releaseCheckpointHistory(bytes: Uint8Array): void {
    const state = runtimePlatform().checkpoint.deserialize(bytes) as FullSessionCheckpoint;
    if (
      state.version !== 'keeco-session-state-v2' ||
      state.header.id !== this.id ||
      state.eventCount > this.seq
    )
      throw new Error('session_checkpoint_invalid');
    this.requestHeader();
    this.requestContext();
    this.toolHistory();
    this.surfaceManager.checkpointState();
    this.log.retain(new Set(state.events.map((event) => Number(event.seq))), state.eventCount);
    this.eventBytes = this.log
      .resident()
      .reduce((total, event) => total + utf8ByteLength(JSON.stringify(event)), 0);
    this.eventsSnapshot = undefined;
  }

  /** Unpublished streaming replay accumulator. Only the final checkpoint is published. */
  static beginRestore(
    id: SessionId,
    header: SessionHeader,
    inherited: SessionLogOffset,
    projections: readonly SessionMessageProjection[] = []
  ): Session {
    return new Session(id, [], header, 'detached', inherited, projections, undefined, [], true);
  }

  static create(
    id: SessionId,
    seed?: readonly SessionEvent[],
    header?: SessionHeader,
    inheritedEventCount?: SessionLogOffset,
    projections?: readonly SessionMessageProjection[]
  ): Session {
    return new Session(id, seed, header, 'snapshot', inheritedEventCount, projections);
  }

  /**
   * Restore a detached session by adopting an independently owned or deeply frozen seed.
   * Runtime-required event fields, event envelopes, sequence continuity, surface
   * transitions, and header fields are validated without copying or freezing events.
   * Embedded Assistant streams remain opaque until a stream consumer or storage
   * verifier reads them.
   * @param id - restored session identity.
   * @param seed - independently owned or deeply frozen events.
   * @param header - independently owned storage metadata.
   * @param inheritedEventCount - exact fork-inherited prefix length decoded from storage.
   * @param eventState - aliasing state carried from the operation that produced the seed.
   * @param projections - pure interpreters for plugin-owned message changes.
   * @returns a restored detached session.
   * @throws when a seed event requires a missing message interpreter or fails validation.
   */
  static fromRestore(
    id: SessionId,
    seed: readonly SessionEvent[],
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    eventState: SessionSeedEventState,
    projections?: readonly SessionMessageProjection[]
  ): Session {
    return new Session(id, seed, header, eventState, inheritedEventCount, projections);
  }

  private constructor(
    id: SessionId,
    seed: readonly SessionEvent[] | undefined,
    header: SessionHeader | undefined,
    mode: 'snapshot' | SessionSeedEventState = 'snapshot',
    suppliedInheritedEventCount?: SessionLogOffset,
    projections: readonly SessionMessageProjection[] = [],
    checkpoint?: FullSessionCheckpoint,
    suffix: readonly SessionEvent[] = [],
    replaying = false
  ) {
    if (checkpoint) {
      this.log = new ResidentEventLog(
        checkpoint.events.map((event) => deepFreeze(event)),
        checkpoint.eventCount
      );
      this.eventBytes = checkpoint.eventBytes;
    }
    this.surfaceManager = new SurfaceManager(
      this.log as unknown as readonly SessionEvent[],
      SessionLogOffset(0),
      projections
    );
    const restoredHeader =
      mode === 'snapshot' ? undefined : validateRestoredSessionHeader(id, header);
    if (checkpoint) {
      Object.assign(this.trace, checkpoint.trace);
      this.surfaceManager.restoreState(checkpoint.surface);
      this.toolHistoryProjection.restoreState(checkpoint.tools);
      this.headerFold = deepFreeze(checkpoint.headerFold);
      this.contextFold = deepFreeze(checkpoint.contextFold);
      this.headerFoldSeq = this.contextFoldSeq = this.toolHistorySeq = this.log.length;
    }
    if (!checkpoint && seed !== undefined)
      for (const [index, source] of seed.entries()) {
        const snapshot = mode === 'snapshot' ? snapshotJsonValue(source) : source;
        if (snapshot === undefined)
          throw new Error(
            `seed event at index ${String(index)} is not losslessly JSON-serializable`
          );
        assertSessionEventEnvelope(snapshot, index);
        const event = snapshot as unknown as SessionEvent;
        if (event.seq !== index)
          throw new Error(
            `seed event at index ${String(index)} has seq ${String(event.seq)} (expected ${String(index)}); seed must be contiguous from 0`
          );
        let transition: SessionTraceTransition;
        try {
          this.surfaceManager.validateNext(event);
          transition = validateTraceEvent(this.trace, event, failSessionInvariant);
        } catch (error) {
          throw new Error(
            `invalid seed event at index ${String(index)}: ${error instanceof Error ? error.message : 'invalid surface metadata'}`,
            { cause: error }
          );
        }
        this.countEvent(event);
        this.log.push(mode === 'snapshot' ? deepFreeze(event) : event);
        applyTraceTransition(this.trace, transition);
      }
    if (checkpoint) for (const event of suffix) this.adoptPersistedEvent(event);
    this.firstLiveSeq = SessionLogOffset(this.log.length);
    this.header = restoredHeader ?? snapshotSessionHeader(id, header);
    if (this.header.isSeeded && seed === undefined)
      throw new Error('seeded session requires an explicit constructor seed');
    if (this.header.isSeeded && suppliedInheritedEventCount === undefined)
      throw new Error('seeded session requires an inherited event count');
    const inheritedEventCount = SessionLogOffset(suppliedInheritedEventCount ?? 0);
    if (!this.header.isSeeded && inheritedEventCount !== 0)
      throw new Error('unseeded session inherited event count must be 0');
    if (!replaying && inheritedEventCount > this.log.length)
      throw new Error('session inherited event count exceeds its event log');
    const seedMarker = this.log[inheritedEventCount];
    const markedSeed =
      seedMarker?.type === 'session/end-seed' && seedMarker.data.inherited === true;
    if (
      mode === 'snapshot' &&
      this.header.isSeeded &&
      inheritedEventCount !== this.log.length &&
      !markedSeed
    )
      throw new Error(
        'seeded session constructor seed must equal its inherited prefix or mark its inherited cut'
      );
    if (
      !checkpoint &&
      markedSeed &&
      this.log
        .slice(inheritedEventCount + 1)
        .some((event) => event.type === 'session/end-seed' && event.data.inherited === true)
    )
      throw new Error('session inherited event count must identify the final inherited marker');
    this.inheritedEventCount = inheritedEventCount;
    this.firstLifecycleSeq =
      mode === 'snapshot' && this.header.isSeeded ? inheritedEventCount : this.firstLiveSeq;
    if (seed !== undefined && mode === 'snapshot' && this.header.isSeeded && !markedSeed)
      this.append('session/end-seed', { inherited: true });
    else if (
      !checkpoint &&
      !replaying &&
      seed !== undefined &&
      !(mode === 'snapshot' && this.header.isSeeded) &&
      this.log.at(-1)?.type !== 'session/end-seed'
    )
      this.append('session/end-seed', {});
  }

  /**
   * Return the immutable event stored at one exact sequence number.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * @param seq - event sequence number.
   * @returns the accepted event, or undefined when the log does not contain it.
   */
  eventAt(seq: SessionSeq): SessionEvent | undefined {
    return this.log[seq];
  }

  /**
   * Materialize an immutable snapshot of a half-open event sequence range.
   * A full current snapshot is reused until the next append; every previously
   * returned snapshot remains stable after later appends.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * @param fromSeq - non-negative inclusive sequence number; defaults to the log start.
   * @param toSeqExclusive - non-negative exclusive sequence number; defaults to the current end.
   * @returns a frozen array of the selected deeply frozen events.
   */
  snapshotEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq
  ): readonly SessionEvent[] {
    if (fromSeq === 0 && toSeqExclusive === this.log.length) {
      this.eventsSnapshot ??= Object.freeze([...this.log]);
      return this.eventsSnapshot;
    }
    return Object.freeze(this.log.slice(fromSeq, toSeqExclusive));
  }

  /**
   * Return this Session's events after its fork-inherited prefix.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * @returns a fresh array containing child-owned events in log order.
   */
  ownEvents(): readonly SessionEvent[] {
    return this.snapshotEvents(this.inheritedEventCount);
  }

  /**
   * Whether one existing event position is outside the fork-inherited prefix.
   * @param seq - event position in this Session.
   * @returns true when the event belongs to this Session rather than its parent.
   */
  isOwnSeq(seq: SessionSeq): boolean {
    return seq >= this.inheritedEventCount && seq < this.seq;
  }

  /** The next event's sequence number — always the log length (the `seq = log.length` contiguity contract). */
  get seq(): SessionLogOffset {
    return SessionLogOffset(this.log.length);
  }

  /**
   * Append one typed event to the log and synchronously notify observers via
   * the store-owned, module-private publication hooks. The hot path never blocks
   * on I/O — persistence plugins buffer asynchronously. Once the event enters
   * the log, the append is committed: observer failures are logged and
   * contained per listener, so they do not change the return value or prevent
   * later listeners from observing the same accepted event.
   *
   * @param type - The event type (key of {@link SessionEventMap}).
   * @param data - The event payload; must be JSON-serializable.
   * @param opts - Surface metadata: `surfaceOp` controls how the event enters
   *   the ordered surface; `sourceEventSeqs` lists the seq numbers of earlier
   *   events this one derives from. REQUIRED for
   *   {@link SurfaceEventType} events (every message-producing event must
   *   declare how it joins the surface, the sole source of derived model
   *   history) and
   *   rejected by the compiler for non-surface types like `turn/start` or
   *   `assistant/attempt`. Assistant messages embed their exact provider
   *   stream and cannot cite top-level source events.
   * @returns the logged event — its assigned `seq`/`time` plus the SNAPSHOT of
   *   `data` that entered the log, so reading `event.data` back sees the logged
   *   value, never the caller's still-mutable input.
   * @throws if `data` or surface metadata is not losslessly JSON-serializable
   *   (BigInt, function, symbol, undefined, negative zero, non-finite number,
   *   circular reference, sparse array, or an exotic object such as
   *   Map/Set/Date/class instance), when the candidate violates the
   *   request-header empty-field or tool-error consistency rules, the
   *   canonical surface contract (marker shape and eligibility, unique
   *   earlier source-event references, positional replacement validity, and complete
   *   shadowed-node coverage), or the inlined relational invariant. One
   *   iterative pass reads, validates, and copies each nested value once, so a
   *   stateful getter cannot supply one value to validation and another to
   *   storage. The event log is the durable source of truth, so a bad event
   *   fails at the append site rather than later during a backend flush. A
   *   synchronous internal dispatch validation failure or an append reentered
   *   while this acceptance/publication boundary is open also rejects before
   *   the log changes.
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent<T>] : []
  ): SessionEvent<T> {
    if (this.writeFailure) throw this.writeFailure;
    const surfaceOpts = opts[0] as
      { surfaceOp?: SurfaceOp; sourceEventSeqs?: SessionSeq[] } | undefined;
    const surfaceMetadata = {
      ...(surfaceOpts?.sourceEventSeqs === undefined
        ? {}
        : { sourceEventSeqs: surfaceOpts.sourceEventSeqs }),
      ...(surfaceOpts?.surfaceOp === undefined ? {} : { surfaceOp: surfaceOpts.surfaceOp })
    };
    const dataSnapshot = snapshotJsonValue(data);
    if (dataSnapshot === undefined)
      throw new Error(`session event "${type}" carries non-JSON-serializable data`);
    const surfaceMetadataSnapshot = snapshotJsonValue(surfaceMetadata);
    if (surfaceMetadataSnapshot === undefined)
      throw new Error(`session event "${type}" carries non-JSON-serializable surface metadata`);
    const entry = attachments.get(this);
    if (entry?.appending)
      throw new Error('session append cannot reenter while another append is being published');
    const event = deepFreeze({
      type,
      seq: SessionSeq(this.log.length),
      time: Date.now(),
      data: dataSnapshot,
      ...(surfaceMetadataSnapshot as unknown as Record<string, unknown>)
    }) as unknown as SessionEvent<T>;
    // The generic SessionEvent<T> does not assign to the event union under
    // exactOptionalPropertyTypes; the union view is this exact frozen value.
    const unionEvent: SessionEvent = event as unknown as SessionEvent;
    validateSessionEventData(event, `session event "${type}" at seq ${String(event.seq)}`);
    this.surfaceManager.validateNext(unionEvent);
    const transition = validateTraceEvent(this.trace, unionEvent, failSessionInvariant);
    if (entry !== undefined) entry.appending = true;
    try {
      let callbacks: SessionObserver[] | undefined;
      const callbackArgs: unknown[] = [this, event];
      if (entry !== undefined)
        callbacks = collectSessionCallbacks(entry.emitCtx, [
          entry.carrier,
          'session/event',
          ...callbackArgs
        ]);
      this.countEvent(unionEvent);
      this.log.push(unionEvent);
      this.eventsSnapshot = undefined;
      applyTraceTransition(this.trace, transition);
      if (callbacks !== undefined && entry !== undefined)
        invokeContainedSessionObservers(
          entry.emitCtx,
          'session/event',
          entry.id,
          callbackArgs,
          callbacks
        );
      return event;
    } finally {
      if (entry !== undefined) {
        entry.appending = false;
        if (entry.detachRequested && !entry.announcing) entry.detach();
      }
    }
  }

  /**
   * The {@link EpochHeader} in force after the log's last header event — the
   * header the NEXT request will be compared against — or undefined before
   * the first `request/header` snapshot. The live, incrementally-maintained
   * form of `foldRequestHeader(session.snapshotEvents())`: each header event is folded
   * once, when first seen, so a per-step read costs O(new events).
   * @returns the folded header, or undefined when no header event exists yet.
   */
  requestHeader(): EpochHeader | undefined {
    if (this.headerFoldSeq < this.log.length) {
      this.headerFold = deepFreeze(
        foldRequestHeader(this.log.slice(this.headerFoldSeq), this.headerFold)
      );
      this.headerFoldSeq = this.log.length;
    }
    return this.headerFold;
  }

  /**
   * Adopt one event a fenced external writer already committed to the stored
   * log (P05/P06: the `acceptRunInput` transaction appends the inputId-carrying
   * `user/message` event durably; the live Session syncs AFTER that commit).
   * This is the constructor's seed loop applied to ONE event: envelope
   * validation, strict contiguity (`seq` MUST equal this log's next seq — an
   * in-process suffix that outgrew the stored log is a divergence, refused
   * loudly rather than reordered), surface acceptance, trace transition, then
   * the push. Like seed events, an adopted event NEVER publishes on
   * `session/event`: it is already durable, so the persistence listeners must
   * not re-write it, and projection cells pick it up through their
   * watermark-catch-up on the next drive or read. The caller must have synced
   * the persistence write handle's stored-cursor view
   * ({@link SessionPersistence.observeExternalAppend}) first.
   *
   * @param event - the exactly-as-stored event (pass the object read back or
   *   the verbatim object whose JSON the ledger committed).
   * @returns the frozen event now at the end of this log.
   * @throws when the event is not envelope-valid, not JSON-lossless, violates
   *   surface or trace invariants, or its `seq` is not this log's next seq.
   */
  adoptPersistedEvent(event: SessionEvent): SessionEvent {
    if (this.writeFailure) throw this.writeFailure;
    const snapshot = snapshotJsonValue(event);
    if (snapshot === undefined)
      throw new Error('adopted session event is not losslessly JSON-serializable');
    assertSessionEventEnvelope(snapshot, this.log.length);
    const candidate = snapshot as unknown as SessionEvent;
    if (candidate.seq !== this.log.length)
      throw new Error(
        `adopted session event at seq ${String(candidate.seq)} does not continue this log (next seq ${String(this.log.length)}); the in-process log diverged from the stored log`
      );
    let transition: SessionTraceTransition;
    try {
      this.surfaceManager.validateNext(candidate);
      transition = validateTraceEvent(this.trace, candidate, failSessionInvariant);
    } catch (error) {
      throw new Error(
        `invalid adopted session event at seq ${String(candidate.seq)}: ${error instanceof Error ? error.message : 'invalid surface metadata'}`,
        { cause: error }
      );
    }
    const adopted = deepFreeze(candidate);
    this.countEvent(adopted);
    this.log.push(adopted);
    this.eventsSnapshot = undefined;
    applyTraceTransition(this.trace, transition);
    return adopted;
  }

  /**
   * Return the latest resolved route metadata, or `undefined` before the first
   * `request/context` event. Each event is folded once.
   * @returns the latest immutable route metadata.
   */
  requestContext(): RequestContext | undefined {
    if (this.contextFoldSeq < this.log.length) {
      for (const event of this.log.slice(this.contextFoldSeq))
        if (event.type === 'request/context') this.contextFold = deepFreeze({ ...event.data });
      this.contextFoldSeq = this.log.length;
    }
    return this.contextFold;
  }

  /**
   * Fold unseen committed events into capability-independent tool history.
   * Initial access reconstructs inherited history; later reads consume only new events.
   * @returns an immutable snapshot for LLM request projection, including historical addition definitions.
   */
  toolHistory(): ToolHistory {
    for (const event of this.log.slice(this.toolHistorySeq))
      this.toolHistoryProjection.apply(event);
    this.toolHistorySeq = this.log.length;
    return this.toolHistoryProjection.snapshot();
  }

  /**
   * Derive the LLM message history by walking the ordered sequences of
   * message-producing events maintained by `surfaceOp` markers. The
   * surface is the single source of derived history: every message-producing
   * append records its `surfaceOp`, so a raw event with no marker (a chunk, a
   * turn boundary) is correctly absent, and a compaction `replace` deletes the
   * shadowed nodes from the derivation. The projection rules are
   * {@link deriveEventMessage}, with logged message projections applied
   * without changing node membership or message identity.
   *
   * CACHED: pure tail growth costs O(new nodes); a replacement or message projection
   * ({@link SessionSurface.contentGeneration}) rebuilds. The returned array is
   * a fresh snapshot per call (later appends never grow an array a caller
   * already holds); the `Message` objects in it are SHARED and **deep-frozen**.
   * Unchanged content reuses frozen event data; projected blocks are frozen
   * derived copies. Consumers cannot mutate the log through either form.
   * @returns a fresh array of the shared, frozen derived history.
   */
  deriveMessages(): Message[] {
    const surface = this.surface;
    const nodes = surface.nodes;
    const generation = surface.contentGeneration;
    if (generation !== this.derivedGeneration) {
      this.derived = [];
      this.derivedNodes = 0;
      this.derivedGeneration = generation;
    }
    for (const seq of nodes.slice(this.derivedNodes)) {
      const msg = this.deriveEventMessage(this.log[seq]!);
      if (msg) this.derived.push(msg);
    }
    this.derivedNodes = nodes.length;
    return [...this.derived];
  }

  /**
   * Project one event with all committed message projections applied.
   * The original durable event remains unchanged.
   * @param event - the event to project.
   * @returns the derived message, or null when the event produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    return this.surfaceManager.deriveEventMessage(event);
  }
}

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

/** A fork source: either the live session object or its live store id. */
export type SessionForkSource = Session | SessionId;

/**
 * Rejection codes for session forking: the fork source id is unknown to the
 * live store (`SESSION_NOT_FOUND`) or names a session object that is not the
 * store's live instance (`SESSION_NOT_LIVE`); the requested child id is
 * already taken (`SESSION_ALREADY_EXISTS`); or the boundary is not a contiguous
 * existing seq (`INVALID_BOUNDARY`).
 */
export type SessionForkErrorCode =
  'SESSION_NOT_FOUND' | 'SESSION_NOT_LIVE' | 'SESSION_ALREADY_EXISTS' | 'INVALID_BOUNDARY';

/** Typed error for session fork rejections. */
export class SessionForkError extends Error {
  readonly code: SessionForkErrorCode;

  constructor(message: string, code: SessionForkErrorCode) {
    super(message);
    this.code = code;
    this.name = 'SessionForkError';
  }
}

/**
 * In-memory session store (`ctx.sessions`).
 *
 * Persistence is intentionally not implemented here — the agent lifecycle
 * attaches a session-log writer to each published session's write handle;
 * a session published outside that lifecycle persists nothing.
 */
export class SessionStore extends Service {
  private store = new Map<SessionId, StoreAttachment>();
  private readonly recoveryCheckpoints = new WeakMap<Session, () => Promise<void>>();
  private counter = 0;
  private projections: SessionMessageProjection[] = [];

  /** Borrowed definitions for detached replay; contributions live until their registering fibers unload. */
  get messageProjections(): readonly SessionMessageProjection[] {
    return this.projections;
  }

  /**
   * Register one event interpreter for live creation, restore, and fork.
   * Disposing the contribution makes sessions that used it refuse further derivation.
   * @param projection - pure definition owned by the event's plugin.
   * @returns the fiber-owned disposer.
   * @throws when another definition already owns this event type.
   */
  registerMessageProjection(projection: SessionMessageProjection): () => Promise<void> {
    if (this.projections.some((item) => item.type === projection.type))
      throw new Error(`session message projection "${projection.type}" is already registered`);
    return this.ctx.effect(() => {
      this.projections.push(projection);
      return () => {
        this.projections.splice(this.projections.indexOf(projection), 1);
      };
    }, 'sessions.registerMessageProjection()');
  }

  constructor(ctx: Context) {
    // KeeCo deviation: the upstream constructor also registered a typert
    // lookup for `session`; no KeeCo composition registers a typert host.
    super(ctx, 'sessions');
  }

  /**
   * Create a session owned by the calling fiber: disposing that fiber stops
   * event notification and removes the session from the store. `options.seed`
   * populates the session with a copy of those events (replay/fork);
   * `options.meta` attaches creation metadata (validated absolute `cwd`, seed
   * and parent lineage, and delegation depth) as the immutable
   * {@link SessionHeader} (the store fills `version`/`id`/`createdAt`).
   *
   * For an agent whose session must be torn down IN ORDER with its loop (so the
   * loop's final events are published before the store attachment ends), do NOT use this
   * — fold the session lifecycle into the agent's own effect via
   * {@link prepare} + {@link enter} + {@link announce} (see the agent loop's
   * creation transaction).
   *
   * @param id - the session id; omitted, the store mints `session-<n>`.
   * @param options - seed events and/or creation metadata for the header.
   * @returns the live session, already entered and announced.
   * @throws if a session with `id` already exists, metadata is not a plain
   *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
   *   non-absolute path (storage backends key directories off it).
   */
  create(id?: SessionId, options?: CreateSessionOptions): Session {
    const session = this.prepare(id, options);
    this.ctx.effect(
      function* (this: SessionStore) {
        yield this.enter(session);
        this.announce(session);
      }.bind(this),
      'sessions.create()'
    );
    return session;
  }

  /**
   * Build a session WITHOUT entering it into the store — validate the id/cwd and
   * construct the {@link Session} (with its immutable {@link SessionHeader}).
   * Pairs with {@link enter} + {@link announce}: a caller that owns a composite
   * `ctx.effect` (the agent factory) folds the session lifecycle into that ONE
   * effect so a fiber unload tears the session + agent down as a single ORDERED
   * chain rather than as racing sibling effects — which would remove the publication hooks
   * before the driver's closing events commit, dropping them.
   *
   * @param id - the session id; omitted, the store mints `session-<n>`.
   * @param options - seed events and/or creation metadata for the header. With
   *   `eventState`, every seed event is either independently owned or any
   *   shared value is deeply frozen; {@link Session.fromRestore} validates and
   *   adopts those values without copying or freezing them.
   * @returns the constructed session, NOT yet in the store.
   * @throws if a session with `id` already exists, metadata is not a plain
   *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
   *   non-absolute path.
   */
  prepare(id?: SessionId, options?: PrepareSessionOptions): Session {
    let sessionId: SessionId;
    if (id === undefined)
      do sessionId = brandString<SessionId>(`session-${String(++this.counter)}`);
      while (this.store.has(sessionId));
    else sessionId = brandString<SessionId>(id);
    if (this.store.has(sessionId)) throw new Error(`session "${sessionId}" already exists`);
    if (options !== undefined) {
      const { eventState } = options;
      switch (eventState) {
        case 'detached':
        case 'shared-frozen':
          return Session.fromRestore(
            sessionId,
            options.seed,
            options.meta,
            options.inheritedEventCount,
            eventState,
            this.projections
          );
        case undefined:
          break;
        /* v8 ignore next -- closed-union exhaustiveness guard */
        default:
          assertNever(eventState, 'SessionStore.prepare event state');
      }
    }
    const seed = options?.seed;
    const meta = options?.meta;
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: meta?.createdAt ?? Date.now(),
      ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta?.parentSession === undefined ? {} : { parentSession: meta.parentSession }),
      isSeeded: meta?.isSeeded ?? false,
      ...(meta?.origin === undefined ? {} : { origin: meta.origin }),
      ...(meta?.delegationDepth === undefined ? {} : { delegationDepth: meta.delegationDepth }),
      ...(meta?.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset })
    };
    return Session.create(sessionId, seed, header, options?.inheritedEventCount, this.projections);
  }

  /**
   * Enter a {@link prepare}d session into the store: install the module-private
   * append publication hooks and add it to the store. Returns the DETACH
   * disposer (hooks + store removal). Does NOT emit `session/created` —
   * the caller yields this disposer inside its effect and THEN calls
   * {@link announce}, so a throwing `session/created` listener rolls the attach
   * back instead of leaking it.
   *
   * Re-checks the id for a duplicate: `prepare` and `enter` are public
   * cross-package primitives and a caller may interleave arbitrary work (or
   * another create) between them, so a stale prepared session must NOT overwrite
   * a live store entry of the same id — its detach disposer would later delete
   * the REAL session. The {@link create} convenience and the agent factory call
   * the two back-to-back so they never trip this, but the public API cannot
   * assume that.
   *
   * @param session - a {@link prepare}d session not yet in the store.
   * @returns the detach disposer (publication hooks + store removal). When called from
   *   a synchronous `session/created` listener, removal and disposal wait until
   *   that creation dispatch unwinds.
   * @throws if a session with this id is already in the store.
   */
  enter(session: Session): () => void {
    const id = session.id;
    const carrier = scopeTarget(session, scopeOf(this.ctx));
    if (this.store.has(id)) throw new Error(`session "${id}" already exists`);
    if (attachments.has(session)) throw new Error(`session "${id}" is already attached to a store`);
    const entry: StoreAttachment = {
      id,
      session,
      carrier,
      emitCtx: this.ctx,
      announced: false,
      announcing: false,
      appending: false,
      detachRequested: false,
      detach: () => {
        this.detachEntered(entry);
      }
    };
    this.store.set(id, entry);
    attachments.set(session, entry);
    let entered = true;
    const detach = () => {
      if (!entered) return;
      entered = false;
      if (entry.announcing || entry.appending) {
        entry.detachRequested = true;
        return;
      }
      entry.detach();
    };
    return detach;
  }

  /** Remove one exact entered session and emit its paired disposal when announced. */
  private detachEntered(entry: StoreAttachment): void {
    entry.detachRequested = false;
    /* v8 ignore next -- enter() rejects replacement while this single-shot detach capability is live. */
    if (this.store.get(entry.id) !== entry) return;
    this.store.delete(entry.id);
    attachments.delete(entry.session);
    if (entry.announced) this.emitDisposed(entry);
  }

  /**
   * Emit `session/created` exactly once for an {@link enter}ed session (with
   * the carrier {@link enter} captured). Separate from {@link enter} so the
   * caller can yield the detach disposer first (rollback safety — see
   * {@link enter}).
   * @param session - the entered session to announce to listeners.
   * @throws if the session is not live or its announcement already began,
   *   including a reentrant call from a creation listener.
   */
  announce(session: Session): void {
    const entry = this.liveEntryFor(session);
    if (entry.announced || entry.announcing)
      throw new Error(`session "${entry.id}" was already announced`);
    entry.announced = true;
    const callbackArgs: unknown[] = [session];
    entry.announcing = true;
    try {
      const callbacks = collectSessionCallbacks(this.ctx, [
        entry.carrier,
        'session/created',
        session
      ]);
      for (const callback of callbacks) {
        const returned = callback(...callbackArgs);
        Promise.resolve(returned).catch((error) => {
          this.ctx.logger.warn(
            `session "${entry.id}": session/created listener rejected: ${String(error)}`
          );
        });
      }
    } finally {
      entry.announcing = false;
      if (entry.detachRequested && !entry.appending) entry.detach();
    }
  }

  /** Emit the paired teardown notification with per-listener containment. */
  private emitDisposed(entry: StoreAttachment): void {
    const callbackArgs: unknown[] = [entry.session];
    try {
      const callbacks = collectSessionCallbacks(this.ctx, [
        entry.carrier,
        'session/disposed',
        entry.session
      ]);
      invokeContainedSessionObservers(
        this.ctx,
        'session/disposed',
        entry.id,
        callbackArgs,
        callbacks
      );
    } catch (error) {
      this.ctx.logger.warn(
        `session "${entry.id}": session/disposed dispatch threw: ${String(error)}`
      );
    }
  }

  /** Before publication the recovering writer alone can flush the detached session. */
  async withRecoveryCheckpoint<T>(
    session: Session,
    checkpoint: () => Promise<void>,
    operation: () => Promise<T>
  ): Promise<T> {
    if (attachments.has(session) || this.recoveryCheckpoints.has(session))
      throw new Error('session_recovery_already_active');
    this.recoveryCheckpoints.set(session, checkpoint);
    try {
      return await operation();
    } finally {
      this.recoveryCheckpoints.delete(session);
    }
  }

  /**
   * Dispatch the awaited `session/flush` durability checkpoint for `session`,
   * with the carrier captured at {@link enter}. THE flush entry point: the
   * store owns the carrier, so callers (the checkpoint policy's per-request
   * barrier, the goal-round driver's idle checkpoint, teardown drains, and consumers
   * that flush themselves before reading storage) must come through here
   * rather than dispatch a raw `ctx.parallel('session/flush', …)` — one owner,
   * one spelling, and the scoped-dispatch invariant can pin it.
   * @param session - the session whose buffered events must reach durable storage.
   * @returns whether at least one durability listener participated, after every
   *   listener has settled successfully.
   * @throws the first registered listener failure after every listener settles.
   */
  async flush(session: Session): Promise<boolean> {
    const recovering = this.recoveryCheckpoints.get(session);
    if (recovering && !attachments.has(session)) {
      await recovering();
      return true;
    }
    const { carrier } = this.liveEntryFor(session);
    const callbackArgs: unknown[] = [session];
    const callbacks = collectSessionCallbacks(this.ctx, [carrier, 'session/flush', session]);
    const failure = (
      await Promise.allSettled(
        callbacks.map((callback) => {
          try {
            return callback(...callbackArgs);
          } catch (error) {
            return Promise.reject(error);
          }
        })
      )
    ).find((result) => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
    return callbacks.length > 0;
  }

  /** Return the exact live entry; detached/prepared objects reject. */
  private liveEntryFor(session: Session): StoreAttachment {
    const entry = attachments.get(session);
    if (entry === undefined || this.store.get(entry.id) !== entry)
      throw new Error(`session "${session.id}" is not live in this store`);
    return entry;
  }

  /**
   * Look up a live session.
   * @param id - the session id to look up.
   * @returns the session, or undefined when no live session has that id.
   */
  get(id: SessionId): Session | undefined {
    return this.store.get(id)?.session;
  }

  /**
   * All live sessions, in creation order.
   * @returns a fresh array; mutating it does not affect the store.
   */
  list(): Session[] {
    return [...this.store.values()].map((entry) => entry.session);
  }

  /**
   * Create a live child session from an exact prefix of a live source.
   * `boundary` is an inclusive source event seq; omitted means the source's
   * current last event. An open tail receives synthetic tool results and
   * step/turn closers with the forked cause. Closed steps and turns remain
   * unchanged, including any failed tool calls already missing results.
   * `inheritedEventCount` counts only copied source events, excluding these closers.
   *
   * @param source - Live source session object or id.
   * @param boundary - Inclusive source event seq to fork through; omitted means
   *   the source's current last event, and omitted on an empty source forks an
   *   empty child.
   * @param childSessionId - Optional child session id; omitted delegates to
   *   `SessionStore`'s id policy.
   * @returns The created live child session.
   */
  fork(source: SessionForkSource, boundary?: SessionSeq, childSessionId?: SessionId): Session {
    if (childSessionId !== undefined && this.get(childSessionId) !== undefined)
      throw new SessionForkError(
        `session "${childSessionId}" already exists`,
        'SESSION_ALREADY_EXISTS'
      );
    const liveSource = this._resolveForkSource(source);
    const events = liveSource.snapshotEvents();
    const resolved = this._forkBoundary(liveSource.id, events, boundary);
    const seed = resolved === undefined ? [] : buildForkSeed(events, resolved);
    return this.create(childSessionId, {
      seed,
      inheritedEventCount: SessionLogOffset(resolved === undefined ? 0 : resolved + 1),
      meta: {
        ...(liveSource.header.cwd !== undefined ? { cwd: liveSource.header.cwd } : {}),
        parentSession: liveSource.id,
        isSeeded: true
      }
    });
  }

  async forkStored(
    source: SessionForkSource,
    boundary?: SessionSeq,
    childSessionId?: SessionId
  ): Promise<Session> {
    const live = this._resolveForkSource(source);
    const end = boundary === undefined ? live.seq : boundary + 1;
    const events = await live.readHistory(0, end);
    const resolved = this._forkBoundary(live.id, events, boundary);
    return this.create(childSessionId, {
      seed: resolved === undefined ? [] : buildForkSeed(events, resolved),
      inheritedEventCount: SessionLogOffset(end),
      meta: {
        ...(live.header.cwd !== undefined ? { cwd: live.header.cwd } : {}),
        parentSession: live.id,
        isSeeded: true
      }
    });
  }

  /** Validate one requested fork boundary against the source snapshot. */
  private _forkBoundary(
    sessionId: SessionId,
    events: readonly SessionEvent[],
    requestedBoundary?: SessionSeq
  ): SessionSeq | undefined {
    const lastEvent = events.at(-1);
    let boundary: SessionSeq;
    if (requestedBoundary !== undefined) boundary = requestedBoundary;
    else {
      if (lastEvent === undefined) return undefined;
      boundary = lastEvent.seq;
    }
    if (!Number.isSafeInteger(boundary) || boundary < 0)
      throw new SessionForkError(
        `fork boundary for session "${sessionId}" must be a non-negative safe integer, got ${String(boundary)}`,
        'INVALID_BOUNDARY'
      );
    if (boundary >= events.length) {
      const lastSeq = lastEvent?.seq;
      throw new SessionForkError(
        `fork boundary ${String(boundary)} does not exist in session "${sessionId}" (last seq: ${lastSeq === undefined ? 'none' : String(lastSeq)})`,
        'INVALID_BOUNDARY'
      );
    }
    const boundaryEvent = events[boundary];
    if (boundaryEvent === undefined || boundaryEvent.seq !== boundary)
      throw new SessionForkError(
        `fork boundary ${String(boundary)} does not match a contiguous event seq in session "${sessionId}"`,
        'INVALID_BOUNDARY'
      );
    return boundary;
  }

  /** Resolve one fork source to the store's live instance. */
  private _resolveForkSource(source: SessionForkSource): Session {
    if (typeof source === 'string') {
      const session = this.get(source);
      if (session === undefined)
        throw new SessionForkError(`session "${source}" not found`, 'SESSION_NOT_FOUND');
      return session;
    }
    const live = this.get(source.id);
    if (live === undefined)
      throw new SessionForkError(`session "${source.id}" not found`, 'SESSION_NOT_FOUND');
    if (live !== source)
      throw new SessionForkError(
        `session "${source.id}" is not the live store instance`,
        'SESSION_NOT_LIVE'
      );
    return source;
  }
}

// ---------------------------------------------------------------------------
// Durable-persistence contract (upstream dsh-session-persistence)
// ---------------------------------------------------------------------------

/**
 * Backend-owned token that identifies both one storage source and one revision
 * of a persisted session log.
 */
export type SessionPersistenceRevision = string & {
  readonly __keecoSessionPersistenceRevision: unique symbol;
};

/**
 * Brand a backend revision for the provider-neutral persistence contract.
 * @param value - backend-owned opaque revision representation.
 * @returns the same runtime string with persistence-revision identity.
 */
export function SessionPersistenceRevision(value: string): SessionPersistenceRevision {
  return brandString(value);
}

/**
 * Stable failures exposed by the session-persistence service and its handles,
 * including the format refusals shared by every backend: a stored log this
 * build cannot faithfully interpret is refused, never misread, and the
 * refusal points at the raw artifact when the backend keeps one per session.
 */

/** The requested Session identity has no durable log visible to this caller. */
export class SessionPersistenceNotFoundError extends Error {
  readonly sessionId: SessionId;

  /** @param sessionId - absent durable Session identity. */
  constructor(sessionId: SessionId) {
    super(`session "${sessionId}" not found`);
    this.sessionId = sessionId;
    this.name = 'SessionPersistenceNotFoundError';
  }
}

/** `create` targeted a Session identity that already exists in this backend. */
export class SessionAlreadyExistsError extends Error {
  readonly sessionId: SessionId;

  /** @param sessionId - the occupied durable Session identity. */
  constructor(sessionId: SessionId) {
    super(`session "${sessionId}" already exists`);
    this.sessionId = sessionId;
    this.name = 'SessionAlreadyExistsError';
  }
}

/** A write open found the session already bound to an active write handle. */
export class SessionAlreadyOwnedError extends Error {
  readonly sessionId: SessionId;

  /** @param sessionId - the session whose write ownership is taken. */
  constructor(sessionId: SessionId) {
    super(`session "${sessionId}" is already owned by an active write handle`);
    this.sessionId = sessionId;
    this.name = 'SessionAlreadyOwnedError';
  }
}

/** A mutation (`append`/`flush`) was called on a read handle. */
export class SessionReadOnlyError extends Error {
  readonly sessionId: SessionId;

  /**
   * @param sessionId - the session the read handle observes.
   * @param operation - the refused mutating operation name.
   */
  constructor(sessionId: SessionId, operation: string) {
    super(`session "${sessionId}": ${operation} is not available on a read handle`);
    this.sessionId = sessionId;
    this.name = 'SessionReadOnlyError';
  }
}

/**
 * A write handle's ownership is permanently gone: its lease expired, a renewal
 * failed, or the durable ownership record no longer names this handle. The
 * handle never re-acquires ownership — close it and reopen for write.
 *
 * Declared for the cross-process lease layer; the shipped in-process backends
 * never throw it yet.
 */
export class SessionOwnershipLostError extends Error {
  readonly sessionId: SessionId;

  /** @param sessionId - the session whose write ownership this handle lost. */
  constructor(sessionId: SessionId) {
    super(`session "${sessionId}": write ownership was lost; close this handle and reopen`);
    this.sessionId = sessionId;
    this.name = 'SessionOwnershipLostError';
  }
}

/** An operation was called on a handle after `close()` was called. */
export class SessionHandleClosedError extends Error {
  readonly sessionId: SessionId;

  /**
   * @param sessionId - the session the closed handle addressed.
   * @param operation - the refused operation name.
   */
  constructor(sessionId: SessionId, operation: string) {
    super(`session "${sessionId}": ${operation} on a closed handle`);
    this.sessionId = sessionId;
    this.name = 'SessionHandleClosedError';
  }
}

/**
 * A backend-resolved, per-session local artifact location. Carried only by
 * refusal diagnostics ({@link SessionFormatUnsupportedError}) so a user can
 * find the raw log a build refused to interpret; it is not a consumer-facing
 * query — log access goes through a session handle's `read`.
 */
export interface SessionLocation {
  /** Backend-specific artifact kind, for example `jsonl`. */
  readonly kind: string;
  /** Absolute path to this session's backend-owned artifact. */
  readonly path: string;
}

/** Durable session contents failed validation after a successful backend read. */
export class SessionPersistenceCorruptionError extends Error {
  /**
   * @param message - stable corruption context.
   * @param options - original validation failure.
   */
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = 'SessionPersistenceCorruptionError';
  }
}

/**
 * The stored log is intact but this runtime cannot faithfully interpret it:
 * the header carries an unsupported format version, or an event's type is
 * unknown to this build. Distinct from {@link SessionPersistenceCorruptionError}
 * — nothing is damaged; the raw log remains readable at {@link SessionFormatUnsupportedError.location}
 * when the backend keeps one artifact per session.
 */
export class SessionFormatUnsupportedError extends Error {
  readonly location?: SessionLocation | undefined;

  /**
   * @param message - stable reason the log cannot be interpreted, already
   *   including the raw-log path when one exists.
   * @param location - the backend's artifact location, when one exists.
   */
  constructor(message: string, location?: SessionLocation | undefined) {
    super(message);
    this.location = location;
    this.name = 'SessionFormatUnsupportedError';
  }
}

/**
 * Direction-aware refusal text for a stored session whose format version this
 * build does not read. Shared by load-time checks and by backends that must
 * refuse BEFORE decoding version-dependent structure (a future format may not
 * satisfy this build's structural checks at all, and the user must see
 * "upgrade the harness", never "corrupt").
 * @param id - the stored session id, for message context.
 * @param version - the stored format version.
 * @returns the stable refusal text, without a raw-log path suffix.
 */
export function sessionFormatVersionRefusal(id: string, version: number): string {
  return version > SESSION_FORMAT_VERSION
    ? `session "${id}" uses log format v${version}, but this harness reads only v${SESSION_FORMAT_VERSION}: the log was written by a newer harness — upgrade the harness to open it`
    : `session "${id}" uses log format v${version}, older than the supported v${SESSION_FORMAT_VERSION}, and this build ships no upgrade path for it`;
}

// ---------------------------------------------------------------------------
// Backend-shared storage validation
// ---------------------------------------------------------------------------

/** Build a format refusal that points at the raw artifact when the backend has one. */
function unsupported(reason: string, location?: SessionLocation): SessionFormatUnsupportedError {
  return new SessionFormatUnsupportedError(
    location === undefined ? reason : `${reason} (raw log: ${location.path})`,
    location
  );
}

/**
 * Refuse stored metadata that is not bound to the requested session id.
 * @param id - the requested session id.
 * @param meta - the stored header.
 */
export function assertStoredId(id: SessionId, meta: SessionHeader): void {
  if (meta.id !== id)
    throw new Error(
      `stored session identity mismatch: requested "${id}", header contains "${meta.id}"`
    );
}

/**
 * Refuse a header that has not been restored to the current logical format.
 * @param meta - the stored header.
 * @param location - the backend's artifact location for the refusal, when one exists.
 */
export function assertVersion(
  meta: { readonly id: SessionId; readonly version: number },
  location?: SessionLocation
): void {
  if (meta.version !== SESSION_FORMAT_VERSION)
    throw unsupported(sessionFormatVersionRefusal(meta.id, meta.version), location);
}

/**
 * Validate one exclusively owned stored event array in place: adopt each
 * record (validating and freezing it) and refuse any event type this build
 * does not know, unless its writer marked it `ignorable: true` — silently
 * skipping an unknown required event could reconstruct a wrong session (the
 * envelope contract on {@link SessionEvent.ignorable}). Unknown required types and
 * retired pre-release shapes refuse here; this validator performs no migration.
 * @param meta - the stored header the events belong to.
 * @param events - exclusively owned decoded events; validated in place.
 * @param location - the backend's artifact location for refusals, when one exists.
 * @returns the same array, validated and frozen.
 * @throws {SessionFormatUnsupportedError} for unknown event types.
 * @throws {SessionPersistenceCorruptionError} for records that fail validation.
 */
export function validateStoredEvents(
  meta: SessionHeader,
  events: SessionEvent[],
  location?: SessionLocation
): SessionEvent[] {
  for (const event of events) {
    if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true)
      throw unsupported(
        `session "${meta.id}" contains event type "${event.type}" (seq ${event.seq}) unknown to this harness and not marked ignorable; refusing to interpret the log — it was likely written by a newer harness`,
        location
      );
    if (event.type === 'request/header') {
      const data: unknown = event.data;
      if (isRecord(data) && data['reason'] === 'fallback')
        throw unsupported(
          `session "${meta.id}" contains a request/header event (seq ${event.seq}) with the unsupported legacy reason "fallback"; refusing to interpret the log — it was written by a retired pre-release harness`,
          location
        );
    }
  }
  try {
    for (const [index, event] of events.entries()) events[index] = adoptSessionEvent(event);
  } catch (error) {
    if (error instanceof SessionFormatUnsupportedError) throw error;
    throw new SessionPersistenceCorruptionError(
      `stored session "${meta.id}" failed validation: ${String(error)}`,
      { cause: error }
    );
  }
  return events;
}

/**
 * Validate and deep-snapshot a header passed to `create` in one traversal.
 * @param header - the caller's header.
 * @returns the detached lossless-JSON header.
 * @throws {TypeError} for non-JSON metadata or an invalid `createdAt`.
 */
export function materializeCreateHeader(header: SessionHeader): SessionHeader {
  const snapshot = snapshotJsonValue(header);
  if (snapshot === undefined)
    throw new TypeError('session metadata must be losslessly JSON-serializable');
  const createdAt = isRecord(snapshot) ? snapshot['createdAt'] : undefined;
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0)
    throw new TypeError('session metadata createdAt must be a non-negative safe integer');
  return snapshot as unknown as SessionHeader;
}

/**
 * Validate and deep-snapshot one append batch in a single traversal, so the
 * checked value is exactly the value persisted (a check followed by a copy
 * could reread accessors into a different record).
 * @param events - the caller's batch.
 * @returns the detached lossless-JSON batch.
 * @throws {TypeError} when any event data is not losslessly JSON-serializable.
 */
export function materializeAppendBatch(events: readonly SessionEvent[]): readonly SessionEvent[] {
  const batch = snapshotJsonValue(events);
  if (batch === undefined)
    throw new TypeError(
      'session event batch is not losslessly JSON-serializable because it contains non-JSON-serializable data'
    );
  return batch as unknown as readonly SessionEvent[];
}

/**
 * Refuse a batch that does not contiguously continue the stored log.
 * @param id - the session the batch belongs to.
 * @param events - the batch, in seq order.
 * @param cursor - the stored next-seq.
 */
export function assertContiguous(
  id: SessionId,
  events: readonly SessionEvent[],
  cursor: number
): void {
  for (const [index, event] of events.entries())
    if (event.seq !== cursor + index)
      throw new Error(
        `append seq mismatch for "${id}": expected ${String(cursor + index)} at index ${String(index)}, got ${String(event.seq)}`
      );
}

// ---------------------------------------------------------------------------
// Per-session storage handles
// ---------------------------------------------------------------------------

/**
 * Log access granted by an open. `write` is read-write: the session's single
 * mutator, which also reads its own log. `read` only observes — it never
 * takes ownership and works while another handle or process holds `write`.
 */
export type SessionAccess = 'read' | 'write';

/** Options for {@link SessionHandle.read}. */
export interface SessionHandleReadOptions {
  /** Optional cancellation for backend read work. */
  readonly signal?: AbortSignal;
}

/** One persistence event slice returned by {@link SessionHandle.read}. */
export interface SessionHandleReadResult {
  /**
   * Whether event values are exclusively owned or shared only after deep
   * freezing. Slicing preserves the producer's state even when no events remain.
   */
  readonly eventState: SessionSeedEventState;
  /** Event values in a caller-owned outer array. */
  readonly events: readonly SessionEvent[];
}

/** Options for {@link SessionHandle.append}. */
export interface SessionHandleAppendOptions {
  /** Optional cancellation observed before the write starts. */
  readonly signal?: AbortSignal;
}

/** Options for {@link SessionHandle.flush}. */
export interface SessionHandleFlushOptions {
  /** Optional cancellation observed before the barrier starts. */
  readonly signal?: AbortSignal;
}

/**
 * One open channel onto a stored session. A handle is single-owner state, not
 * a shared service: `read` never backtracks below what this handle already
 * observed, a `write` handle reads its own successful appends, and `close()`
 * is the one teardown (idempotent, uncancellable; `Symbol.asyncDispose`
 * delegates to it). Every operation on a closed handle rejects with
 * `SessionHandleClosedError`.
 *
 * Freshness across handles: once an `append` or `flush` resolves on a write
 * handle, every read STARTED afterwards on the same backend instance — on any
 * handle, or through `stat`/`list` — observes at least that prefix.
 * Reads concurrent with a mutation carry no ordering promise beyond the valid
 * contiguous prefix.
 */
export interface SessionHandle extends AsyncDisposable {
  recoveryFloor?(): Promise<number | undefined>;
  readCheckpoint?(): Promise<{ seq: number; data: Uint8Array } | null>;
  writeCheckpoint?(checkpoint: { seq: number; data: Uint8Array }): Promise<void>;
  /** The stored session this handle addresses. */
  readonly id: SessionId;
  /** The immutable stored header, fixed at `create`/`open`. */
  readonly header: SessionHeader;
  /**
   * Exact fork-inherited prefix length stored with the log; `0` when
   * `header.isSeeded` is false. Storage metadata paired with the header for
   * every body read, never part of the replayable event log.
   */
  readonly inheritedEventCount: SessionLogOffset;
  /** Whether this handle may mutate the log. */
  readonly access: SessionAccess;
  /**
   * Read a slice of the valid contiguous logical log. The slice is a legal log
   * prefix segment: a torn physical tail is never returned, and repeated reads
   * on this handle never observe an older state than a prior read.
   * @param offset - first logical event seq to include; defaults to `0`.
   * @param length - maximum number of events to return; defaults to the rest
   *   of the log. An offset at or past the end returns an empty list.
   * @param options - optional cancellation.
   * @returns the caller-owned outer slice plus the ownership state of its event values.
   */
  read(
    offset?: number,
    length?: number,
    options?: SessionHandleReadOptions
  ): Promise<SessionHandleReadResult>;
  /**
   * Append a contiguous batch continuing the current logical end. The first
   * event's `seq` MUST equal the stored next-seq; committed events are never
   * rewritten. Persistence is best-effort: on resolution the batch is
   * accepted, ordered, and visible to reads on this backend instance, but
   * only a resolved {@link flush} promises it survives a crash — a backend
   * may buffer or batch physical writes behind append. Rejects with
   * `SessionReadOnlyError` on a read handle and `SessionOwnershipLostError`
   * when write ownership is gone.
   * @param events - the contiguous batch, in seq order.
   * @param options - optional cancellation observed before the write starts.
   */
  append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void>;
  /**
   * The durability barrier — the one operation that promises storage: on
   * resolution every acknowledged append is durable and the session is
   * materialized for other processes; an empty created session becomes
   * durably listable here. Callers that must survive a crash flush; a backend
   * whose `append` already persists on resolution treats this as
   * materialize-if-needed. Rejects with `SessionReadOnlyError` on a read
   * handle.
   * @param options - optional cancellation observed before the barrier starts.
   */
  flush(options?: SessionHandleFlushOptions): Promise<void>;
  /**
   * Release the handle: a read handle frees local resources; a write handle
   * completes pending durability and releases write ownership. Idempotent,
   * asynchronous, and deliberately not cancellable.
   */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Abstract persistence service
// ---------------------------------------------------------------------------

/**
 * Lightweight stored-session observation returned by {@link SessionPersistence.stat}
 * and {@link SessionPersistence.list} without reading the full event log.
 */
export interface SessionPersistenceSnapshot {
  /** Detached metadata for one stored session. */
  readonly header: SessionHeader;
  /** Opaque change token; see {@link SessionPersistence.stat}. */
  readonly revision: SessionPersistenceRevision;
  /** Logical event count, when the backend can provide it cheaply from metadata; otherwise absent. */
  readonly eventCount?: number;
  /** Physical artifact byte size, when the backend can provide it cheaply (JSONL); otherwise absent. */
  readonly sizeBytes?: number;
}

/** Options for {@link SessionPersistence.create}. */
export interface SessionPersistenceCreateOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal;
  /**
   * Exact fork-inherited prefix length. Required when `header.isSeeded` is
   * true and must be omitted (or `0`) otherwise; the backend refuses a
   * mismatch at create.
   */
  readonly inheritedEventCount?: SessionLogOffset;
}

/**
 * Logical Session header paired with its exact inherited cut for body-bearing
 * storage operations. `isSeeded` marks fork lineage on the header; the
 * numeric cut travels beside it, never inside the replayable event log.
 */
export interface SessionStorageMetadata {
  /** Validated immutable Session header. */
  readonly meta: SessionHeader;
  /** Number of leading events inherited from the Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset;
}

/** Immutable logical session read: storage metadata plus the complete validated event log. */
export interface SessionInspection extends SessionStorageMetadata {
  /** Contiguous validated events from seq 0. */
  readonly events: readonly SessionEvent[];
}

/** Options for {@link SessionPersistence.open}. */
export interface SessionPersistenceOpenOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal;
}

/** Options for {@link SessionPersistence.stat}. */
export interface SessionPersistenceStatOptions {
  /** Optional cancellation for backend metadata reads. */
  readonly signal?: AbortSignal;
}

/** Options for {@link SessionPersistence.list}. */
export interface SessionPersistenceListOptions {
  /** Optional cancellation for backend listing work. */
  readonly signal?: AbortSignal;
}

/**
 * Durable append-only session storage addressed through per-session handles
 * (`ctx.sessionPersistence`). Backends store {@link SessionEvent}s as the
 * event-sourced log and carry non-replayable {@link SessionHeader} metadata
 * separately; callers address one stored session through a {@link SessionHandle}
 * obtained from `create`/`open`.
 *
 * Storage semantics shared by every backend: events are contiguous from seq 0
 * and never rewritten; a torn physical tail is never returned to a reader and
 * is truncated by the write path before its first append; reads validate
 * current-format records only and refuse unknown vocabulary fail-closed.
 * `append` persists best-effort; `flush` — per handle or service-wide — is
 * the durability barrier.
 *
 * Visibility: a created session is observable through `stat`/`list`/`open`
 * in this process from the moment `create` resolves, even while a backend
 * defers physical materialization (a pure optimization); other processes see
 * the session only once it materializes, and a session that never
 * materialized before a crash never existed. `SessionHandle.flush` forces
 * materialization.
 *
 * Freshness: once an `append` or `flush` resolves, reads started afterwards
 * on this backend instance observe at least that prefix.
 */
export abstract class SessionPersistence extends Service {
  /** Process-local instance identity, stable through Context proxies and distinct after service replacement. */
  readonly identity: symbol = Symbol('sessionPersistence');

  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence');
  }

  /**
   * Create a new stored session and take its write ownership.
   * @param header - the immutable header (id, version, cwd, lineage) to store.
   * @param options - optional cancellation.
   * @returns a `write` handle owned by the caller; close it to release ownership.
   * @throws {SessionAlreadyExistsError} when the id already exists.
   */
  abstract create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions
  ): Promise<SessionHandle>;

  /**
   * Open an existing stored session.
   *
   * `read` never takes ownership and works while another handle (or process)
   * holds write ownership. `write` atomically claims single-writer ownership;
   * an existing active owner rejects.
   * @param id - the stored session to open.
   * @param access - `read` or `write`.
   * @param options - optional cancellation.
   * @returns the open handle.
   * @throws {SessionPersistenceNotFoundError} when the session does not exist.
   * @throws {SessionAlreadyOwnedError} for `write` when ownership is taken.
   */
  abstract open(
    id: SessionId,
    access: SessionAccess,
    options?: SessionPersistenceOpenOptions
  ): Promise<SessionHandle>;

  /**
   * Flush every active write handle owned by this service instance in one
   * durability barrier: each handle's routed live events drain durably and
   * its session materializes, exactly as that handle's own
   * `SessionHandle.flush` would. Read handles buffer nothing and are
   * untouched. A handle closed concurrently counts as flushed — close itself
   * drains durably.
   * @returns resolution once every write handle active at the call has flushed.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  abstract flush(): Promise<void>;

  /**
   * Observe one stored session without reading its event log or taking
   * ownership.
   *
   * The snapshot's `revision` is an opaque change token comparable only
   * against revisions from the same service instance and session id: equal
   * revisions may be treated as an unchanged log; unequal revisions promise
   * nothing. Write-ownership churn does not change a revision. It exists for
   * derived read-model caches keyed off `stat`/`list`; it plays no part in
   * open, read, or resume.
   * @param id - the stored session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot, or `undefined` when the session does not exist.
   */
  abstract stat(
    id: SessionId,
    options?: SessionPersistenceStatOptions
  ): Promise<SessionPersistenceSnapshot | undefined>;

  /**
   * List every stored session visible to this process, in no promised order.
   * @param options - optional cancellation.
   * @returns one snapshot per stored session.
   */
  abstract list(
    options?: SessionPersistenceListOptions
  ): Promise<readonly SessionPersistenceSnapshot[]>;

  /**
   * Record that a fenced external writer committed events through
   * `throughSeq` for one session this backend persists (P05/P06: the
   * `acceptRunInput` ledger transaction appends the inputId-carrying
   * `user/message` event directly, beside — never through — the live write
   * handle). The post-commit cache sync: a backend that holds a live write
   * handle for the session MUST advance that handle's stored-cursor view so
   * its later local appends continue the log contiguously instead of failing
   * the stored next-seq assertion against a count it was never told about.
   * Backends whose handles read the authoritative log directly on every
   * append have no cached cursor to correct and need no override — the base
   * no-op is exact for them, never a degraded default for a backend that
   * DOES cache (such a backend must override; the contiguity assertion makes
   * a forgotten override fail loudly, never silently double-write).
   *
   * @param id - the session an external writer advanced.
   * @param throughSeq - the stored next-seq AFTER the external commit.
   */
  observeExternalAppend(id: SessionId, throughSeq: number): void {
    void id;
    void throughSeq;
  }
}

// ---------------------------------------------------------------------------
// Projection registry (upstream dsh-session-projection)
// ---------------------------------------------------------------------------

/**
 * The session-projection capability seam: the merge-extensible state and
 * client-view type tables, the `ProjectionDefinition` state-driven computation
 * unit contract, and the `ctx.sessionProjections` registry that DRIVES every
 * registered unit forward eagerly over committed session events. Domain host
 * plugins contribute pure folds and optional client views; the framework owns
 * the subscription, the per-session watermark cache, and change notification;
 * carriers consume the snapshot read face and the change feed. Neither side
 * knows the other (capability-seam three-way split).
 *
 * Whole-value event rule (load-bearing): a state-carrying log event MUST
 * carry the complete post-change state, never a bare delta — it keeps every
 * unit's transition trivially cheap and every served value self-describing.
 */

/**
 * The merge-extensible client projection table shared by wire blocks, client
 * cells, and React hooks. Domain packages merge their client-visible key here
 * (module augmentation); values are wire-JSON whole values. How a value is
 * rendered is the slot system's business, never this layer's.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- merge-extensible by design: domain packages augment keys here via module augmentation (see agent.ts).
export interface SessionProjectionMap {}

/**
 * The merge-extensible host fold-state table. Each client-visible key also
 * appears in {@link SessionProjectionMap}; host-only keys appear only here.
 * Values must be plain JSON so the projection cache can persist them.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- merge-extensible by design: host-only fold-state keys are augmented the same way.
export interface SessionProjectionStateMap {}

/**
 * Validation callable every projection schema satisfies — the @keeco/schemastery
 * instance contract: one call validates and normalizes a candidate value and
 * throws on an invalid one. Replaces the upstream zod `ZodType<T>.parse`
 * surface (recorded deviation, see the module header).
 */
export type ProjectionSchema<T> = (value: unknown) => T;

/** Convert a log offset to the inclusive cursor immediately before it. */
function cursorBefore(offset: SessionLogOffset): SessionSeqCursor {
  return offset === 0 ? -1 : SessionSeq(offset - 1);
}

/**
 * One domain's state-driven computation unit: a pure synchronous fold plus
 * declarations and an optional client view — never an opaque getter. The framework drives
 * `apply` on every committed session event; the domain holds no
 * subscriptions and owns only the computation. All functions MUST be
 * synchronous (an async unit would tear the carriers' consistency cut), and
 * `state` MUST be plain JSON (the persisted-cache precondition).
 */
export interface ProjectionDefinition<
  K extends keyof SessionProjectionStateMap,
  S extends SessionProjectionStateMap[K] = SessionProjectionStateMap[K]
> {
  /** The projection key this unit owns (its `SessionProjectionStateMap` entry). */
  key: K;
  /** Validates persisted state before it seeds a fold. */
  stateSchema: ProjectionSchema<S>;
  /**
   * State for the empty log and its immutable Session metadata.
   * @param header - immutable metadata for the Session being projected.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @returns the initial state.
   */
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): NoInfer<S>;
  /**
   * Pure transition: previous state + one committed event → next state. A
   * unit uninterested in an event MUST return the same state reference — an
   * unchanged reference (`Object.is`) produces zero downstream work.
   * @param state - the state covering all prior events.
   * @param event - the next committed session event.
   * @returns the next state (same reference when the event is not the unit's).
   */
  apply(state: NoInfer<S>, event: SessionEvent): NoInfer<S>;
  /** Client view. Omit for host-only units. */
  wire?: K extends keyof SessionProjectionMap
    ? {
        /** Validates the wire payload before it leaves the host. */
        viewSchema: ProjectionSchema<SessionProjectionMap[K]>;
        /**
         * State → wire payload (the read-side projection). The live drive keeps
         * the two latest raw results and compares them with `Object.is`; an
         * object-valued view must reuse its reference to suppress publication
         * across internal-only state changes.
         * @param state - the current state.
         * @returns the whole current value for this unit's key.
         */
        view(state: NoInfer<S>): SessionProjectionMap[K];
      }
    : never;
  /**
   * Persisted-cache invalidation version: bump whenever the serialized state fields or the
   * fold semantics change, so persisted `(sessionId, key, ver, seq, val)`
   * rows from an older unit are discarded instead of being forward-applied
   * into garbage. Non-negative integer.
   */
  stateVersion: number;
}

/**
 * Change-feed listener: one unit's raw `view` result changed by `Object.is`
 * for one session. `value` is the schema-validated output; `seq` is the
 * unit's watermark at emission (the seq of the event that caused the change).
 */
export type ProjectionChangeListener = (
  session: Session,
  key: string,
  value: unknown,
  seq: SessionSeq
) => void;

/**
 * Served value table: the augmented wire keys plus an open string index, so
 * this file stays compilable before any consumer merges keys (see the module
 * header's single-site deviation note).
 */
export type ProjectionValueTable = Partial<SessionProjectionMap> & Record<string, unknown>;

/**
 * One consistent read cut over every registered client-visible unit for one session.
 * `asOfSeq` is the shared watermark — the seq of the last event every value
 * reflects (`-1` for an empty log).
 */
export interface ProjectionSnapshot {
  /** Seq of the last event the values reflect; -1 for an empty log. */
  asOfSeq: SessionSeqCursor;
  /** Whole current client value per registered key. */
  values: ProjectionValueTable;
}

/**
 * One unit's checkpoint: its internal state (plain JSON by the unit
 * contract), the seq of the last event folded into it, and the unit
 * `stateVersion` that produced it — the persisted projection-cache row
 * `(sessionId, key, ver, seq, val)` minus the two outer keys. A row is
 * never authoritative, only a fold shortcut: `restore` discards it on a
 * version mismatch or when it claims events past the stored log end.
 */
export interface ProjectionCheckpointRow {
  /** The registering unit's `stateVersion` at fold time. */
  ver: number;
  /** Seq of the last event folded into `val`; -1 for the empty log. */
  seq: SessionSeqCursor;
  /** The unit's internal state — plain JSON per the unit contract. */
  val: unknown;
}

/** Checkpoint rows keyed by projection key (one session's persisted cache value). */
export type ProjectionCheckpoint = Record<string, ProjectionCheckpointRow>;

/** Type-erased driven unit the registry stores per key. */
interface ErasedProjectionUnit {
  key: string;
  stateVersion: number;
  stateSchema: ProjectionSchema<unknown>;
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): unknown;
  apply(state: unknown, event: SessionEvent): unknown;
  wire?: { viewSchema: ProjectionSchema<unknown>; view(state: unknown): unknown };
}

/** Loose input shape the register implementation reads; the public overloads carry the typed surface. */
interface ProjectionRegistrationInput {
  key: string;
  stateVersion: number;
  stateSchema: ProjectionSchema<unknown>;
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): unknown;
  apply(state: unknown, event: SessionEvent): unknown;
  wire?: { viewSchema: ProjectionSchema<unknown>; view(state: unknown): unknown };
}

/** One unit's watermark-cached fold state for one session. */
interface ProjectionCell {
  state: unknown;
  observedSeq: SessionSeqCursor;
  views: [previous: unknown, current: unknown];
}

/** One registered key: its erased unit plus per-session cells and registrant refcount. */
interface ProjectionRegistration {
  def: ErasedProjectionUnit;
  cells: WeakMap<Session, ProjectionCell>;
  refs: number;
}

/**
 * `ctx.sessionProjections`: the projection unit table and its drive. The
 * service subscribes to `session/event` once; every committed event passes
 * every registered unit's `apply` (eager drive). A changed state reference
 * computes the next client view; the change feed is notified only when its
 * raw result changes by `Object.is`.
 * Cells build lazily — a unit registered after events flowed, or a session
 * older than the registry, folds `init` over the in-memory log on first
 * touch (event or read). Registration is an effect (disposer rides the
 * calling fiber): an unloaded domain plugin's key disappears from snapshots
 * and clients read it as capability absence. A host reader either declares
 * `sessionProjections` in its plugin `inject` or fails explicitly when the
 * registry or required key is absent. Contributors may preserve optional
 * registration through `ctx.inject(['sessionProjections'], ...)`. Registrants sharing a key
 * share one unit and are counted: the same tool package mounted in N agent
 * presets registers N times, and the key survives until the last one
 * unloads.
 */
export class SessionProjectionRegistry extends Service {
  private readonly registrations = new Map<string, ProjectionRegistration>();
  private readonly listeners = new Set<ProjectionChangeListener>();

  /**
   * Create and install the registry as `ctx.sessionProjections`.
   * @param ctx - Cordis context that owns the service.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections');
    ctx.on('session/created', (session) => {
      if (session.seq !== 0) return;
      for (const registration of this.registrations.values()) {
        if (registration.cells.has(session)) continue;
        registration.cells.set(session, {
          state: registration.def.init(session.header, session.inheritedEventCount),
          observedSeq: -1,
          views: [undefined, undefined]
        });
      }
    });
    ctx.on('session/event', (session, event) => {
      this.drive(session, event);
    });
  }

  /**
   * Register one domain's unit. The registration is an effect on the calling
   * context's fiber: disposing the fiber (or calling the returned disposer)
   * removes the key — and the unit's cached cells — from subsequent drives
   * and snapshots.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns the exact disposer that unregisters this unit.
   */
  register<K extends keyof SessionProjectionMap, S extends SessionProjectionStateMap[K]>(
    definition: Omit<ProjectionDefinition<K, S>, 'wire'> & {
      wire: NonNullable<ProjectionDefinition<K, S>['wire']>;
    }
  ): () => void;
  /**
   * Register one host-only unit. Its state is omitted from client snapshots
   * and always checkpointed like every other unit.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns the exact disposer that unregisters this unit.
   */
  register<
    K extends Exclude<keyof SessionProjectionStateMap, keyof SessionProjectionMap>,
    S extends SessionProjectionStateMap[K]
  >(definition: Omit<ProjectionDefinition<K, S>, 'wire'>): () => void;
  register(definition: ProjectionRegistrationInput): () => void {
    const wire = definition.wire;
    const erased: ErasedProjectionUnit = {
      key: definition.key,
      stateSchema: (value) => definition.stateSchema(value),
      init: (header, inheritedEventCount) => definition.init(header, inheritedEventCount),
      apply: (state, event) => definition.apply(state, event),
      ...(wire === undefined
        ? {}
        : {
            wire: {
              viewSchema: (value) => wire.viewSchema(value),
              view: (state) => wire.view(state)
            }
          }),
      stateVersion: definition.stateVersion
    };
    if (!Number.isSafeInteger(definition.stateVersion) || definition.stateVersion < 0)
      throw new Error(
        `session projection ${JSON.stringify(definition.key)} stateVersion must be a non-negative integer, got ${String(definition.stateVersion)}`
      );
    const dispose = this.ctx.effect(
      function* (this: SessionProjectionRegistry) {
        const key = erased.key;
        const existing = this.registrations.get(key);
        if (existing === undefined)
          this.registrations.set(key, {
            def: erased,
            cells: new WeakMap(),
            refs: 1
          });
        else {
          if (existing.def.stateVersion !== erased.stateVersion)
            throw new Error(
              `session projection key ${JSON.stringify(key)} is already registered at stateVersion ${String(existing.def.stateVersion)}; refusing to share it with stateVersion ${String(erased.stateVersion)}`
            );
          existing.refs += 1;
        }
        yield () => {
          const live = this.registrations.get(key);
          /* v8 ignore next -- the disposer runs once per successful registration, so the entry it counted is still here */
          if (live === undefined) return;
          live.refs -= 1;
          if (live.refs === 0) this.registrations.delete(key);
        };
      }.bind(this),
      'sessionProjections.register()'
    );
    return () => void dispose();
  }

  /**
   * Subscribe to the change feed. The registration is an effect on the
   * calling context's fiber.
   * @param listener - called once per client-visible unit whose raw view changed by `Object.is`, per committed event.
   * @returns the exact disposer that unsubscribes.
   */
  onChanged(listener: ProjectionChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    }, 'sessionProjections.onChanged()');
    return () => void dispose();
  }

  /**
   * Read one unit's current host state after materializing every registered
   * unit at the Session cursor. Unrelated wire views are not produced.
   * The returned value is live; callers must not mutate it.
   * @param session - the session whose state is read.
   * @param key - the registered unit key.
   * @returns current state, or `undefined` when the key is not registered.
   */
  stateOf<K extends keyof SessionProjectionStateMap>(
    session: Session,
    key: K
  ): SessionProjectionStateMap[K] | undefined {
    const registration = this.registrations.get(key);
    if (registration === undefined) return undefined;
    this.materializeCells(session);
    return this.cellFor(registration, session).state as SessionProjectionStateMap[K];
  }

  /**
   * One consistent cut over every registered client-visible unit for one session, read from
   * the watermark cache (missing cells fold lazily over the in-memory log).
   * Fully synchronous — every value and `asOfSeq` reflect the same log
   * position. Each value passes its unit's `viewSchema` before leaving.
   * @param session - the session whose projection values are read.
   * @param keys - optional client-visible outputs; state materialization remains complete.
   * @returns the snapshot; `values` is empty when no selected client-visible unit is registered.
   */
  snapshot(session: Session, keys?: readonly string[]): ProjectionSnapshot {
    const values: ProjectionValueTable = {};
    const selected = keys === undefined ? undefined : new Set(keys);
    this.materializeCells(session);
    for (const registration of this.registrations.values()) {
      if (registration.def.wire === undefined) continue;
      if (selected !== undefined && !selected.has(registration.def.key)) continue;
      const cell = this.cellFor(registration, session);
      values[registration.def.key] = this.viewCell(registration, cell);
    }
    return {
      asOfSeq: cursorBefore(session.seq),
      values
    };
  }

  /**
   * Read only already-materialized client-visible cells without folding history.
   * Values may trail the live Session and are therefore hints, not a complete
   * baseline. Missing cells are omitted.
   * @param session - attached Session whose cached cells are inspected.
   * @param keys - optional wire keys to view.
   * @returns the lowest common cached cut, or `undefined` when no wire cell exists.
   */
  cachedSnapshot(session: Session, keys?: readonly string[]): ProjectionSnapshot | undefined {
    const values: ProjectionValueTable = {};
    let asOfSeq: SessionSeqCursor | undefined;
    const selected = keys === undefined ? undefined : new Set(keys);
    for (const registration of this.registrations.values()) {
      if (registration.def.wire === undefined) continue;
      if (selected !== undefined && !selected.has(registration.def.key)) continue;
      const cell = registration.cells.get(session);
      if (cell === undefined) continue;
      values[registration.def.key] = this.viewCell(registration, cell);
      if (asOfSeq === undefined || cell.observedSeq < asOfSeq) asOfSeq = cell.observedSeq;
    }
    return asOfSeq === undefined
      ? undefined
      : {
          asOfSeq,
          values
        };
  }

  /**
   * State-level checkpoint of every persisted unit for one session, read
   * from the watermark cache (missing cells fold lazily over the in-memory
   * log). This is the write side of the persisted projection cache: the
   * returned rows are the `(key → {ver, seq, val})` part of the durable
   * `(sessionId, key, ver, seq, val)`
   * rows. Every `val` is a DETACHED deep snapshot (`snapshotJsonValue`,
   * recorded deviation) — never the live cell reference: the watermark cache
   * is this registry's authoritative mutable state, and a caller reaching
   * the live reference could corrupt every subsequent snapshot and frame
   * through it (plain JSON by the unit contract, so the snapshot is total).
   * @param session - the session whose unit states are checkpointed.
   * @returns one row per registered key.
   */
  checkpoint(session: Session): ProjectionCheckpoint {
    const rows: ProjectionCheckpoint = {};
    for (const registration of this.registrations.values()) {
      const cell = this.cellFor(registration, session);
      rows[registration.def.key] = {
        ver: registration.def.stateVersion,
        seq: cell.observedSeq,
        val: snapshotJsonValue(cell.state)
      };
    }
    return rows;
  }

  /**
   * The stored seq a {@link restore} tail read over `checkpoint` must start
   * at: one event BELOW the lowest usable watermark (a row is usable when
   * its `ver` matches the live unit's `stateVersion`; an absent or mismatched row
   * pulls the floor to `0` — that key must refold the full log). The
   * one-below anchor is load-bearing: the tail then proves how far the
   * stored log still extends, so {@link restore} can detect a log that
   * shrank below a row's watermark (crash-repair truncation) instead of
   * serving the stale row as current — an empty tail read from the anchor
   * yields an end below every watermark and the restore rejects for a full
   * re-read.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @returns the offset for the stored-log suffix read (`SessionHandle.read`),
   *   or `undefined` when no unit is registered (no read needed —
   *   {@link restore} would serve empty values regardless).
   */
  restoreFloor(checkpoint: ProjectionCheckpoint): SessionLogOffset | undefined {
    let floor: number | undefined;
    for (const registration of this.registrations.values()) {
      const row = checkpoint[registration.def.key];
      const need =
        row !== undefined && row.ver === registration.def.stateVersion
          ? Math.max(row.seq + 1, 0)
          : 0;
      floor = floor === undefined ? need : Math.min(floor, need);
    }
    return floor === undefined ? undefined : SessionLogOffset(Math.max(floor - 1, 0));
  }

  /**
   * View a checkpoint's rows without any log read: for every registered
   * client-visible unit whose row's `ver` matches, serve the schema-validated
   * `view` of the schema-validated stored state; mismatched, malformed, or absent rows leave their key
   * absent (a cold or listing consumer treats it as not-yet-available and a
   * fuller read path refolds it). The zero-I/O rung of the read ladder —
   * values are as stale as their rows, never wrong.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param keys - optional wire keys to view.
   * @returns whole values per key with a usable row; empty when none.
   */
  viewCheckpoint(checkpoint: ProjectionCheckpoint, keys?: readonly string[]): ProjectionValueTable {
    const values: ProjectionValueTable = {};
    const selected = keys === undefined ? undefined : new Set(keys);
    for (const registration of this.registrations.values()) {
      const def = registration.def;
      if (def.wire === undefined) continue;
      if (selected !== undefined && !selected.has(def.key)) continue;
      const row = checkpoint[def.key];
      if (row === undefined || row.ver !== def.stateVersion) continue;
      let state: unknown;
      try {
        state = def.stateSchema(row.val);
      } catch {
        continue;
      }
      values[def.key] = def.wire.viewSchema(def.wire.view(state));
    }
    return values;
  }

  /**
   * Cold read: fold every persisted unit over a stored log suffix, seeding
   * each from its checkpoint row when usable — the one read recipe (cached
   * state + forward tail replay + `view`) applied without a live `Session`.
   * Call with the stored events at or past `restoreFloor(checkpoint)` (a
   * `SessionHandle.read` slice) and that same floor as
   * `baseSeq`; the floor's one-below anchor makes the supplied end honest,
   * so a shrunk log is detected here. A row is usable iff its
   * `ver` matches the live unit's `stateVersion`, it does not predate `baseSeq`
   * (`seq >= baseSeq - 1`), and it does not claim events past the
   * supplied end (`seq <= endSeq`); an unusable row is discarded
   * and its key refolds from `init` — which is only sound over the full
   * log, so a discarded row with `baseSeq > 0` throws (the caller re-reads
   * from seq 0, e.g. after a crash-repair truncation shrank the log below
   * a row's watermark).
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param events - the stored events with `seq >= baseSeq`, in seq order.
   * @param baseSeq - the seq `events` starts at (its first event's seq when non-empty).
   * @param header - immutable metadata for the Session being restored.
   * @param inheritedEventCount - exact fork-inherited prefix length supplied to unit initialization.
   * @returns the snapshot cut at the supplied log end (`asOfSeq` is the last
   *   supplied event's seq, `baseSeq - 1` for an empty tail) plus the
   *   refreshed checkpoint rows at that cut, ready for a durable write-back.
   */
  restore(
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset
  ): {
    snapshot: ProjectionSnapshot;
    checkpoint: ProjectionCheckpoint;
  } {
    const endSeq = events.at(-1)?.seq ?? cursorBefore(baseSeq);
    const beforeBase = cursorBefore(baseSeq);
    const values: ProjectionValueTable = {};
    const refreshed: ProjectionCheckpoint = {};
    for (const registration of this.registrations.values()) {
      const def = registration.def;
      const row = checkpoint[def.key];
      const usable =
        row !== undefined &&
        row.ver === def.stateVersion &&
        row.seq >= beforeBase &&
        row.seq <= endSeq;
      if (!usable && baseSeq > 0)
        throw new Error(
          `session projection ${JSON.stringify(def.key)} cannot restore from seq ${String(baseSeq)}: its checkpoint row is missing, version-mismatched, or beyond the supplied log end; re-read from seq 0`
        );
      let state = usable ? def.stateSchema(row.val) : def.init(header, inheritedEventCount);
      const startIndex = (usable ? row.seq : beforeBase) - baseSeq + 1;
      for (let index = startIndex; index < events.length; index += 1) {
        const event = events[index];
        const expectedSeq = SessionSeq(baseSeq + index);
        if (event === undefined || event.seq !== expectedSeq)
          throw new Error(
            `session projection ${JSON.stringify(def.key)} cannot restore across missing seq ${String(expectedSeq)}`
          );
        state = def.apply(state, event);
      }
      if (def.wire !== undefined) values[def.key] = def.wire.viewSchema(def.wire.view(state));
      refreshed[def.key] = {
        ver: def.stateVersion,
        seq: endSeq,
        val: state
      };
    }
    return {
      snapshot: {
        asOfSeq: endSeq,
        values
      },
      checkpoint: refreshed
    };
  }

  /**
   * Restore an exact cut and install its states on the supplied prepared Session.
   * A later publication reuses these cells; ordinary live reads and event drive
   * advance any constructor-owned suffix exactly once.
   * @param session - exact prepared Session that owns the restored log prefix.
   * @param checkpoint - persisted rows for this Session lifecycle.
   * @param events - exact events at the observation cut.
   * @param baseSeq - first supplied event sequence.
   * @returns all projection values at the supplied cut.
   */
  hydrate(
    session: Session,
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset
  ): ProjectionSnapshot {
    const endSeq = events.at(-1)?.seq ?? cursorBefore(baseSeq);
    let complete = true;
    for (const registration of this.registrations.values())
      if (registration.cells.get(session)?.observedSeq !== endSeq) {
        complete = false;
        break;
      }
    if (complete) {
      const values: ProjectionValueTable = {};
      for (const registration of this.registrations.values()) {
        if (registration.def.wire === undefined) continue;
        const current = registration.cells.get(session);
        /* v8 ignore next -- the complete branch proved every registered cell exists at this cut. */
        if (current === undefined) continue;
        values[registration.def.key] = this.viewCell(registration, current);
      }
      return {
        asOfSeq: endSeq,
        values
      };
    }
    const restored = this.restore(
      checkpoint,
      events,
      baseSeq,
      session.header,
      session.inheritedEventCount
    );
    for (const registration of this.registrations.values()) {
      const row = restored.checkpoint[registration.def.key];
      if (row === undefined) continue;
      const current = registration.cells.get(session);
      if (current !== undefined && current.observedSeq > row.seq) continue;
      registration.cells.set(session, {
        state: row.val,
        observedSeq: row.seq,
        views: [undefined, undefined]
      });
    }
    return restored.snapshot;
  }

  /** Materialize every registered unit cell at the Session's current cursor. */
  private materializeCells(session: Session): void {
    for (const registration of this.registrations.values()) this.cellFor(registration, session);
  }

  /** Fold one unit from init over `events`, producing a cell watermarked at the last folded event. */
  private buildCell(
    def: ErasedProjectionUnit,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[]
  ): ProjectionCell {
    let state = def.init(header, inheritedEventCount);
    for (const event of events) state = def.apply(state, event);
    return {
      state,
      observedSeq: events.at(-1)?.seq ?? -1,
      views: [undefined, undefined]
    };
  }

  /** Read (or lazily build, folding the full in-memory log) one unit's cell. */
  private cellFor(registration: ProjectionRegistration, session: Session): ProjectionCell {
    let cell = registration.cells.get(session);
    if (cell === undefined) {
      cell = this.buildCell(
        registration.def,
        session.header,
        session.inheritedEventCount,
        session.snapshotEvents()
      );
      registration.cells.set(session, cell);
    } else this.advanceCell(registration.def, cell, session, cursorBefore(session.seq));
    return cell;
  }

  /** Advance one existing cell through a contiguous Session prefix. */
  private advanceCell(
    def: ErasedProjectionUnit,
    cell: ProjectionCell,
    session: Session,
    throughSeq: SessionSeqCursor
  ): void {
    if (cell.observedSeq >= throughSeq) return;
    for (let seq = cell.observedSeq + 1; seq <= throughSeq; seq += 1) {
      const event = session.eventAt(SessionSeq(seq));
      if (event === undefined || event.seq !== seq)
        throw new Error(
          `session projection ${JSON.stringify(def.key)} cannot advance across missing seq ${String(seq)}`
        );
      const next = def.apply(cell.state, event);
      if (!Object.is(next, cell.state)) {
        cell.views[0] = cell.views[1];
        cell.views[1] = undefined;
      }
      cell.state = next;
      cell.observedSeq = SessionSeq(seq);
    }
  }

  /** Eager drive: pass one committed event through every unit; notify on changed raw view references. */
  private drive(session: Session, event: SessionEvent): void {
    for (const registration of this.registrations.values()) {
      let cell = registration.cells.get(session);
      if (cell !== undefined && cell.observedSeq >= event.seq) continue;
      if (cell === undefined) {
        cell = this.buildCell(
          registration.def,
          session.header,
          session.inheritedEventCount,
          session.snapshotEvents(SessionLogOffset(0), SessionLogOffset(event.seq))
        );
        registration.cells.set(session, cell);
      } else
        this.advanceCell(
          registration.def,
          cell,
          session,
          event.seq === 0 ? -1 : SessionSeq(event.seq - 1)
        );
      const previousState = cell.state;
      const next = registration.def.apply(previousState, event);
      const changed = !Object.is(next, previousState);
      cell.state = next;
      cell.observedSeq = event.seq;
      const wire = registration.def.wire;
      if (changed && wire !== undefined) {
        const views = cell.views;
        views[0] = views[1];
        if (this.listeners.size > 0) {
          views[1] = wire.view(next);
          if (!Object.is(views[0], views[1])) {
            const value = wire.viewSchema(views[1]);
            for (const listener of this.listeners)
              listener(session, registration.def.key, value, event.seq);
          }
        } else views[1] = undefined;
      }
    }
  }

  /** Return one schema-validated wire value. */
  private viewCell(registration: ProjectionRegistration, cell: ProjectionCell): unknown {
    const wire = registration.def.wire;
    if (wire === undefined)
      throw new Error(
        `session projection ${JSON.stringify(registration.def.key)} has no wire view`
      );
    return wire.viewSchema(wire.view(cell.state));
  }
}
