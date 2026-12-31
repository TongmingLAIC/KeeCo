import { z } from 'zod';

/** A public, whole-value process checkpoint, never an authorization or execution command.
 * Identity belongs to the enclosing item. Producers allocate it once and reuse it for
 * every update. A terminal checkpoint is readable without its start event. */
export const sessionProcessSchema = z.strictObject({
  version: z.literal(1),
  kind: z.string().min(1).max(120),
  role: z.enum(['input', 'progress', 'answer', 'result', 'control']),
  visibility: z.enum(['visible', 'trajectory']).optional(),
  status: z.enum(['pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'unknown']),
  title: z.string().min(1).max(240),
  summary: z.string().max(4000).optional(),
  runId: z.string().min(1).max(200).optional(),
  /** Producer-owned operation grouping, e.g. a background meeting. */
  groupId: z.string().min(1).max(400).optional(),
  background: z.boolean().optional(),
  observation: z.enum(['current', 'partial', 'unavailable']).optional(),
  inputSeq: z.number().int().positive().optional(),
  continuationRunId: z.string().min(1).max(200).optional(),
  parentItemId: z.string().min(1).max(400).optional(),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  endedAt: z.iso.datetime({ offset: true }).optional(),
  /** An authoritative result reference, not a text-equality heuristic. */
  resultItemId: z.string().min(1).max(400).optional(),
  outcome: z.enum(['applied', 'overridden', 'restart-required', 'failed', 'cancelled']).optional(),
  nextStep: z.string().max(1000).optional()
});
export type SessionProcess = z.infer<typeof sessionProcessSchema>;

/** Producer order, distinct from Session commit order and projection revision.
 * The trusted host supplies the producer and generation. Revisions increase
 * within one generation of one item; a recovery generation can restart them. */
export const sessionProcessSourceSchema = z.strictObject({
  producer: z.strictObject({
    type: z.enum(['service', 'agent']),
    id: z.string().min(1).max(128)
  }),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
});
export type SessionProcessSource = z.infer<typeof sessionProcessSourceSchema>;

/** Complete wire/storage payload for the standard process event. Flat causal
 * references serve existing Session readers and must agree with the checkpoint. */
export const sessionProcessEventPayloadSchema = z
  .strictObject({
    process: sessionProcessSchema,
    processSource: sessionProcessSourceSchema,
    runId: z.string().min(1).max(200).optional(),
    answeringInputSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    parentItemId: z.string().min(1).max(400).optional()
  })
  .refine(
    (value) =>
      value.runId === value.process.runId &&
      value.answeringInputSeq === value.process.inputSeq &&
      value.parentItemId === value.process.parentItemId,
    { message: '流程因果引用必须与完整检查点一致' }
  );
export type SessionProcessEventPayload = z.infer<typeof sessionProcessEventPayloadSchema>;

/** Only trusted producers append this event through the existing Session store.
 * No new write endpoint or unfiltered event stream is introduced. */
export const SESSION_PROCESS_EVENT = 'process.updated';

/** Authorized durable Conversation window. No message body, tool arguments or
 * historical display text crosses this seam; content is hydrated separately. */
export const sessionConversationEventSchema = z.strictObject({
  eventId: z.string().min(1),
  seq: z.string().regex(/^\d+$/),
  type: z.string().min(1),
  itemId: z.string().min(1),
  occurredAt: z.iso.datetime(),
  process: sessionProcessSchema.omit({ title: true, summary: true, nextStep: true })
});
export type SessionConversationEvent = z.infer<typeof sessionConversationEventSchema>;
