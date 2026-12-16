/**
 * KeeCo runtime core vocabulary: branded ids, harness errors, content blocks,
 * stream chunks, messages, and model-request types (C08 contracts).
 *
 * Adopted from deepseek-harness `dsh-llm` types (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see
 * docs/runtime/upstream-lock.json). KeeCo owns these declarations: shapes and
 * semantics are preserved exactly — the block protocol, the disjoint token
 * accounting, the merge-extensible maps — while the imports and the module
 * augmentation targets are local (`@keeco/cordis`).
 *
 * Nothing here may depend on domain packages, Node builtins beyond what the
 * shapes need, Cordis internals beyond the augmentation, or the database.
 */

import { deepFreeze } from './values.js';
import { newEntityId } from '@keeco/ids';

/** Nominal-typing primitive for cross-boundary ids (adopted from `dsh-brand`). */
export type Branded<B extends string> = string & { readonly __brand: B };

// ---------------------------------------------------------------------------
// Branded ids
// ---------------------------------------------------------------------------

/** Stable identity carried by one message across inbox, log, and model-request boundaries. */
export type MessageId = Branded<'MessageId'>;

/** Brand a message identifier. */
export function MessageId(id: string): MessageId {
  return id as MessageId;
}

/** Correlates a model-issued tool call with its result. */
export type ToolCallId = Branded<'ToolCallId'>;

/** Brand a string as a {@link ToolCallId}. */
export function ToolCallId(id: string): ToolCallId {
  return id as ToolCallId;
}

/** Provider-issued request identifier retained for diagnostics. */
export type ProviderRequestId = Branded<'ProviderRequestId'>;

/** Brand a provider-issued request identifier; no validation is performed. */
export function ProviderRequestId(id: string): ProviderRequestId {
  return id as ProviderRequestId;
}

/** Identity of one model streaming attempt, unique within one Agent lifecycle. */
export type LlmAttemptId = Branded<'LlmAttemptId'>;

/** Brand one loop-owned streaming attempt identifier. */
export function LlmAttemptId(id: string): LlmAttemptId {
  return id as LlmAttemptId;
}

/** Adapter-owned identifier for one model's selectable reasoning effort. */
export type ReasoningEffortId = Branded<'ReasoningEffortId'>;

/** Brand an adapter-owned reasoning-effort identifier. */
export function ReasoningEffortId(id: string): ReasoningEffortId {
  return id as ReasoningEffortId;
}

/** Session identity stamped onto model requests for routing and replay. */
export type SessionId = Branded<'SessionId'>;

/** Brand a session identifier. */
export function SessionId(id: string): SessionId {
  return id as SessionId;
}

// ---------------------------------------------------------------------------
// Harness errors (adopted from dsh-llm/error)
// ---------------------------------------------------------------------------

/**
 * Base class for all harness errors. Carries a `code` (stable, programmatic)
 * distinct from the human-readable `message`, and supports `cause` chaining.
 */
export class HarnessError extends Error {
  /** Stable machine-routable failure class; route on this, never by parsing `message`. */
  readonly code: string;

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
  }
}

/** Canonical provider-neutral code for a model request rejected because its context window was exceeded. */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';

/** Canonical provider-neutral code for an exhausted account quota or balance. */
export const QUOTA_EXCEEDED_CODE = 'QUOTA';

/** Account-token quota that can be replenished through the first-party billing page. */
export const ACCOUNT_QUOTA_EXCEEDED_CODE = 'ACCOUNT_QUOTA';

/**
 * Canonical provider-neutral code for a response that completed normally but
 * carried no content blocks at all; retry policy treats it as safe to repeat.
 */
export const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE';

/**
 * Canonical code for a credential that was supplied but cannot be used —
 * malformed rather than absent. Outside the default retryable set.
 */
export const INVALID_CREDENTIAL_CODE = 'INVALID_CREDENTIAL';

/** Canonical code for a request an image-capable route cannot send until more of its images are offloaded. */
export const IMAGE_OFFLOAD_REQUIRED_CODE = 'IMAGE_OFFLOAD_REQUIRED';

