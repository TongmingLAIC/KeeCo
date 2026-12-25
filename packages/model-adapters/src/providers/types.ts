import { LANGUAGE_PROTOCOLS } from '@keeco/contracts/language-protocol';
export {
  DEFAULT_MAX_TOKENS,
  LANGUAGE_PROTOCOLS,
  type LanguageProtocol
} from '@keeco/contracts/language-protocol';
import type { ModelResponse } from '@keeco/agent-protocol';
import type { ModelClient, ModelGenerateRequest } from '@keeco/agent-protocol';
import type { ModelParameterProfile, ModelParameterSelections } from './parameters.js';

export interface ProviderParameterOptions {
  protocol: string;
  profile: ModelParameterProfile;
  selections: ModelParameterSelections;
}

/** OpenAI-compatible chat completions; dispatched through the openai.chat adapter. */
export const CHAT_COMPAT_PROTOCOLS = ['ark.chat'] as const;

/** Known non-language surfaces: rejected as ModelClient, not deleted. */
export const NON_LANGUAGE_PROTOCOLS = [
  'model.realtime',
  'model.extension',
  'openai.embeddings',
  'multimodal.embeddings',
  'ark.multimodal.embeddings',
  'jina.embeddings',
  'gemini.embeddings',
  'llamacpp.embeddings',
  'video.generations',
  'omniroute.video-job',
  'runway.video',
  'ark.video',
  'cohere.rerank',
  'openai.images.generations',
  'openai.images.edits',
  'openai.images.variations',
  'openai.audio.speech',
  'ark.audio.generations',
  'volcengine.tts.http',
  'volcengine.tts-3.http',
  'dashscope.audio-tts.http',
  'dashscope.tts.http',
  'openai.audio.transcriptions',
  'dashscope.asr.realtime',
  'openai.audio.translations'
] as const;

export const KNOWN_PROTOCOLS = [
  ...LANGUAGE_PROTOCOLS,
  ...CHAT_COMPAT_PROTOCOLS,
  ...NON_LANGUAGE_PROTOCOLS
] as const;

export type KnownProtocol = (typeof KNOWN_PROTOCOLS)[number];

export type ProviderFinishReason =
  'stop' | 'tool_calls' | 'length' | 'refused' | 'cancelled' | 'interrupted';

export type ProviderUsage = NonNullable<ModelResponse['usage']>;

export interface ProviderTurn extends ModelResponse {
  finishReason: ProviderFinishReason;
  usage?: ProviderUsage;
}

export interface ProviderModelOptions {
  /** Trusted in-process gateway port. When supplied adapters only encode/decode protocols. */
  dispatch?: ProviderProtocolDispatch;
  /** Provider-advertised capacity retained in the trusted model catalog. */
  modelOutputCapacity?: number;
  /** Explicit per-request output allowance; not a claim about provider capacity. */
  requestedOutputTokens?: number;
  generationParameters?: import('@keeco/contracts/graph-definition').ModelParameters;
  parameters?: ProviderParameterOptions;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
  /** Legacy setting accepted for compatibility; model output capacity is provider-owned. */
  maxTokens?: number | undefined;
  /** Legacy setting accepted for compatibility; response bodies are unbounded. */
  maxResponseBytes?: number;
  id?: string;
}

/**
 * Binding handed to the adapter after P03 has resolved catalog/route/credentials.
 * Credentials exist only at this call boundary; they are never copied into
 * commands, events, or error messages.
 */
export interface ResolvedModelBinding extends ProviderModelOptions {
  protocol: string;
  modelId?: string;
  routeId?: string;
  tenantId?: string;
}

export interface ResolvedProviderOptions {
  dispatch?: ProviderProtocolDispatch;
  modelOutputCapacity?: number;
  /** Explicit per-request output allowance; not a claim about provider capacity. */
  requestedOutputTokens?: number;
  generationParameters?: import('@keeco/contracts/graph-definition').ModelParameters;
  parameters?: ProviderParameterOptions;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  /** Legacy setting accepted for compatibility; model output capacity is provider-owned. */
  maxTokens?: number | undefined;
  maxResponseBytes: number;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = Infinity;

export function resolveProviderOptions(options: ProviderModelOptions): ResolvedProviderOptions {
  return {
    ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    ...(options.requestedOutputTokens !== undefined
      ? { requestedOutputTokens: options.requestedOutputTokens }
      : {}),
    ...(options.modelOutputCapacity !== undefined
      ? { modelOutputCapacity: options.modelOutputCapacity }
      : {}),
    ...(options.generationParameters ? { generationParameters: options.generationParameters } : {}),
    ...(options.parameters ? { parameters: options.parameters } : {}),
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES
  };
}

export type AdapterGenerateRequest = ModelGenerateRequest;

export type ProviderProtocolDispatch = (
  request: import('@keeco/agent-protocol').NativeModelRequest,
  generation: ModelGenerateRequest,
  wire: { headers: Record<string, string>; query: Record<string, string> }
) => Promise<import('@keeco/agent-protocol').NativeModelResult>;

export type ProtocolModelClient = ModelClient;
