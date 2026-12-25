/**
 * Model runtime: adapter registry, provider/model metadata resolution,
 * prepared one-generation calls, and the waterfall-interceptable streaming
 * model-call API.
 *
 * Adopted from deepseek-harness `dsh-llm` (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see docs/runtime/upstream-lock.json
 * and docs/runtime/ADOPTION-MAP.md). KeeCo owns this implementation; the registry
 * semantics — all-or-nothing route commits with `replace` swaps, the adapter
 * contract, request projection (files to handles, images for text-only
 * routes, tool-update folding), the block protocol and assembler, the compact
 * assistant-stream records, and the `llm/stream` waterfall — are preserved
 * exactly.
 *
 * Recorded deviations (see ADOPTION-MAP):
 * - The typert remote surface is not absorbed: no TypertRemoteService base, no
 *   @Remote decorators, no `remoteDiscoverModels`. Nothing in KeeCo composes a
 *   typert host. The local directory/discovery surface (`registerConfigurable
 *   Providers`/`registerModelDiscovery`/`discoverModels`) is typert-independent
 *   and stays.
 * - The upstream optional `invariant` companion (which required a
 *   `dsh-invariants` service, not composed anywhere in KeeCo) is replaced by
 *   the same validation inlined: a constructor-installed stream-grammar
 *   wrapper on `llm/stream` and a registration audit at each
 *   `llm/adapters-updated` commit.
 * - `AppIdentity.url` is optional and the KeeCo default identity carries no
 *   URL (a private company backend has no repository home to advertise);
 *   attribution remains unsuppressible — product and version always go out.
 * - Attachment references use KeeCo's own storage identities: `name` is
 *   required, fields are `mimeType`/`byteSize`, and handle text renders the
 *   opaque `attachmentId` as-is instead of slicing a `sha256:` prefix.
 * - `assertUsableApiKey` diagnostics name the credential reference the way
 *   KeeCo stores it (model-gateway database credentials), not the upstream
 *   product's settings page.
 * - `structuredClone` boundaries use the shared `snapshotJsonValue`
 *   detachment (repo convention, same lossless-JSON guarantee).
 */

import { HARNESS_PACKAGE_VERSION } from './version.js';
import { Context, Service } from '@keeco/cordis';
import z from '@keeco/schemastery';
import { MAX_TIMER_DELAY_MS } from './timeout.js';
import { assertNever, deepFreeze, snapshotJsonValue } from './values.js';
import {
  HarnessError,
  ToolCallId,
  createAssistantMessage,
  freezeMessage,
  type AssistantMessage,
  type ContentBlock,
  type FinishReason,
  type FileAttachmentRef,
  type GenerateOptions,
  type ImageAttachmentRef,
  type ImageBlock,
  type LlmModelContext,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ModelMessageSource,
  type ModelModality,
  type ProviderRequestId,
  type ReasoningEffortId,
  type ReplayEnvelope,
  type RequestMessage,
  type StreamChunk,
  type SystemPromptUpdate,
  type ToolHistory,
  type ToolSchema,
  type ToolUpdate,
  type TokenUsage
} from './types.js';

declare module '@keeco/cordis' {
  interface Context {
    llm: LlmRuntime;
  }
  interface Events {
    /**
     * Waterfall around every streaming model call (retry, replay, routing).
     * Bound to the {@link LlmRuntime}; call `next()` to reach the resolved
     * adapter's stream, or yield your own chunks to short-circuit.
     * @param options - the full request. A loop-built request carries the
     *   process-local {@link markAgentLoopRequest} identity and arrives deep-frozen
     *   (mutation throws): its content is a pure function of the session log, so
     *   listeners read it, never rewrite it. Hand-built calls do not carry that
     *   marker; callers own their request inputs and must keep them unchanged
     *   until the stream settles.
     * @mode waterfall
     */
    'llm/stream'(
      this: LlmRuntime,
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>
    ): AsyncIterable<StreamChunk>;
    /**
     * The provider topology changed: an adapter registered or unregistered
     * routes, or the configurable-provider directory gained or lost entries.
     * This payload-free registry notification fires at each commit point
     * (including registration disposal); consumers re-read `listProviders()`,
     * `listModels()`, or `listConfigurableProviders()` for the new state.
     * Observer failures are contained and cannot veto the registry mutation.
     * @mode emit
     */
    'llm/adapters-updated'(): void;
  }
}

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

/** Bounded exponential backoff with symmetric jitter around each local delay. */
export interface BackoffConfig {
  /** Initial local exponential-backoff delay in milliseconds (default 500). */
  initialDelayMs?: number;
  /** Maximum locally scheduled or accepted provider delay in milliseconds (default 10000). */
  maxDelayMs?: number;
  /** Symmetric random multiplier range around one (default 0.1). */
  jitterRatio?: number;
}

/** Current bounded transient retry behavior for one provider route. */
export interface NormalRetryPolicyConfig {
  /** Retry only configured transient failure codes. */
  mode: 'normal';
  /** Maximum eligible retries after the first request (default 5). */
  maxRetries?: number;
  /** Stable failure codes eligible for this policy. */
  retryableCodes?: string[];
  /** Local exponential-backoff and jitter configuration. */
  backoff?: BackoffConfig;
}

/** Unbounded retry behavior for every model-request failure on one provider route. */
export interface AlwaysRetryPolicyConfig {
  /** Retry every model-request failure until success, cancellation, or disposal. */
  mode: 'always';
  /** Local exponential-backoff and jitter configuration. */
  backoff?: BackoffConfig;
}

/** Provider-owned model-request retry policy configuration. */
export type RetryPolicyConfig = NormalRetryPolicyConfig | AlwaysRetryPolicyConfig;

/** Fully resolved backoff shared by both retry modes. */
export interface ResolvedRetryBackoff {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
}

/** Fully resolved bounded transient retry policy. */
export interface ResolvedNormalRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: 'normal';
  readonly maxRetries: number;
  readonly retryableCodes: readonly string[];
}

/** Fully resolved unbounded retry policy. */
export interface ResolvedAlwaysRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: 'always';
}

/** Immutable provider policy captured when its adapter route is registered. */
export type ResolvedRetryPolicy = ResolvedNormalRetryPolicy | ResolvedAlwaysRetryPolicy;

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 1e4;
const DEFAULT_JITTER_RATIO = 0.1;
const DEFAULT_RETRYABLE_CODES: readonly string[] = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT'
]);

const backoffSchema = z.object({
  initialDelayMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_INITIAL_DELAY_MS),
  maxDelayMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_MAX_DELAY_MS),
  jitterRatio: z.number().min(0).max(1).default(DEFAULT_JITTER_RATIO)
});

const normalPolicySchema = z.object({
  mode: z.const('normal').required(),
  maxRetries: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_RETRIES),
  retryableCodes: z.array(z.string()).default([...DEFAULT_RETRYABLE_CODES]),
  backoff: backoffSchema
});

const alwaysPolicySchema = z.object({
  mode: z.const('always').required(),
  backoff: backoffSchema
});

/** Cordis schema embedded by each concrete provider configuration. */
export const RetryPolicySchema: z<RetryPolicyConfig> = z.union([
  normalPolicySchema,
  alwaysPolicySchema
]);

const NORMAL_POLICY_KEYS = new Set(['mode', 'maxRetries', 'retryableCodes', 'backoff']);
const ALWAYS_POLICY_KEYS = new Set(['mode', 'maxRetries', 'retryableCodes', 'backoff']);
const BACKOFF_KEYS = new Set(['initialDelayMs', 'maxDelayMs', 'jitterRatio']);

function validateKeys(value: object, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new Error(`${path}: unknown key "${key}"`);
}

