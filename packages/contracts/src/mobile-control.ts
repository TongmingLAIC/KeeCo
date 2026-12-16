import { z } from 'zod';
import { toolApprovalDecisionSchema, runApprovalModeChangeSchema } from './index.js';
const run = { runId: z.string().uuid() };
export const mobileControlPayloads = {
  'run.approvals': z.strictObject(run),
  'run.approval.decide': toolApprovalDecisionSchema.extend({
    ...run,
    // An execution tool-call reference may originate from the model protocol.
    callId: z.string().min(1).max(512),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
  }),
  'run.approval.mode.get': z.strictObject(run),
  'run.approval.mode.set': runApprovalModeChangeSchema.extend(run)
};
export type MobileControlOperation = keyof typeof mobileControlPayloads;
