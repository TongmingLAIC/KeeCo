import { newEntityId } from '@keeco/ids';
import type { DriverTranscriptEntry } from '@keeco/agent-protocol';
import { providerError } from './errors.js';
import type { ProviderFinishReason, ProviderTurn, ProviderUsage } from './types.js';

/**
 * Call id for one provider tool call: the wire id when the server sent one, since
 * the next request replays it, otherwise a minted one. The run ledger keys a tool
 * dispatch by call id for the whole run, so it can never be empty.
 */
export function callIdFrom(wireId: unknown, mint: () => string): string {
  return typeof wireId === 'string' && wireId.trim() ? wireId : mint();
}

/**
 * Call ids for one turn. The wire id is kept as sent the first time it arrives,
 * since the next request replays it; the run ledger keys a tool dispatch by call
 * id for the whole run, so a missing or already used one is replaced by a minted
 * id, and one wire id keeps the same replacement for the whole turn.
 */
export function toolCallIds(
  transcript: readonly DriverTranscriptEntry[],
  mint: () => string,
  reserved?: readonly string[]
): (wireId: unknown) => string {
  const used = new Set<string>(reserved);
  for (const entry of transcript) {
    for (const call of entry.toolCalls ?? []) used.add(call.id);
    if (entry.toolCallId) used.add(entry.toolCallId);
  }
  const ids = new Map<string, string>();
  const allocate = () => {
    let id: string;
    do id = mint();
    while (used.has(id));
    used.add(id);
    return id;
  };
  return (wireId) => {
    if (typeof wireId !== 'string' || !wireId.trim()) return allocate();
    let id = ids.get(wireId);
    if (id === undefined) {
      id = used.has(wireId) ? allocate() : wireId;
      used.add(id);
      ids.set(wireId, id);
    }
    return id;
  };
}

// Keep partial provider content out of serialized/public errors. Only the
// trusted adapter boundary may promote it to a governed, metered response.
const truncatedTurns = new WeakMap<object, ProviderTurn>();
export function truncatedTurn(error: unknown): ProviderTurn | undefined {
  return error instanceof Error ? truncatedTurns.get(error) : undefined;
}

export function numberField(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

// Some compatible providers omit call IDs. Mint once when settling the response,
// so transcript replay and tool results use the same identity.
export function providerToolCallId(id: unknown): string {
  return typeof id === 'string' && id.trim() ? id : newEntityId();
}

/** Tool schemas use a JSON object. A parseable fragment is never a completion signal. */
export function hasObjectArguments(raw: string): boolean {
  try {
    return asRecord(JSON.parse(raw)) !== undefined;
  } catch {
    return false;
  }
}

export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function optionalTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function usageFromUnknown(
  value: unknown,
  kind: 'openai' | 'anthropic' | 'gemini'
): ProviderUsage | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  // Some Anthropic-compatible gateways report OpenAI-inclusive input buckets
  // in a named billing envelope. Adding their cache count again overcharges.
  const billing = asRecord(record['billing_usage']);
  if (
    kind === 'anthropic' &&
    billing?.['source'] === 'oai_chat' &&
    billing['semantic'] === 'openai'
  ) {
    const source = asRecord(billing['openai_usage']);
    if (
      !source ||
      optionalTokenCount(source['prompt_tokens']) === undefined ||
      optionalTokenCount(source['completion_tokens']) === undefined
    )
      return undefined;
    const normalized = usageFromUnknown(source, 'openai');
    return normalized
      ? {
          ...normalized,
          implicitCacheHitTokens: normalized.cacheReadTokens ?? 0,
          explicitCacheReadTokens: 0
        }
      : undefined;
  }
  const cacheReadTokens = optionalTokenCount(
    kind === 'anthropic'
      ? record['cache_read_input_tokens']
      : kind === 'gemini'
        ? record['cachedContentTokenCount']
        : (asRecord(record['prompt_tokens_details'])?.['cached_tokens'] ??
          asRecord(record['input_tokens_details'])?.['cached_tokens'] ??
          record['prompt_cache_hit_tokens'])
  );
  const cacheWriteTokens =
    kind === 'anthropic' ? optionalTokenCount(record['cache_creation_input_tokens']) : undefined;
  const outputDetails =
    asRecord(record['completion_tokens_details']) ?? asRecord(record['output_tokens_details']);
  const reasoningTokens = optionalTokenCount(
    kind === 'gemini' ? record['thoughtsTokenCount'] : outputDetails?.['reasoning_tokens']
  );
  const outputImageTokens = optionalTokenCount(outputDetails?.['image_tokens']);
  const inputTokens =
    kind === 'gemini'
      ? numberField(record['promptTokenCount'])
      : kind === 'anthropic'
        ? numberField(record['input_tokens'] ?? record['prompt_tokens'])
        : numberField(record['prompt_tokens'] ?? record['input_tokens']);
  // Anthropic reports disjoint input buckets; other protocols include cached input.
  const promptTokens =
    inputTokens + (kind === 'anthropic' ? (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : 0);
  const completionTokens =
    kind === 'gemini'
      ? numberField(record['candidatesTokenCount'])
      : kind === 'anthropic'
        ? numberField(record['output_tokens'] ?? record['completion_tokens'])
        : numberField(record['completion_tokens'] ?? record['output_tokens']);
  const totalTokens =
    kind === 'gemini'
      ? numberField(record['totalTokenCount'])
      : numberField(record['total_tokens']);
  if (
    !promptTokens &&
    !completionTokens &&
    !totalTokens &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    ![
      'input_tokens',
      'prompt_tokens',
      'output_tokens',
      'completion_tokens',
      'total_tokens',
      'promptTokenCount',
      'candidatesTokenCount',
      'totalTokenCount'
    ].some((key) => optionalTokenCount(record[key]) !== undefined)
  )
    return undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens: totalTokens || promptTokens + completionTokens,
    ...(cacheReadTokens !== undefined && cacheReadTokens <= promptTokens
      ? { cacheReadTokens }
      : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(outputImageTokens !== undefined ? { outputImageTokens } : {})
  };
}

export function mergeUsage(left?: ProviderUsage, right?: ProviderUsage): ProviderUsage | undefined {
  if (!left) return right;
  if (!right) return left;
  const promptTokens = right.promptTokens || left.promptTokens;
  const completionTokens = right.completionTokens || left.completionTokens;
  return {
    ...left,
    ...right,
    promptTokens,
    completionTokens,
    totalTokens: Math.max(
      right.totalTokens || 0,
      left.totalTokens || 0,
      promptTokens + completionTokens
    )
  };
}

const LENGTH_REASONS = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
  'max_tokens_reached',
  'model_context_window_exceeded',
  'model_length',
  'max_new_tokens',
  'incomplete'
]);