/** Provider-context wording that identifies context-window overflow. */
const CONTEXT_WINDOW_PATTERNS: readonly RegExp[] = [
  /maximum context length/i,
  /context length exceeded/i,
  /context window/i,
  /input length.*exceed/i,
  /prompt is too long/i,
  /too many tokens/i,
  /string too long/i
];

/** Recognize the context-overflow wording used by OpenAI-compatible providers. */
export function isContextWindowExceededError(detail: string): boolean {
  return CONTEXT_WINDOW_PATTERNS.some((pattern) => pattern.test(detail));
}

/** Provider-context wording that identifies an exhausted account quota (not a transient rate limit). */
const QUOTA_PATTERNS: readonly RegExp[] = [
  /quota/i,
  /balance/i,
  /credit/i,
  /billing/i,
  /usage limit/i,
  /insufficient funds/i
];

/** Recognize provider wording that identifies an exhausted account quota. */
export function isQuotaExceededError(detail: string): boolean {
  return QUOTA_PATTERNS.some((pattern) => pattern.test(detail));
}

/**
 * Render a thrown value with its full `cause` chain and AggregateError
 * members. Diagnostic-surface rendering only — never parse the result; route
 * on {@link HarnessError.code}.
 */
export function errorChain(value: unknown): string {
  const parts: string[] = [];
  let cursor: unknown = value;
  while (cursor instanceof Error) {
    let rendered = cursor.message || String(cursor);
    if (cursor instanceof AggregateError && cursor.errors.length > 0) {
      rendered += ` [${cursor.errors.map((member) => errorChain(member)).join('; ')}]`;
    }
    if (parts.length === 0 || parts[parts.length - 1] !== rendered) parts.push(rendered);
    cursor = cursor.cause;
  }
  if (parts.length === 0) parts.push(String(value));
  return parts.join(': ');
}

/** Narrow an arbitrary thrown value to a HarnessError at runtime boundaries. */
export function isHarnessError(value: unknown): value is HarnessError {
  return value instanceof HarnessError;
}

// ---------------------------------------------------------------------------
// Durable attachment references (KeeCo-owned binding surface)
// ---------------------------------------------------------------------------

/**
 * Durable reference to immutable normalized image bytes owned by KeeCo's
 * file/attachment storage. The vocabulary shape is adopted from the upstream
 * `ImageAttachmentRef`; the concrete storage binding is injected by the
 * execution plane, never by this package.
 */
export interface ImageAttachmentRef {
  readonly digest?: string;
  /** Stable attachment identity in KeeCo storage. */
  readonly attachmentId: string;
  /** Display name as the user supplied it. */
  readonly name: string;
  /** Exact byte size of the normalized bytes. */
  readonly byteSize: number;
  /** Media type of the normalized bytes. */
  readonly mimeType: string;
  /** Intrinsic pixel width/height when the decoder disclosed them. */
  readonly width?: number;
  readonly height?: number;
}

/** Durable reference to immutable verbatim file bytes owned by KeeCo storage. */
export interface FileAttachmentRef {
  readonly digest?: string;
  /** Stable attachment identity in KeeCo storage. */
  readonly attachmentId: string;
  /** Display name as the user supplied it. */
  readonly name: string;
  /** Exact byte size of the stored copy. */
  readonly byteSize: number;
  /** Media type when disclosed. */
  readonly mimeType?: string;
}

// ---------------------------------------------------------------------------
// Content blocks
// ---------------------------------------------------------------------------

/** Serializable provider or transport failure facts; policy decides whether they are retryable. */
export interface LlmFailure {
  /** Human-readable provider or transport failure. */
  readonly message: string;
  /** Stable provider-neutral machine-routing code. */
  readonly code: string;
  /** HTTP status returned by the provider, when available. */
  readonly status?: number;
  /** Number of automatic retries performed before the final failed attempt. */
  readonly retryCount?: number;
  /** Provider-requested delay in milliseconds, when valid and available. */
  readonly providerRetryAfterMs?: number;
  /** Opaque provider-issued request identifier for diagnostics. */
  readonly requestId?: ProviderRequestId;
  /**
   * With code `IMAGE_OFFLOAD_REQUIRED`: how many more of the oldest retained
   * image occurrences the route needs offloaded before the same request fits.
   */
  readonly offloadImages?: number;
}

