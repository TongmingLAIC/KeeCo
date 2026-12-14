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

/** The port the model media tool calls for a Volcengine speech synthesis. */
export interface GatewayTtsMediaSynthesisInput {
  /** The Volcengine protocol the tool was called with; decides how the model is looked up. */
  protocol: typeof VOLCENGINE_TTS_PROTOCOL | typeof VOLCENGINE_TTS_3_PROTOCOL;
  /**
   * A catalog model's id or alias. Empty means "the person's model for this
   * protocol", resolved from the catalog. The `providerKey/upstreamModelId` form
   * the OpenAI-compatible path accepts is refused: a Volcengine synthesis needs
   * the catalog route, which carries the protocol, the price and the caption style.
   */
  modelIdentifier: string;
  text: string;
  voice: string;
  signal: AbortSignal;
}

/** Says a refusal in the person's terms; the cause code stays for the log. */
function speechRouteChanged(userGuidance: string): Error {
  return Object.assign(new Error('app_host_speech_route_changed'), { userGuidance });
}

/**
 * The person's enabled catalog models whose route speaks exactly this
 * protocol, authorized the same way a named model is. Each carries the
 * upstream model name its route was created with, which is the name a person
 * reads in the model's details and so the name they are likely to type.
 */
async function speechModelsForProtocol(
  options: GatewayTtsOptions,
  protocol: string
): Promise<Array<{ id: string; modelId: string; upstreamModelIds: string[] }>> {
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  const models = await options.store.listModels(options.principal.tenantId, { status: 'enabled' });
  const matches: Array<{ id: string; modelId: string; upstreamModelIds: string[] }> = [];
  for (const model of models) {
    if (!(await policy.canUse(options.principal, model))) continue;
    const routes = (await options.store.listRoutes(model.tenantId, model.id)).filter(
      (route) => route.status === 'enabled' && route.protocol === protocol
    );
    if (routes.length)
      matches.push({
        id: model.id,
        modelId: model.modelId,
        upstreamModelIds: [...new Set(routes.map((route) => route.upstreamModelId))]
      });
  }
  return matches;
}

type SpeechModel = Awaited<ReturnType<typeof speechModelsForProtocol>>[number];

/** The candidates whose upstream name is exactly the given name, whatever its case. */
function speechModelsNamed(candidates: SpeechModel[], modelIdentifier: string): SpeechModel[] {
  const wanted = modelIdentifier.trim().toLowerCase();
  return candidates.filter((item) =>
    item.upstreamModelIds.some((upstream) => upstream.toLowerCase() === wanted)
  );
}

/**
 * Every protocol a model the person may use speaks, found by the name the
 * tool used for it: the upstream name on one of its routes, or its own id or
 * alias. The tool is told protocol names but not which model speaks which, so
 * it guesses; a refusal that names the model's real protocol lets its next
 * call be right instead of another guess.
 */
async function speechProtocolsOfNamed(
  options: GatewayTtsOptions,
  modelIdentifier: string
): Promise<string[]> {
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  const wanted = modelIdentifier.trim().toLowerCase();
  const models = await options.store.listModels(options.principal.tenantId, { status: 'enabled' });
  const protocols = new Set<string>();
  for (const model of models) {
    if (!(await policy.canUse(options.principal, model))) continue;
    const enabled = (await options.store.listRoutes(model.tenantId, model.id)).filter(
      (route) => route.status === 'enabled'
    );
    const named =
      enabled.some((route) => route.upstreamModelId.toLowerCase() === wanted) ||
      model.id.toLowerCase() === wanted ||
      model.modelId.toLowerCase() === wanted;
    if (named) for (const route of enabled) protocols.add(route.protocol);
  }
  return [...protocols].sort();
}

/**
 * The catalog id for a model a person named by the upstream name its details
 * show, among the models they may use that speak this protocol. Null when the
 * name is not one of those: the caller then keeps the name it was given and
 * lets the transport answer for it, so its own errors stay as they were.
 */
export async function resolveSpeechModelByName(
  options: GatewayTtsOptions,
  input: { modelIdentifier: string; protocol: string }
): Promise<string | null> {
  const wanted = input.modelIdentifier.trim().toLowerCase();
  if (!wanted || wanted === input.protocol) return null;
  // A name the catalog already answers for is left to the transport; only a
  // name it does not know is looked up among the protocol's models.
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  const known = await modelCandidates(
    options.store,
    policy,
    options.principal,
    input.modelIdentifier
  ).then(
    (models) => models.length > 0,
    () => false
  );
  if (known) return null;
  const candidates = await speechModelsForProtocol(options, input.protocol);
  const named = speechModelsNamed(candidates, input.modelIdentifier);
  // Two models under one name: which one is meant cannot be known, so neither is.
  return named.length === 1 ? named[0]!.id : null;
}

/** What a refusal may say about the protocol's models, so the next call can name one. */
function speechModelRefusal(candidates: SpeechModel[], name: string) {
  const noneAdded =
    candidates.length === 0
      ? `还没有添加${name}模型。请先在模型管理里添加一个，接口选「${name}」。`
      : undefined;
  const known = candidates
    .map((item) => `「${item.upstreamModelIds.join(' / ')}」（目录 ID ${item.id}）`)
    .join('、');
  return { noneAdded, known };
}