const REFUSED_REASONS = new Set([
  'content_filter',
  'sensitive',
  'error_toxic',
  'refusal',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety'
]);

const STOP_REASONS = new Set([
  '',
  'stop',
  'end_turn',
  'completed',
  'complete',
  'stop_sequence',
  'eos',
  'eos_token',
  'finish_reason_unspecified'
]);

const TOOL_REASONS = new Set(['tool_calls', 'function_call', 'tool_use']);

export function classifyFinishReason(
  raw: string | undefined,
  hasTools: boolean
): ProviderFinishReason {
  const value = (raw ?? '').trim().toLowerCase();
  if (TOOL_REASONS.has(value)) return 'tool_calls';
  if (STOP_REASONS.has(value)) return hasTools ? 'tool_calls' : 'stop';
  if (LENGTH_REASONS.has(value) || value === 'max_tokens') return 'length';
  if (REFUSED_REASONS.has(value)) return 'refused';
  if (value === 'cancelled' || value === 'canceled') return 'cancelled';
  return 'interrupted';
}

export function classifyGeminiFinish(
  raw: string | undefined,
  hasTools: boolean
): ProviderFinishReason {
  const value = (raw ?? '').trim().toUpperCase();
  if (value === 'MAX_TOKENS') return 'length';
  if (
    value === 'SAFETY' ||
    value === 'RECITATION' ||
    value === 'BLOCKLIST' ||
    value === 'PROHIBITED_CONTENT' ||
    value === 'SPII' ||
    value === 'IMAGE_SAFETY' ||
    value === 'IMAGE_PROHIBITED_CONTENT' ||
    value === 'IMAGE_RECITATION'
  )
    return 'refused';
  if (value && value !== 'STOP') return 'interrupted';
  if (hasTools) return 'tool_calls';
  return 'stop';
}

/** A cut or corrupted object frame, unlike keep-alive text, may have carried part of the answer. */
export function damagedFrame(data: string): boolean {
  return data.trimStart().startsWith('{');
}

export function streamErrorReported(payload: Record<string, unknown>): boolean {
  const { error } = payload;
  return typeof error === 'string' ? error !== '' : asRecord(error) !== undefined;
}

/**
 * `streamFinished` is false when a streamed response ended without its
 * terminal marker (finish reason, `[DONE]`, `message_stop`); an empty turn is
 * always an interrupted stream, even when partial text or tool JSON was received.
 */
export function settleTurn(
  turn: ProviderTurn,
  usage?: ProviderUsage,
  streamFinished = true,
  finishRaw?: string
): ProviderTurn {
  const next: ProviderTurn = {
    content: turn.content,
    ...(turn.contentParts ? { contentParts: turn.contentParts } : {}),
    ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
    ...(turn.reasoningSummary ? { reasoningSummary: turn.reasoningSummary } : {}),
    toolCalls: turn.toolCalls,
    finishReason: turn.finishReason
  };
  const merged = mergeUsage(turn.usage, usage);
  if (merged) next.usage = merged;
  if (next.finishReason === 'length') {
    const error = providerError(
      'provider_truncated',
      200,
      'model provider truncated the completion',
      next.usage
    );
    truncatedTurns.set(error, { ...next, termination: 'max-tokens' });
    throw error;
  }
  if (next.finishReason === 'refused')
    throw providerError(
      'provider_refused',
      200,
      'model provider refused the completion',
      next.usage
    );
  if (next.finishReason === 'cancelled')
    throw providerError('provider_cancelled', 0, 'model provider call cancelled', next.usage);
  if (!streamFinished || next.finishReason === 'interrupted')
    throw providerError(
      'provider_stream_interrupted',
      200,
      next.finishReason === 'interrupted' && finishRaw && /^[\w.-]{1,64}$/.test(finishRaw)
        ? `model provider ended the completion abnormally (${finishRaw})`
        : 'model provider stream ended before the completion finished',
      next.usage
    );
  if (
    (next.finishReason === 'tool_calls' && !next.toolCalls.length) ||
    next.toolCalls.some((call) => !call.name.trim()) ||
    new Set(next.toolCalls.map((call) => call.id)).size !== next.toolCalls.length
  )
    throw providerError(
      'provider_invalid_response',
      200,
      'model provider returned missing or ambiguous tool call identity',
      next.usage
    );
  if (!next.content && !next.contentParts?.length && next.toolCalls.length === 0)
    throw providerError(
      'provider_empty_completion',
      200,
      'model provider finished without an answer or tool call',
      next.usage
    );
  return next;
}
