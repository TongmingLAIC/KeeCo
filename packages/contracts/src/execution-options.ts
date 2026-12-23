import { z } from 'zod';
export {
  taskDraftCoversOperation,
  type TaskDraftProof,
  type TaskDraftRevision
} from './task-draft.js';

/** The level names a host carries on the wire. What a level means is the permission plugin's rule. */
export const toolApprovalModes = ['always_ask', 'on_demand', 'on_risk', 'full_access'] as const;
export type ToolApprovalMode = (typeof toolApprovalModes)[number];
export const toolApprovalModeSchema = z.enum(toolApprovalModes);

/** Audit identity for a host-reviewed exact call; never impersonates a human approver. */
export const toolReviewApprovalPrefix = (revision: number, authorityDigest: string) =>
  `policy:tool-review:${revision}:${authorityDigest}:`;
/** User task intent. Authorization and approval policy remain independent. */
export const sessionTaskModeSchema = z.enum(['ask', 'plan', 'execute']);
export type SessionTaskMode = z.infer<typeof sessionTaskModeSchema>;

export const modelSpendSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  maxMicros: z.number().int().positive()
});

/** Human submissions may limit model usage, never change host execution limits. */
export const sessionModelBudgetSchema = z
  .strictObject({
    maxModelCalls: z.number().int().positive().optional(),
    maxModelTokens: z.number().int().positive().optional(),
    modelSpend: modelSpendSchema.optional()
  })
  .refine(
    (budget) =>
      budget.maxModelCalls !== undefined ||
      budget.maxModelTokens !== undefined ||
      budget.modelSpend !== undefined
  );
export type SessionModelBudget = z.infer<typeof sessionModelBudgetSchema>;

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
  /** Task-scoped schema visibility only; never grants tool or resource access. */
  initialTools: z.array(z.string().min(1).max(256)).max(16).optional(),
  approvalMode: toolApprovalModeSchema.optional(),
  thinkingEffort: thinkingEffortSchema.optional(),
  speedPreference: speedPreferenceSchema.optional(),
  modelParameters: modelParameterSelectionsSchema.optional()
});
export type SessionExecutionOptions = z.infer<typeof sessionExecutionOptionsSchema>;
