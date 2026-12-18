import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
import { ModelCallBudgetError } from '@keeco/agent-protocol';
import { ProviderHttpError } from './errors.js';
import { asRecord } from './parse.js';

/** Capacity bounds explicit generation allowances. */
export function resolveOutputAllowance(
  capacity: number | null | undefined,
  ...budgets: (number | undefined)[]
): number | undefined {
  if (capacity != null && (!Number.isSafeInteger(capacity) || capacity < 1))
    throw new ProviderHttpError('provider_invalid_response', 0, 'Invalid model output capacity.');
  const requested = budgets.filter((value): value is number => value !== undefined);
  if (requested.some((value) => !Number.isSafeInteger(value) || value < 1))
    throw new ProviderHttpError(
      'provider_invalid_response',
      0,
      'Invalid request output allowance.'
    );
  return requested.length ? Math.min(capacity ?? Infinity, ...requested) : undefined;
}

/** Apply the allowance in the egress protocol's wire format. Native client fields take precedence. */
export function applyOutputAllowance(
  protocol: string,
  body: Record<string, unknown>,
  options: {
    explicit?: number | undefined;
    capacity?: number | null | undefined;
    defaultOutputTokens?: number | undefined;
    /** The output field a route declares its server reads, when it differs from the protocol's. */
    outputTokens?: 'max_tokens' | 'max_completion_tokens' | undefined;
  } = {}
): Record<string, unknown> {
  const { explicit, capacity, defaultOutputTokens = DEFAULT_MAX_TOKENS } = options;
  if (protocol === 'gemini.generate_content') {
    const config = asRecord(body.generationConfig);
    if (
      explicit === undefined &&
      (config?.maxOutputTokens !== undefined || (body.generationConfig !== undefined && !config))
    )
      return body;
    return {
      ...body,
      generationConfig: {
        ...config,
        maxOutputTokens: explicit ?? resolveOutputAllowance(capacity, defaultOutputTokens)
      }
    };
  }
  const chat = protocol === 'openai.chat' || protocol === 'ark.chat';
  if (!chat && protocol !== 'anthropic.messages' && protocol !== 'openai.responses')
    throw new ModelCallBudgetError('model_call_budget_protocol_unsupported');
  if (
    chat &&
    explicit === undefined &&
    (body.max_tokens !== undefined || body.max_completion_tokens !== undefined)
  )
    return body;
  const declaredCompletionField =
    protocol === 'openai.chat' && options.outputTokens === 'max_completion_tokens';
  const field =
    protocol === 'openai.responses'
      ? 'max_output_tokens'
      : (chat && body.max_completion_tokens !== undefined) || declaredCompletionField
        ? 'max_completion_tokens'
        : 'max_tokens';
  if (explicit === undefined && body[field] !== undefined) return body;
  return { ...body, [field]: explicit ?? resolveOutputAllowance(capacity, defaultOutputTokens) };
}
