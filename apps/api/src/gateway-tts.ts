/**
 * Gateway-backed host speech: resolves a speech-synthesis route from the personal
 * model catalog and synthesizes narration for it. Any OpenAI-compatible
 * `/audio/speech` provider works (DashScope compatible-mode qwen3-tts, OpenAI
 * itself, …); Volcengine Doubao speaks its own HTTPS protocol. Credentials stay
 * inside this trusted boundary; the host speech port never sees them.
 */
import { Buffer } from 'node:buffer';
import { lookupProtocol, type SpeechCueStyle } from '@keeco/model-adapters';
import {
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  modelCandidates,
  resolveAuthorizedModel,
  type GatewayTraceRecord,
  type ModelCatalogStore,
  type ModelPrincipal,
  type ProviderRecord,
  type RouteRecord,
  type TraceSink
} from '@keeco/model-gateway';
import { newEntityId } from '@keeco/ids';
import { QuotaExceededError, type QuotaGuard } from '@keeco/quota';
import type { UsageMeter } from '@keeco/usage';
import { versionedSpeechBase } from './gateway-tts-base.js';
import {
  VOLCENGINE_TTS_PROTOCOL,
  synthesizeVolcengineTts,
  type VolcengineTtsResource
} from './volcengine-tts.js';
import { VOLCENGINE_TTS_3_PROTOCOL, synthesizeVolcengineTts3 } from './volcengine-tts-3.js';
import { SpeechTtsUsage } from './speech-usage-tts.js';
import type { TimedWord } from './speech-cues.js';

/** Bounded token safe for logs: a code, never a message (messages can embed URLs or hosts). */
const token = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;

/**
 * Classifies a transport-level fetch failure. Node surfaces these as
 * `TypeError: fetch failed` with the real reason on `cause` (undici errors
 * carry a `code`, system errors carry `errno`/`syscall`), so the code is read
 * from the cause chain and never from its free-form message.
 */
export function transportReason(cause: unknown): string {
  const codes: string[] = [];
  let current = cause;
  for (let depth = 0; current && depth < 4; depth++) {
    const record = current as { code?: unknown; errno?: unknown; name?: unknown; cause?: unknown };
    const code = token(record.code) ?? token(record.errno);
    if (code) codes.push(code);
    else if (depth > 0) codes.push(token(record.name) ?? 'Error');
    current = record.cause;
  }
  return codes.length ? codes.join('|') : 'unknown';
}

/** Classifies a non-2xx provider answer by its JSON error code when present. */
export function rejectionReason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } } | null;
    return token(parsed?.error?.code) ?? token(parsed?.error?.type) ?? 'http';
  } catch {
    return 'http';
  }
}

/**
 * Short provider message for operator diagnosis. Provider messages are the
 * only place that says *why* a voice or model was refused (e.g. "voice not
 * supported"), so they are worth keeping, but they are untrusted upstream
 * text: control characters are dropped, length is bounded, and anything that
 * looks like a credential, bearer token, URL or key-shaped secret is redacted.
 * Whole ANSI sequences are removed rather than the ESC byte alone, which
 * would leave the "[31m" parameters behind in the log line.
 */
