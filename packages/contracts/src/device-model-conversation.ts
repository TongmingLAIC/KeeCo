import { z } from 'zod';
import { utf8ByteLength } from './utf8.js';

export const DEVICE_MODEL_CONVERSATION_BYTES = 1_048_576;
export const DEVICE_MODEL_MESSAGE_CHARACTERS = 256_000;
export const DEVICE_MODEL_INSTRUCTION_CHARACTERS = 128_000;
const reference = z.string().min(1).max(200);
const resourceInput = z.strictObject({ tenantId: reference, resourceId: reference });
const toolCall = z.strictObject({
  id: reference,
  name: reference,
  arguments: z.string().max(128_000)
});
export const deviceModelConversationSchema = resourceInput.extend({
  transcript: z
    .array(
      z.strictObject({
        role: z.enum(['user', 'assistant', 'tool']),
        content: z.string().max(DEVICE_MODEL_MESSAGE_CHARACTERS),
        reasoning: z.string().max(DEVICE_MODEL_MESSAGE_CHARACTERS).optional(),
        toolCallId: reference.optional(),
        toolName: reference.optional(),
        toolCalls: z.array(toolCall).max(64).optional()
      })
    )
    .min(1),
  tools: z
    .array(
      z.strictObject({
        id: reference,
        description: z.string().max(32_000).optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional()
      })
    )
    .max(128),
  instructions: z.array(z.string().max(DEVICE_MODEL_INSTRUCTION_CHARACTERS)).max(32).default([]),
  responseFormat: z.literal('json_object').optional(),
  displayReasoningSummary: z.literal(true).optional(),
  outputContinuationProtocol: z.literal('durable-output-v1').optional(),
  inferenceBudget: z
    .strictObject({
      protocol: z.literal('single-inference-v1'),
      maxInputTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      maxOutputTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      inputAccounting: z.literal('capacity-reservation'),
      outputReservationTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
    })
    .optional()
});

/** The transport refused the whole envelope, so no inference started. */
export class DeviceModelRequestTooLargeError extends Error {
  constructor() {
    super('connected_model_request_too_large');
  }
}

/** One logical context may exceed a peer's per-string ceiling while still
 * fitting its aggregate envelope. Packetize only plain user context and
 * instructions; tool-result pairing and assistant messages remain indivisible.
 * No truncation, summary, permission upgrade or change to the sealed input. */
export function packetizeDeviceModelConversation(input: unknown) {
  if (utf8ByteLength(JSON.stringify(input)) > DEVICE_MODEL_CONVERSATION_BYTES)
    throw new DeviceModelRequestTooLargeError();
  const envelope = deviceModelConversationSchema
    .extend({
      transcript: z
        .array(
          z.strictObject({
            role: z.enum(['user', 'assistant', 'tool']),
            content: z.string(),
            reasoning: z.string().optional(),
            toolCallId: reference.optional(),
            toolName: reference.optional(),
            toolCalls: z.array(toolCall).max(64).optional()
          })
        )
        .min(1),
      instructions: z.array(z.string()).max(32).default([])
    })
    .parse(input);
  const chunks = (text: string, maximum: number) => {
    const parts: string[] = [];
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + maximum);
      // Never divide a supplementary Unicode character across wire messages.
      const code = text.charCodeAt(end - 1);
      if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--;
      parts.push(text.slice(offset, end));
      offset = end;
    }
    return parts.length ? parts : [''];
  };
  const output = deviceModelConversationSchema.parse({
    ...envelope,
    instructions: envelope.instructions.flatMap((text) =>
      chunks(text, DEVICE_MODEL_INSTRUCTION_CHARACTERS)
    ),
    transcript: envelope.transcript.flatMap((message) =>
      message.content.length > DEVICE_MODEL_MESSAGE_CHARACTERS &&
      message.role === 'user' &&
      !message.toolCallId &&
      !message.toolName &&
      !message.toolCalls &&
      message.reasoning === undefined
        ? chunks(message.content, DEVICE_MODEL_MESSAGE_CHARACTERS).map((content) => ({
            role: 'user' as const,
            content
          }))
        : [message]
    )
  });
  if (utf8ByteLength(JSON.stringify(output)) > DEVICE_MODEL_CONVERSATION_BYTES)
    throw new DeviceModelRequestTooLargeError();
  return output;
}
