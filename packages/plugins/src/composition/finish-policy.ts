import { z } from 'zod';
import type { RunSessionContext } from '@keeco/agent-runtime';
export const goalDescription =
  ' In automatic goal continuations, this ends only the current turn: goalCompletion requires the ENTIRE exact original objective, every requirement audited in criteria, and actual original work call IDs from this run (discover with agent.result part=index). Whole-file reviews need wholeAttachment and covering read receipts. Verification requires successful current evidence; observation establishes historical facts/failures only and cannot prove a fix. A subtask or consultation report is an observation. Local code changes need a passing full-snapshot project.process.run verification. Never cite plan/discovery/readback calls as proof or count exhaustion as completion. Omit goalCompletion while work remains.';
export const handoffDescription = ' Use handoff to propose a different mode for unfinished work.';
export const conditionDescription =
  ' When one eligible write covers the full request, send two calls together: that write, then agent.finish with {"status":"completed","summary":"…","ifVerified":{}}.';

/** What the model wants proved on top of the checks the host always makes. */
export const finishConditionSchema = z.strictObject({
  expect: z
    .array(
      z.strictObject({
        field: z.string().min(1).max(200),
        is: z.enum(['equal', 'atMost', 'atLeast']),
        value: z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])
      })
    )
    .max(8)
    .describe(
      "Limits the user set that the write's own arguments do not state, such as {field: 'event.endsAt', is: 'atMost', value: '2027-03-01T18:00:00+08:00'}. field is a path in the write's result."
    )
    .optional()
});

/** An automatic goal turn is settled by its goal, and a delegated one by the task that waits for it. */
export const mayFinishOnCondition = (
  context: Pick<RunSessionContext, 'goalContinuation' | 'parentRunId'> | undefined
) => !context?.goalContinuation && !context?.parentRunId;

type FinishSchema = { name: string; description: string; parameters: Record<string, unknown> };

/** Leaves ifVerified out while no visible tool could satisfy it. */
export function finishWithoutCondition<T extends FinishSchema>(schema: T): T {
  const { ifVerified: _condition, ...properties } = (schema.parameters['properties'] ??
    {}) as Record<string, unknown>;
  return {
    ...schema,
    description: schema.description.replace(conditionDescription, ''),
    parameters: { ...schema.parameters, properties }
  };
}

/** Project the sealed turn's optional fields without changing the executable or its approval digest. */
export function sessionFinishView(
  schema: FinishSchema,
  context:
    Pick<RunSessionContext, 'goalContinuation' | 'handoffEligible' | 'parentRunId'> | undefined,
  continuityVersion?: 1
) {
  if (continuityVersion !== 1 || !context) return schema;
  const fields = schema.parameters['properties'];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return schema;
  const properties = { ...(fields as Record<string, unknown>) };
  let description = schema.description;
  if (!context.goalContinuation || context.parentRunId) {
    delete properties['goalCompletion'];
    description = description.replace(goalDescription, '');
  }
  if (!context.handoffEligible || context.goalContinuation || context.parentRunId) {
    delete properties['handoff'];
    description = description.replace(handoffDescription, '');
  }
  return { ...schema, description, parameters: { ...schema.parameters, properties } };
}
