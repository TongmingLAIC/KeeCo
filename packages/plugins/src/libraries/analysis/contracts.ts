import { z } from 'zod';
const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const resourceRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('keeco'), owner: z.string().min(1), entityId: id }),
  z.strictObject({ kind: z.literal('external'), bindingId: id, externalKey: z.string().min(1) })
]);
export const versionRefSchema = z.strictObject({
  resource: resourceRefSchema,
  revision: z.string().min(1),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  extraction: z
    .strictObject({
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      parserVersion: z.string().min(1)
    })
    .optional(),
  readMode: z.enum(['immutable', 'conditional', 'observed'])
});
export type VersionRef = z.infer<typeof versionRefSchema>;
export const queryInputSchema = z.strictObject({
  question: z.string().min(1).max(4000),
  readId: id.optional(),
  collectionId: id.optional()
});
export const queryPlanSchema = z.strictObject({
  documentId: id,
  condition: z.strictObject({
    quote: z.string().min(1),
    relation: z.string().min(1),
    object: z.string().min(1)
  }),
  graphId: id,
  leftTableId: id,
  rightTableId: id,
  entityColumn: z.string().min(1),
  leftKey: z.string().min(1),
  rightKey: z.string().min(1),
  amountColumn: z.string().min(1),
  currencyColumn: z.string().min(1)
});
export type QueryPlan = z.infer<typeof queryPlanSchema>;
export const evidenceBundleSchema = z.strictObject({
  consistency: z.literal('pinned'),
  status: z.enum(['supported', 'partial', 'conflicted', 'insufficient']),
  totals: z.array(
    z.strictObject({ currency: z.string(), value: z.string().regex(/^-?\d+\.\d{2}$/) })
  ),
  sources: z.array(
    z.strictObject({ version: versionRefSchema, locator: z.string().min(1), quote: z.string() })
  ),
  calculation: z.strictObject({
    join: z.literal('many-to-one'),
    matchedRows: z.number().int().nonnegative(),
    excludedRows: z.number().int().nonnegative(),
    precision: z.literal('decimal-2'),
    steps: z.array(z.string())
  }),
  issues: z.array(
    z.enum([
      'missing_source',
      'source_changed',
      'missing_join',
      'ambiguous_join',
      'invalid_amount',
      'invalid_plan',
      'no_matching_entities',
      'unverified_condition',
      'authorization_denied'
    ])
  ),
  generationIds: z.array(id)
});
export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;
export interface DataInvocation {
  readonly subjectId: string;
  readonly operationId: string;
  readonly installationId: string;
  readonly releaseDigest: string;
  readonly signal: AbortSignal;
  /** Trusted session scope, never supplied by a tool argument. */
  readonly sessionId?: string;
  /** Host-resolved owned collection, never trusted from arguments. */
  readonly collectionId?: string;
}