export function upstreamExcerpt(body: string, sensitive: readonly string[] = []): string {
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } } | null;
    if (typeof parsed?.error?.message === 'string') message = parsed.error.message;
  } catch {
    /* not JSON: fall back to the raw body */
  }
  for (const value of sensitive) if (value) message = message.replaceAll(value, '[redacted]');
  return (
    message
      // Provider text is untrusted and goes to the operator log: whole ANSI
      // escape sequences and control bytes are removed on purpose, so the
      // rule that normally forbids control characters in regexes is suppressed
      // line by line rather than weakened for the file.
      // eslint-disable-next-line no-control-regex -- strip ANSI escapes from untrusted provider text
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
      // eslint-disable-next-line no-control-regex -- strip control bytes from untrusted provider text
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      // Removed sequences each leave a space; collapse them so a message with
      // a line break reads as one line instead of with stray double spaces.
      .replace(/\s{2,}/g, ' ')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/(?<=["'=:\s])[A-Za-z0-9_\-+/=.]{24,}(?=["'\s,}]|$)/g, '[redacted]')
      .trim()
      .slice(0, 300)
  );
}

/** Reads at most `limit` bytes of a (possibly failed) body as text. */
export async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = limit - received;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      received += Math.min(value.byteLength, remaining);
      if (received >= limit) break;
    }
  } catch {
    /* a truncated or reset error body still yields what arrived */
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface GatewayTtsOptions {
  store: ModelCatalogStore;
  credentials: ProviderCredentialResolver;
  principal: ModelPrincipal;
  /** Governance, shaped like the realtime-transcription port's. Absent: no admission, trace or billing. */
  quotaGuard?: Pick<QuotaGuard, 'enforceRequest' | 'peekRequest'>;
  traceSink?: TraceSink;
  usageMeter?: UsageMeter | null;
}

/**
 * Operator-facing facts about one failed synthesis. Carried on the error so the
 * host log can explain a refusal without re-reading the catalog. Contains the
 * endpoint, the upstream model and voice, sizes and a classified reason.
 * Never the credential and never the narration text.
 */
export interface SpeechDiagnostic {
  url: string;
  model: string;
  voice: string;
  inputChars: number;
  status?: number;
  reason: string;
  upstreamMessage?: string;
}

/**
 * An error carrying operator diagnostics from a failed synthesis. Produced by
 * the gateway synthesizer and enriched with the utterance position by the
 * speech pipeline; the host log reads it through a bounded whitelist.
 */
export interface SpeechDiagnosticError extends Error {
  speechDiagnostic: SpeechDiagnostic;
}

/** Type guard for a diagnostic-bearing speech error (`undefined` otherwise). */
export function speechDiagnosticOf(error: unknown): SpeechDiagnostic | undefined {
  if (!(error instanceof Error)) return undefined;
  const detail = (error as Partial<SpeechDiagnosticError>).speechDiagnostic;
  return detail && typeof detail === 'object' ? detail : undefined;
}

export interface GatewayTtsVoice {
  modelId: string;
  voice: string;
  synthesize(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<Uint8Array>;
}

/** The synthesis protocols a personal model catalog route can speak for narration. */
export const GATEWAY_TTS_PROTOCOLS = [
  'openai.audio.speech',
  VOLCENGINE_TTS_PROTOCOL,
  VOLCENGINE_TTS_3_PROTOCOL
] as const;
export type GatewayTtsProtocol = (typeof GATEWAY_TTS_PROTOCOLS)[number];

export const isGatewayTtsProtocol = (value: unknown): value is GatewayTtsProtocol =>
  GATEWAY_TTS_PROTOCOLS.includes(value as GatewayTtsProtocol);

/**
 * The synthesis protocol a model was bound to when it was added: read off its
 * enabled route, never guessed. A model with several synthesis routes answers
 * with the first one in the catalog's route order.
 */
export async function boundGatewayTtsProtocol(
  store: ModelCatalogStore,
  model: { id: string; tenantId: string }
): Promise<GatewayTtsProtocol | undefined> {
  for (const route of await store.listRoutes(model.tenantId, model.id))
    if (route.status === 'enabled' && isGatewayTtsProtocol(route.protocol)) return route.protocol;
  return undefined;
}

export interface ResolvedGatewayTts {
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>;
  /** Read from the protocol descriptor; the host speech port never infers it. */
  speechCues: SpeechCueStyle;
}

/**
 * Resolves a model's authorized speech-synthesis route. The protocol is the one
 * the model's route was created with, so a request is made for exactly that
 * protocol and nothing is tried in turn.
 */
export async function resolveGatewayTts(
  options: GatewayTtsOptions,
  modelId: string
): Promise<ResolvedGatewayTts | null> {
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  try {
    const model = (await modelCandidates(options.store, policy, options.principal, modelId))[0];
    if (!model) return null;
    const protocol = await boundGatewayTtsProtocol(options.store, model);
    const speechCues = protocol ? lookupProtocol(protocol)?.speechCues : undefined;
    if (!protocol || !speechCues) return null;
    const binding = await resolveAuthorizedModel(
      options.store,
      policy,
      options.principal,
      modelId,
      protocol
    );
    return { binding, speechCues };
  } catch {
    /* not found, not authorized, or no usable route: none of these is a synthesis voice */
    return null;
  }
}

/** A `word-timeline` synthesis: one utterance, the audio and the words it spoke. */
export interface GatewayTtsTimeline {
  audio: Uint8Array;
  words: TimedWord[];
}

export interface GatewayTtsTimelineVoice {
  modelId: string;
  voice: string;
  synthesizeTimeline(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<GatewayTtsTimeline>;
}

/** Re-reads the resolved route and refuses it when it no longer matches what was authorized. */
async function currentRoute(
  options: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>,
  protocol: GatewayTtsProtocol
) {
  const [provider, route] = await Promise.all([
    options.store.getProvider(binding.model.tenantId, binding.provider.id),
    options.store.getRoute(binding.model.tenantId, binding.route.id)
  ]);
  if (!provider || provider.status !== 'active' || provider.baseUrl !== binding.provider.baseUrl)
    throw new Error('app_host_speech_route_changed');
  if (!route || route.protocol !== protocol) throw new Error('app_host_speech_route_changed');
  return { provider, route, apiKey: options.credentials.resolve(provider) };
}

/** What one synthesis asks of the provider and what it got back. */
interface GovernedSynthesis {
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>;
  /** Read again at call time: limits and the route may have changed since resolution. */
  provider: ProviderRecord;
  route: RouteRecord;
  protocol: GatewayTtsProtocol;
  text: string;
  voice: string;
}

/**
 * Admits, traces and bills one upstream synthesis. Every protocol goes through
 * here, so the OpenAI-compatible and both Volcengine protocols are accounted
 * alike. Without governance injected this only runs the synthesis, which is
 * what the narration port did before governance existed.
 *
 * A refusal here is a billing or quota outcome, not a provider failure: the
 * person is told what to change, and the existing failure guidance is left alone.
 */
async function governed<T extends object>(
  options: GatewayTtsOptions,
  request: GovernedSynthesis,
  synthesize: () => Promise<T>
): Promise<T> {
  const { quotaGuard, traceSink, usageMeter } = options;
  if (!quotaGuard && !traceSink && !usageMeter) return synthesize();
  const { binding, provider, route, protocol, text, voice } = request;
  const { model } = binding;
  const principal = options.principal;
  const startedAt = new Date();
  const requestId = newEntityId();
  const inputChars = [...text].length;
  const providerDirect = provider.ownerUserId !== null;
  const base: GatewayTraceRecord = {
    requestId,
    traceId: requestId,
    tenantId: model.tenantId,
    userId: binding.resourcePrincipal?.userId ?? principal.userId,
    status: 'started',
    stage: 'provider',
    statusCode: 0,
    errorReason: null,
    errorMessage: null,
    modelCatalogId: model.id,
    providerId: provider.id,
    platformModel: model.modelId,
    upstreamModel: route.upstreamModelId,
    providerName: provider.name,
    protocol,
    streaming: true,
    callerType: 'gateway',
    agentId: null,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    latencyMs: 0,
    firstChunkLatencyMs: 0,
    // The narration text itself never reaches the trace; only its size does.
    requestSummary: { operation: 'speech-synthesis', inputChars, voice },
    responseSummary: {},
    stageEvents: [],
    spans: [],
    startedAt,
    completedAt: null
  };
  const usage = new SpeechTtsUsage({
    meter: usageMeter ?? null,
    event: {
      id: newEntityId(),
      requestId,
      tenantId: model.tenantId,
      subjectUserId: binding.resourcePrincipal?.userId ?? principal.userId,
      modelCatalogId: model.id,
      modelId: model.modelId,
      routeId: route.id,
      providerId: provider.id,
      protocol
    },
    pricing: model.pricing ?? null,
    providerTenantId: provider.tenantId,
    upstreamModel: route.upstreamModelId,
    providerDirect
  });
  const finish = async (
    status: 'succeeded' | 'failed' | 'cancelled',
    error?: unknown,
    billedChars?: number
  ) => {
    const refusal =
      error instanceof QuotaExceededError
        ? { statusCode: 429, errorReason: 'quota_exceeded' }
        : error instanceof Error && error.message === 'app_host_speech_billing_unavailable'
          ? { statusCode: 402, errorReason: 'billing_unavailable' }
          : null;
    await traceSink?.write({
      ...base,
      status,
      statusCode: refusal?.statusCode ?? (status === 'succeeded' ? 200 : 502),
      errorReason:
        status === 'succeeded'
          ? null
          : (refusal?.errorReason ??
            (error instanceof Error && /^app_host_[a-z0-9_]+$/.test(error.message)
              ? error.message
              : 'failed')),
      responseSummary: {
        estimatedChars: inputChars,
        ...(billedChars !== undefined ? { billedChars } : {})
      },
      latencyMs: Date.now() - startedAt.getTime(),
      completedAt: new Date()
    });
    await usage.settle({ status, ...(billedChars !== undefined ? { billedChars } : {}) });
  };
  try {
    if (quotaGuard && provider.rpmLimit !== null && provider.rpmLimit >= 1)
      await quotaGuard.enforceRequest({
        tenantId: provider.tenantId,
        subject: `provider:${provider.id}:rpm`,
        limit: provider.rpmLimit,
        windowMs: 60_000
      });
    await peekGate(quotaGuard, provider, 'tpm');
    await peekGate(quotaGuard, provider, 'spend');
    await traceSink?.write(base);
    await usage.prepare(text);
  } catch (error) {
    // Refused before anything was sent: recorded as refused, and never billed.
    await finish('failed', error);
    throw error;
  }
  try {
    const result = await synthesize();
    const billedChars =
      'billedChars' in result && typeof result.billedChars === 'number'
        ? result.billedChars
        : undefined;
    await finish('succeeded', undefined, billedChars);
    return result;
  } catch (error) {
    await finish('failed', error);
    throw error;
  }
}

/**
 * Provider-level token and spend windows are peeked, never consumed: a refusal
 * fabricates no usage. Null or below 1 means the window is not enforced.
 */
async function peekGate(
  quotaGuard: GatewayTtsOptions['quotaGuard'],
  provider: ProviderRecord,
  kind: 'tpm' | 'spend'
): Promise<void> {
  if (!quotaGuard) return;
  const limit = kind === 'tpm' ? provider.tpmLimit : provider.spendLimitMicros;
  if (limit === null || limit === undefined || limit < 1) return;
  const peek = await quotaGuard.peekRequest({
    tenantId: provider.tenantId,
    subject: `provider:${provider.id}:${kind}`,
    limit,
    windowMs: kind === 'tpm' ? 60_000 : 86_400_000
  });
  if (peek === null) return;
  if (!peek.allowed)
    throw new QuotaExceededError(`provider:${provider.id}:${kind}`, peek.retryAfterMs);
}

/** Builds the one-shot synthesizer for a resolved `segment-duration` binding. */
export function gatewayTtsSynthesize(
  options: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>
): GatewayTtsVoice['synthesize'] {
  return async ({ text, model, voice, signal }) => {
    const { provider, route, apiKey } = await currentRoute(options, binding, 'openai.audio.speech');
    const url = new URL(`${versionedSpeechBase(provider.baseUrl)}/audio/speech`);
    if (url.protocol !== 'https:') throw new Error('app_host_speech_endpoint_invalid');
    // Request facts for diagnostics. Never the credential, never the narration.
    const request = { url: url.toString(), model, voice, inputChars: Array.from(text).length };
    const failure = (code: string, detail: Record<string, unknown>, cause?: unknown) =>
      Object.assign(new Error(code, cause === undefined ? undefined : { cause }), {
        speechDiagnostic: { ...request, ...detail }
      });
    const { audio } = await governed(
      options,
      { binding, provider, route, protocol: 'openai.audio.speech', text, voice },
      async () => {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            input: text,
            voice,
            response_format: 'mp3'
          }),
          signal
        }).catch((cause: unknown) => {
          // The transport failed before any status line existed: this is not a
          // provider refusal and changing the voice cannot fix it.
          if (signal.aborted) throw cause;
          throw failure(
            'app_host_speech_upstream_unreachable',
            { reason: transportReason(cause) },
            cause
          );
        });
        if (!response.ok) {
          // Bounded, classified excerpt of the provider's own answer. The full
          // body may echo request data or be arbitrarily large, so at most a few
          // kilobytes are read and only a short sanitized head is retained.
          const rejected = await readBounded(response.body, 4096);
          await response.body?.cancel().catch(() => undefined);
          throw failure(`app_host_speech_upstream_rejected_${response.status}`, {
            status: response.status,
            reason: rejectionReason(rejected),
            upstreamMessage: upstreamExcerpt(rejected, [apiKey, text])
          });
        }
        const audio = new Uint8Array(
          await response.arrayBuffer().catch((cause: unknown) => {
            if (signal.aborted) throw cause;
            throw failure(
              'app_host_speech_upstream_interrupted',
              { status: response.status },
              cause
            );
          })
        );
        // This protocol reports no billed count, so the estimate stands.
        return { audio };
      }
    );
    return audio;
  };
}

