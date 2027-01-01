import { lookupProtocol } from './catalog.js';
import { ProviderHttpError } from './errors.js';
import { AnthropicMessagesModelAdapter } from './anthropic.js';
import { GeminiGenerateContentModelAdapter } from './gemini.js';
import { OpenAIChatModelAdapter } from './openai-chat.js';
import { OpenAIResponsesModelAdapter } from './openai-responses.js';
import type { ProtocolModelClient, ResolvedModelBinding } from './types.js';
import { KNOWN_PROTOCOLS } from './types.js';

// Moved to the pure registry so Node-free closures import the same answer
// without the adapter factories; re-exported here for existing consumers.
export { isLanguageProtocol } from './catalog.js';

export function isKnownProtocol(protocol: string): protocol is (typeof KNOWN_PROTOCOLS)[number] {
  return lookupProtocol(protocol) !== undefined;
}

/**
 * Build a ModelClient from a P03-resolved database binding. Credentials stay
 * on the adapter; unsupported catalog protocols fail closed instead of being
 * silently dropped.
 */
export function createProviderModelClient(binding: ResolvedModelBinding): ProtocolModelClient {
  const protocol = binding.protocol.trim().toLowerCase();
  const descriptor = lookupProtocol(protocol);
  const options = {
    ...(binding.dispatch ? { dispatch: binding.dispatch } : {}),
    ...(binding.requestedOutputTokens !== undefined
      ? { requestedOutputTokens: binding.requestedOutputTokens }
      : {}),
    ...(binding.modelOutputCapacity !== undefined
      ? { modelOutputCapacity: binding.modelOutputCapacity }
      : {}),
    ...(binding.generationParameters ? { generationParameters: binding.generationParameters } : {}),
    ...(binding.parameters ? { parameters: { ...binding.parameters, protocol } } : {}),
    baseUrl: binding.baseUrl,
    model: binding.model,
    apiKey: binding.apiKey,
    ...(binding.timeoutMs !== undefined ? { timeoutMs: binding.timeoutMs } : {}),
    ...(binding.maxTokens !== undefined ? { maxTokens: binding.maxTokens } : {}),
    ...(binding.maxResponseBytes !== undefined
      ? { maxResponseBytes: binding.maxResponseBytes }
      : {}),
    id: binding.id ?? `provider:${protocol}:${binding.modelId ?? binding.model}`
  };
  if (!descriptor)
    throw new ProviderHttpError('provider_unsupported_protocol', 0, `不支持的模型协议 ${protocol}`);
  if (!descriptor.modelClient)
    throw new ProviderHttpError(
      'provider_unsupported_protocol',
      0,
      `模型协议 ${protocol} 不是语言模型客户端`
    );
  switch (protocol) {
    case 'openai.chat':
    case 'ark.chat':
      return new OpenAIChatModelAdapter(options);
    case 'openai.responses':
      return new OpenAIResponsesModelAdapter(options);
    case 'anthropic.messages':
      return new AnthropicMessagesModelAdapter(options);
    case 'gemini.generate_content':
      return new GeminiGenerateContentModelAdapter(options);
    default:
      throw new ProviderHttpError(
        'provider_unsupported_protocol',
        0,
        `不支持的模型协议 ${protocol}`
      );
  }
}
