/**
 * Gateway-backed host speech: resolves a speech-synthesis route from the personal
 * model catalog and synthesizes narration for it. Any OpenAI-compatible
 * `/audio/speech` provider works (DashScope compatible-mode qwen3-tts, OpenAI
 * itself, …); Volcengine Doubao and Alibaba Cloud's native APIs speak their own
 * HTTPS protocols. Credentials stay inside this trusted boundary; the host
 * speech port never sees them.
 */
import { connectionModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import { createGovernedNativeModelCall, type GovernedNativeOptions } from '@keeco/execution-plane';
import { readResponseLimited } from '@keeco/model-adapters/providers/http';
import { Buffer } from 'node:buffer';
import { lookupProtocol, type SpeechCueStyle } from '@keeco/model-adapters';
import {
  PersonalLocalModelAccessPolicy,
  modelCandidates,
  resolveAuthorizedModel,
  type GatewayTraceRecord,
  type ModelCatalogStore,
  type ModelPrincipal,
  type ProviderRecord,
  type RouteRecord
} from '@keeco/model-gateway';
import { newEntityId } from '@keeco/ids';
import { QuotaExceededError } from '@keeco/quota';
import { versionedSpeechBase } from './gateway-tts-base.js';
import {
  VOLCENGINE_TTS_PROTOCOL,
  synthesizeVolcengineTts,
  type VolcengineTtsResource
} from './volcengine-tts.js';
import { VOLCENGINE_TTS_3_PROTOCOL, synthesizeVolcengineTts3 } from './volcengine-tts-3.js';
import { DASHSCOPE_TTS_PROTOCOL, synthesizeDashscopeTts } from './dashscope-tts.js';
import {
  DASHSCOPE_AUDIO_TTS_PROTOCOL,
  synthesizeDashscopeAudioTts
} from './dashscope-audio-tts.js';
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
    const parsed = JSON.parse(body) as {
      error?: { code?: unknown; type?: unknown };
      code?: unknown;
    } | null;
    // OpenAI nests the code under `error`; Alibaba Cloud states it at the top level.
    return (
      token(parsed?.error?.code) ?? token(parsed?.error?.type) ?? token(parsed?.code) ?? 'http'
    );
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

export type GatewayTtsOptions = Pick<
  GovernedNativeOptions,
  'store' | 'credentials' | 'traceSink' | 'usageMeter' | 'quotaGuard' | 'fetchImpl'
> & {
  principal: ModelPrincipal;
  assertCurrent?: () => Promise<void>;
  /** The host's public-network channel, for a protocol whose audio is downloaded from a URL it names. */
  fetchMedia?: typeof fetch | undefined;
};

type SpeechCatalog = Pick<GatewayTtsOptions, 'store' | 'credentials' | 'principal'>;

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

/**
 * Synthesized audio with the media type the protocol actually produced. Every
 * protocol but one answers MP3; a consumer that needs another format transcodes
 * from this type rather than assuming one.
 */
export interface GatewayTtsAudio {
  audio: Uint8Array;
  mediaType: string;
}

export interface GatewayTtsVoice {
  modelId: string;
  voice: string;
  synthesize(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<GatewayTtsAudio>;
}

/** The synthesis protocols a personal model catalog route can speak for narration. */
export const GATEWAY_TTS_PROTOCOLS = [
  'openai.audio.speech',
  VOLCENGINE_TTS_PROTOCOL,
  VOLCENGINE_TTS_3_PROTOCOL,
  DASHSCOPE_AUDIO_TTS_PROTOCOL,
  DASHSCOPE_TTS_PROTOCOL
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
    if (!binding.provider.baseUrl.startsWith('https://')) return null;
    return { binding, speechCues };
  } catch {
    /* not found, not authorized, or no usable route: none of these is a synthesis voice */
    return null;
  }
}

/** A `word-timeline` synthesis: one utterance, the audio and the words it spoke. */
export interface GatewayTtsTimeline {
  audio: Uint8Array;
  mediaType: string;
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

/**
 * The host speech protocols the model media tool can call: those with no
 * gateway ingress, which only the trusted desktop host can reach.
 */
export const HOST_SPEECH_PROTOCOLS = [
  VOLCENGINE_TTS_PROTOCOL,
  VOLCENGINE_TTS_3_PROTOCOL,
  DASHSCOPE_AUDIO_TTS_PROTOCOL,
  DASHSCOPE_TTS_PROTOCOL
] as const;
export type HostSpeechProtocol = (typeof HOST_SPEECH_PROTOCOLS)[number];

/** How a refusal names each host speech protocol, in the person's terms. */
export const SPEECH_PROTOCOL_NAMES: Record<HostSpeechProtocol, string> = {
  [VOLCENGINE_TTS_PROTOCOL]: '火山引擎语音合成 2.0',
  [VOLCENGINE_TTS_3_PROTOCOL]: '火山引擎语音合成 3.0',
  [DASHSCOPE_AUDIO_TTS_PROTOCOL]: '阿里云 Qwen-Audio-TTS',
  [DASHSCOPE_TTS_PROTOCOL]: '阿里云 Qwen-TTS'
};

/** The port the model media tool calls for a host speech synthesis. */
export interface GatewayTtsMediaSynthesisInput {
  /** The host protocol the tool was called with; decides how the model is looked up. */
  protocol: HostSpeechProtocol;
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
  options: SpeechCatalog,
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
  options: SpeechCatalog,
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
): Promise<GatewayTtsAudio> {
  const name = SPEECH_PROTOCOL_NAMES[input.protocol];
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
        `${name}只能通过已添加的语音模型调用。model 可以留空，或填上游模型名、目录 ID，不要用「连接/模型 ID」的写法。当前可用：${refusal.known}。`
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
  if (!resolved)
    throw speechRouteChanged(
      refusal.noneAdded ??
        (named
          ? `模型「${input.modelIdentifier}」不是可用的${name}模型。model 可以留空，由系统按协议选择；或填其中一个：${refusal.known}。`
          : `这个协议对应的语音模型当前不可用。`)
    );
  if (resolved.binding.route.protocol !== input.protocol)
    throw speechRouteChanged(
      `模型「${resolved.binding.model.modelId}」用的是 ${resolved.binding.route.protocol}，不是 ${input.protocol}。请把 protocol 改成模型实际使用的协议，或把 model 留空。`
    );
  const request = {
    text: input.text,
    model: resolved.binding.route.upstreamModelId,
    voice: input.voice,
    signal: input.signal
  };
  // Either caption style serves the tool, which has no use for the caption
  // words; the audio keeps the media type its protocol produced.
  const speech =
    resolved.speechCues === 'word-timeline'
      ? await gatewayTtsSynthesizeTimeline(options, resolved.binding)(request)
      : await gatewayTtsSynthesize(options, resolved.binding)(request);
  return { audio: speech.audio, mediaType: speech.mediaType };
}

function matchesSpeechRoute(
  binding: ResolvedGatewayTts['binding'],
  candidate: ResolvedGatewayTts['binding']
) {
  return (
    candidate.model.id === binding.model.id &&
    candidate.route.id === binding.route.id &&
    candidate.route.protocol === binding.route.protocol &&
    candidate.route.upstreamModelId === binding.route.upstreamModelId &&
    candidate.provider.id === binding.provider.id &&
    candidate.provider.baseUrl === binding.provider.baseUrl &&
    candidate.provider.modelService?.digest === binding.provider.modelService?.digest
  );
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

/** Volcengine reports its own billed character count in the final frame. */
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
    billed: {
      billedChars?: number;
      billedTokens?: { input: number; output: number };
    } = {}
  ) => {
    const billedChars = billed.billedChars;
    const billedTokens = billed.billedTokens;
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
        ...(billedChars !== undefined ? { billedChars } : {}),
        ...(billedTokens !== undefined
          ? {
              promptTokens: billedTokens.input,
              completionTokens: billedTokens.output,
              totalTokens: billedTokens.input + billedTokens.output
            }
          : {})
      },
      latencyMs: Date.now() - startedAt.getTime(),
      completedAt: new Date()
    });
    await usage.settle({
      status,
      ...(billedChars !== undefined ? { billedChars } : {}),
      ...(billedTokens !== undefined ? { billedTokens } : {})
    });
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
    const reported = result as { billedChars?: unknown; billedTokens?: unknown };
    const billedChars = typeof reported.billedChars === 'number' ? reported.billedChars : undefined;
    const reportedTokens = reported.billedTokens as { input: unknown; output: unknown } | undefined;
    const billedTokens =
      typeof reportedTokens?.input === 'number' && typeof reportedTokens.output === 'number'
        ? { input: reportedTokens.input, output: reportedTokens.output }
        : undefined;
    const billed: {
      billedChars?: number;
      billedTokens?: { input: number; output: number };
    } = {};
    if (billedChars !== undefined) billed.billedChars = billedChars;
    if (billedTokens) billed.billedTokens = billedTokens;
    await finish('succeeded', undefined, billed);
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