/** Plain text visible to the end user. */
export interface TextBlock {
  type: 'text';
  text: string;
}

/** Reasoning / thinking content, distinct from visible text. */
export interface ReasoningBlock {
  /** Explicitly displayable summary from the provider protocol. */
  publicSummary?: true;
  type: 'reasoning';
  text: string;
}

/** A durable raster image reference, valid in user or assistant content. */
export interface ImageBlock {
  type: 'image';
  /** Immutable bytes and intrinsic display metadata owned by the attachment service. */
  attachment: ImageAttachmentRef;
  /** Derived from an image-offload decision or preserved by a rewrite: every route sends placeholder text instead. */
  offloaded?: true;
}

/** A durable verbatim file reference, valid in user content; projected to handle text for providers. */
export interface FileBlock {
  type: 'file';
  /** Immutable verbatim bytes and display metadata owned by the attachment service. */
  attachment: FileAttachmentRef;
}

/** A tool invocation requested by the model. */
export interface ToolCallBlock {
  type: 'tool-call';
  /** Provider-issued call id; correlates with the matching tool result. */
  id: ToolCallId;
  name: string;
  /** Raw JSON string as produced by the model. */
  arguments: string;
}

/** Activates a tool definition from the developer event's referenced request header. */
export interface ToolAdditionBlock {
  type: 'tool-addition';
  /** Name of exactly one tool in the referenced historical header. */
  toolName: string;
  /** Reserved against inline definitions; the historical request header owns the schema. */
  tool?: never;
}

/** Records the dynamic removal of a tool identified by its session-local name. */
export interface ToolRemovalBlock {
  type: 'tool-removal';
  toolName: string;
}

/**
 * Merge-extensible content blocks keyed by `type`. New core blocks must land
 * with adapter, UI, and compaction support.
 */
export interface ContentBlockMap {
  text: TextBlock;
  reasoning: ReasoningBlock;
  image: ImageBlock;
  file: FileBlock;
  'tool-call': ToolCallBlock;
  'tool-addition': ToolAdditionBlock;
  'tool-removal': ToolRemovalBlock;
}

/** The block `type` tag vocabulary; widens as plugins add entries to {@link ContentBlockMap}. */
export type ContentBlockType = keyof ContentBlockMap;

/** Any known content block; switch on `type` and fall through unknowns (merge-extensible). */
export type ContentBlock = ContentBlockMap[ContentBlockType];

/**
 * Why a model response stopped. Merge-extensible so adapters can surface
 * provider-specific reasons.
 */
export interface FinishReasonMap {
  stop: { kind: 'stop' };
  'tool-calls': { kind: 'tool-calls' };
  'max-tokens': { kind: 'max-tokens' };
  aborted: { kind: 'aborted'; failure: LlmFailure };
  error: { kind: 'error'; failure: LlmFailure };
}

/** Any known finish reason; switch on `kind` and fall through unknowns (merge-extensible). */
export type FinishReason = FinishReasonMap[keyof FinishReasonMap];

/**
 * Token accounting for one model call (cache fields are optional).
 *
 * Counts are DISJOINT: `inputTokens` is uncached input only; cached input is
 * reported separately (billed input = sum of the three).
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Exact full-call total including aggregate prompt and output tokens; omitted when unavailable or inconsistent. */
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

// ---------------------------------------------------------------------------
// Provider / model metadata
// ---------------------------------------------------------------------------

/** Display metadata for one registered provider route. */
export interface LlmProviderInfo {
  /** Provider route key used by {@link GenerateOptions.provider}. */
  id: string;
  /** Human-readable provider name for selectors and diagnostics. */
  name: string;
}

/** Merge-extensible provider model modality vocabulary. */
export interface ModelModalityMap {
  text: 'text';
  image: 'image';
}

/** Any declared provider model modality. */
export type ModelModality = ModelModalityMap[keyof ModelModalityMap];

