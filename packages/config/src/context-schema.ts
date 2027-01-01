import { z } from 'zod';

/** Explicit context strategy; legacy length fields never impose truncation. */
export const agentContextSettingsSchema = z
  .strictObject({
    strategy: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]*$/)
      .max(128)
      .default('auto'),
    maxCharacters: z.number().int().min(256).max(2_000_000).default(65_536),
    summaryCharacters: z.number().int().min(64).max(32_768).default(4_096),
    maxInlineToolResultBytes: z.number().int().min(4096).max(2_000_000).optional(),
    maxInputTokens: z.number().int().min(256).max(2_000_000).optional(),
    reservedOutputTokens: z.number().int().nonnegative().default(0),
    contributorTimeoutMs: z.number().int().min(1).max(60_000).default(10_000)
  })
  .refine((value) => value.summaryCharacters < value.maxCharacters, {
    message: 'summaryCharacters 必须小于 maxCharacters',
    path: ['summaryCharacters']
  })
  .refine(
    (value) =>
      value.maxInputTokens === undefined || value.reservedOutputTokens < value.maxInputTokens,
    {
      message: 'reservedOutputTokens 必须小于 maxInputTokens',
      path: ['reservedOutputTokens']
    }
  );
