import { z } from 'zod';

const reserved = (name: string) => !Object.hasOwn(Object.prototype, name);
const symbol = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)
  .refine(reserved, 'Reserved plan name');
const parameter = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine(reserved, 'Reserved plan name');
const field = z
  .string()
  .max(140)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/);
const reference = z.string().min(1).max(140);
const scalar = z.union([z.string().max(256), z.number(), z.boolean()]);
const source = [
  z.strictObject({ input: reference }),
  z.strictObject({ from: reference }),
  z.strictObject({ literal: scalar })
] as const;
const value = z.union(source);
const where = z.record(
  field,
  z.union([
    ...source,
    z
      .strictObject({
        not: value,
        gt: value,
        gte: value,
        lt: value,
        lte: value,
        contains: value,
        in: z.union([z.array(scalar).min(1).max(64), z.strictObject({ from: reference })]),
        exists: z.boolean()
      })
      .partial()
      .refine((tests) => Object.keys(tests).length > 0, 'Name at least one comparison')
  ])
);

export const sessionPlanCall = z.strictObject({
  id: symbol,
  op: z.string().min(1).max(160).describe('Exact tool name of a read, e.g. "agenda.events.read".'),
  args: z
    .record(
      parameter,
      z.union([...source, z.strictObject({ item: z.union([field, z.literal('$')]) })])
    )
    .describe('The arguments of the read, by parameter name.'),
  each: z
    .strictObject({
      from: reference.describe('A list from an earlier call, e.g. "A.calendars".'),
      where: where
        .optional()
        .describe(
          'Keep only entries whose fields equal a value or pass every named comparison, e.g. {"due":{"lt":{"input":"today"}}}. No match stops the plan.'
        ),
      max: z.number().int().min(1).max(16).optional()
    })
    .optional()
    .describe(
      'Run the call once per list entry; {item:"id"} reads a field, {item:"$"} takes the scalar itself (e.g. paths from workspace.files.glob). More than max entries (default 16) stops the plan. The call then yields only "items", a list of {input, output}.'
    ),
  expect: z
    .record(field, value)
    .optional()
    .describe('Fields the result must equal, such as a version. A difference stops the plan.'),
  compute: z
    .record(
      symbol,
      z.strictObject({
        list: field.describe(
          'A list of this result. A path through lists joins them, e.g. "items.output.events" after each.'
        ),
        where: where.optional(),
        fields: z.array(parameter).min(1).max(16).optional(),
        count: z.literal(true).optional(),
        sum: field.optional(),
        min: field.optional(),
        max: field.optional()
      })
    )
    .optional()
    .describe(
      'Named values worked out from the complete result and referenced like its fields: the matching entries, cut to fields when given, or one of count, sum, min and max over them. Return these instead of a whole list when they answer the question.'
    )
});
const entries = <T extends z.ZodType>(type: T) => z.record(symbol, type);
const branches = entries(z.array(sessionPlanCall).min(1).max(16));
export const sessionPlanSchema = z.strictObject({
  version: z.literal('session-plan/v1'),
  title: z.string().trim().min(1).max(160),
  inputs: entries(scalar).describe(
    'Named input values. In args, {input:"doc"} reads the key doc from this object; use {literal:"value"} for an inline value.'
  ),
  steps: z
    .array(
      z.union([
        sessionPlanCall,
        z
          .strictObject({
            parallel: branches.describe(
              'Provide 2 to 4 named branches. Branches run together; calls within a branch run in order. Within a branch, {from:"A.field"} references an earlier call without the branch prefix; branch prefixes belong only in join.export.'
            ),
            join: z.strictObject({
              mode: z.literal('all'),
              export: entries(reference).describe(
                'Map 1 to 16 simple output names (e.g. "digest") to individual "branch.Node.field" references.'
              )
            })
          })
          .describe(
            'A parallel step contains ONLY parallel and join, with no id, op or args. Put dependent calls inside their branch in order. Each call appears once in the whole plan and has a globally unique id; do not repeat branch calls as top-level steps.'
          )
      ])
    )
    .min(1)
    .max(16),
  return: z
    .array(reference)
    .min(1)
    .max(16)
    .describe('Use join export names, or "Node.field" for a sequential step.')
});
export type SessionPlan = z.infer<typeof sessionPlanSchema>;
export type SessionPlanCall = z.infer<typeof sessionPlanCall>;
export type SessionPlanArgument = SessionPlanCall['args'][string];
export type SessionPlanCompute = NonNullable<SessionPlanCall['compute']>[string];
type SessionPlanWhere = z.infer<typeof where>;
type SessionPlanValue = z.infer<typeof value>;
export type SessionPlanTest = { field: string } & (
  | { test: 'is' | 'not' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains'; value: SessionPlanValue }
  | { test: 'in'; value: (string | number | boolean)[] | { from: string } }
  | { test: 'exists'; value: boolean }
);

/** What one read accepts and returns, fixed when its plan is submitted. */
export interface SessionPlanOperation {
  readonly title: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}
export type SessionPlanOperations = Readonly<Record<string, SessionPlanOperation>>;
/** A plan as one tool call of the parent submitted it. */
export interface SessionPlanSubmission {
  readonly callId: string;
  readonly proposal: SessionPlan;
  readonly operations: SessionPlanOperations;
}

/** The calls of a plan in the order their graph nodes are numbered. */
export function sessionPlanCalls(plan: SessionPlan): { call: SessionPlanCall; branch?: string }[] {
  return plan.steps.flatMap((step) =>
    'parallel' in step
      ? Object.keys(step.parallel)
          .sort()
          .flatMap((branch) => step.parallel[branch]!.map((call) => ({ call, branch })))
      : [{ call: step }]
  );
}

/** The comparisons an entry has to pass, one by one. */
export function sessionPlanTests(where: SessionPlanWhere = {}): SessionPlanTest[] {
  return Object.entries(where).flatMap(([field, condition]) =>
    'input' in condition || 'from' in condition || 'literal' in condition
      ? [{ field, test: 'is' as const, value: condition }]
      : Object.entries(condition).map(
          ([test, value]) => ({ field, test, value }) as SessionPlanTest
        )
  );
}

/** What a call takes from earlier calls, in the order of its graph node's inputs. */
export function sessionPlanReferences(call: SessionPlanCall): string[] {
  const values: unknown[] = [
    ...Object.values(call.args),
    ...[call.each, ...Object.values(call.compute ?? {})].flatMap((list) =>
      sessionPlanTests(list?.where).map((entry) => entry.value)
    ),
    ...Object.values(call.expect ?? {})
  ];
  return [
    ...new Set([
      ...(call.each ? [call.each.from] : []),
      ...values.flatMap((entry) =>
        entry !== null && typeof entry === 'object' && 'from' in entry ? [String(entry.from)] : []
      )
    ])
  ].sort();
}

export function parseSessionPlan(value: unknown): SessionPlan {
  const plan = sessionPlanSchema.parse(value);
  if (
    JSON.stringify(plan).length > 32768 ||
    new TextEncoder().encode(JSON.stringify(plan)).length > 32768 ||
    Object.keys(plan.inputs).length > 32 ||
    new Set(plan.return).size !== plan.return.length
  )
    throw new Error('session_plan_limits');
  let count = 0;
  const ids = new Set<string>();
  for (const step of plan.steps) {
    const lists = 'parallel' in step ? Object.values(step.parallel) : [[step]];
    if (
      'parallel' in step &&
      (lists.length < 2 ||
        lists.length > 4 ||
        Object.keys(step.join.export).length > 16 ||
        !Object.keys(step.join.export).length)
    )
      throw new Error('session_plan_parallel_limits');
    for (const calls of lists)
      for (const call of calls) {
        if (++count > 16 || ids.has(call.id))
          throw new Error(
            'session_plan_duplicate_or_excess_node:' +
              call.id +
              (ids.has(call.id)
                ? '. Each call must appear once with a globally unique id. Keep branch calls inside their branch, not duplicated at top level. A parallel container has only parallel and join, no id.'
                : '. A plan supports at most 16 calls in total, counting all branches.')
          );
        ids.add(call.id);
        for (const [name, { fields, count, sum, min, max }] of Object.entries(call.compute ?? {}))
          if ([fields, count, sum, min, max].filter((entry) => entry !== undefined).length > 1)
            throw new Error(
              `session_plan_compute_ambiguous:${call.id}.${name}. Use one of fields, count, sum, min and max; name each further value separately.`
            );
      }
  }
  return plan;
}