/**
 * Builds the one-shot synthesizer for a resolved `segment-duration` binding.
 *
 * Two protocols answer in one shot. The OpenAI-compatible endpoint goes through
 * the shared transport, governed like any other model call. Alibaba Cloud's
 * Qwen-TTS speaks its own document format that the transport cannot read, so
 * it is served by the host's own client through the same governance the
 * Volcengine timelines use. Which one applies is decided by the route's own
 * protocol, read here once.
 */
export function gatewayTtsSynthesize(
  settings: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>
): GatewayTtsVoice['synthesize'] {
  if (binding.route.protocol === DASHSCOPE_TTS_PROTOCOL)
    return synthesizeDashscopeTtsRoute(settings, binding);
  const protocol = 'openai.audio.speech';
  // `fetchMedia` serves only the Qwen-TTS route above; the shared transport
  // has its own channel and must not be handed an option it does not know.
  const { principal, assertCurrent, fetchMedia: _downloadChannel, ...options } = settings;
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  const { provider, route } = binding;
  const adapter = connectionModelServiceRoute(provider, protocol)?.adapter;
  const url = adapter
    ? provider.baseUrl.replace(/\/+$/, '') + adapter.path
    : versionedSpeechBase(provider.baseUrl) + '/audio/speech';
  const call = createGovernedNativeModelCall({
    ...options,
    policy,
    acceptsRoute: (candidate) => !('kind' in candidate) && matchesSpeechRoute(binding, candidate)
  });
  return async ({ text, model, voice, signal }) => {
    signal.throwIfAborted();
    if (model !== route.upstreamModelId) throw new Error('app_host_speech_route_changed');
    const failure = (code: string, reason: string, status?: number) =>
      Object.assign(new Error(code), {
        speechDiagnostic: {
          url,
          model,
          voice,
          inputChars: Array.from(text).length,
          reason,
          status
        }
      });
    const result = await call({
      tenantId: principal.tenantId,
      userId: principal.userId,
      ...(principal.accountAuthentication && {
        accountAuthentication: principal.accountAuthentication
      }),
      modelIdentifier: binding.model.id,
      request: {
        protocol,
        body: { input: text, voice, ...(!adapter && { response_format: 'mp3' }) },
        signal,
        ...(assertCurrent && { validateInput: assertCurrent })
      }
    }).catch((cause: unknown) => {
      signal.throwIfAborted();
      const error = cause as { code?: unknown; status?: number; httpStatus?: number } | null;
      const reason =
        typeof error?.code === 'string' && /^[a-z_]{1,64}$/.test(error.code)
          ? error.code
          : 'model_dispatch_failed';
      const status = error?.status ?? error?.httpStatus;
      if (reason === 'provider_unreachable' || reason === 'provider_timeout')
        throw failure('app_host_speech_upstream_unreachable', reason);
      if (reason === 'model_revision_drift' || reason === 'model_route_unavailable')
        throw failure('app_host_speech_route_changed', reason, status);
      if (typeof status === 'number' && status >= 400 && status < 600)
        throw failure(`app_host_speech_upstream_rejected_${status}`, reason, status);
      throw failure('app_host_speech_upstream_invalid', reason);
    });
    const type = result.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (!type?.startsWith('audio/') && type !== 'application/octet-stream') {
      await result.body.cancel().catch(() => {});
      throw failure('app_host_speech_upstream_invalid', 'invalid_audio_type', result.status);
    }
    const audio = await readResponseLimited(new Response(result.body), 8_000_000).catch(() => {
      signal.throwIfAborted();
      throw failure('app_host_speech_upstream_interrupted', 'audio_read_failed', result.status);
    });
    if (!audio.length)
      throw failure('app_host_speech_upstream_invalid', 'empty_audio', result.status);
    // Labelled with what the upstream says it sent; it was asked for MP3, which
    // is the fallback for an answer that only says "octet-stream".
    return {
      audio,
      mediaType: type?.startsWith('audio/') ? type : 'audio/mpeg'
    };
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
  return async ({ text, model, voice, signal }) => {
    signal.throwIfAborted();
    const current = await resolveGatewayTts(options, binding.model.id);
    if (
      !current ||
      !matchesSpeechRoute(binding, current.binding) ||
      model !== binding.route.upstreamModelId
    )
      throw new Error('app_host_speech_route_changed');
    const { route, provider } = current.binding;
    const protocol = route.protocol;
    if (
      protocol !== VOLCENGINE_TTS_PROTOCOL &&
      protocol !== VOLCENGINE_TTS_3_PROTOCOL &&
      protocol !== DASHSCOPE_AUDIO_TTS_PROTOCOL
    )
      throw new Error('app_host_speech_route_changed');
    return governed(
      options,
      { binding: current.binding, provider, route, protocol, text, voice },
      async () => {
        await options.assertCurrent?.();
        signal.throwIfAborted();
        const upstream = {
          baseUrl: provider.baseUrl,
          apiKey: options.credentials.resolve(provider),
          ...(options.fetchImpl && { fetchImpl: options.fetchImpl })
        };
        switch (protocol) {
          case VOLCENGINE_TTS_PROTOCOL:
            return synthesizeVolcengineTts(
              {
                text,
                resource: route.upstreamModelId as VolcengineTtsResource,
                speaker: voice,
                signal
              },
              upstream
            );
          case VOLCENGINE_TTS_3_PROTOCOL:
            return synthesizeVolcengineTts3(
              { text, model: route.upstreamModelId, voice, signal },
              upstream
            );
          default:
            return synthesizeDashscopeAudioTts(
              { text, model: route.upstreamModelId, voice, signal },
              upstream
            );
        }
      }
    );
  };
}

/**
 * The Qwen-TTS synthesizer for one resolved binding. Its document format is
 * read by the host's own client, so the route is re-resolved and matched
 * before the request, as the Volcengine timelines do, and the download of the
 * audio it names goes over the host's public-network channel.
 */
function synthesizeDashscopeTtsRoute(
  options: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>
): GatewayTtsVoice['synthesize'] {
  return async ({ text, model, voice, signal }) => {
    signal.throwIfAborted();
    const current = await resolveGatewayTts(options, binding.model.id);
    if (
      !current ||
      !matchesSpeechRoute(binding, current.binding) ||
      model !== binding.route.upstreamModelId
    )
      throw new Error('app_host_speech_route_changed');
    const { route, provider } = current.binding;
    const protocol = route.protocol;
    if (protocol !== DASHSCOPE_TTS_PROTOCOL) throw new Error('app_host_speech_route_changed');
    return governed(
      options,
      { binding: current.binding, provider, route, protocol, text, voice },
      async () => {
        await options.assertCurrent?.();
        signal.throwIfAborted();
        return synthesizeDashscopeTts(
          { text, model, voice, signal },
          {
            baseUrl: provider.baseUrl,
            apiKey: options.credentials.resolve(provider),
            ...(options.fetchImpl && { fetchImpl: options.fetchImpl }),
            fetchMedia: options.fetchMedia ?? fetch
          }
        );
      }
    );
  };
}