/** One adapter-discovered model; catalog membership is advisory, not request validation. */
export interface LlmModelInfo {
  /** Provider route that owns this model entry. */
  provider: string;
  /** Model id passed to {@link GenerateOptions.model}. */
  id: string;
  /** Human-readable model name for selectors. */
  name: string;
  /** Optional user-facing distinction from otherwise similar models. */
  description?: string;
  /** Accepted request modalities; absent means unknown, while an explicit omission is negative capability. */
  inputModalities?: readonly ModelModality[];
}

/** Provider-owned context capacity for one exact provider/model route. */
export interface LlmModelContext {
  /** Maximum combined request and response context in tokens. */
  contextWindow: number;
}

/** Display metadata for one adapter-owned reasoning effort. */
export interface LlmReasoningEffortInfo {
  /** Opaque stable value accepted by {@link GenerateOptions.reasoningEffort}. */
  id: ReasoningEffortId;
  /** Human-readable effort name for selectors and diagnostics. */
  name: string;
  /** Optional user-facing distinction. */
  description?: string;
}

/** Selectable reasoning efforts for one exact provider/model route. */
export interface LlmModelReasoningInfo {
  /** Supported efforts in adapter-preferred display order. */
  efforts: readonly LlmReasoningEffortInfo[];
  /** Adapter-configured default materialized into requests when callers omit an effort. */
  defaultEffort?: ReasoningEffortId;
}

/** How a model applies a system prompt that changes mid-conversation. */
export type SystemPromptUpdate = 'in-history';

/** How a model accepts native tool declarations that change mid-conversation. */
export type ToolUpdate = 'in-history' | 'addition-only';

/** Exact-route model metadata resolved by its owning adapter. */
export interface LlmResolvedModelInfo extends LlmModelInfo {
  /** Provider-owned context capacity when known. */
  context?: LlmModelContext;
  /** Adapter-configured per-request output cap materialized when callers omit one. */
  defaultMaxTokens?: number;
  /** Adapter-owned selectable reasoning levels when exposed. */
  reasoning?: LlmModelReasoningInfo;
  /** Declared mid-conversation system prompt handling; absent means only a leading system message is read. */
  systemPromptUpdate?: SystemPromptUpdate;
  /** Declared mid-conversation tool declaration handling; absent means every request declares the complete tool list. */
  toolUpdate?: ToolUpdate;
}

/**
 * Adapter-private lossless-JSON state for replaying a successful response,
 * carried by a terminal `finish` chunk and stored on the assembled assistant
 * message's model source.
 */
export interface ReplayEnvelope {
  /** Response-level adapter-private metadata (ids, native stop reason). */
  response: unknown;
  /** Per-block adapter-private metadata, one entry per emitted block in first-seen stream order. */
  blocks?: readonly unknown[];
}

// ---------------------------------------------------------------------------
// Stream protocol
// ---------------------------------------------------------------------------

/**
 * Raw streaming protocol emitted by adapters. Block indexes correlate
 * interleaved deltas, and `block-end` carries the assembled block. Adapters
 * emit usage before the terminal finish and nothing afterward; tool arguments
 * remain raw JSON strings. `LlmRuntime.stream()` normalizes a thrown adapter
 * failure to a terminal `error` or `aborted` finish before exposing it.
 */
export type StreamChunk =
  /** The provider discarded its provisional attempt before confirming any tool declaration. */
  | { type: 'stream-reset' }
  | { type: 'block-start'; index: number; blockType: ContentBlockType }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string; publicSummary?: true }
  | {
      type: 'tool-call-delta';
      index: number;
      id: ToolCallId;
      name?: string;
      argumentsDelta: string;
    }
  | {
      type: 'block-end';
      index: number;
      block: ContentBlock;
      /** Live provider item completion. Absent for whole-response assembly and durable replay. */
      providerConfirmed?: true;
    }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: FinishReason; replayState?: ReplayEnvelope };

// ---------------------------------------------------------------------------
// Messages (adopted from dsh-llm/message)
// ---------------------------------------------------------------------------

/** Provider/model identity and adapter-private replay data for an assistant message. */
export interface AssistantProviderMetadata {
  /** Provider route that produced the message. */
  provider: string;
  /** Provider model id that produced the message. */
  model: string;
  /** Lossless-JSON adapter state needed to replay the provider response. */
  replayState?: unknown;
}

