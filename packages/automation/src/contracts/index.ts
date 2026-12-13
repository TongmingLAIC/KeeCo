import { z } from 'zod';
import { runBudgetSchema, agentResearchSchema } from '@keeco/contracts';
import { scheduleSchema } from './schedule.js';
export { canScheduleOnce, scheduleSchema, type Schedule } from './schedule.js';

export const actorSchema = z.strictObject({
  tenantId: z.string().trim().min(1),
  userId: z.string().trim().min(1)
});
export type AutomationActor = z.infer<typeof actorSchema>;
export const automationResourceRef = z.strictObject({
  provider: z.string().trim().min(1).max(128),
  id: z.uuidv7().regex(/^[0-9a-f-]+$/)
});
export type AutomationResourceRef = z.infer<typeof automationResourceRef>;
export type AutomationResourceChoice = { ref: AutomationResourceRef; name: string };

export const automationQuietHoursSchema = z
  .strictObject({
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    timeZone: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value });
          return true;
        } catch {
          return false;
        }
      })
  })
  .refine(({ start, end }) => start !== end);

export const definitionSchema = z.strictObject({
  projectId: z
    .uuidv7()
    .regex(/^[0-9a-f-]+$/)
    .optional(),
  deliveryPolicy: z.literal('owner_review').optional(),
  reviewMode: z.enum(['remind', 'draft']).optional(),
  reviewSources: z.array(z.string().trim().min(1).max(256)).min(1).max(8).optional(),
  /** Tools an owner-review run asks for; the host grants only those it offers for content the owner wrote. */
  reviewTools: z.array(z.string().trim().min(1).max(120)).min(1).max(8).optional(),
  targetSessionId: z
    .uuidv7()
    .regex(/^[0-9a-f-]+$/)
    .optional(),
  name: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(8000),
  agentId: z.string().trim().max(256).default(''),
  resources: z.array(automationResourceRef).min(1).max(16).optional(),
  modelId: z.string().trim().max(256).default(''),
  permission: z
    .enum(['request_approval', 'auto_approve', 'full_access', 'scoped_research'])
    .default('request_approval'),
  schedule: scheduleSchema,
  enabled: z.boolean().default(false),
  source: z.enum(['manual', 'conversation', 'agent_authored']).default('manual'),
  /**
   * 2026-11 automation design: owner in-app notification once a run settles
   * (succeeded or failed). Stored inside the definition so it follows the
   * write receipts, digest and occurrence snapshots like every other field.
   */
  notifyOnCompletion: z.boolean().default(false),
  researchConsent: agentResearchSchema.optional(),
  /**
   * B08: optional per-task execution budget forwarded into the native Run
   * submission (partial fields merge over the ledger default). Absent keeps
   * the ledger default; the value is part of the definition digest (binds
   * enable approvals) and of every occurrence snapshot, so the frozen
   * automation handoff covers it end-to-end.
   */
  budget: runBudgetSchema.partial().optional()
});
export const fields = [
  'projectId',
  'targetSessionId',
  'deliveryPolicy',
  'reviewMode',
  'reviewSources',
  'reviewTools',
  'name',
  'prompt',
  'agentId',
  'resources',
  'modelId',
  'permission',
  'schedule',
  'enabled',
  'source',
  'notifyOnCompletion',
  'budget',
  'researchConsent'
] as const;
export const commandSchema = definitionSchema.partial().extend({
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
  expectedDefinitionDigest: z.string().min(1).max(256).optional(),
  expectedVersion: z.number().int().positive().optional(),
  patchFields: z.array(z.enum(fields)).max(fields.length).optional()
});
export type TaskDefinition = z.infer<typeof definitionSchema>;
export type TaskCommand = z.input<typeof commandSchema>;
export type AutomationCreationSession = { id: string; title: string };
export interface AutomationTask extends TaskDefinition {
  id: string;
  tenantId: string;
  ownerUserId: string;
  version: number;
  definitionDigest: string;
  nextDueAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AutomationRun {
  /** Name frozen with the occurrence, including after the task is deleted. */
  taskName?: string;
  agentId?: string;
  schedule?: TaskDefinition['schedule'];
  sessionId?: string;
  pendingInteraction?: boolean;
  id: string;
  tenantId: string;
  ownerUserId: string;
  taskId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  scheduledAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  agentExecutionId: string | null;
  reason: string | null;
  createdAt: string;
}
