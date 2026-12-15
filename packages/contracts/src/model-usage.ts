/** Quantities are decimal strings; monetary calculations never use floating point. */
export interface ModelUnitUsage {
  unit: 'request' | 'image' | 'character' | 'audio-second' | 'video-second' | 'search-unit';
  quantity: string;
}

export type ModelCallStatus = 'succeeded' | 'failed' | 'cancelled' | 'truncated' | 'refused';
export const modelUsageFailureReasons = [
  'provider_output_limit_exceeded',
  'provider_context_exceeded',
  'provider_authentication_failed',
  'provider_permission_denied',
  'provider_subscription_invalid',
  'provider_timeout',
  'provider_unreachable'
] as const;
export type ModelUsageFailureReason = (typeof modelUsageFailureReasons)[number];

/** A single metered request. Null counts and prices mean the source did not report them. */
export interface ModelUsageHistoryRow {
  id: string;
  createdAt: string;
  providerLabel: string | null;
  modelLabel: string | null;
  status: ModelCallStatus | null;
  attemptIndex: number | null;
  latencyMs: number | null;
  httpStatus: number | null;
  failureReason: ModelUsageFailureReason | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  /**
   * Characters billed for a speech synthesis, which has no tokens. Present only
   * for a record metered in characters; the page shows them in the input column.
   */
  characters: number | null;
  costDecimal: string | null;
  currency: string | null;
}

export interface ModelUsageHistoryQuery {
  provider?: string | undefined;
  model?: string | undefined;
  before?: string;
  beforeId?: string;
}

export interface ModelUsageHistoryPage {
  rows: ModelUsageHistoryRow[];
  providers: { value: string; label: string | null }[];
  models: { value: string; label: string | null }[];
  next: { before: string; beforeId: string } | null;
}
