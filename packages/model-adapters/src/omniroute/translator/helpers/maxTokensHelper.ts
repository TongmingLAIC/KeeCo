/* eslint @typescript-eslint/no-explicit-any: off -- Pinned upstream dynamic JSON codec; KeeCo validates capabilities at providers/translation.ts. */
/**
 * @omniroute Adapted from open-sse/translator/helpers/maxTokensHelper.ts
 * Source: 2f2c1957638c59c9f846dc2775488871df28a123 (MIT).
 * Provenance: packages/model-adapters/upstream/omniroute.json and LICENSE.omniroute.
 * KeeCo: portable imports; no application state, network, or global fetch patch.
 */
import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
const DEFAULT_MIN_TOKENS = 32000;

export interface AdjustMaxTokensOptions {
  /**
   * Keep a positive explicit client cap (max_tokens / max_completion_tokens) instead of
   * raising it to the tool floor, so e.g. a 1-token prompt-cache warm request stays 1 token.
   */
  honorExplicitCap?: boolean;
}

/**
 * Adjust max_tokens based on request context
 * @param {object} body - Request body
 * @param {AdjustMaxTokensOptions} [options]
 * @returns {number} Adjusted max_tokens
 */
export function adjustMaxTokens(body: any, options: AdjustMaxTokensOptions = {}) {
  const requestedMaxTokens = body.max_tokens ?? body.max_completion_tokens;
  const hasExplicitCap = typeof requestedMaxTokens === 'number' && requestedMaxTokens > 0;
  if (!hasExplicitCap) return DEFAULT_MAX_TOKENS;
  let maxTokens = requestedMaxTokens;

  // Auto-increase for tool calling to prevent truncated arguments
  // Tool calls with large content (like writing files) need more tokens
  if (
    !options.honorExplicitCap &&
    body.tools &&
    Array.isArray(body.tools) &&
    body.tools.length > 0
  ) {
    if (maxTokens < DEFAULT_MIN_TOKENS) {
      maxTokens = DEFAULT_MIN_TOKENS;
    }
  }

  return Math.max(1, maxTokens);
}