/** Required source of an assistant message produced by a routed model. */
export interface ModelMessageSource extends AssistantProviderMetadata {
  kind: 'model';
}

/** Required source of a tool-role message carrying one tool result. */
export interface ToolMessageSource {
  kind: 'tool';
  callId: ToolCallId;
}

/** Required source of a system-role message produced by the system-prompt plugin. */
export interface SystemPromptMessageSource {
  kind: 'system-prompt';
}

/**
 * The kind of information in producer-supplied context, declared by the
 * producer in the same `MessageSource`. Semantic, never visual. One value at
 * a time as producers gain the structured fields their form needs.
 */
export type ContextForm = 'instructions' | 'catalog' | 'snapshot' | 'notice' | 'relay' | 'recall';

/** One named contribution to a `snapshot`-form context, in assembly order. */
export interface ContextSnapshotSection {
  /** The contributing subsystem's name. */
  readonly name: string;
  /** That contribution's model-facing text, exactly as assembled. */
  readonly text: string;
}

/**
 * Producer-declared {@link ContextForm} and the fields that form requires,
 * mixed into the source types that carry one. Discriminated by `form` so a
 * producer cannot select a form without the fields needed to present it.
 */
export type ContextFormed =
  | { readonly form?: never }
  | { readonly form: 'instructions' }
  | { readonly form: 'catalog' }
  | {
      readonly form: 'snapshot';
      /** The named contributions this snapshot assembled, in order. */
      readonly sections: readonly ContextSnapshotSection[];
    }
  | {
      readonly form: 'notice';
      /** One-line account of what happened, shown without expanding the row. */
      readonly summary: string;
    }
  | { readonly form: 'relay' }
  | { readonly form: 'recall' };

/**
 * Where a message (or injected content) came from, in KeeCo's own vocabulary.
 * Merge-extensible sum type — there is no shared catch-all `plugin` kind.
 *
 * Upstream each producer augmented this interface from its own package
 * (`declare module '@deepseek-ai/dsh-llm'`; upstream spelling, kept for
 * provenance only). Every KeeCo producer lives in this one package, where
 * cross-file interface merging is not available, so the kinds are composed
 * here with their producer documented — a new producer adds its kind at this
 * single declaration site.
 */
export interface MessageSourceMap {
  /** Trusted process-recovery notice; its model receipt remains in the run ledger. */
  'host-recovery': { kind: 'host-recovery'; callId: string; requestDigest: string };
  /** Synthetic prompt persisted by runtimes that automatically continued truncated output. */
  'output-continuation': { kind: 'output-continuation'; afterMessageId: MessageId };
  /** Host-produced historical summary; never a user input or an authorization. */
  'run-summary': {
    kind: 'run-summary';
    sourceDigest: string;
    sourceDigestKind?: 'canonical-messages-v1';
    auditRequestIds: string[];
    recovery?: RunContextRecovery;
  };
  /** A persisted continuation from an older runtime must never be dispatched again. */
  decision: { kind: 'decision'; decisionId: string };
  /**
   * User-originated input. `inputId` is the durable run-input identity
   * (agent_run_inputs) recorded before delivery: the accept
   * transaction appends the user event carrying it, so recovery can join a
   * session event back to its ledger input. Legacy events predate the field.
   */
  user: { kind: 'user'; inputId?: string };
  model: ModelMessageSource;
  tool: ToolMessageSource;
  'system-prompt': SystemPromptMessageSource;
  /** Tool availability changes supplied by the tool registry (runtime/tools.ts). */
  'tool-registry': { kind: 'tool-registry' };
}

/** Any known message source; switch on `kind` and fall through unknown kinds (merge-extensible). */
export type MessageSource = MessageSourceMap[keyof MessageSourceMap];

/** Link a reduction to the settled model rejection that justified it. */
export interface RunContextRecovery {
  kind: 'context-overflow';
  callId: string;
  requestDigest: string;
  attempt: number;
}

/** Bound for a `notice` summary committed to the durable log. */
export const CONTEXT_SUMMARY_MAX_CHARS = 120;