/** The protocol's one model, for a call that named none. */
async function unnamedSpeechModel(
  candidates: SpeechModel[],
  name: string,
  refusal: ReturnType<typeof speechModelRefusal>
): Promise<string> {
  if (candidates.length !== 1)
    throw speechRouteChanged(
      refusal.noneAdded ??
        `有 ${candidates.length} 个${name}模型，不知道用哪一个。请在 model 里填其中一个：${refusal.known}。`
    );
  return candidates[0]!.id;
}

/**
 * The model a call named: the catalog's own answer for that id or alias, or
 * else the protocol's one model whose upstream name is that name. A name that
 * fits neither is refused and never swapped for another model.
 */
async function namedSpeechModel(
  options: GatewayTtsOptions,
  candidates: SpeechModel[],
  modelIdentifier: string,
  protocolAsked: string,
  name: string,
  refusal: ReturnType<typeof speechModelRefusal>
): Promise<string> {
  if (await resolveGatewayTts(options, modelIdentifier)) return modelIdentifier;
  const byUpstream = speechModelsNamed(candidates, modelIdentifier);
  if (byUpstream.length === 1) return byUpstream[0]!.id;
  // The name may be a model the person has under another protocol. Saying so
  // lets the tool's next call name that protocol instead of guessing again.
  const speaks = (await speechProtocolsOfNamed(options, modelIdentifier)).filter(
    (protocol) => protocol !== protocolAsked
  );
  throw speechRouteChanged(
    refusal.noneAdded ??
      (speaks.length
        ? `模型「${modelIdentifier}」用的不是${name}，而是 ${speaks.join('、')}。请把 protocol 改成 ${speaks.join('、')} 后重试，model 保持不变。`
        : `没有叫「${modelIdentifier}」的${name}模型。${
            byUpstream.length > 1 ? '有几个模型都用这个名字，' : ''
          }请在 model 里填其中一个：${refusal.known}。`)
  );
}

/**
 * One whole synthesis for the model media tool: the audio and nothing else.
 * The caption words the timeline reports are dropped here, since the tool has
 * no use for them. Governance is the same wrapper the narration port goes
 * through, so the request is rate-limited, traced and metered exactly once.
 */
export async function gatewayTtsMediaSynthesis(
  options: GatewayTtsOptions,
  input: GatewayTtsMediaSynthesisInput
): Promise<Uint8Array> {
  const name =
    input.protocol === VOLCENGINE_TTS_3_PROTOCOL ? '火山引擎语音合成 3.0' : '火山引擎语音合成 2.0';
  const candidates = await speechModelsForProtocol(options, input.protocol);
  const refusal = speechModelRefusal(candidates, name);
  // A slash in a name is usually the `connection/model` form, which names no
  // catalog model. But an upstream name may itself contain one (a vendor's
  // namespace), so a name that is some model's is let through to be judged.
  if (
    input.modelIdentifier.includes('/') &&
    !(await speechProtocolsOfNamed(options, input.modelIdentifier)).length
  )
    throw speechRouteChanged(
      refusal.noneAdded ??
        `火山引擎语音合成只能通过已添加的语音模型调用。model 可以留空，或填上游模型名、目录 ID，不要用「连接/模型 ID」的写法。当前可用：${refusal.known}。`
    );
  // The tool is told protocol names but not model names, so it often passes the
  // protocol itself as the model. That reads as "whatever model speaks this".
  const named = input.modelIdentifier && input.modelIdentifier !== input.protocol;
  // Nothing named: the protocol's one model. Named: the catalog's own answer for
  // that id or alias, or else the protocol's one model whose upstream name is
  // that name. A name that fits none of these is refused, never swapped.
  const modelId = named
    ? await namedSpeechModel(
        options,
        candidates,
        input.modelIdentifier,
        input.protocol,
        name,
        refusal
      )
    : await unnamedSpeechModel(candidates, name, refusal);
  const resolved = await resolveGatewayTts(options, modelId);
  // The media tool synthesizes once; the per-segment path is the narration port's.
  if (!resolved || resolved.speechCues !== 'word-timeline')
    throw speechRouteChanged(
      refusal.noneAdded ??
        (named
          ? `模型「${input.modelIdentifier}」不是可用的火山引擎语音模型。model 可以留空，由系统按协议选择；或填其中一个：${refusal.known}。`
          : `这个协议对应的语音模型当前不可用。`)
    );
  if (resolved.binding.route.protocol !== input.protocol)
    throw speechRouteChanged(
      `模型「${resolved.binding.model.modelId}」用的是 ${resolved.binding.route.protocol}，不是 ${input.protocol}。请把 protocol 改成模型实际使用的协议，或把 model 留空。`
    );
  const { audio } = await gatewayTtsSynthesizeTimeline(
    options,
    resolved.binding
  )({
    text: input.text,
    model: resolved.binding.route.upstreamModelId,
    voice: input.voice,
    signal: input.signal
  });
  return audio;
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
