import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { z } from 'zod';

const parametersSchema = z
  .object({
    part: z.literal('index'),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict();

const resultSchema = z
  .object({
    part: z.literal('index'),
    pageVersion: z.literal(1).optional(),
    rangeUnit: z.literal('entries'),
    offset: z.number().int().nonnegative(),
    calls: z
      .array(
        z
          .object({
            callId: z.string().min(1),
            tool: z.string().min(1),
            recordedAt: z.string().datetime(),
            goalEvidenceEligible: z.boolean(),
            goalObservationEligible: z.boolean().optional()
          })
          .strict()
      )
      .max(50),
    nextOffset: z.number().int().nonnegative().nullable()
  })
  .strict();

export function agentResultIndex(
  parameters: Record<string, unknown>,
  calls: z.infer<typeof resultSchema>['calls'],
  bounded: boolean
) {
  const { offset = 0, limit = 20 } = parametersSchema.parse(parameters);
  const result = {
    part: 'index',
    ...(bounded ? { pageVersion: 1 } : {}),
    rangeUnit: 'entries',
    offset,
    calls: calls.slice(offset, offset + limit),
    nextOffset: offset + limit < calls.length ? offset + limit : null
  };
  if (bounded) {
    while (utf8ByteLength(JSON.stringify(result)) > SESSION_TOOL_RESULT_BYTES) {
      if (result.calls.length <= 1) throw new Error('tool_result_range_invalid');
      result.calls.pop();
      result.nextOffset = offset + result.calls.length;
    }
  }
  validateAgentResultIndex(parameters, result);
  return result;
}

/** A persisted index is metadata, never a content readback or memory copy. */
export function validateAgentResultIndex(parameters: unknown, value: unknown): void {
  const input = parametersSchema.parse(parameters);
  const result = resultSchema.parse(value);
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  if (
    result.offset !== offset ||
    result.calls.length > limit ||
    (result.pageVersion === 1 &&
      utf8ByteLength(JSON.stringify(result)) > SESSION_TOOL_RESULT_BYTES) ||
    (result.nextOffset !== null &&
      (result.calls.length === 0 ||
        (result.pageVersion !== 1 && result.calls.length !== limit) ||
        result.nextOffset !== offset + result.calls.length)) ||
    new Set(result.calls.map((call) => call.callId)).size !== result.calls.length
  )
    throw new Error('tool_result_index_invalid');
}
