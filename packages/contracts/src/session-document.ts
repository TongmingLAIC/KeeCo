import { z } from 'zod';

const id = z.string().min(1).max(128);
export const sessionDocumentSelectionSchema = z.strictObject({
  documentId: id,
  version: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  format: z.enum(['pptx', 'docx', 'xlsx', 'pdf', 'markdown', 'text', 'code']),
  name: z.string().min(1).max(300),
  label: z.string().max(1000),
  attachmentId: id.optional(),
  slideId: id.optional(),
  elementId: id.optional(),
  blockId: id.optional(),
  sheetId: id.optional(),
  cell: z.string().max(20).optional(),
  range: z.string().max(45).optional(),
  startCharacter: z.number().int().nonnegative().optional(),
  endCharacter: z.number().int().positive().optional(),
  page: z.number().int().positive().max(1000).optional(),
  region: z
    .strictObject({
      coordinateSpace: z.literal('displayedCropPageTopLeftPt'),
      xMinPt: z.number().nonnegative(),
      yMinPt: z.number().nonnegative(),
      xMaxPt: z.number().positive(),
      yMaxPt: z.number().positive()
    })
    .optional(),
  annotationId: id.optional()
});

const selectionGroup = z.array(sessionDocumentSelectionSchema).min(2).max(16);
const sameScope = (
  left: z.infer<typeof sessionDocumentSelectionSchema>,
  right: z.infer<typeof sessionDocumentSelectionSchema>
) => {
  const { name: _a, label: _b, attachmentId: _e, ...a } = left;
  const { name: _c, label: _d, attachmentId: _f, ...b } = right;
  return JSON.stringify(a) === JSON.stringify(b);
};
const validGroup = (entry: {
  selection: z.infer<typeof sessionDocumentSelectionSchema>;
  selections?: z.infer<typeof selectionGroup> | undefined;
}) =>
  !entry.selections ||
  (sameScope(entry.selection, entry.selections[0]!) &&
    new Set(entry.selections.map((target) => target.blockId)).size === entry.selections.length &&
    entry.selections.every(
      (target) =>
        target.format === 'docx' &&
        target.documentId === entry.selection.documentId &&
        target.version === entry.selection.version &&
        target.digest === entry.selection.digest &&
        Boolean(target.blockId) &&
        target.startCharacter !== undefined &&
        target.endCharacter !== undefined &&
        target.endCharacter > target.startCharacter
    ));

export const sessionDocumentAnnotationSchema = z
  .strictObject({
    id,
    selection: sessionDocumentSelectionSchema,
    selections: selectionGroup.optional(),
    text: z.string().trim().min(1).max(1000),
    status: z.enum(['open', 'resolved']),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().optional()
  })
  .refine(validGroup, '批注组选区必须属于同一文档版本且首项与定位一致');

export const sessionDocumentReferenceSchema = z.strictObject({
  selection: sessionDocumentSelectionSchema,
  intent: z.enum(['analyze', 'edit', 'suggest']).optional(),
  comparisonRole: z.enum(['source', 'target']).optional(),
  annotations: z.array(sessionDocumentAnnotationSchema).max(100)
});
export type SessionDocumentReference = z.infer<typeof sessionDocumentReferenceSchema>;

/** Comparison roles may only narrow an existing selection. One document has one role. */
export function validDocumentComparison(references: readonly SessionDocumentReference[]) {
  if (!references.some((entry) => entry.comparisonRole)) return true;
  const source = references.find((entry) => entry.comparisonRole === 'source')?.selection
    .documentId;
  return (
    source !== undefined &&
    references.some((entry) => entry.comparisonRole === 'target') &&
    references.every(({ selection, comparisonRole, intent }) =>
      selection.documentId === source
        ? comparisonRole === 'source' && intent === 'analyze'
        : comparisonRole === 'target' && (intent === 'suggest' || intent === 'analyze')
    )
  );
}

export const sessionDocumentReferencesSchema = z
  .array(sessionDocumentReferenceSchema)
  .max(16)
  .refine(validDocumentComparison, '请指定一份只读基准文档和至少一份待核对文档');

export interface OfficeComparisonWatch {
  id: string;
  revision: number;
  references: SessionDocumentReference[];
  heads: Pick<
    SessionDocumentReference['selection'],
    'documentId' | 'version' | 'digest' | 'format'
  >[];
  unavailable?: boolean;
}

/** Revision protects another tab's review notes from silent replacement. */
export const documentCollaborationStateSchema = z.strictObject({
  annotations: z.array(sessionDocumentAnnotationSchema).max(100),
  submitted: z
    .array(
      z
        .strictObject({
          id,
          selection: sessionDocumentSelectionSchema,
          selections: selectionGroup.optional(),
          remainingSelections: z.array(sessionDocumentSelectionSchema).min(1).max(16).optional(),
          updatedAt: z.iso.datetime()
        })
        .refine(validGroup, '批注快照组选区无效')
        .refine(
          (entry) =>
            !entry.remainingSelections ||
            entry.remainingSelections.every((target) =>
              (entry.selections ?? [entry.selection]).some((member) => sameScope(member, target))
            ),
          '剩余选区必须属于原批注'
        )
    )
    .max(100)
});
export type DocumentCollaborationState = z.infer<typeof documentCollaborationStateSchema>;