function resolveBackoff(config: BackoffConfig | undefined, path: string): ResolvedRetryBackoff {
  if (config !== undefined) validateKeys(config, BACKOFF_KEYS, path);
  const initialDelayMs = config?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = config?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const jitterRatio = config?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  if (
    !Number.isFinite(initialDelayMs) ||
    initialDelayMs <= 0 ||
    initialDelayMs > MAX_TIMER_DELAY_MS
  )
    throw new Error(
      `${path}.initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`
    );
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS)
    throw new Error(
      `${path}.maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`
    );
  if (initialDelayMs > maxDelayMs)
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`);
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1)
    throw new Error(`${path}.jitterRatio must be between 0 and 1`);
  return Object.freeze({
    initialDelayMs,
    maxDelayMs,
    jitterRatio
  });
}

/**
 * Validate, default, and detach one provider-owned retry policy.
 * @param config - optional provider configuration; omission selects normal defaults.
 * @param path - diagnostic path naming the provider config that owns the value.
 * @returns an immutable policy safe to capture in provider registration state.
 */
export function resolveRetryPolicy(
  config: RetryPolicyConfig | undefined,
  path: string
): ResolvedRetryPolicy {
  if (config === undefined)
    return Object.freeze({
      mode: 'normal',
      maxRetries: DEFAULT_MAX_RETRIES,
      retryableCodes: DEFAULT_RETRYABLE_CODES,
      ...resolveBackoff(undefined, `${path}.backoff`)
    });
  switch (config.mode) {
    case 'normal': {
      validateKeys(config, NORMAL_POLICY_KEYS, path);
      const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
      const retryableCodes = config.retryableCodes ?? [...DEFAULT_RETRYABLE_CODES];
      if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
        throw new Error(`${path}.maxRetries must be a non-negative safe integer`);
      if (retryableCodes.length === 0) throw new Error(`${path}.retryableCodes must not be empty`);
      if (retryableCodes.some((code) => typeof code !== 'string' || code.length === 0))
        throw new Error(`${path}.retryableCodes must contain only non-empty strings`);
      if (new Set(retryableCodes).size !== retryableCodes.length)
        throw new Error(`${path}.retryableCodes must not contain duplicates`);
      return Object.freeze({
        mode: 'normal',
        maxRetries,
        retryableCodes: Object.freeze([...retryableCodes]),
        ...resolveBackoff(config.backoff, `${path}.backoff`)
      });
    }
    case 'always':
      validateKeys(config, ALWAYS_POLICY_KEYS, path);
      return Object.freeze({
        mode: 'always',
        ...resolveBackoff(config.backoff, `${path}.backoff`)
      });
    default:
      throw new Error(`${path}.mode must be "normal" or "always"`);
  }
}

// ---------------------------------------------------------------------------
// Call config
// ---------------------------------------------------------------------------

/**
 * Provider, model, reasoning effort, and sampling scalars of one conversation's
 * requests. Every field maps 1:1 onto the same-named `GenerateOptions` field;
 * the loop builds requests from the logged header rather than accepting these
 * per call.
 */
export interface LlmCallConfig {
  provider: string;
  model: string;
  reasoningEffort?: ReasoningEffortId;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
}

/** Effective config fields supplied by exact-model adapter resolution rather than by the caller's request proposal. */
export interface LlmCallConfigAdapterDefaults {
  reasoningEffort?: true;
  maxTokens?: true;
}

/** Process-local identities of request objects assembled by the agent loop. */
const AGENT_LOOP_REQUESTS = new WeakSet<GenerateOptions>();

/**
 * Field-wise equality over {@link LlmCallConfig} — the comparison a caller
 * runs to decide whether a proposed configuration is a real change (worth a
 * logged header snapshot) or the held one restated.
 * @param a - one configuration.
 * @param b - the other.
 * @returns whether every field (including the `stop` list, element-wise) matches.
 */
export function callConfigEquals(a: LlmCallConfig, b: LlmCallConfig): boolean {
  if (
    a.provider !== b.provider ||
    a.model !== b.model ||
    a.reasoningEffort !== b.reasoningEffort ||
    a.temperature !== b.temperature ||
    a.maxTokens !== b.maxTokens
  )
    return false;
  if (a.stop === undefined || b.stop === undefined) return a.stop === b.stop;
  return a.stop.length === b.stop.length && a.stop.every((stop, index) => stop === b.stop?.[index]);
}

/**
 * Mark one exact request object as assembled by the agent loop.
 * @param request - loop-owned request envelope before LLM dispatch.
 * @returns the same request object marked as created by the process-local agent loop.
 */
export function markAgentLoopRequest<T extends GenerateOptions>(request: T): T {
  AGENT_LOOP_REQUESTS.add(request);
  return request;
}

/**
 * Test whether the exact request object was assembled by the agent loop.
 * @param request - request envelope observed at the LLM waterfall.
 * @returns whether {@link markAgentLoopRequest} recorded this object.
 */
export function isAgentLoopRequest(request: GenerateOptions): boolean {
  return AGENT_LOOP_REQUESTS.has(request);
}

const REQUEST_SOURCES = new WeakMap<GenerateOptions, GenerateOptions>();
const INPUT_ENTRY_PROTOCOLS = new WeakMap<GenerateOptions, 'native-model-entry-v1'>();
type ResponseRoute = Pick<ModelMessageSource, 'provider' | 'model'>;
const RESPONSE_ROUTES = new WeakMap<GenerateOptions, ResponseRoute>();

/** Capability captured with the exact prepared adapter generation, not caller metadata. */
export function preparedInputEntryProtocol(
  request: GenerateOptions
): 'native-model-entry-v1' | undefined {
  return INPUT_ENTRY_PROTOCOLS.get(requestSourceOf(request));
}

/** Original host envelope before adapter-specific file/tool/config projection. */
export function requestSourceOf(request: GenerateOptions): GenerateOptions {
  return REQUEST_SOURCES.get(request) ?? request;
}

/** Only the host knows which authorized retry produced this response. */
export function setModelResponseRoute(request: GenerateOptions, route: ResponseRoute): void {
  RESPONSE_ROUTES.set(requestSourceOf(request), { provider: route.provider, model: route.model });
}

export function modelResponseRoute(request: GenerateOptions): ResponseRoute {
  return (
    RESPONSE_ROUTES.get(requestSourceOf(request)) ?? {
      provider: request.provider,
      model: request.model
    }
  );
}

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------

/**
 * Characters an HTTP header value carries verbatim and every known provider
 * key uses: printable ASCII, space excluded. A key outside this set cannot
 * reach any provider — `fetch` refuses to build the header — so this is a
 * transport invariant rather than one provider's policy. Latin-1 is excluded
 * deliberately: a header could carry it, but no provider issues it, and
 * admitting it trades a local explained refusal for an opaque 401.
 */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/;

/** Why {@link normalizeApiKey} refused one supplied key. */
export type ApiKeyRejection = 'empty' | 'illegalCharacters';

/** Judgement of one *supplied* API key: the trimmed value, or why it cannot be used. */
export type ApiKeyCheck = { ok: true; value: string } | { ok: false; reason: ApiKeyRejection };

/**
 * Judge one *supplied* API key, trimming surrounding whitespace first.
 *
 * Trimming is silent because a padded key has one unambiguous reading; every
 * other defect is reported. Absence is a configuration state this function
 * never sees — a route naming no credential authenticates through the
 * provider's own ambient discovery — so callers decide whether a value was
 * supplied before asking.
 * @param raw - the key exactly as configured, stored, or typed.
 * @returns the trimmed key, or why it cannot be used.
 */
export function normalizeApiKey(raw: string): ApiKeyCheck {
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: 'illegalCharacters' };
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

/**
 * Static public application identity sent to LLM providers.
 *
 * Every field is a public product fact, safe on every request: no secrets,
 * local paths, session ids, prompt text, or per-user identifiers belong here,
 * and nothing per-request may influence the values.
 */
export interface AppIdentity {
  /** `User-Agent` product token (lowercase, hyphenated). */
  product: string;
  /** Product version; sourced from package metadata, never hand-copied. */
  version: string;
  /**
   * Repository home URL of the app, used as the `User-Agent` comment. Optional
   * in KeeCo (recorded deviation): a private deployment has no public home to
   * advertise, and none is invented.
   */
  url?: string;
}

const version = HARNESS_PACKAGE_VERSION;

/**
 * The runtime's own identity: the default every adapter sends. Deployments
 * that need a white-label identity pass their own {@link AppIdentity} to
 * {@link attributionHeaders} — omission falls back to this default; nothing
 * can suppress attribution entirely.
 */
export const APP_IDENTITY: AppIdentity = Object.freeze({
  product: 'keeco',
  version
});

/**
 * The standard `User-Agent` value: `product/version`, or `product/version
 * (+url)` when the identity names a repository home. The parenthesized `+url`
 * comment is the conventional self-identification form (RFC 9110 §10.1.5
 * product + comment syntax).
 * @param identity - the identity to render; defaults to {@link APP_IDENTITY}.
 * @returns the ready-to-send header value.
 */
export function userAgent(identity: AppIdentity = APP_IDENTITY): string {
  return identity.url === undefined
    ? `${identity.product}/${identity.version}`
    : `${identity.product}/${identity.version} (+${identity.url})`;
}

/**
 * Build the attribution headers an adapter must send on every provider
 * request. Header names are lowercase (HTTP field names are case-insensitive
 * on the wire).
 * @param identity - the identity to send; defaults to {@link APP_IDENTITY} — omission cannot suppress attribution.
 * @returns headers to merge into the provider request (currently just `user-agent`).
 */
export function attributionHeaders(identity: AppIdentity = APP_IDENTITY): Record<string, string> {
  return { 'user-agent': userAgent(identity) };
}

// ---------------------------------------------------------------------------
// Adapter failure normalization
// ---------------------------------------------------------------------------

/**
 * Detach serializable provider facts from a value thrown by an adapter.
 * @param value - arbitrary value thrown during adapter dispatch or iteration.
 * @returns immutable provider-neutral facts suitable for a terminal finish chunk.
 * @internal
 */
function normalizeLlmFailure(value: unknown): LlmFailureSnapshot {
  const error =
    value instanceof Error
      ? value
      : new HarnessError(thrownMessage(value), 'UNKNOWN', { cause: value });
  const carried = ownFailureSnapshot(error);
  if (carried !== undefined && carried.code === ownErrorCode(error)) return carried;
  return Object.freeze({
    message: adapterErrorMessage(error),
    code: harnessErrorCode(error)
  });
}

/** Serializable provider-neutral failure facts carried by terminal chunks and LlmError. */
interface LlmFailureSnapshot {
  readonly message: string;
  readonly code: string;
  readonly status?: number;
  readonly retryCount?: number;
  readonly providerRetryAfterMs?: number;
  readonly requestId?: ProviderRequestId;
  readonly offloadImages?: number;
}

/** Render a non-Error throw without letting hostile coercion escape normalization. */
function thrownMessage(value: unknown): string {
  try {
    const message = String(value);
    return message.length > 0 ? message : 'LLM adapter failed';
  } catch {
    return 'LLM adapter failed';
  }
}

/** Read a foreign error's own data-backed `code` without invoking accessors. */
function ownErrorCode(error: Error): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** Snapshot an own data property without invoking an SDK-defined accessor. */
function ownFailureSnapshot(error: Error): LlmFailureSnapshot | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'failure');
    return descriptor !== undefined && 'value' in descriptor
      ? failureSnapshot(descriptor.value)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Validate and detach an arbitrary serializable failure payload. */
function failureSnapshot(value: unknown): LlmFailureSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    const candidate = value as {
      message?: unknown;
      code?: unknown;
      status?: unknown;
      retryCount?: unknown;
      providerRetryAfterMs?: unknown;
      requestId?: unknown;
      offloadImages?: unknown;
    };
    const message = candidate.message;
    const code = candidate.code;
    const status = candidate.status;
    const retryCount = candidate.retryCount;
    const providerRetryAfterMs = candidate.providerRetryAfterMs;
    const requestId = candidate.requestId;
    const offloadImages = candidate.offloadImages;
    if (
      typeof message !== 'string' ||
      message.length === 0 ||
      typeof code !== 'string' ||
      code.length === 0 ||
      (status !== undefined &&
        (typeof status !== 'number' ||
          !Number.isInteger(status) ||
          status < 100 ||
          status > 599)) ||
      (retryCount !== undefined &&
        (typeof retryCount !== 'number' || !Number.isSafeInteger(retryCount) || retryCount <= 0)) ||
      (providerRetryAfterMs !== undefined &&
        (typeof providerRetryAfterMs !== 'number' ||
          !Number.isFinite(providerRetryAfterMs) ||
          providerRetryAfterMs <= 0)) ||
      (requestId !== undefined && (typeof requestId !== 'string' || requestId.length === 0)) ||
      (offloadImages !== undefined &&
        (typeof offloadImages !== 'number' ||
          !Number.isSafeInteger(offloadImages) ||
          offloadImages <= 0))
    )
      return undefined;
    return Object.freeze({
      message,
      code,
      ...(status === undefined ? {} : { status }),
      ...(retryCount === undefined ? {} : { retryCount }),
      ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
      ...(requestId === undefined ? {} : { requestId: requestId as ProviderRequestId }),
      ...(offloadImages === undefined ? {} : { offloadImages })
    });
  } catch {
    return undefined;
  }
}

/** Read an SDK error message without letting an accessor replace the primary failure. */
function adapterErrorMessage(error: Error): string {
  try {
    const message = error.message;
    if (typeof message === 'string' && message.length > 0) return message;
  } catch {
    /* an SDK message getter threw; fall through to the neutral text */
  }
  return 'LLM adapter failed';
}

/** Trust only Harness-owned codes; third-party SDK codes are not our taxonomy. */
function harnessErrorCode(error: Error): string {
  return error instanceof HarnessError ? error.code : 'UNKNOWN';
}

// ---------------------------------------------------------------------------
// Content / image / file projection (KeeCo attachment references)
// ---------------------------------------------------------------------------

/**
 * The structural attachment-provider seam `resolveImageAttachmentAccess`
 * reads. KeeCo's attachment service composes this shape; the lookup is
 * opportunistic so this module never depends on it directly.
 */
export interface AttachmentPathProvider {
  imageHostPath(ref: ImageAttachmentRef): string | undefined;
  fileHostPath(ref: FileAttachmentRef): string | undefined;
}

/** The structural filesystem-provider seam mapping host paths into the execution world. */
export interface HostPathMapper {
  processPathFromHostPath(hostPath: string): string | undefined;
}

/**
 * Bridge one attachment provider's host object location into the mounted
 * tool execution world. The consumer supplies the current filesystem
 * provider's mapping without making attachment or model definitions depend on it.
 * @param attachments - provider that owns the normalized attachment object.
 * @param mapHostPath - map one absolute host path into the current tool execution world.
 * @param ref - durable normalized attachment reference.
 * @returns a read-only execution-world path, or undefined when either provider exposes no mapping.
 */
export function resolveImageAttachmentAccess(
  attachments: AttachmentPathProvider,
  mapHostPath: (hostPath: string) => string | undefined,
  ref: ImageAttachmentRef
): { readonlyPath: string } | undefined {
  const hostPath = attachments.imageHostPath(ref);
  if (hostPath === undefined) return undefined;
  const readonlyPath = mapHostPath(hostPath);
  return readonlyPath === undefined ? undefined : { readonlyPath };
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function imageIdentity(ref: ImageAttachmentRef): string {
  return `${quoted(ref.name)} (${ref.attachmentId})`;
}

/**
 * Suggested writable-copy extension for one media type. Unknown media types
 * contribute no suggestion (KeeCo's `mimeType` is a free string; the known
 * image set is closed).
 */
function imageExtension(mimeType: string): string {
  switch (mimeType) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    default:
      return '';
  }
}

/** Rendered metadata line for one normalized image copy; dimensions only when the decoder disclosed them. */
function normalizedAccessText(ref: ImageAttachmentRef, access: { readonlyPath: string }): string {
  const dimensions =
    ref.width !== undefined && ref.height !== undefined ? `${ref.width}x${ref.height}px, ` : '';
  const extension = imageExtension(ref.mimeType);
  const suggestion =
    extension === '' ? '' : ` Copy to a writable path ending in ${extension} before editing.`;
  return ` Normalized copy (read-only; may be resized or re-encoded): ${quoted(access.readonlyPath)} (${dimensions}${ref.mimeType}). Source dimensions, format, and byte size may differ.${suggestion}`;
}

/**
 * Stable text shown to a model that cannot accept one durable image reference.
 * @param ref - durable normalized attachment omitted from the request.
 * @returns deterministic text-only placeholder.
 */
export function textOnlyImageText(ref: ImageAttachmentRef): string {
  return `[image omitted because this model accepts text only; attachment ${ref.attachmentId}]`;
}

/**
 * Stable model-facing handle for one exact request image. Identity comes from
 * the occurrence's own durable reference: request versions are prepared per
 * attachment id, so one shared version may serve occurrences whose display
 * names differ.
 * @param ref - the occurrence's durable normalized attachment.
 * @param version - exact request-image dimensions shown beside the text.
 * @param access - optional path resolved for the current tool execution world.
 * @returns attachment handle and request-image dimensions.
 */
export function requestImageHandleText(
  ref: ImageAttachmentRef,
  version: { width: number; height: number },
  access: { readonlyPath: string } | undefined
): string {
  const preview = `Image ${imageIdentity(ref)}; request preview ${version.width}x${version.height}px.`;
  return access === undefined
    ? `${preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ.`
    : preview + normalizedAccessText(ref, access);
}

/**
 * Stable per-image placeholder for a request-limit omission.
 * @param ref - durable normalized attachment omitted from this request.
 * @param access - optional provider-resolved path for model tools.
 * @returns identity, normalized metadata, and the available recovery path.
 */
export function offloadedImageText(
  ref: ImageAttachmentRef,
  access: { readonlyPath: string } | undefined
): string {
  const identity = `image omitted to fit request image limits; ${imageIdentity(ref)}.`;
  if (access === undefined)
    return `[${identity} No local normalized image path is available; ask the user to attach it again if needed.]`;
  return `[${identity}${normalizedAccessText(ref, access)}]`;
}

/**
 * True when typed model content contains an image block. This is the one image
 * walk shared by every image policy (capability gating, text-only
 * serialization, compaction survey), so a consumer cannot silently diverge.
 * @param content - typed model content blocks.
 * @returns whether any block is an image.
 */
export function contentHasImage(content: readonly ContentBlock[]): boolean {
  return content.some((block) => block.type === 'image');
}

/**
 * True when typed model content contains a file block.
 * Reads current content on every call without retaining scan results.
 * @param content - typed model content blocks.
 * @returns whether any block is a file.
 */
export function contentHasFile(content: readonly ContentBlock[]): boolean {
  for (const block of content) if (block.type === 'file') return true;
  return false;
}

/**
 * Stable model-facing handle for one durable file reference: the address of
 * the verbatim stored copy and the instruction to read it on demand. This is
 * the only representation a provider ever receives for a file.
 * @param ref - durable verbatim file reference.
 * @param readonlyPath - execution-world path of the stored copy, when resolvable.
 * @returns deterministic handle text naming the file, its size, and its address.
 */
export function fileHandleText(ref: FileAttachmentRef, readonlyPath: string | undefined): string {
  const identity = `File ${quoted(ref.name)} (${ref.byteSize} bytes, attachment ${ref.attachmentId})`;
  if (readonlyPath === undefined)
    return `[${identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`;
  return `[${identity}: verbatim read-only copy saved at ${quoted(readonlyPath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`;
}

/** Replace every file occurrence with handle text. */
function replaceFilesWithHandles(
  blocks: readonly ContentBlock[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined
): ContentBlock[] {
  let next: ContentBlock[] | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'file') {
      next ??= blocks.slice(0, index);
      next.push({
        type: 'text',
        text: fileHandleText(block.attachment, resolvePath(block.attachment))
      });
      continue;
    }
    next?.push(block);
  }
  return next ?? (blocks as ContentBlock[]);
}

/**
 * Replace every durable file occurrence in one request with its handle text.
 * @param messages - complete request inputs.
 * @param resolvePath - execution-world read path of one file reference.
 * @returns the projected history; the original array when no message carries a file.
 */
export function projectFilesToText(
  messages: RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined
): RequestMessage[] {
  if (!messages.some((message) => contentHasFile(message.content))) return messages;
  return messages.map((message) => {
    const content = replaceFilesWithHandles(message.content, resolvePath);
    return content === message.content ? message : ({ ...message, content } as RequestMessage);
  });
}

/** Base64 length of raw image bytes, including padding. */
function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Visit every image occurrence of typed content in message order. */
function visitImageBlocks(
  content: readonly ContentBlock[],
  visit: (block: ImageBlock) => void
): void {
  for (const block of content) if (block.type === 'image') visit(block);
}

/** Replace every offloaded occurrence with its placeholder. */
function replaceOffloadedImages(
  blocks: readonly ContentBlock[],
  placeholder: (ref: ImageAttachmentRef) => string
): ContentBlock[] {
  let next: ContentBlock[] | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'image' && block.offloaded === true) {
      next ??= blocks.slice(0, index);
      next.push({ type: 'text', text: placeholder(block.attachment) });
      continue;
    }
    next?.push(block);
  }
  return next ?? (blocks as ContentBlock[]);
}

/**
 * Replace every `offloaded` image occurrence with its placeholder text.
 * @param messages - request history carrying the surface's offload marks.
 * @param placeholder - deterministic text for one durable image reference.
 * @returns the projected history.
 */
export function projectOffloadedImages(
  messages: RequestMessage[],
  placeholder: (ref: ImageAttachmentRef) => string
): RequestMessage[] {
  return messages.map((message) => {
    const content = replaceOffloadedImages(message.content, placeholder);
    return content === message.content ? message : ({ ...message, content } as RequestMessage);
  });
}

/**
 * Number of oldest retained image occurrences one route budget removes, in
 * whole count and byte quanta, once the budget is exceeded. The result depends
 * only on the represented lengths, so every route names the count the same
 * way.
 * @param lengths - represented byte length of every retained occurrence, oldest first.
 * @param budget - count/byte budgets and removal quanta; unbounded when absent.
 * @returns how many leading occurrences to offload.
 */
function offloadedImagePrefixCount(lengths: number[], budget: LlmImageRequestBudget): number {
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0);
  const excessCount =
    budget.maxImages === undefined ? 0 : Math.max(0, lengths.length - budget.maxImages);
  const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes);
  if (excessCount === 0 && excessBytes === 0) return 0;
  const countQuantum = budget.countQuantum ?? 1;
  const byteQuantum = budget.byteQuantum ?? 1;
  const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum;
  const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum;
  let count = 0;
  let removedBytes = 0;
  for (const imageBytes of lengths) {
    if (
      count >= removeCount &&
      (removeBytes === 0 ||
        (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes))
    )
      break;
    removedBytes += imageBytes;
    count += 1;
  }
  return count;
}

/**
 * Number of oldest retained occurrences a route must still offload before a
 * derived request fits its budget at the exact byte length the route sends;
 * zero when the request fits. A route fails with `IMAGE_OFFLOAD_REQUIRED`
 * carrying this count instead of offloading on its own.
 * @param messages - derived request history carrying the surface's `offloaded` marks.
 * @param budget - route representation, budgets, and removal quanta.
 * @param versionBytes - exact request-version byte length of one retained occurrence.
 * @returns how many more leading retained occurrences to offload.
 */
export function requiredImageOffload(
  messages: RequestMessage[],
  budget: LlmImageRequestBudget,
  versionBytes: (block: ImageBlock) => number
): number {
  const lengths: number[] = [];
  for (const message of messages)
    visitImageBlocks(message.content, (block) => {
      if (block.offloaded === true) return;
      const bytes = versionBytes(block);
      lengths.push(budget.representation === 'base64' ? base64Length(bytes) : bytes);
    });
  return offloadedImagePrefixCount(lengths, budget);
}

/** Replace every image occurrence for a text-only model. */
function replaceImagesForTextModel(blocks: readonly ContentBlock[]): ContentBlock[] {
  let next: ContentBlock[] | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'image') {
      next ??= blocks.slice(0, index);
      next.push({ type: 'text', text: textOnlyImageText(block.attachment) });
      continue;
    }
    next?.push(block);
  }
  return next ?? (blocks as ContentBlock[]);
}

/**
 * Replace every image occurrence with text-only placeholders for a route that
 * cannot accept images.
 * @param messages - complete request inputs.
 * @returns the projected history; the original array when no message carries an image.
 */
export function projectImagesForTextModel(messages: RequestMessage[]): RequestMessage[] {
  if (!messages.some((message) => contentHasImage(message.content))) return messages;
  return messages.map((message) => {
    const content = replaceImagesForTextModel(message.content);
    return content === message.content ? message : ({ ...message, content } as RequestMessage);
  });
}

function withoutDeveloperMessages(messages: RequestMessage[]): RequestMessage[] {
  const retained = messages.filter((message) => message.role !== 'developer');
  return retained.length === messages.length ? messages : retained;
}

function toolDeclarations(
  tools: ToolSchema[] | undefined,
  mode: ToolUpdate,
  history: ToolHistory
): Map<string, ToolSchema> {
  const declarations = new Map(history.tools.map((tool) => [tool.name, tool]));
  for (const update of history.updates)
    for (const tool of update.additions)
      if (!declarations.has(tool.name))
        declarations.set(tool.name, { ...tool, deferLoading: true });
  switch (mode) {
    case 'in-history':
      return declarations;
    case 'addition-only': {
      const activeNames = new Set(tools?.map((tool) => tool.name));
      for (const name of declarations.keys()) if (!activeNames.has(name)) declarations.delete(name);
      return declarations;
    }
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNever(mode, 'ToolUpdate');
  }
}

/**
 * Construct provider declarations from session-folded history without changing logged active tools.
 * Unsupported routes and incomplete history use current declarations without developer updates.
 * Explicitly deferred baseline tools become available only after their first retained addition.
 * @param messages - complete request inputs, or the prefix selected for an auxiliary call.
 * @param tools - currently active tool schemas.
 * @param toolUpdate - the resolved route's update mode.
 * @param history - immutable state folded from committed headers and developer messages.
 * @returns provider declarations and the corresponding filtered history.
 */
export function projectToolUpdates(
  messages: RequestMessage[],
  tools: ToolSchema[] | undefined,
  toolUpdate: ToolUpdate | undefined,
  history: ToolHistory | undefined
): { messages: RequestMessage[]; tools?: ToolSchema[] } {
  if (toolUpdate === undefined) {
    let immediateTools = tools;
    if (tools?.some((tool) => tool.deferLoading === true))
      immediateTools = tools.map(({ deferLoading: _loading, ...tool }) => tool);
    return {
      messages: withoutDeveloperMessages(messages),
      ...(immediateTools === undefined ? {} : { tools: immediateTools })
    };
  }
  if (history === undefined)
    return {
      messages: withoutDeveloperMessages(messages),
      ...(tools === undefined ? {} : { tools })
    };
  const messageIds = new Set(
    messages.flatMap((message) => (message.role === 'developer' ? [message.id] : []))
  );
  if (history.updates.some((update) => !messageIds.has(update.messageId)))
    return {
      messages: withoutDeveloperMessages(messages),
      ...(tools === undefined ? {} : { tools })
    };
  const declarations = toolDeclarations(tools, toolUpdate, history);
  const updateIds = new Set(history.updates.map((update) => update.messageId));
  const offered = new Set(
    history.tools.filter((tool) => !tool.deferLoading).map((tool) => tool.name)
  );
  const projectedMessages: RequestMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'developer') {
      projectedMessages.push(message);
      continue;
    }
    if (!updateIds.has(message.id)) continue;
    const content = message.content.filter((block) => {
      switch (block.type) {
        case 'tool-addition':
          if (!declarations.has(block.toolName) || offered.has(block.toolName)) return false;
          offered.add(block.toolName);
          return true;
        case 'tool-removal':
          if (toolUpdate !== 'in-history') return false;
          return offered.delete(block.toolName);
        default:
          return true;
      }
    });
    if (content.length === 0) continue;
    if (content.length === message.content.length) projectedMessages.push(message);
    else projectedMessages.push({ ...message, content } as RequestMessage);
  }
  return {
    messages:
      projectedMessages.length === messages.length &&
      projectedMessages.every((message, index) => message === messages[index])
        ? messages
        : projectedMessages,
    tools: [...declarations.values()]
  };
}

// ---------------------------------------------------------------------------
// Block assembler
// ---------------------------------------------------------------------------

/** One accumulating block under construction. */
interface BlockPartial {
  blockType: ContentBlock['type'];
  text: string;
  toolCallArguments: string;
  toolCallId?: ToolCallId;
  toolCallName?: string;
  block?: ContentBlock;
}

/**
 * Incrementally assembles raw {@link StreamChunk}s into complete
 * {@link ContentBlock}s and a final assistant message.
 *
 * The agent loop feeds it while logging raw chunks for replay fidelity, then
 * reads `blocks()` / `message()` / `usage` / `finish` once the stream ends,
 * or `interruptedBlocks()` when cancellation cut the stream short.
 *
 * Tolerant of delta-only protocols (no block-start/end); deltas arriving for
 * an index already closed by `block-end` are ignored (malformed stream) so a
 * misbehaving adapter cannot grow memory or corrupt a completed block.
 */
export class BlockAssembler {
  private readonly partials = new Map<number, BlockPartial>();
  private readonly order: number[] = [];
  private tokenUsage?: TokenUsage;
  private finishReason?: FinishReason;
  private replayEnvelope?: ReplayEnvelope;

  /**
   * Feed one chunk into the assembly state.
   * @param chunk - the next raw chunk, in stream order.
   */
  push(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'stream-reset':
        this.partials.clear();
        this.order.length = 0;
        return;
      case 'block-start':
        if (!this.partials.has(chunk.index)) {
          this.order.push(chunk.index);
          this.partials.set(chunk.index, {
            blockType: chunk.blockType,
            text: '',
            toolCallArguments: ''
          });
        }
        return;
      case 'text-delta':
      case 'reasoning-delta': {
        const partial = this.ensure(
          chunk.index,
          chunk.type === 'text-delta' ? 'text' : 'reasoning'
        );
        if (partial.block !== undefined) return;
        partial.text += chunk.text;
        return;
      }
      case 'tool-call-delta': {
        const partial = this.ensure(chunk.index, 'tool-call');
        if (partial.block !== undefined) return;
        partial.toolCallId = chunk.id;
        if (chunk.name !== undefined) partial.toolCallName = chunk.name;
        partial.toolCallArguments += chunk.argumentsDelta;
        return;
      }
      case 'block-end': {
        const partial = this.ensure(chunk.index, chunk.block.type);
        if (partial.block !== undefined) return;
        partial.block = chunk.block;
        return;
      }
      case 'usage':
        this.tokenUsage = chunk.usage;
        return;
      case 'finish':
        this.finishReason = chunk.reason;
        if (chunk.replayState !== undefined) this.replayEnvelope = chunk.replayState;
        return;
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(chunk, 'BlockAssembler.push');
    }
  }

  private ensure(index: number, blockType: ContentBlock['type']): BlockPartial {
    let partial = this.partials.get(index);
    if (partial === undefined) {
      partial = { blockType, text: '', toolCallArguments: '' };
      this.partials.set(index, partial);
      this.order.push(index);
    }
    return partial;
  }

  private assemble(partial: BlockPartial, index: number): ContentBlock {
    if (partial.block !== undefined) return partial.block;
    switch (partial.blockType) {
      case 'text':
        return { type: 'text', text: partial.text };
      case 'reasoning':
        return { type: 'reasoning', text: partial.text };
      case 'tool-call':
        return {
          type: 'tool-call',
          id: partial.toolCallId ?? ToolCallId(`call-${index}`),
          name: partial.toolCallName ?? '',
          arguments: partial.toolCallArguments
        };
      default:
        throw new Error(`cannot assemble incomplete block of type "${partial.blockType}"`);
    }
  }

  /** Invariant accessor: every index in `order` has a partial. */
  private mustGet(index: number): BlockPartial {
    const partial = this.partials.get(index);
    /* v8 ignore next -- order only contains indexes that created a partial */
    if (partial === undefined)
      throw new Error(`BlockAssembler invariant violated: no partial for index ${index}`);
    return partial;
  }

  /**
   * The one shared keep/drop decision over all seen blocks: max-token
   * truncation drops tool calls that cannot be executed safely. Emitted blocks
   * and replay metadata both derive from this result, so they cannot disagree.
   */
  private assembled(): { blocks: ContentBlock[]; replay: ReplayEnvelope | undefined } {
    const all = this.order.map((index) => this.assemble(this.mustGet(index), index));
    const kept =
      this.finish.kind === 'max-tokens'
        ? all.map((block) => block.type !== 'tool-call')
        : undefined;
    const blocks =
      kept === undefined ? all : all.filter((_block, position) => kept[position] === true);
    const envelope = this.replayEnvelope;
    if (envelope?.blocks === undefined) return { blocks, replay: envelope };
    if (envelope.blocks.length !== all.length) return { blocks, replay: undefined };
    return {
      blocks,
      replay:
        kept === undefined || blocks.length === all.length
          ? envelope
          : {
              response: envelope.response,
              blocks: envelope.blocks.filter((_block, position) => kept[position] === true)
            }
    };
  }

  /**
   * Assemble all blocks seen so far, in stream order.
   * @returns one block per seen index, except that max-token truncation drops
   *   tool calls that cannot be executed safely; an open block assembles from
   *   its accumulated deltas (an unknown block type never closed by `block-end` throws).
   */
  blocks(): ContentBlock[] {
    return this.assembled().blocks;
  }

  /**
   * Assemble the prefix an interrupted stream can safely finalize: closed and
   * open text/reasoning blocks with non-whitespace content, in stream order.
   * Tool calls are omitted because interruption precedes dispatch; retaining
   * one would require a fabricated result. Open unknown blocks are also omitted.
   * @returns the kept blocks; empty when nothing streamed before the interruption.
   */
  interruptedBlocks(): ContentBlock[] {
    return this.order
      .map((index) => {
        const partial = this.mustGet(index);
        const type = partial.block?.type ?? partial.blockType;
        if (type !== 'text' && type !== 'reasoning') return undefined;
        return this.assemble(partial, index);
      })
      .filter(
        (block): block is ContentBlock =>
          (block?.type === 'text' || block?.type === 'reasoning') && block.text.trim() !== ''
      );
  }

  /** Usage from the `usage` chunk; undefined until one arrives. */
  get usage(): TokenUsage | undefined {
    return this.tokenUsage;
  }

  /** Finish reason from the `finish` chunk; `{kind: 'stop'}` when the stream ended without one. */
  get finish(): FinishReason {
    return this.finishReason ?? { kind: 'stop' };
  }

  /**
   * Replay metadata from the terminal finish chunk, if any, with per-block
   * entries pruned in step with {@link blocks}. Undefined when the envelope's
   * entries do not align with the emitted blocks.
   */
  get replayState(): ReplayEnvelope | undefined {
    return this.assembled().replay;
  }

  /**
   * The assembled assistant message.
   * @param source - provider/model attribution (without the `kind` tag) for the assembled message.
   * @returns a frozen assistant-role message over `blocks()` (same open-block assembly rules).
   */
  message(source: Omit<ModelMessageSource, 'kind'>): AssistantMessage {
    return createAssistantMessage({
      content: this.blocks(),
      source
    });
  }
}

// ---------------------------------------------------------------------------
// Assistant stream: compact records, accumulator, readers, validators
// ---------------------------------------------------------------------------

/** One model chunk paired with its original Session timestamp. */
export interface TimedStreamChunk {
  readonly time: number;
  readonly chunk: StreamChunk;
}

/** Lossless compact records embedded in durable Assistant attempt events. */
export type AssistantStreamRecord =
  | {
      readonly type: 'text-chunks';
      readonly time0: number;
      readonly index: number;
      readonly dt: readonly number[];
      readonly texts: readonly string[];
    }
  | {
      readonly type: 'reasoning-chunks';
      readonly publicSummary?: true;
      readonly time0: number;
      readonly index: number;
      readonly dt: readonly number[];
      readonly texts: readonly string[];
    }
  | {
      readonly type: 'tool-call-chunks';
      readonly time0: number;
      readonly index: number;
      readonly dt: readonly number[];
      readonly id: ToolCallId;
      readonly name?: string;
      readonly args: readonly string[];
    }
  | {
      readonly type: 'chunk';
      readonly time: number;
      readonly chunk: StreamChunk;
    };

/** One packed delta run: every compact record except a raw `chunk`. */
export type AssistantStreamRun = Exclude<AssistantStreamRecord, { type: 'chunk' }>;

/**
 * Chunk types the accumulator never packs into runs, so every occurrence is a raw
 * `chunk` record. Delta types are excluded because their packed members are not raw chunks.
 */
export type RawStreamChunkType = Exclude<
  StreamChunk['type'],
  'text-delta' | 'reasoning-delta' | 'tool-call-delta'
>;

function safeTime(value: number): number {
  if (!Number.isSafeInteger(value))
    throw new TypeError(`Assistant stream time must be a safe integer, got ${String(value)}`);
  return value;
}

function safeIndex(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw new TypeError(`${label} index must be a non-negative safe integer`);
  return value;
}

function snapshotChunk(chunk: StreamChunk): StreamChunk {
  const snapshot = snapshotJsonValue(chunk);
  if (snapshot === undefined)
    throw new TypeError('Assistant stream chunk must be losslessly JSON-serializable');
  return snapshot as StreamChunk;
}

function safeGap(previous: number, next: number): number | undefined {
  const gap = next - previous;
  return Number.isSafeInteger(gap) && previous + gap === next ? gap : undefined;
}

/** The accumulator's mutable internal form; `lastTime` is stripped by {@link AssistantStreamAccumulator.snapshot}. */
type MutableAssistantStreamRecord =
  | {
      type: 'text-chunks';
      time0: number;
      index: number;
      dt: number[];
      texts: string[];
      lastTime: number;
    }
  | {
      type: 'reasoning-chunks';
      publicSummary?: true;
      time0: number;
      index: number;
      dt: number[];
      texts: string[];
      lastTime: number;
    }
  | {
      type: 'tool-call-chunks';
      time0: number;
      index: number;
      dt: number[];
      id: ToolCallId;
      name?: string;
      args: string[];
      lastTime: number;
    }
  | { type: 'chunk'; time: number; chunk: StreamChunk };

/** Incrementally compacts one attempt without retaining a second raw-chunk list. */
export class AssistantStreamAccumulator {
  private readonly records: MutableAssistantStreamRecord[] = [];

  /**
   * Add one timed chunk to the compact attempt stream.
   * @param value - model chunk and its original Session timestamp.
   * @returns a detached immutable copy for assembly and live publication.
   */
  push(value: TimedStreamChunk): TimedStreamChunk {
    const time = safeTime(value.time);
    const chunk = snapshotChunk(value.chunk);
    const timed = deepFreeze({ time, chunk });
    const previous = this.records.at(-1);
    switch (chunk.type) {
      case 'text-delta':
      case 'reasoning-delta': {
        safeIndex(chunk.index, chunk.type);
        if (typeof chunk.text !== 'string')
          throw new TypeError(`${chunk.type} text must be a string`);
        const type = chunk.type === 'text-delta' ? 'text-chunks' : 'reasoning-chunks';
        const publicSummary = chunk.type === 'reasoning-delta' && chunk.publicSummary === true;
        const gap =
          previous !== undefined && previous.type === type
            ? safeGap(previous.lastTime, time)
            : undefined;
        if (
          previous !== undefined &&
          previous.type === type &&
          (previous.type === 'reasoning-chunks' && previous.publicSummary === true) ===
            publicSummary &&
          previous.index === chunk.index &&
          gap !== undefined
        ) {
          previous.dt.push(gap);
          previous.texts.push(chunk.text);
          previous.lastTime = time;
        } else
          this.records.push({
            type,
            ...(publicSummary ? { publicSummary: true } : {}),
            time0: time,
            index: chunk.index,
            dt: [],
            texts: [chunk.text],
            lastTime: time
          });
        return timed;
      }
      case 'tool-call-delta': {
        safeIndex(chunk.index, chunk.type);
        if (typeof chunk.id !== 'string')
          throw new TypeError('tool-call-delta id must be a string');
        if (Object.hasOwn(chunk, 'name') && typeof chunk.name !== 'string')
          throw new TypeError('tool-call-delta name must be a string');
        if (typeof chunk.argumentsDelta !== 'string')
          throw new TypeError('tool-call-delta argumentsDelta must be a string');
        if (chunk.id.length === 0 || chunk.name === '') {
          this.records.push({ type: 'chunk', time, chunk });
          return timed;
        }
        const gap =
          previous?.type === 'tool-call-chunks' ? safeGap(previous.lastTime, time) : undefined;
        const sameName =
          previous?.type === 'tool-call-chunks' &&
          Object.hasOwn(previous, 'name') === Object.hasOwn(chunk, 'name') &&
          previous.name === chunk.name;
        if (
          previous?.type === 'tool-call-chunks' &&
          previous.index === chunk.index &&
          previous.id === chunk.id &&
          sameName &&
          gap !== undefined
        ) {
          previous.dt.push(gap);
          previous.args.push(chunk.argumentsDelta);
          previous.lastTime = time;
        } else {
          const name = Object.hasOwn(chunk, 'name') ? chunk.name : undefined;
          this.records.push({
            type: 'tool-call-chunks',
            time0: time,
            index: chunk.index,
            dt: [],
            id: chunk.id,
            ...(name !== undefined ? { name } : {}),
            args: [chunk.argumentsDelta],
            lastTime: time
          });
        }
        return timed;
      }
      case 'stream-reset':
      case 'block-start':
      case 'block-end':
      case 'usage':
      case 'finish':
        this.records.push({ type: 'chunk', time, chunk });
        return timed;
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        return assertNever(chunk, 'AssistantStreamAccumulator.push');
    }
  }

  /**
   * Return the current compact attempt stream.
   * @returns a detached immutable record list suitable for a durable event.
   */
  snapshot(): readonly AssistantStreamRecord[] {
    return deepFreeze(
      this.records.map((record) => {
        if (record.type === 'chunk') return { ...record };
        const { lastTime: _lastTime, ...durable } = record;
        if (durable.type === 'tool-call-chunks')
          return { ...durable, dt: [...durable.dt], args: [...durable.args] };
        return { ...durable, dt: [...durable.dt], texts: [...durable.texts] };
      })
    );
  }
}

/**
 * Expand compact records into the exact timed chunk sequence.
 * @param stream - compact records from one durable Assistant settlement.
 * @returns detached timed chunks with every original delta boundary preserved.
 * @throws {TypeError} when a record or reconstructed timestamp is invalid.
 */
export function expandAssistantStream(
  stream: readonly AssistantStreamRecord[]
): readonly TimedStreamChunk[] {
  const chunks: TimedStreamChunk[] = [];
  for (const candidate of stream) {
    const record = validateRecord(candidate);
    if (record.type === 'chunk') {
      chunks.push({ time: record.time, chunk: record.chunk });
      continue;
    }
    const members = record.type === 'tool-call-chunks' ? record.args : record.texts;
    const name =
      record.type === 'tool-call-chunks' && Object.hasOwn(record, 'name') ? record.name : undefined;
    let time = record.time0;
    for (let index = 0; index < members.length; index += 1) {
      if (index > 0) {
        const gap = record.dt[index - 1];
        /* v8 ignore next -- validateRun already proved dt has members.length - 1 entries. */
        if (gap === undefined) throw new TypeError(`${record.type} dt must contain safe integers`);
        time += gap;
      }
      let chunk: StreamChunk;
      if (record.type === 'text-chunks')
        chunk = { type: 'text-delta', index: record.index, text: members[index]! };
      else if (record.type === 'reasoning-chunks')
        chunk = {
          type: 'reasoning-delta',
          index: record.index,
          text: members[index]!,
          ...(record.publicSummary ? { publicSummary: true } : {})
        };
      else
        chunk = {
          type: 'tool-call-delta',
          index: record.index,
          id: record.id,
          ...(name !== undefined ? { name } : {}),
          argumentsDelta: members[index]!
        };
      chunks.push({ time, chunk });
    }
  }
  return chunks;
}

function hasNonWhitespace(text: string): boolean {
  return /\S/.test(text);
}

function blockIsVisible(block: ContentBlock): boolean {
  if (block.type === 'tool-call') return false;
  if (block.type === 'text' || block.type === 'reasoning') return hasNonWhitespace(block.text);
  return true;
}

/**
 * Whether one chunk carries the model's first output token for latency measurement.
 * @param chunk - any stream chunk.
 * @returns true for a non-empty text, reasoning, or tool-call arguments fragment and for
 *   every name-bearing tool-call delta; false for block, usage, and finish chunks.
 */
export function isTokenDelta(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text !== '';
    case 'tool-call-delta':
      return chunk.argumentsDelta !== '' || chunk.name !== undefined;
    default:
      return false;
  }
}

/**
 * Whether one chunk by itself contributes reader-visible transcript content.
 * Text and reasoning count only with non-whitespace content, streamed as a delta or
 * completed as a block; a block of any other kind counts at its start and its end,
 * except a tool call, which is protocol rather than content. Usage and finish never count.
 * @param chunk - any stream chunk.
 * @returns whether a transcript reader would see this chunk.
 */
export function isVisibleChunk(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return hasNonWhitespace(chunk.text);
    case 'block-start':
      return (
        chunk.blockType !== 'text' &&
        chunk.blockType !== 'reasoning' &&
        chunk.blockType !== 'tool-call'
      );
    case 'block-end':
      return blockIsVisible(chunk.block);
    default:
      return false;
  }
}

/**
 * Whether one chunk carries non-whitespace text, as a text delta or a completed text block.
 * Reasoning, tool calls, and other block kinds never count.
 * @param chunk - any stream chunk.
 * @returns whether the chunk contributes visible text.
 */
export function chunkHasVisibleText(chunk: StreamChunk): boolean {
  if (chunk.type === 'text-delta') return hasNonWhitespace(chunk.text);
  return (
    chunk.type === 'block-end' && chunk.block.type === 'text' && hasNonWhitespace(chunk.block.text)
  );
}

function firstRunMemberTime(
  run: AssistantStreamRun,
  predicate: (fragment: string) => boolean
): number | undefined {
  const fragments = run.type === 'tool-call-chunks' ? run.args : run.texts;
  let time = run.time0;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = run.dt[index - 1];
      /* v8 ignore next -- validated runs carry exactly members.length - 1 gaps. */
      if (gap === undefined) throw new TypeError(`${run.type} dt must contain safe integers`);
      time += gap;
    }
    if (predicate(fragments[index]!)) return time;
  }
  return undefined;
}

/**
 * Time of the first member of one packed run that {@link isTokenDelta} accepts: a
 * name-bearing tool-call run starts at its first member, otherwise the first non-empty fragment.
 * Stops scanning at that member.
 * @param run - one packed delta run.
 * @returns the member's reconstructed time, or undefined when no member qualifies.
 */
export function runFirstTokenTime(run: AssistantStreamRun): number | undefined {
  if (run.type === 'tool-call-chunks' && run.name !== undefined) return run.time0;
  return firstRunMemberTime(run, (fragment) => fragment !== '');
}

/**
 * Time of the first member of one packed run that {@link isVisibleChunk} accepts: the first
 * non-whitespace text or reasoning fragment. A tool-call run has none. Stops scanning at that member.
 * @param run - one packed delta run.
 * @returns the member's reconstructed time, or undefined when no member qualifies.
 */
export function runFirstVisibleTime(run: AssistantStreamRun): number | undefined {
  return run.type === 'tool-call-chunks' ? undefined : firstRunMemberTime(run, hasNonWhitespace);
}

/**
 * Time of the first token in one compact stream per {@link isTokenDelta}, read from the
 * records themselves and stopping at the first qualifying member.
 * @param stream - compact records from one durable Assistant settlement.
 * @returns the first token's time, or undefined when the stream carries no token.
 */
export function assistantStreamFirstTokenTime(
  stream: readonly AssistantStreamRecord[]
): number | undefined {
  for (const record of stream) {
    const time =
      record.type === 'chunk'
        ? isTokenDelta(record.chunk)
          ? record.time
          : undefined
        : runFirstTokenTime(record);
    if (time !== undefined) return time;
  }
  return undefined;
}

/**
 * Whether one compact stream carries any reader-visible content per {@link isVisibleChunk},
 * stopping at the first qualifying member.
 * @param stream - compact records from one durable Assistant settlement.
 * @returns whether a transcript reader would see anything from this stream.
 */
export function assistantStreamHasVisibleContent(
  stream: readonly AssistantStreamRecord[]
): boolean {
  return stream.some((record) =>
    record.type === 'chunk'
      ? isVisibleChunk(record.chunk)
      : runFirstVisibleTime(record) !== undefined
  );
}

/**
 * Whether one compact stream carries non-whitespace text per {@link chunkHasVisibleText},
 * stopping at the first qualifying member.
 * @param stream - compact records from one durable Assistant settlement.
 * @returns whether the stream contributes visible text.
 */
export function assistantStreamHasVisibleText(stream: readonly AssistantStreamRecord[]): boolean {
  return stream.some((record) =>
    record.type === 'text-chunks'
      ? record.texts.some(hasNonWhitespace)
      : record.type === 'chunk' && chunkHasVisibleText(record.chunk)
  );
}

/**
 * The last raw chunk of one never-packed type, scanning backwards and stopping at the first hit.
 * @param stream - compact records from one durable Assistant settlement.
 * @param type - chunk type that only appears as a raw record.
 * @returns the stream's final chunk of that type, or undefined when it has none.
 */
export function lastAssistantStreamChunk<T extends RawStreamChunkType>(
  stream: readonly AssistantStreamRecord[],
  type: T
): Extract<StreamChunk, { type: T }> | undefined {
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (record !== undefined && record.type === 'chunk' && record.chunk.type === type)
      return record.chunk as Extract<StreamChunk, { type: T }>;
  }
  return undefined;
}

/**
 * Every raw chunk of one never-packed type, in stream order.
 * @param stream - compact records from one durable Assistant settlement.
 * @param type - chunk type that only appears as a raw record.
 * @returns the matching chunks; empty when the stream has none.
 */
export function assistantStreamChunks<T extends RawStreamChunkType>(
  stream: readonly AssistantStreamRecord[],
  type: T
): readonly Extract<StreamChunk, { type: T }>[] {
  const chunks: Extract<StreamChunk, { type: T }>[] = [];
  for (const record of stream)
    if (record.type === 'chunk' && record.chunk.type === type)
      chunks.push(record.chunk as Extract<StreamChunk, { type: T }>);
  return chunks;
}

/**
 * Every streamed text-delta fragment joined in stream order; reasoning and tool-call fragments are excluded.
 * @param stream - compact records from one durable Assistant settlement.
 * @returns the joined text, empty when the stream carries no text delta.
 */
export function joinAssistantStreamText(stream: readonly AssistantStreamRecord[]): string {
  const parts: string[] = [];
  for (const record of stream)
    if (record.type === 'text-chunks') parts.push(record.texts.join(''));
    else if (record.type === 'chunk' && record.chunk.type === 'text-delta')
      parts.push(record.chunk.text);
  return parts.join('');
}

/**
 * Feed one compact stream into a {@link BlockAssembler} without materializing members.
 * Each run contributes one delta carrying its joined fragments, which assembles the same
 * blocks as the original per-member deltas because assembly only concatenates them;
 * raw chunks are pushed as recorded. The records are trusted, not validated: validate a
 * stream read at a durable boundary with {@link expandAssistantStream} first.
 * @param stream - compact records from one durable Assistant settlement.
 * @param assembler - assembler to feed; a fresh one by default.
 * @returns the same assembler after every record was pushed.
 */
export function assembleAssistantStream(
  stream: readonly AssistantStreamRecord[],
  assembler = new BlockAssembler()
): BlockAssembler {
  for (const record of stream)
    switch (record.type) {
      case 'chunk':
        assembler.push(record.chunk);
        break;
      case 'text-chunks':
        assembler.push({ type: 'text-delta', index: record.index, text: record.texts.join('') });
        break;
      case 'reasoning-chunks':
        assembler.push({
          type: 'reasoning-delta',
          ...(record.publicSummary ? { publicSummary: true } : {}),
          index: record.index,
          text: record.texts.join('')
        });
        break;
      case 'tool-call-chunks':
        assembler.push({
          type: 'tool-call-delta',
          index: record.index,
          id: record.id,
          ...(record.name === undefined ? {} : { name: record.name }),
          argumentsDelta: record.args.join('')
        });
        break;
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(record, 'assembleAssistantStream');
    }
  return assembler;
}

function validateRecord(value: AssistantStreamRecord): AssistantStreamRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Assistant stream record must be an object');
  const record = value;
  switch (record.type) {
    case 'text-chunks':
    case 'reasoning-chunks': {
      const keys = ['type', 'time0', 'index', 'dt', 'texts'];
      if (record.type === 'reasoning-chunks' && record.publicSummary === true)
        keys.push('publicSummary');
      exactKeys(record, keys, record.type);
      const texts = stringArray(record.texts, `${record.type} texts`);
      if (texts.length === 0) throw new TypeError(`${record.type} texts must be non-empty`);
      validateRun(record, texts.length, record.type);
      return record;
    }
    case 'tool-call-chunks': {
      exactKeys(
        record,
        Object.hasOwn(record, 'name')
          ? ['type', 'time0', 'index', 'dt', 'id', 'name', 'args']
          : ['type', 'time0', 'index', 'dt', 'id', 'args'],
        record.type
      );
      const args = stringArray(record.args, 'tool-call-chunks args');
      if (args.length === 0) throw new TypeError('tool-call-chunks args must be non-empty');
      if (typeof record.id !== 'string' || record.id.length === 0)
        throw new TypeError('tool-call-chunks id must be a non-empty string');
      if (
        record.name !== undefined &&
        (typeof record.name !== 'string' || record.name.length === 0)
      )
        throw new TypeError('tool-call-chunks name must be a non-empty string');
      validateRun(record, args.length, record.type);
      return record;
    }
    case 'chunk': {
      exactKeys(record, ['type', 'time', 'chunk'], 'chunk');
      const time = safeTime(record.time);
      if (typeof record.chunk !== 'object' || record.chunk === null || Array.isArray(record.chunk))
        throw new TypeError('Assistant stream raw chunk must be a lossless JSON object');
      let chunk: StreamChunk;
      try {
        chunk = snapshotChunk(record.chunk);
      } catch (error) {
        throw new TypeError('Assistant stream raw chunk must be a lossless JSON object', {
          cause: error
        });
      }
      return deepFreeze({ type: 'chunk', time, chunk });
    }
    default:
      throw new TypeError(
        `Unsupported Assistant stream record ${JSON.stringify((record as { type?: unknown }).type)}`
      );
  }
}

function validateRun(record: AssistantStreamRun, members: number, label: string): void {
  safeTime(record.time0);
  safeIndex(record.index, label);
  if (!Array.isArray(record.dt) || record.dt.some((value) => !Number.isSafeInteger(value)))
    throw new TypeError(`${label} dt must contain safe integers`);
  if (record.dt.length !== members - 1)
    throw new TypeError(`${label} dt length must be one less than its members`);
  let time = record.time0;
  for (const gap of record.dt) {
    time += gap;
    if (!Number.isSafeInteger(time))
      throw new TypeError(`${label} member times must stay safe integers`);
  }
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((member) => typeof member !== 'string'))
    throw new TypeError(`${label} must be a string array`);
  return value;
}

function exactKeys(record: object, keys: string[], label: string): void {
  if (
    Object.keys(record).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(record, key))
  )
    throw new TypeError(`${label} Assistant stream record must contain exactly ${keys.join(', ')}`);
}

// ---------------------------------------------------------------------------
// LlmError and credential diagnosis
// ---------------------------------------------------------------------------

/** Structured provider facts and cause accepted by {@link LlmError}. */
export interface LlmErrorOptions extends ErrorOptions {
  /** Valid HTTP status observed at the provider boundary. */
  status?: number;
  retryCount?: number;
  /** Positive finite provider-requested delay in milliseconds. */
  providerRetryAfterMs?: number;
  /** Non-empty opaque provider request id. */
  requestId?: ProviderRequestId;
  /** Positive count of additional oldest retained image occurrences to offload; only with `IMAGE_OFFLOAD_REQUIRED`. */
  offloadImages?: number;
}

/** Dispatch was not admitted. The current input remains unresolved for recovery. */
export class LlmDispatchBlockedError extends Error {
  override readonly name = 'LlmDispatchBlockedError';
}

/** A host permits rebuilding this unsent input; the opaque token grants no
 * provider retry and must be validated by that host on the next request. */
export class LlmInputRefreshRequired extends LlmDispatchBlockedError {
  constructor(
    readonly continuation: object,
    options?: ErrorOptions
  ) {
    super('model_input_refresh_required', options);
  }
}

/** A settled, output-free failure may be retried only after a host-owned
 * durable reduction. Provider strings and replayed finish chunks grant nothing. */
export class LlmContextRecoveryRequired extends Error {
  constructor(
    message: string,
    readonly reduce: (signal: AbortSignal) => Promise<boolean>,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

/**
 * Typed error for LLM-related failures. Extends {@link HarnessError}, so the
 * `code` string (e.g. `RATE_LIMIT`, `NO_ADAPTER`) is shared taxonomy.
 */
export class LlmError extends HarnessError {
  /** Serializable facts retained beside this live Error. */
  readonly failure: LlmFailureSnapshot;

  /**
   * @param message - non-empty human-readable failure summary.
   * @param code - non-empty stable provider-neutral machine code.
   * @param options - optional cause and validated serializable provider facts.
   */
  constructor(message: string, code: string, options?: LlmErrorOptions) {
    if (typeof message !== 'string' || message.length === 0)
      throw new Error('LlmError message must be a non-empty string');
    if (typeof code !== 'string' || code.length === 0)
      throw new Error('LlmError code must be a non-empty string');
    if (
      options?.status !== undefined &&
      (!Number.isInteger(options.status) || options.status < 100 || options.status > 599)
    )
      throw new Error('LlmError status must be an integer from 100 through 599');
    if (
      options?.retryCount !== undefined &&
      (!Number.isSafeInteger(options.retryCount) || options.retryCount <= 0)
    )
      throw new Error('LlmError retryCount must be a positive safe integer');
    if (
      options?.providerRetryAfterMs !== undefined &&
      (!Number.isFinite(options.providerRetryAfterMs) || options.providerRetryAfterMs <= 0)
    )
      throw new Error('LlmError providerRetryAfterMs must be a positive finite number');
    if (
      options?.requestId !== undefined &&
      (typeof options.requestId !== 'string' || options.requestId.length === 0)
    )
      throw new Error('LlmError requestId must be a non-empty string');
    if (
      options?.offloadImages !== undefined &&
      (!Number.isSafeInteger(options.offloadImages) || options.offloadImages <= 0)
    )
      throw new Error('LlmError offloadImages must be a positive safe integer');
    super(message, code, options);
    this.name = 'LlmError';
    this.failure = Object.freeze({
      message,
      code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.retryCount === undefined ? {} : { retryCount: options.retryCount }),
      ...(options?.providerRetryAfterMs === undefined
        ? {}
        : { providerRetryAfterMs: options.providerRetryAfterMs }),
      ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages })
    });
  }
}

/**
 * Accept one supplied credential, or refuse it as unusable.
 *
 * A stored key arrives from the credentials seam already carrying surrounding
 * whitespace, so trimming is silent. Anything else fails here rather than
 * inside `fetch`, whose ByteString refusal names a UTF-16 code point instead
 * of the setting to change. The key never enters the message: `ref` names
 * where to fix it, and echoing any part of a secret into a log or a UI is the
 * failure this diagnosis avoids.
 *
 * KeeCo deviation: credentials for model routes live in the model-gateway
 * database, so the diagnostic names the credential reference (`ref`) and never
 * the upstream product's settings page.
 * @param raw - the credential exactly as supplied.
 * @param pkg - the refusing package name, prefixed to the diagnostic.
 * @param ref - the credential reference the value resolved through.
 * @returns the trimmed, usable key.
 */
export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw);
  if (checked.ok) return checked.value;
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the credential record it names stores it) or supply it through the launching environment`
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the credential record it names stores it)`,
    'INVALID_CREDENTIAL'
  );
}

// ---------------------------------------------------------------------------
// Image request pricing
// ---------------------------------------------------------------------------

/** One image occurrence's provider-side price split. */
export interface LlmImageRequestPrice {
  /** Provider visual tokens for the retained request image; 0 when only text represents this occurrence. */
  visualTokens: number;
  /** Model-visible text sent for this occurrence, to be priced by the caller's text estimator. */
  text: string;
}

/** Provider-owned pricing projection for one exact model route. */
export interface LlmImageRequestPricing {
  /**
   * Price every image occurrence of one request projection.
   * @param images - surface image blocks in request order, one entry per occurrence; an `offloaded` block
   *   is priced as its placeholder text.
   * @returns one price per occurrence, aligned by index with `images`.
   */
  priceImages(images: readonly ImageBlock[]): readonly LlmImageRequestPrice[];
}

/** Route-owned request-image budget with removal quanta. */
export interface LlmImageRequestBudget {
  /** Whether the route accounts raw file bytes or inline base64 length. */
  representation: 'raw' | 'base64';
  /** Accumulated represented image bytes the route accepts; absent leaves bytes unbounded. */
  maxBytes?: number;
  /** Image occurrences the route accepts; absent leaves the count unbounded. */
  maxImages?: number;
  /** Represented bytes removed as one deterministic advance step; absent removes the minimum. */
  byteQuantum?: number;
  /** Occurrences removed as one deterministic advance step; absent removes the minimum. */
  countQuantum?: number;
}

// ---------------------------------------------------------------------------
// Configurable-provider directory and model discovery
// ---------------------------------------------------------------------------

/** One declared configurable provider route. */
export interface LlmConfigurableProvider {
  /** Provider route key this entry activates when configured. */
  provider: string;
  /** Human-readable provider name for configuration surfaces. */
  displayName: string;
  /** User-settings namespace whose section configures this provider. */
  settingsNs: string;
  /**
   * Path from that namespace's section root to this provider's profile
   * object; empty when the whole section is the profile.
   */
  settingsPath: readonly string[];
  /**
   * Whether the owning adapter knows this route only because configuration
   * declared it — a gateway or self-hosted server it ships nothing about.
   * Absent means the adapter draws no such distinction; false means it does
   * and this route is one of its own. Only the adapter can answer: a stored
   * profile is how a user-added route AND a corrected shipped one both look
   * from outside.
   */
  declared?: boolean;
  /** Configuration diagnostic for repair; unaffected models may remain serviceable. */
  error?: string;
}

/** One draft endpoint interrogation request. */
export interface LlmModelDiscoveryRequest {
  /**
   * Route the draft is editing, when it edits an existing one. A route whose
   * adapter already knows its models answers from that knowledge instead of
   * asking the endpoint — the adapter's own registry is the better answer, and
   * it costs no network call.
   */
  provider?: string;
  /**
   * Endpoint to interrogate. Optional because a route the adapter already
   * describes needs none; a route it does not must supply one.
   */
  baseURL?: string;
  /** Wire protocol the endpoint speaks, when the draft names one. */
  api?: string;
  /** Credential for this interrogation alone; the harness never stores it. */
  apiKey?: string;
}

/** One endpoint-advertised model candidate. */
export interface LlmDiscoveredModel {
  /** Model id the endpoint accepts. */
  id: string;
  /** Human-readable name when the endpoint supplies one. */
  name?: string;
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number;
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number;
  /** Accepted input types when disclosed by the catalog or endpoint; absent means unknown. */
  inputModalities?: readonly ModelModality[];
}

/** One registered endpoint interrogation offer. */
type ModelDiscovery = (
  request: LlmModelDiscoveryRequest,
  signal?: AbortSignal
) => Promise<readonly LlmDiscoveredModel[]>;

// ---------------------------------------------------------------------------
// Adapter contract and prepared calls
// ---------------------------------------------------------------------------

/** One model call whose config and adapter registration were resolved together. */
export interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig;
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy;
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext;
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[];
  /** Exact model system prompt update mode captured with the adapter dispatch generation. */
  readonly systemPromptUpdate?: SystemPromptUpdate;
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate;
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults;
  /**
   * Dispatch this call once through the registration captured during
   * preparation. The request's call-config fields must match {@link config};
   * reuse or mismatch fails with `INVALID_PREPARED_CALL`.
   * @param options - fully assembled request carrying the prepared config.
   * @returns the chunk stream, including the `llm/stream` waterfall.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

/** One adapter-owned model-resolution generation bound to its eventual stream call. */
export interface PreparedAdapterCall {
  /** Promises to await the host's entry transaction before calling a model client. */
  readonly inputEntryProtocol?: 'native-model-entry-v1';
  /** Exact model metadata from the same adapter generation as {@link stream}. */
  readonly model: LlmResolvedModelInfo;
  /** Dispatch through that generation without re-reading dynamic connection facts. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

/**
 * Provider-wire adapter for the harness message and stream vocabulary. Register implementations
 * with `ctx.llm.registerAdapter(providers, adapter)`. Every provider HTTP request must include
 * `attributionHeaders()`; prove the headers are added in the wire request or library header hook.
 */
export abstract class LlmAdapter {
  /**
   * Describe one provider route owned by this adapter.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @returns detached display metadata whose id must equal `provider`.
   */
  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider };
  }

  /**
   * Return the provider-owned retry policy captured with this route.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @returns a resolved policy, or `undefined` to use the normal defaults.
   */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined;
  }

  /**
   * Resolve provider-side request-image pricing for one exact model route.
   * The default declares none, so consumers fall back to their own neutral
   * estimate. Implementations must answer synchronously without I/O; the
   * token meter resolves this per measurement.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @param _model - exact model id passed to `GenerateOptions.model`.
   * @returns route-owned image pricing, or `undefined` when the route declares none.
   */
  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined;
  }

  /**
   * List models this adapter can currently advertise for one owned provider.
   * Core routing accepts unlisted model ids; catalog-driven entry points such
   * as the GUI may require membership. Adapters used there must advertise
   * their available models; the base empty catalog offers no GUI selection.
   * @param _provider - one provider route owned by this adapter.
   * @returns discoverable models in adapter-preferred order.
   */
  listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([]);
  }

  /**
   * Resolve all metadata available for one exact model. This query is
   * independent of the advisory catalog and does not validate request routing.
   * @param provider - one provider route owned by this adapter.
   * @param model - exact model id passed to `GenerateOptions.model`.
   * @param _signal - cancellation for this exact-model lookup; asynchronous
   *   implementations must settle promptly after it aborts.
   * @returns provider/model identity plus any context, call-default, and reasoning metadata.
   */
  resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model });
  }

  /**
   * Bind exact model metadata and the eventual request dispatch to one adapter generation.
   * Dynamic adapters override this so settings changes between preparation and
   * dispatch cannot combine one generation's capabilities with another's endpoint.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param signal - cancellation for model resolution.
   * @returns model metadata and a one-generation stream entry point.
   */
  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal
  ): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options)
    };
  }

  /**
   * Stream one model call as raw chunks. The only required method.
   * @param options - the fully-assembled request; implementations must honor `options.signal`.
   * @returns the chunk stream, obeying the adapter contract documented on `StreamChunk`.
   */
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

/**
 * What {@link LlmRuntime.registerAdapter} returns: the disposer, plus an
 * atomic route replacement for the same adapter instance.
 */
export interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void;
  /**
   * Replace this registration's routes with `providers`, optionally replacing
   * its adapter for future calls. Already admitted streams keep their adapter. The candidate set is validated in full first — a
   * conflict with another adapter, an invalid name, or bad provider metadata
   * throws and leaves the current routes untouched — and the swap itself is
   * one synchronous section, so no request can observe a gap. An empty array
   * is legal here (a settings section that emptied holds zero routes while
   * staying registered), unlike an empty initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been released: its routes are gone and its disposer has already run,
   * so anything registered afterwards would have no owner left to release it.
   * @param providers - the complete next route set for this registration.
   */
  replace(providers: string[], adapter?: LlmAdapter, boundNamespace?: string | null): void;
}

/**
 * A live configurable-provider registration, disposable and atomically
 * replaceable — the directory counterpart of {@link AdapterRegistrationHandle}.
 */
export interface DirectoryRegistrationHandle {
  /** Withdraw every entry this registration currently holds. */
  (): void;
  /**
   * Replace this registration's entries with `entries`. The candidate set is
   * validated in full first — an entry another registration already declares,
   * a duplicate within the set, or invalid metadata throws and leaves the
   * current entries untouched — and the swap is one synchronous section, so no
   * reader observes a gap. An empty array is legal here, unlike an empty
   * initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been disposed.
   */
  replace(entries: readonly LlmConfigurableProvider[]): void;
}

// ---------------------------------------------------------------------------
// Runtime service
// ---------------------------------------------------------------------------

/** One committed adapter route registration. */
interface AdapterRegistration {
  readonly adapter: LlmAdapter;
  readonly provider: LlmProviderInfo;
  readonly retryPolicy: ResolvedRetryPolicy;
}

/** Directory storage form: a detached entry with a mutable path copy. */
interface StoredDirectoryEntry {
  provider: string;
  displayName: string;
  settingsNs: string;
  settingsPath: string[];
  declared?: boolean;
  error?: string;
}

/** The registration-bound dispatch state carried through `streamWithRegistration`. */
interface PreparedDispatch {
  readonly registration: AdapterRegistration;
  readonly config: LlmCallConfig;
  readonly modelInfo: LlmResolvedModelInfo;
  readonly dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
}

/** One resolved call against an already-bound exact model result. */
interface ResolvedCall {
  config: LlmCallConfig;
  context?: LlmModelContext;
  modelInfo: LlmResolvedModelInfo;
}

/** Detach one prepared call config across the lossless-JSON boundary (repo convention). */
function freezeCallConfig(config: LlmCallConfig): LlmCallConfig {
  const detached = snapshotJsonValue(config);
  if (detached === undefined || typeof detached !== 'object' || Array.isArray(detached))
    throw new LlmError(
      'prepared LLM call config must be a lossless JSON object',
      'INVALID_PREPARED_CALL'
    );
  return deepFreeze(detached) as unknown as LlmCallConfig;
}

/** Convert one adapter throw into the stream protocol's terminal outcome. */
const adapterFailureCauses = new WeakMap<object, unknown>();

/** Original in-process adapter failure, never reconstructed from provider text
 * or persisted in a replayed terminal. Admission owners may inspect its type. */
export function adapterFailureCause(chunk: StreamChunk): unknown {
  return adapterFailureCauses.get(chunk);
}

function adapterFailureChunk(
  error: unknown,
  signal: AbortSignal | undefined
): Extract<StreamChunk, { type: 'finish' }> {
  const failure = normalizeLlmFailure(error);
  const chunk: Extract<StreamChunk, { type: 'finish' }> = {
    type: 'finish',
    reason:
      signal?.aborted || failure.code === 'ABORTED'
        ? {
            kind: 'aborted',
            failure
          }
        : {
            kind: 'error',
            failure
          }
  };
  adapterFailureCauses.set(chunk, error);
  return chunk;
}

/** Require one chunk index to be a non-negative safe integer (inlined stream invariant). */
function validateIndex(index: number, fail: (message: string) => never): void {
  if (!Number.isSafeInteger(index) || index < 0)
    fail(`LLM stream block index must be a non-negative safe integer, got ${String(index)}`);
}

/** Require a delta to address an open block of its matching type (inlined stream invariant). */
function validateDelta(
  open: Map<number, string>,
  index: number,
  expected: string,
  fail: (message: string) => never
): void {
  validateIndex(index, fail);
  const actual = open.get(index);
  if (actual !== expected)
    fail(
      `${expected} delta at index ${index} requires an open ${expected} block, got ${String(actual)}`
    );
}

/** Wrap one provider stream and enforce its grammar as chunks are consumed (inlined stream invariant). */
async function* validateLlmStream(
  source: AsyncIterable<StreamChunk>,
  fail: (message: string) => never
): AsyncIterable<StreamChunk> {
  const open = new Map<number, string>();
  let usageSeen = false;
  let finished = false;
  for await (const chunk of source) {
    if (finished) fail(`LLM stream emitted ${chunk.type} after terminal finish`);
    switch (chunk.type) {
      case 'stream-reset':
        if (usageSeen) fail('LLM stream reset after usage');
        open.clear();
        break;
      case 'block-start':
        validateIndex(chunk.index, fail);
        if (open.has(chunk.index)) fail(`LLM stream repeated block-start index ${chunk.index}`);
        open.set(chunk.index, chunk.blockType);
        break;
      case 'text-delta':
        validateDelta(open, chunk.index, 'text', fail);
        break;
      case 'reasoning-delta':
        validateDelta(open, chunk.index, 'reasoning', fail);
        break;
      case 'tool-call-delta':
        validateDelta(open, chunk.index, 'tool-call', fail);
        break;
      case 'block-end': {
        validateIndex(chunk.index, fail);
        const blockType = open.get(chunk.index);
        if (blockType === undefined)
          fail(`LLM stream block-end index ${chunk.index} has no open block`);
        if (chunk.block.type !== blockType)
          fail(
            `LLM stream block-end index ${chunk.index} closes ${chunk.block.type}, expected ${blockType}`
          );
        open.delete(chunk.index);
        break;
      }
      case 'usage':
        if (usageSeen) fail('LLM stream emitted usage more than once');
        usageSeen = true;
        break;
      case 'finish':
        if (open.size > 0 && chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted')
          fail(`LLM stream finished with ${open.size} open block(s)`);
        finished = true;
        break;
    }
    yield chunk;
  }
  if (!finished) fail('LLM stream ended without a terminal finish chunk');
}

/**
 * The `llm` service: an adapter registry plus a streaming model-call
 * API, interceptable via the `llm/stream` waterfall.
 */
export class LlmRuntime extends Service {
  private readonly adapters = new Map<string, AdapterRegistration>();
  private readonly boundAdapters = new Map<string, () => LlmAdapter>();
  private readonly directory = new Map<string, StoredDirectoryEntry>();
  private readonly discoveries = new Map<string, ModelDiscovery>();

  constructor(ctx: Context) {
    super(ctx, 'llm');
    // Inlined upstream invariant companion: grammar validation wraps every
    // provider stream outermost (fail at consumption, not at registration).
    ctx.on(
      'llm/stream',
      (_options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) =>
        validateLlmStream(next(), (message) => {
          throw new HarnessError(message, 'INVARIANT');
        }),
      { global: true, prepend: true }
    );
  }

  /** Notify topology observers without letting one broken listener veto the commit. */
  private emitAdaptersUpdated(): void {
    let invariantFailure: Error | undefined;
    for (const listener of this.ctx.events.dispatch('emit', ['llm/adapters-updated'])) {
      try {
        const returned = (listener as () => unknown)();
        if (
          returned !== null &&
          typeof returned === 'object' &&
          typeof (returned as { then?: unknown }).then === 'function'
        )
          Promise.resolve(returned).then(undefined, (error: unknown) => {
            this.warnAdaptersListenerFailure(error);
          });
      } catch (error) {
        if (error instanceof HarnessError && error.code === 'INVARIANT') {
          invariantFailure ??= error;
          continue;
        }
        this.warnAdaptersListenerFailure(error);
      }
    }
    // Inlined upstream invariant companion: every listed provider must keep a
    // readable registration at each commit point.
    for (const provider of this.listProviders()) {
      try {
        this.providerRetryPolicy(provider.id);
      } catch (error) {
        invariantFailure ??= new HarnessError(
          `llm registry invariant violated: provider "${provider.id}" listed without a readable registration`,
          'INVARIANT',
          { cause: error }
        );
      }
    }
    if (invariantFailure !== undefined) throw invariantFailure;
  }

  /** Contained-listener diagnostic shared by the sync and async failure paths. */
  private warnAdaptersListenerFailure(error: unknown): void {
    this.ctx.logger.warn('llm: an llm/adapters-updated listener failed');
    this.ctx.logger.warn(error);
  }

  /**
   * Register an adapter for the given provider routes. Throws `LlmError` with code
   * `DUPLICATE_ADAPTER` if any provider already has an adapter (all-or-nothing).
   * Disposed with the fiber.
   * @param providers - every provider route this adapter should serve.
   * @param adapter - the adapter that streams calls for those providers.
   * @returns the disposer, carrying {@link AdapterRegistrationHandle.replace}.
   */
  registerAdapter(
    providers: string[],
    adapter: LlmAdapter,
    boundNamespace?: string
  ): AdapterRegistrationHandle {
    const owned = new Set<string>();
    const current = () => adapter;
    let namespace: string | null = null;
    let released = false;
    const replace = (next: string[], replacement = adapter, nextNamespace = namespace) => {
      if (released)
        throw new LlmError(
          'a disposed adapter registration cannot replace its routes',
          'REGISTRATION_DISPOSED'
        );
      if (nextNamespace !== null && nextNamespace !== namespace) {
        if (!/^[a-z][a-z0-9-]*:$/.test(nextNamespace))
          throw new LlmError('invalid bound adapter namespace', 'INVALID_ADAPTER');
        if (
          this.boundAdapters.has(nextNamespace) ||
          [...this.adapters.keys()].some((id) => id.startsWith(nextNamespace) && !owned.has(id))
        )
          throw new LlmError('unavailable bound adapter namespace', 'DUPLICATE_ADAPTER');
      }
      const candidate = this.prepareRoutes(next, replacement, owned, current);
      const previousAdapter = adapter;
      const previousNamespace = namespace;
      if (namespace) this.boundAdapters.delete(namespace);
      namespace = nextNamespace;
      if (namespace) this.boundAdapters.set(namespace, current);
      adapter = replacement;
      try {
        this.commitRoutes(owned, candidate);
      } catch (error) {
        adapter = previousAdapter;
        if (namespace) this.boundAdapters.delete(namespace);
        namespace = previousNamespace;
        if (namespace) this.boundAdapters.set(namespace, current);
        throw error;
      }
    };
    const dispose = this.ctx.effect(
      function* (this: LlmRuntime) {
        if (providers.length === 0 && !boundNamespace)
          throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER');
        replace(providers, adapter, boundNamespace ?? null);
        yield () => {
          released = true;
          if (namespace) this.boundAdapters.delete(namespace);
          for (const provider of owned) this.adapters.delete(provider);
          owned.clear();
          this.emitAdaptersUpdated();
        };
      }.bind(this),
      'llm.registerAdapter()'
    );
    const handle = (() => void dispose()) as AdapterRegistrationHandle;
    handle.replace = replace;
    return handle;
  }

  /**
   * Validate one candidate route set for `adapter`, treating routes this
   * registration already holds as available. Nothing is mutated: a rejected
   * candidate leaves the registry exactly as it was.
   */
  private prepareRoutes(
    providers: string[],
    adapter: LlmAdapter,
    owned: Set<string>,
    owner: () => LlmAdapter
  ): AdapterRegistration[] {
    const unique = new Set<string>();
    const registrations: AdapterRegistration[] = [];
    for (const provider of providers) {
      if (provider.length === 0)
        throw new LlmError('adapter provider names must be non-empty', 'INVALID_ADAPTER');
      const namespaceOwner = this.boundAdapters.get(provider.slice(0, provider.indexOf(':') + 1));
      if (
        unique.has(provider) ||
        (this.adapters.has(provider) && !owned.has(provider)) ||
        (namespaceOwner && namespaceOwner !== owner)
      )
        throw new LlmError(
          `an adapter for provider "${provider}" is already registered`,
          'DUPLICATE_ADAPTER'
        );
      unique.add(provider);
      registrations.push(this.adapterRegistration(provider, adapter));
    }
    return registrations;
  }

  private adapterRegistration(provider: string, adapter: LlmAdapter): AdapterRegistration {
    const info = adapter.providerInfo(provider);
    if (
      typeof info.id !== 'string' ||
      info.id !== provider ||
      typeof info.name !== 'string' ||
      info.name.length === 0
    )
      throw new LlmError(
        `adapter metadata for provider "${provider}" must preserve its id and have a non-empty name`,
        'INVALID_ADAPTER'
      );
    const retryPolicy =
      adapter.providerRetryPolicy(provider) ??
      resolveRetryPolicy(undefined, `llm: provider "${provider}" retryPolicy`);
    return {
      adapter,
      provider: { id: info.id, name: info.name },
      retryPolicy
    };
  }

  /**
   * Swap this registration's routes for the prepared ones in one synchronous
   * section, so no observer can see the registry between the release and the
   * re-registration. The route set's one mutation point is also where
   * `llm/adapters-updated` is published, so a `replace` announces itself
   * exactly like a first registration.
   */
  private commitRoutes(owned: Set<string>, registrations: AdapterRegistration[]): void {
    const previous = new Map(
      [...owned].map((provider) => [provider, this.adapters.get(provider)!])
    );
    for (const provider of owned) this.adapters.delete(provider);
    owned.clear();
    for (const registration of registrations) {
      this.adapters.set(registration.provider.id, registration);
      owned.add(registration.provider.id);
    }
    try {
      this.emitAdaptersUpdated();
    } catch (error) {
      for (const provider of owned) this.adapters.delete(provider);
      owned.clear();
      for (const [provider, registration] of previous) {
        this.adapters.set(provider, registration);
        owned.add(provider);
      }
      throw error;
    }
  }

  /**
   * Describe provider routes with a registered adapter.
   * @returns detached provider metadata in registration order.
   */
  listProviders(): LlmProviderInfo[] {
    return [...this.adapters.values()].map(({ provider }) => ({ ...provider }));
  }

  /**
   * Declare provider routes an adapter plugin can activate through
   * configuration. Registration is all-or-nothing: an empty list, invalid
   * entry, or a provider already declared by any registration throws
   * `LlmError` without registering the rest. Disposed with the fiber.
   * @param entries - every configurable provider this plugin owns.
   * @returns a handle that withdraws all of them, and can atomically replace them.
   */
  registerConfigurableProviders(
    entries: readonly LlmConfigurableProvider[]
  ): DirectoryRegistrationHandle {
    let held: StoredDirectoryEntry[] = [];
    let disposed = false;
    /**
     * Validate a candidate set in full against everything this registration
     * does not already hold, then publish it. Nothing is written until the
     * whole set passes, so a refused candidate leaves the current entries in
     * place — the property that makes `replace` a swap rather than a
     * delete-then-add that can strand the directory empty.
     */
    const commit = (candidates: readonly LlmConfigurableProvider[]): void => {
      const detached: StoredDirectoryEntry[] = [];
      const own = new Set(held.map((entry) => entry.provider));
      for (const entry of candidates) {
        if (
          entry.provider.length === 0 ||
          entry.displayName.length === 0 ||
          entry.settingsNs.length === 0
        )
          throw new LlmError(
            'configurable providers need a non-empty provider, displayName, and settingsNs',
            'INVALID_DIRECTORY'
          );
        if (entry.settingsPath.some((segment) => segment.length === 0))
          throw new LlmError(
            `configurable provider "${entry.provider}" has an empty settingsPath segment`,
            'INVALID_DIRECTORY'
          );
        if (
          (this.directory.has(entry.provider) && !own.has(entry.provider)) ||
          detached.some((seen) => seen.provider === entry.provider)
        )
          throw new LlmError(
            `configurable provider "${entry.provider}" is already declared`,
            'DUPLICATE_DIRECTORY'
          );
        detached.push({
          ...entry,
          settingsPath: [...entry.settingsPath]
        });
      }
      for (const entry of held) this.directory.delete(entry.provider);
      for (const entry of detached) this.directory.set(entry.provider, entry);
      held = detached;
      this.emitAdaptersUpdated();
    };
    const dispose = this.ctx.effect(
      function* (this: LlmRuntime) {
        if (entries.length === 0)
          throw new LlmError(
            'a configurable-provider registration must declare at least one provider',
            'INVALID_DIRECTORY'
          );
        commit(entries);
        yield () => {
          disposed = true;
          for (const entry of held) this.directory.delete(entry.provider);
          held = [];
          this.emitAdaptersUpdated();
        };
      }.bind(this),
      'llm.registerConfigurableProviders()'
    );
    const handle = (() => void dispose()) as DirectoryRegistrationHandle;
    handle.replace = (next: readonly LlmConfigurableProvider[]) => {
      if (disposed)
        throw new LlmError(
          'this configurable-provider registration was disposed',
          'REGISTRATION_DISPOSED'
        );
      commit(next);
    };
    return handle;
  }

  /**
   * List every declared configurable provider, registered or dormant.
   * @returns detached directory entries in declaration order.
   */
  listConfigurableProviders(): LlmConfigurableProvider[] {
    return [...this.directory.values()].map((entry) => ({
      ...entry,
      settingsPath: [...entry.settingsPath]
    }));
  }

  /**
   * Offer to interrogate provider endpoints on behalf of the settings
   * namespace this plugin owns. The namespace is the key because that is what
   * a configuration surface already holds from the configurable-provider
   * directory, and because a provider being *added* has no route to name yet.
   * Disposed with the fiber.
   * @param settingsNs - the namespace whose profiles this discovery serves.
   * @param discover - interrogates one endpoint and must honor the supplied signal.
   * @returns the disposer that withdraws the offer.
   */
  registerModelDiscovery(settingsNs: string, discover: ModelDiscovery): () => void {
    const dispose = this.ctx.effect(
      function* (this: LlmRuntime) {
        if (settingsNs.length === 0)
          throw new LlmError(
            'model discovery needs a non-empty settings namespace',
            'INVALID_DISCOVERY'
          );
        if (this.discoveries.has(settingsNs))
          throw new LlmError(
            `model discovery for "${settingsNs}" is already registered`,
            'DUPLICATE_DISCOVERY'
          );
        this.discoveries.set(settingsNs, discover);
        yield () => {
          this.discoveries.delete(settingsNs);
        };
      }.bind(this),
      'llm.registerModelDiscovery()'
    );
    return () => void dispose();
  }

  /**
   * Interrogate one provider endpoint for the models it advertises. The
   * request describes a draft, not a stored route, so nothing here reads or
   * writes settings or credentials — the caller owns both, and the reply is
   * candidate metadata a surface may offer for adoption.
   * @param settingsNs - namespace whose registered discovery serves this draft.
   * @param request - the endpoint, protocol, and one-shot credential to use.
   * @param signal - caller cancellation.
   * @returns the advertised models, deduplicated in endpoint order.
   */
  async discoverModels(
    settingsNs: string,
    request: LlmModelDiscoveryRequest,
    signal?: AbortSignal
  ): Promise<readonly LlmDiscoveredModel[]> {
    const discover = this.discoveries.get(settingsNs);
    if (discover === undefined)
      throw new LlmError(`no model discovery is registered for "${settingsNs}"`, 'NO_DISCOVERY');
    if ((request.provider ?? '').length === 0 && (request.baseURL ?? '').length === 0)
      throw new LlmError(
        'model discovery needs a provider route or a baseURL',
        'INVALID_DISCOVERY'
      );
    const discovered =
      signal === undefined ? await discover(request) : await discover(request, signal);
    const seen = new Set<string>();
    const models: LlmDiscoveredModel[] = [];
    for (const model of discovered) {
      if (typeof model.id !== 'string' || model.id.length === 0 || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push({
        id: model.id,
        ...(model.name === undefined ? {} : { name: model.name }),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
        ...(model.inputModalities === undefined
          ? {}
          : { inputModalities: [...model.inputModalities] })
      });
    }
    return models;
  }

  /**
   * Resolve the retry policy captured when one provider route was registered.
   * @param provider - registered provider route to inspect.
   * @returns the provider-owned policy, with normal defaults already resolved.
   */
  providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return this.registration(provider).retryPolicy;
  }

  /**
   * Resolve provider-side request-image pricing for one exact route, or
   * `undefined` when the provider is unregistered or declares none. Unknown
   * providers degrade to `undefined` rather than throwing because callers
   * price durable history whose route may no longer be mounted.
   * @param provider - provider route named by a request header.
   * @param model - exact model id named by the same header.
   * @returns the owning adapter's image pricing for the route, when declared.
   */
  imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    return this.findRegistration(provider)?.adapter.imageRequestPricing(provider, model);
  }

  /**
   * Resolve the exact text one durable file occurrence contributes to every
   * provider request in the current execution environment.
   * @param ref - durable verbatim file reference from model history.
   * @returns the same deterministic handle text used at adapter dispatch.
   */
  fileRequestText(ref: FileAttachmentRef): string {
    return fileHandleText(ref, this.fileReadPath(ref));
  }

  /** Detach typed adapter-owned modality metadata. */
  detachedModalities(
    modalities: readonly ModelModality[] | undefined
  ): ModelModality[] | undefined {
    return modalities === undefined ? undefined : [...modalities];
  }

  /**
   * Discover models advertised by one registered provider. Catalog membership
   * does not constrain core routing. Catalog-driven entry points may restrict
   * selection and submission to the advertised models.
   * @param provider - registered provider route to inspect.
   * @returns detached model metadata in adapter-preferred order.
   */
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.registration(provider).adapter.listModels(provider);
    const seen = new Set<string>();
    return models.map((model) => {
      if (
        typeof model.provider !== 'string' ||
        model.provider !== provider ||
        typeof model.id !== 'string' ||
        model.id.length === 0 ||
        typeof model.name !== 'string' ||
        model.name.length === 0 ||
        (model.description !== undefined && typeof model.description !== 'string') ||
        seen.has(model.id)
      )
        throw new LlmError(
          `adapter returned invalid or duplicate model metadata for provider "${provider}"`,
          'INVALID_CATALOG'
        );
      seen.add(model.id);
      const inputModalities = this.detachedModalities(model.inputModalities);
      return {
        provider: model.provider,
        id: model.id,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(inputModalities === undefined ? {} : { inputModalities })
      };
    });
  }

  /**
   * Resolve and validate all metadata from the adapter that owns one exact
   * route. The result is detached from adapter-owned objects; catalog
   * membership remains advisory and does not control request routing.
   * @param provider - registered provider route to inspect.
   * @param model - exact model id passed to the adapter.
   * @param signal - optional cancellation for adapter-owned asynchronous lookup.
   * @returns exact model identity plus available context and reasoning metadata.
   */
  async resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal
  ): Promise<LlmResolvedModelInfo> {
    return this.resolveModelInfoFor(this.registration(provider), model, signal);
  }

  private async resolveModelInfoFor(
    registration: AdapterRegistration,
    model: string,
    signal: AbortSignal | undefined
  ): Promise<LlmResolvedModelInfo> {
    const resolved = await registration.adapter.resolveModel(
      registration.provider.id,
      model,
      signal
    );
    return this.normalizeModelInfo(registration, model, resolved);
  }

  /** Validate and detach one adapter-returned exact model result. */
  private normalizeModelInfo(
    registration: AdapterRegistration,
    model: string,
    resolved: LlmResolvedModelInfo
  ): LlmResolvedModelInfo {
    const provider = registration.provider.id;
    if (
      typeof resolved.provider !== 'string' ||
      resolved.provider !== provider ||
      typeof resolved.id !== 'string' ||
      resolved.id !== model ||
      typeof resolved.name !== 'string' ||
      resolved.name.length === 0 ||
      (resolved.description !== undefined && typeof resolved.description !== 'string')
    )
      throw new LlmError(
        `adapter returned invalid exact model metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO'
      );
    const context = resolved.context;
    if (
      context !== undefined &&
      (!Number.isInteger(context.contextWindow) || context.contextWindow <= 0)
    )
      throw new LlmError(
        `adapter returned invalid context metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_CONTEXT'
      );
    const inputModalities = this.detachedModalities(resolved.inputModalities);
    const systemPromptUpdate = resolved.systemPromptUpdate;
    if (systemPromptUpdate !== undefined && systemPromptUpdate !== 'in-history')
      throw new LlmError(
        `adapter returned invalid system prompt update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO'
      );
    const toolUpdate = resolved.toolUpdate;
    if (toolUpdate !== undefined && toolUpdate !== 'in-history' && toolUpdate !== 'addition-only')
      throw new LlmError(
        `adapter returned invalid tool update mode for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_INFO'
      );
    const defaultMaxTokens = resolved.defaultMaxTokens;
    if (
      defaultMaxTokens !== undefined &&
      (!Number.isSafeInteger(defaultMaxTokens) || defaultMaxTokens <= 0)
    )
      throw new LlmError(
        `adapter returned invalid default maxTokens for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_MAX_TOKENS'
      );
    const info = {
      provider,
      id: model,
      name: resolved.name,
      ...(resolved.description === undefined ? {} : { description: resolved.description }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(context === undefined ? {} : { context: { contextWindow: context.contextWindow } }),
      ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
      ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
      ...(toolUpdate === undefined ? {} : { toolUpdate })
    };
    const reasoning = resolved.reasoning;
    if (reasoning === undefined) return info;
    if (reasoning.efforts.length === 0)
      throw new LlmError(
        `adapter returned invalid reasoning metadata for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING'
      );
    const seen = new Set<string>();
    const efforts = reasoning.efforts.map((effort) => {
      if (
        typeof effort.id !== 'string' ||
        effort.id.length === 0 ||
        typeof effort.name !== 'string' ||
        effort.name.length === 0 ||
        (effort.description !== undefined && typeof effort.description !== 'string') ||
        seen.has(effort.id)
      )
        throw new LlmError(
          `adapter returned invalid or duplicate reasoning effort metadata for provider "${provider}" model "${model}"`,
          'INVALID_MODEL_REASONING'
        );
      seen.add(effort.id);
      return {
        id: effort.id,
        name: effort.name,
        ...(effort.description === undefined ? {} : { description: effort.description })
      };
    });
    if (reasoning.defaultEffort !== undefined && !seen.has(reasoning.defaultEffort))
      throw new LlmError(
        `adapter returned an unknown default reasoning effort for provider "${provider}" model "${model}"`,
        'INVALID_MODEL_REASONING'
      );
    return {
      ...info,
      reasoning: {
        efforts,
        ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort })
      }
    };
  }

  /**
   * Validate a conversation call config against its exact model capability and
   * materialize adapter-configured defaults. Unsupported explicit efforts
   * reject before provider I/O; no clamping or aliasing is performed. This
   * standalone query does not bind a later dispatch; use {@link prepareCall}
   * when logging and streaming must share one adapter registration.
   * @param config - provider/model route and optional request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @returns a detached config only when a default must be materialized.
   */
  async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> {
    return (await this.resolveCallFor(this.registration(config.provider), config, signal)).config;
  }

  private async resolveCallFor(
    registration: AdapterRegistration,
    config: LlmCallConfig,
    signal: AbortSignal | undefined
  ): Promise<ResolvedCall> {
    const info = await this.resolveModelInfoFor(registration, config.model, signal);
    return this.resolveCallWithInfo(config, info);
  }

  /** Validate request controls against one already-bound exact model result. */
  private resolveCallWithInfo(config: LlmCallConfig, info: LlmResolvedModelInfo): ResolvedCall {
    const defaulted =
      config.maxTokens === undefined && info.defaultMaxTokens !== undefined
        ? {
            ...config,
            maxTokens: info.defaultMaxTokens
          }
        : config;
    const reasoning = info.reasoning;
    const requested = defaulted.reasoningEffort;
    let resolvedConfig = defaulted;
    if (reasoning === undefined) {
      if (requested !== undefined)
        throw new LlmError(
          `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${requested}"`,
          'UNSUPPORTED_REASONING_EFFORT'
        );
    } else {
      const effective = requested ?? reasoning.defaultEffort;
      if (effective !== undefined) {
        if (!reasoning.efforts.some((effort) => effort.id === effective))
          throw new LlmError(
            `provider "${config.provider}" model "${config.model}" does not support reasoning effort "${effective}"`,
            'UNSUPPORTED_REASONING_EFFORT'
          );
        if (requested !== effective) resolvedConfig = { ...defaulted, reasoningEffort: effective };
      }
    }
    return {
      config: resolvedConfig,
      ...(info.context === undefined ? {} : { context: info.context }),
      modelInfo: info
    };
  }

  /**
   * Resolve one call under its current adapter registration. The returned
   * one-shot handle keeps that registration across header logging and dispatch,
   * so HMR cannot combine one adapter's capability result with another adapter's
   * dispatch.
   * @param config - provider/model route and optional request controls.
   * @param signal - optional cancellation for adapter-owned capability lookup.
   * @param view - how the caller wants later tool declarations carried on any route.
   * @returns a prepared config and its registration-bound stream entry point.
   */
  async prepareCall(
    config: LlmCallConfig,
    signal?: AbortSignal,
    view: Pick<LlmResolvedModelInfo, 'toolUpdate'> = {}
  ): Promise<PreparedLlmCall> {
    const registration = this.registration(config.provider);
    const adapterCall = await registration.adapter.prepareCall(
      config.provider,
      config.model,
      signal
    );
    const modelInfo = {
      ...this.normalizeModelInfo(registration, config.model, adapterCall.model),
      ...view
    };
    const resolved = this.resolveCallWithInfo(config, modelInfo);
    const resolvedConfig = freezeCallConfig(resolved.config);
    const context =
      resolved.context === undefined
        ? undefined
        : deepFreeze({ contextWindow: resolved.context.contextWindow });
    const adapterDefaults = deepFreeze({
      ...(config.reasoningEffort === undefined && resolvedConfig.reasoningEffort !== undefined
        ? { reasoningEffort: true as const }
        : {}),
      ...(config.maxTokens === undefined && resolvedConfig.maxTokens !== undefined
        ? { maxTokens: true as const }
        : {})
    });
    let dispatched = false;
    return Object.freeze({
      config: resolvedConfig,
      retryPolicy: registration.retryPolicy,
      adapterDefaults,
      ...(context === undefined ? {} : { context }),
      ...(modelInfo.inputModalities === undefined
        ? {}
        : { inputModalities: Object.freeze([...modelInfo.inputModalities]) }),
      ...(modelInfo.systemPromptUpdate === undefined
        ? {}
        : { systemPromptUpdate: modelInfo.systemPromptUpdate }),
      ...(modelInfo.toolUpdate === undefined ? {} : { toolUpdate: modelInfo.toolUpdate }),
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
        if (dispatched)
          throw new LlmError(
            'a prepared LLM call can only be dispatched once',
            'INVALID_PREPARED_CALL'
          );
        if (!callConfigEquals(options, resolvedConfig))
          throw new LlmError(
            'prepared LLM call config changed before adapter dispatch',
            'INVALID_PREPARED_CALL'
          );
        dispatched = true;
        if (adapterCall.inputEntryProtocol)
          INPUT_ENTRY_PROTOCOLS.set(options, adapterCall.inputEntryProtocol);
        return this.streamWithRegistration(options, {
          registration,
          config: resolvedConfig,
          modelInfo,
          dispatch: (options) => adapterCall.stream(options)
        });
      }
    });
  }

  /** Bound routes are addressed by their original id without publishing private providers in discovery. */
  private findRegistration(provider: string): AdapterRegistration | undefined {
    const exact = this.adapters.get(provider);
    if (exact) return exact;
    const end = provider.indexOf(':') + 1;
    const bound =
      end && provider.length > end ? this.boundAdapters.get(provider.slice(0, end)) : undefined;
    return bound ? this.adapterRegistration(provider, bound()) : undefined;
  }

  registration(provider: string): AdapterRegistration {
    const registration = this.findRegistration(provider);
    if (registration === undefined)
      throw new LlmError(`no adapter registered for provider "${provider}"`, 'NO_ADAPTER');
    return registration;
  }

  /** Remove replay state whose historical route is owned by another adapter. */
  forAdapter(options: GenerateOptions, adapter: LlmAdapter): GenerateOptions {
    const messages = options.messages.map((message) => {
      if (message.role !== 'assistant') return message;
      const source = message.source;
      if (source.replayState === undefined) return message;
      const sameBinding = source.provider === options.provider && source.model === options.model;
      const namespace = source.provider.slice(0, source.provider.indexOf(':') + 1);
      if (
        (sameBinding || !this.boundAdapters.has(namespace)) &&
        this.findRegistration(source.provider)?.adapter === adapter
      )
        return message;
      return freezeMessage({
        ...message,
        source: {
          kind: 'model',
          provider: source.provider,
          model: source.model
        }
      } as AssistantMessage);
    });
    if (messages.every((message, index) => message === options.messages[index])) return options;
    const filtered = { ...options, messages };
    return Object.isFrozen(options) ? deepFreeze(filtered) : filtered;
  }

  /**
   * Resolve the current execution-world read path of one durable file
   * reference through the mounted attachment and filesystem providers.
   */
  private fileReadPath(ref: FileAttachmentRef): string | undefined {
    let hostPath: string | undefined;
    try {
      hostPath = (this.ctx.get('attachments') as AttachmentPathProvider | undefined)?.fileHostPath(
        ref
      );
    } catch {
      return undefined;
    }
    if (hostPath === undefined) return undefined;
    return (this.ctx.get('fs') as HostPathMapper | undefined)?.processPathFromHostPath(hostPath);
  }

  /**
   * Final adapter boundary. Adapter selection, dispatch, iterator construction,
   * and iteration failures become one terminal failure chunk. Middleware and
   * downstream consumer failures remain thrown plugin or consumer errors.
   */
  private async *adapterStream(
    options: GenerateOptions,
    prepared: PreparedDispatch | undefined
  ): AsyncIterable<StreamChunk> {
    let iterator: AsyncIterator<StreamChunk>;
    try {
      const registration = prepared?.registration ?? this.registration(options.provider);
      const adapter = registration.adapter;
      let modelInfo: LlmResolvedModelInfo;
      let resolvedConfig: LlmCallConfig;
      let dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
      let inputEntryProtocol = INPUT_ENTRY_PROTOCOLS.get(requestSourceOf(options));
      if (prepared === undefined) {
        const adapterCall = await adapter.prepareCall(
          options.provider,
          options.model,
          options.signal
        );
        inputEntryProtocol = adapterCall.inputEntryProtocol;
        modelInfo = this.normalizeModelInfo(registration, options.model, adapterCall.model);
        resolvedConfig = this.resolveCallWithInfo(options, modelInfo).config;
        dispatch = (options) => adapterCall.stream(options);
      } else {
        modelInfo = prepared.modelInfo;
        resolvedConfig = prepared.config;
        dispatch = prepared.dispatch;
      }
      if (prepared !== undefined && !callConfigEquals(options, resolvedConfig))
        throw new LlmError(
          'prepared LLM call config changed before adapter dispatch',
          'INVALID_PREPARED_CALL'
        );
      const resolvedOptions = callConfigEquals(options, resolvedConfig)
        ? options
        : Object.isFrozen(options)
          ? deepFreeze({ ...options, ...resolvedConfig })
          : { ...options, ...resolvedConfig };
      let projectedMessages = resolvedOptions.messages;
      if (
        inputEntryProtocol !== 'native-model-entry-v1' &&
        projectedMessages.some((message) => contentHasFile(message.content))
      )
        projectedMessages = projectFilesToText(projectedMessages, (ref) => this.fileReadPath(ref));
      if (
        inputEntryProtocol !== 'native-model-entry-v1' &&
        modelInfo.inputModalities !== undefined &&
        !modelInfo.inputModalities.includes('image') &&
        projectedMessages.some((message) => contentHasImage(message.content))
      )
        projectedMessages = projectImagesForTextModel(projectedMessages);
      const projectedTools = projectToolUpdates(
        projectedMessages,
        resolvedOptions.tools,
        modelInfo.toolUpdate,
        resolvedOptions.toolHistory
      );
      projectedMessages = projectedTools.messages;
      let projectedOptions = resolvedOptions;
      if (
        projectedMessages !== resolvedOptions.messages ||
        projectedTools.tools !== resolvedOptions.tools
      ) {
        projectedOptions = {
          ...resolvedOptions,
          messages: projectedMessages,
          ...(projectedTools.tools === undefined ? {} : { tools: projectedTools.tools })
        };
        if (Object.isFrozen(resolvedOptions)) deepFreeze(projectedOptions);
      }
      const adapterOptions = this.forAdapter(projectedOptions, adapter);
      REQUEST_SOURCES.set(adapterOptions, requestSourceOf(options));
      iterator = dispatch(adapterOptions)[Symbol.asyncIterator]();
    } catch (error) {
      yield adapterFailureChunk(error, options.signal);
      return;
    }
    let completed = false;
    try {
      while (true) {
        let item: IteratorResult<StreamChunk>;
        try {
          item = await iterator.next();
        } catch (error) {
          completed = true;
          yield adapterFailureChunk(error, options.signal);
          return;
        }
        if (item.done) {
          completed = true;
          return;
        }
        yield item.value;
      }
    } finally {
      if (!completed) {
        const close = iterator.return?.bind(iterator);
        if (close !== undefined) await close();
      }
    }
  }

  /**
   * Stream one model call as raw chunks (token-level deltas). Replay state is
   * retained only when the same adapter instance owns its historical provider
   * and the target provider. Final adapter selection remains fixed through
   * asynchronous exact-model resolution and dispatch. Adapter selection,
   * dispatch, and iteration failures become terminal `error` or `aborted`
   * finish chunks; middleware, nested-call, cleanup, and consumer failures
   * remain thrown.
   * @param options - the full request; `options.provider` selects the adapter.
   * @returns the chunk stream, possibly wrapped by `llm/stream` listeners.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithRegistration(options);
  }

  streamWithRegistration(
    options: GenerateOptions,
    prepared?: PreparedDispatch
  ): AsyncIterable<StreamChunk> {
    return this.ctx.waterfall(this, 'llm/stream', options, () =>
      this.adapterStream(options, prepared)
    );
  }
}

export default LlmRuntime;