/**
 * Builds the whole-narration synthesizer for a resolved `word-timeline`
 * binding. The client is chosen by the route's own protocol, so a 2.0 route
 * never speaks the 3.0 wire format or the reverse. For 2.0 the route's upstream
 * model id is the resource id; for 3.0 it is the model id.
 */
export function gatewayTtsSynthesizeTimeline(
  options: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>
): GatewayTtsTimelineVoice['synthesizeTimeline'] {
  return async ({ text, voice, signal }) => {
    const route = await options.store.getRoute(binding.model.tenantId, binding.route.id);
    const protocol = route?.protocol;
    if (!route || (protocol !== VOLCENGINE_TTS_PROTOCOL && protocol !== VOLCENGINE_TTS_3_PROTOCOL))
      throw new Error('app_host_speech_route_changed');
    const { provider, apiKey } = await currentRoute(options, binding, protocol);
    const upstream = { baseUrl: provider.baseUrl, apiKey };
    return governed(options, { binding, provider, route, protocol, text, voice }, () =>
      protocol === VOLCENGINE_TTS_PROTOCOL
        ? synthesizeVolcengineTts(
            {
              text,
              resource: route.upstreamModelId as VolcengineTtsResource,
              speaker: voice,
              signal
            },
            upstream
          )
        : synthesizeVolcengineTts3({ text, model: route.upstreamModelId, voice, signal }, upstream)
    );
  };
}
