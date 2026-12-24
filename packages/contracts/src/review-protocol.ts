import { z } from 'zod';

export const TOOL_EXECUTION_DECISION = 'tool.execution.admit';
export const GOAL_COMPLETION_DECISION = 'goal.completion.review';
export const toolReviewChoices = ['allow', 'ask', 'deny'] as const;
export const goalReviewChoices = ['accept', 'revise', 'insufficient'] as const;

const reviewReason = z.string().refine((reason) => reason.trim().length > 0);
const goalAnswer = z.strictObject({ choice: z.enum(goalReviewChoices), reason: reviewReason });
const toolAnswer = z.strictObject({ choice: z.enum(toolReviewChoices), reason: reviewReason });

/** Live decisions and recovered receipts accept exactly the same wire response. */
export function parseReviewAnswer(point: string, text: unknown) {
  if (typeof text !== 'string' || text.length > 16_000) return;
  const schema =
    point === GOAL_COMPLETION_DECISION
      ? goalAnswer
      : point === TOOL_EXECUTION_DECISION
        ? toolAnswer
        : undefined;
  if (!schema) return;
  try {
    const result = schema.safeParse(JSON.parse(text));
    if (!result.success) return;
    // JSON.parse keeps only the last value of a duplicate key, including escaped keys.
    // These two string fields must have exactly two separators outside JSON strings.
    let quoted = false;
    let fields = 0;
    for (let i = 0; i < text.length; i++) {
      if (quoted && text[i] === '\\') i++;
      else if (text[i] === '"') quoted = !quoted;
      else if (!quoted && text[i] === ':') fields++;
    }
    return fields === 2 ? result.data : undefined;
  } catch {
    return;
  }
}
