/** One answer may continue this often, as long as every cut-off reply added text. */
export const MAX_OUTPUT_RECOVERIES = 4;

/** Only a confirmed length stop permits a new, independently authorized model call.
 * A cut-off tool following effects is ambiguous. Never replay its arguments. */
export function planOutputRecovery(input: {
  /** Recoveries already spent since the last user input or successful tool result. */
  attempts: number;
  partialText: string;
  hasToolCall: boolean;
  priorEffect: boolean;
  completionTokens?: number | undefined;
}) {
  if (input.hasToolCall && input.priorEffect) return null;
  const advanced = !input.hasToolCall && !!input.partialText.trim();
  if (input.attempts >= (advanced ? MAX_OUTPUT_RECOVERIES : 1)) return null;
  const tokens = input.completionTokens;
  const last = input.partialText.trim() && input.partialText.match(/.$/su)?.[0];
  return {
    ...(tokens && tokens > 0 && Number.isSafeInteger(tokens)
      ? { previousOutputTokens: tokens }
      : {}),
    instruction: input.hasToolCall
      ? 'The output limit cut off a tool call. Its arguments were discarded. Check completed work first. Use one smaller operation at a time and never repeat a completed action.'
      : last
        ? `The reply reached the output limit. Your next text will be appended verbatim without a separator. The final character ${JSON.stringify(last)} is already printed. Return only the missing suffix starting immediately AFTER it. Preserve formatting, including punctuation and spaces. Do not repeat the separator, earlier text or completed work. Keep reasoning brief.`
        : 'The output limit was reached before an answer. Keep reasoning brief. Answer directly using verified results, or perform only the next small step. For large documents, read bounded ranges and track coverage. Never repeat completed actions.'
  };
}
