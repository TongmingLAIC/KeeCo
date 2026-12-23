import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { canonicalJson, type DelegationResultSchema } from '@keeco/session';

export { sessionToolContext as delegationToolContext } from '../../modules/tool-context.js';

const version = z.number().int().positive().optional();
const range = z
  .strictObject({
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive().max(50000)
  })
  .optional();
export const delegationSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project-file'),
    path: z.string().min(1).max(1000),
    version,
    range
  }),
  z.strictObject({ kind: z.literal('office-document'), documentId: z.uuidv7(), version, range })
]);

export type DelegationSource = z.infer<typeof delegationSourceSchema>;

const fieldName = z
  .string()
  .min(1)
  .max(100)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key));
const resultNode = z.strictObject({
  type: z.enum(['object', 'array', 'string', 'number', 'boolean', 'null']),
  // Zod records discard __proto__ before key validation. Reject the declaration intact.
  properties: z
    .preprocess(
      (value) => (value != null && Object.hasOwn(Object(value), '__proto__') ? null : value),
      z.record(fieldName, z.unknown())
    )
    .optional(),
  required: z.array(fieldName).max(64).optional(),
  items: z.record(z.string(), z.unknown()).optional()
});
// A finite model tool definition avoids recursive references unsupported by some providers.
export const delegationResultSchema = resultNode
  .extend({
    // A remote host uses null for an unavailable result.
    type: resultNode.shape.type.exclude(['null'])
  })
  .refine((value) => {
    let count = 0;
    function valid(input: unknown, depth: number): boolean {
      if (++count > 64 || depth > 6) return false;
      const parsed = resultNode.safeParse(input);
      if (!parsed.success) return false;
      const { type, properties, required, items } = parsed.data;
      if (type === 'object') {
        return (
          !items &&
          (required ?? []).every((key) => Object.hasOwn(properties ?? {}, key)) &&
          new Set(required).size === (required?.length ?? 0) &&
          Object.values(properties ?? {}).every((node) => valid(node, depth + 1))
        );
      }
      if (properties || required) return false;
      return type === 'array' ? !!items && valid(items, depth + 1) : !items;
    }
    return valid(value, 1);
  }, 'Use a result schema of at most 64 nodes and 6 levels. Declare required keys in properties and array elements in items.');

export function delegationTaskPrompt(task: string, schema?: DelegationResultSchema) {
  if (!schema || schema.type === 'string') return task;
  return (
    task +
    '\nReturn a single JSON value matching this result schema. No Markdown or surrounding text. If using agent.finish, put only the JSON text in summary.\n' +
    canonicalJson(schema)
  );
}

export interface RevisionTaskSpec {
  task: string;
  resultSchema?: DelegationResultSchema;
  sources: DelegationSource[];
  dependsOn: string[];
}
export interface RevisionTaskResult {
  id: string;
  state: string;
  result: unknown;
  resultValid: boolean | null;
  failure: { code: string; message: string } | null;
}
export interface RevisionTasks {
  beforePublish(run: RunRecord): Promise<void>;
  submit(
    run: RunRecord,
    callId: string,
    spec: RevisionTaskSpec
  ): Promise<{ delegationId: string; state: string; childRunId: string | null }>;
  results(run: RunRecord): Promise<{ attempts: ReadonlySet<string>; tasks: RevisionTaskResult[] }>;
}
