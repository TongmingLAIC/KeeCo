import { z } from 'zod';
import { toolApprovalModes } from '@keeco/permission-control-policy';
export {
  allowedToolEffectsForMode,
  modeRequiresToolApproval,
  permissionDisposition,
  toolPermissionRule,
  toolReviewApprovalPrefix,
  type ToolApprovalMode
} from '@keeco/permission-control-policy';

export const toolApprovalModeSchema = z.enum(toolApprovalModes);
/** User task intent. Authorization and approval policy remain independent. */
export const sessionTaskModeSchema = z.enum(['ask', 'plan', 'execute']);
export type SessionTaskMode = z.infer<typeof sessionTaskModeSchema>;

export const sessionPresetIdSchema = z.enum([
  'standard',
  'code-review',
  'development',
  'web-development'
]);
export type SessionPresetId = z.infer<typeof sessionPresetIdSchema>;

export const modelParameterSelectionsSchema = z
  .record(
    z
      .string()
      .max(96)
      .regex(/^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+$/),
    z.union([z.string().max(1024), z.number().finite(), z.boolean()])
  )
  .refine((value) => Object.keys(value).length <= 32);

export const thinkingEffortSchema = z.enum(['low', 'standard', 'high']);
export const speedPreferenceSchema = z.enum(['fast', 'balanced', 'stable']);

/** Shared by Session admission and the existing Run execution path. */
export const sessionExecutionOptionsSchema = z.strictObject({
  taskMode: sessionTaskModeSchema.optional(),
  preset: sessionPresetIdSchema.optional(),
  /** Task-scoped schema visibility only; never grants tool or resource access. */
  initialTools: z.array(z.string().min(1).max(256)).max(16).optional(),
  approvalMode: toolApprovalModeSchema.optional(),
  thinkingEffort: thinkingEffortSchema.optional(),
  speedPreference: speedPreferenceSchema.optional(),
  modelParameters: modelParameterSelectionsSchema.optional()
});
export type SessionExecutionOptions = z.infer<typeof sessionExecutionOptionsSchema>;
