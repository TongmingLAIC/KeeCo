export { applyOutputAllowance, resolveOutputAllowance } from './providers/output-budget.js';
export { sanitizeOpenAiToolName } from './providers/transcript.js';
export {
  fetchAnthropicOutputCapacity,
  resolveAnthropicRequestLimit
} from './providers/anthropic.js';
/**
 * HTTP provider adapters for the ModelClient port. Protocol identifiers and
 * URL/auth conventions match the legacy gateway (inferenceapi/protocols.go).
 *
 * Language ModelClient adapters serve the in-process agent loop. Production
 * MaaS traffic uses the host-owned native gateway and its versioned routing
 * policy. `translation.ts` exposes explicit protocol capabilities; opaque
 * reasoning/file state stays on native routes. Historical ModelClient bindings
 * retain their sealed provider and route identity.
 *
 * Failures stay public-safe: no raw bodies, credentials, or redirect
 * targets. Truncated/refused completions are errors. Transcript replay
 * consumes P02 v2 `toolCalls[]` verbatim.
 */

export {
  ProviderParameterRefusalError,
  ProviderHttpError,
  ProviderOutputLimitError,
  isProviderHttpError
} from './providers/errors.js';
export { retriesParameterRefusal, routeWire } from './providers/compatibility.js';
export {
  supportsEmbeddingTranslation,
  resolveEmbeddingMedia,
  multimodalEmbeddingItems,
  MULTIMODAL_EMBEDDING_PROVIDERS
} from './providers/multimodal-embeddings.js';
export * from './providers/parameters.js';
export type { ProviderErrorCode } from './providers/errors.js';
export {
  generateWithEmptyCompletionRetry,
  isTransientProviderRefusal,
  transientRetryDelay,
  withEmptyCompletionRetry
} from './providers/recovery.js';
export { AnthropicMessagesModelAdapter } from './providers/anthropic.js';
export { GeminiGenerateContentModelAdapter, geminiBase } from './providers/gemini.js';
export { OpenAIChatModelAdapter } from './providers/openai-chat.js';
export { OpenAIResponsesModelAdapter } from './providers/openai-responses.js';
export {
  createProviderModelClient,
  isKnownProtocol,
  isLanguageProtocol
} from './providers/factory.js';
export {
  PROTOCOL_CATALOG,
  codingAgentNativeProtocol,
  lookupProtocol,
  protocolIds
} from './providers/catalog.js';
export type {
  ContentModality,
  ProtocolDescriptor,
  ProtocolIngress,
  ProtocolOperation,
  ProtocolRole,
  SpeechCueStyle
} from './providers/catalog.js';
export { inspectRequest } from './providers/modalities.js';
export type { RequestInspection } from './providers/modalities.js';
export { planProtocolExecution } from './providers/plan.js';
export type { ProtocolExecutionMode, ProtocolPlan } from './providers/plan.js';
export { prepareNativeInvocation, preservedNativeFields } from './providers/native.js';
export type { NativeInvocation } from './providers/native.js';
export type {
  KnownProtocol,
  LanguageProtocol,
  ProviderFinishReason,
  ProviderModelOptions,
  ProviderTurn,
  ProviderUsage,
  ResolvedModelBinding
} from './providers/types.js';
export {
  CHAT_COMPAT_PROTOCOLS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TIMEOUT_MS,
  KNOWN_PROTOCOLS,
  LANGUAGE_PROTOCOLS,
  NON_LANGUAGE_PROTOCOLS
} from './providers/types.js';
export {
  compileGenerationParameters,
  validateGenerationParameters
} from './providers/generation-parameters.js';

export * from './development.js';
export * from './providers/native-transport.js';
export * from './providers/translation.js';
export * from './providers/unit-usage.js';
export * from './providers/embeddings.js';
export {
  countProviderInput,
  supportsProviderInputCount,
  ProviderInputCountError
} from './providers/input-count.js';

export * from './providers/video.js';
export * from './omniroute/video/poll-retry.js';

export { supportsVideoTranslation } from './providers/catalog.js';
