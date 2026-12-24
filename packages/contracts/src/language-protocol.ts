export { MAX_OUTPUT_RECOVERIES, planOutputRecovery } from './model-output-recovery.js';

/** Language protocols the agent ModelClient loop can speak. */
export const LANGUAGE_PROTOCOLS = [
  'openai.chat',
  'openai.responses',
  'anthropic.messages',
  'gemini.generate_content'
] as const;

/** Default generation allowance when a language request omits its output limit. */
export const DEFAULT_MAX_TOKENS = 25_600;

/** Session defaults are per generation. A model's advertised maximum is a ceiling, not a target. */
export function sessionOutputTokens(options: {
  maxOutputTokens?: number | null | undefined;
  contextWindowTokens?: number | null | undefined;
  inputTokens?: number | null | undefined;
  reasoning?: boolean | undefined;
  partialDocument?: boolean | undefined;
  documentTokens?: number | undefined;
  previousOutputTokens?: number | undefined;
}): number {
  const extended = 65_536;
  const previous = options.previousOutputTokens ?? 0;
  const target = Math.max(
    options.reasoning || options.partialDocument ? extended : DEFAULT_MAX_TOKENS,
    Math.min(extended, (options.documentTokens ?? 0) * 2),
    Number.isSafeInteger(previous) ? Math.min(extended * 2, previous * 2) : 0
  );
  const available =
    options.contextWindowTokens == null
      ? Infinity
      : options.contextWindowTokens - (options.inputTokens ?? 0);
  return Math.max(1, Math.min(target, options.maxOutputTokens ?? Infinity, available));
}

export type LanguageProtocol = (typeof LANGUAGE_PROTOCOLS)[number];

export function isSetupLanguageProtocol(value: unknown): value is LanguageProtocol {
  return LANGUAGE_PROTOCOLS.some((protocol) => protocol === value);
}

/** The native speech stream joins the catalog when a realtime model is configured on the device. */
export function isDeviceSetupProtocol(
  value: unknown
): value is LanguageProtocol | 'dashscope.asr.realtime' {
  return isSetupLanguageProtocol(value) || value === 'dashscope.asr.realtime';
}

/** Upstream model lists often mix chat IDs with dedicated media and retrieval models. */
export function isChatModelCandidate(id: string): boolean {
  return !/(embed|rerank|whisper|tts|dall-e|image|moderation)/i.test(id);
}
