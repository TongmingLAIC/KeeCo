import { z } from 'zod';
import { sessionPluginSelectionSchema } from './session-plugins.js';

/** Required capabilities, never grants. The host resolves and authorizes each
 * exact tool and supplies an isolated environment before candidate execution. */
export const authoringExecutionSchema = z.strictObject({
  /** Installed latest is resolved for each new run; an active run keeps its binding. */
  plugins: z.array(sessionPluginSelectionSchema).max(12).optional(),
  browserFixture: z.strictObject({ html: z.string().min(1).max(128_000) }).optional(),
  computerFixture: z.strictObject({ text: z.string().max(20_000) }).optional(),
  tools: z
    .array(z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/))
    .min(1)
    .max(64)
    .refine((tools) => new Set(tools).size === tools.length, '工具重复'),
  maxToolCalls: z.number().int().min(1).max(64).default(24)
});
export type AuthoringExecution = z.infer<typeof authoringExecutionSchema>;