/** Bound one `notice` summary to {@link CONTEXT_SUMMARY_MAX_CHARS}. */
export function boundContextSummary(summary: string): string {
  return summary.length <= CONTEXT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`;
}

/** Shared immutable fields of every conversation message. */
interface MessageBase {
  /** Stable identity preserved across every representation boundary. */
  readonly id: MessageId;
  /** Exact model-facing blocks. */
  readonly content: readonly ContentBlock[];
  /** Required source fields supplied by the producer. */
  readonly source: MessageSource;
}

/** A rendered system prompt attributed to the system-prompt producer; empty content sends no prompt. */
export interface SystemMessage extends MessageBase {
  readonly role: 'system';
  readonly source: MessageSourceMap['system-prompt'];
}

/** Incremental agent session changes in conversation order, currently tool additions and removals. */
export interface DeveloperMessage extends MessageBase {
  readonly role: 'developer';
}

/** A user-role specialization of the shared message representation. */
export interface UserMessage extends MessageBase {
  readonly role: 'user';
}

/** A model-produced assistant specialization of the shared message representation. */
export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant';
  readonly source: ModelMessageSource;
}

/** A first-class tool-role message carrying the result of one tool invocation. */
export interface ToolResultMessage extends MessageBase {
  readonly role: 'tool';
  readonly source: ToolMessageSource;
  /** Provider-issued id of the tool call this message answers. */
  readonly toolCallId: ToolCallId;
  /** Whether the tool invocation failed. */
  readonly isError?: boolean;
}

/**
 * The conversation messages persisted by Session, keyed by role. This map is
 * closed because every model-visible role must have a durable Session event
 * and an adapter projection.
 */
export interface MessageRoleMap {
  system: SystemMessage;
  developer: DeveloperMessage;
  user: UserMessage;
  assistant: AssistantMessage;
  tool: ToolResultMessage;
}

/** Any persisted conversation message, discriminated by its `role`. */
export type Message = MessageRoleMap[keyof MessageRoleMap];

type NewMessage = {
  [Role in keyof MessageRoleMap]: Omit<MessageRoleMap[Role], 'id'>;
}[keyof MessageRoleMap];
type NewDeveloperMessage = Omit<DeveloperMessage, 'id' | 'role'>;
type NewUserMessage = Omit<UserMessage, 'id' | 'role'>;
type NewAssistantMessage = Omit<AssistantMessage, 'id' | 'role' | 'source'> & {
  readonly source: Omit<ModelMessageSource, 'kind'> & { readonly kind?: never };
};

/** Detach and deep-freeze a message whose identity already exists. */
export function freezeMessage<T extends Message>(message: T): T {
  return deepFreeze(message);
}

/** Create one identified message and freeze it before publication. */
export function createMessage<T extends NewMessage>(
  input: T & { readonly id?: never }
): T & Pick<Message, 'id'> {
  const { role, content, source, ...rest } = input;
  return freezeMessage({
    role,
    content: [...content],
    source,
    ...rest,
    id: MessageId(newEntityId())
  } as unknown as Message) as unknown as T & Pick<Message, 'id'>;
}

/** Create an identified, immutable developer message. */
export function createDeveloperMessage<T extends NewDeveloperMessage>(
  input: T & { readonly id?: never; readonly role?: never }
): T & Pick<DeveloperMessage, 'id' | 'role'> {
  return createMessage({ ...input, role: 'developer' } as NewMessage) as T &
    Pick<DeveloperMessage, 'id' | 'role'>;
}

/** Create one identified user-role message and freeze it before publication. */
export function createUserMessage<T extends NewUserMessage>(
  input: T & { readonly id?: never; readonly role?: never }
): T & Pick<UserMessage, 'id' | 'role'> {
  return createMessage({ ...input, role: 'user' } as NewMessage) as T &
    Pick<UserMessage, 'id' | 'role'>;
}

/** Create one identified model-produced assistant message and freeze it before publication. */
export function createAssistantMessage(
  input: NewAssistantMessage & { readonly id?: never; readonly role?: never }
): AssistantMessage {
  const { content, source, ...rest } = input;
  return createMessage({
    role: 'assistant',
    content,
    source: { ...source, kind: 'model' },
    ...rest
  } as NewMessage) as AssistantMessage;
}

/** Create and freeze one identified system-role message holding a rendered system prompt. */
export function createSystemMessage(text: string): SystemMessage {
  return createMessage({
    role: 'system',
    content: text === '' ? [] : [{ type: 'text', text }],
    source: { kind: 'system-prompt' }
  } as NewMessage) as SystemMessage;
}

/** Input whose acceptance creates one tool-result message. */
export interface ToolResultMessageInput {
  readonly callId: ToolCallId;
  readonly content: readonly ContentBlock[];
  readonly isError: boolean;
}

/** Create and freeze one identified tool-result message. */
export function createToolResultMessage(input: ToolResultMessageInput): ToolResultMessage {
  return createMessage({
    role: 'tool',
    content: input.content,
    source: { kind: 'tool', callId: input.callId },
    toolCallId: input.callId,
    isError: input.isError
  } as NewMessage) as ToolResultMessage;
}

// ---------------------------------------------------------------------------
// Model requests
// ---------------------------------------------------------------------------

/**
 * JSON-schema description of a tool, as sent to the model. Declared here (not
 * in the tool service) because it is part of {@link GenerateOptions}.
 */
export interface ToolSchema {
  /** Requests deferred loading of the tool definition into model context. */
  deferLoading?: true;
  name: string;
  description: string;
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>;
}

/** User input for one LLM request; it has no durable Session identity or source. */
export interface RequestUserInput {
  readonly role: 'user';
  readonly content: UserMessage['content'];
  readonly id?: never;
  readonly source?: never;
}

/** A durable conversation message or a user input used only for one request. */
export type RequestMessage = Message | RequestUserInput;

/** Logged tool declarations and update identities since the last declaration reset. */
export interface ToolHistory {
  /** Complete active declarations at the start of this history. */
  readonly tools: readonly ToolSchema[];
  /** Ordered developer messages, with additions resolved from their historical headers. */
  readonly updates: readonly {
    /** Identity used to locate this update in the derived request history. */
    readonly messageId: MessageId;
    /** Added definitions resolved from the event's referenced request header. */
    readonly additions: readonly ToolSchema[];
  }[];
}

/** A single model request, fully assembled. */
export interface GenerateOptions {
  /** Loop-owned durable position; honored only for process-marked AgentLoop requests. */
  requestBoundary?: import('../model-input.js').NativeModelBoundary;
  /** Host-only source adoption checks and receipts, excluded from provider serialization. */
  beforeDispatch?: (signal?: AbortSignal) => Promise<void>;
  contextEvidence?: readonly { readonly kind: string; readonly value: unknown }[];
  /** Process-local host continuation, never serialized or sent to a provider. */
  inputRefreshContinuation?: object;
  /** Registered provider route selecting the adapter instance. */
  provider: string;
  model: string;
  /** Adapter-owned reasoning effort selected for this exact model. */
  reasoningEffort?: ReasoningEffortId;
  /**
   * Ordered conversation messages, exactly as the provider sees them. A
   * loop-built request passes the derived history, whose leading system-role
   * message carries the system prompt; a hand-built one-shot may include
   * identity-free user inputs.
   */
  messages: RequestMessage[];
  /** System prompt text for one-shot callers; adapters map it to the provider's system slot ahead of `messages`. */
  system?: string;
  /** Tool schemas (adapters map to the provider's `tools` field). */
  tools?: ToolSchema[];
  /** Session-folded tool history used for route projection; omission sends complete declarations without tool updates. */
  toolHistory?: ToolHistory;
  temperature?: number;
  maxTokens?: number;
  /** Stop sequences: generation halts as soon as the model produces any one of these strings. */
  stop?: string[];
  signal?: AbortSignal;
  /** Session identity stamped by the loop for request routing; replay uses it to separate cursors. */
  sessionId?: SessionId;
  /** Provider-neutral classification for an auxiliary model call. Ordinary conversation requests leave it unset. */
  purpose?: 'compaction' | 'session-title' | 'tool-review';
}
