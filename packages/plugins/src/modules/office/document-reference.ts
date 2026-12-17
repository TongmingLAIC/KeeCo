import {
  sessionDocumentReferenceSchema,
  validDocumentComparison,
  type SessionDocumentReference
} from '@keeco/contracts';
import { DocumentError, type DocumentActor, type DocumentStore } from '@keeco/document/portable';
import { reviewScopeValid, type ReviewScope } from '@keeco/office/portable';
import { documentReferenceGuidance } from './document-guidance.js';

export function createSessionDocumentVerifier(store: () => Pick<DocumentStore, 'readDocument'>) {
  return Object.assign(
    (actor: DocumentActor, references: readonly SessionDocumentReference[]) =>
      verifySessionDocumentReferences(store(), actor, references),
    { describe: documentReferenceGuidance }
  );
}

export function documentReviewScope(
  selection: SessionDocumentReference['selection'],
  annotations?: SessionDocumentReference['annotations']
): ReviewScope {
  const { documentId, version, digest, format } = selection;
  const scope: ReviewScope = { documentId, version, digest, format };
  for (const key of [
    'slideId',
    'elementId',
    'blockId',
    'sheetId',
    'cell',
    'range',
    'startCharacter',
    'endCharacter',
    'page',
    'region',
    'annotationId'
  ] as const) {
    if (selection[key] !== undefined) Object.assign(scope, { [key]: selection[key] });
  }
  if (annotations)
    scope.reviewAnnotations = annotations.map(({ id, updatedAt }) => ({ id, updatedAt }));
  return scope;
}

/** A browser selection narrows access only after ownership and current revision checks. */
export async function verifySessionDocumentReferences(
  store: Pick<DocumentStore, 'readDocument'>,
  actor: DocumentActor,
  references: readonly SessionDocumentReference[]
): Promise<SessionDocumentReference[]> {
  const verified: SessionDocumentReference[] = [];
  for (const raw of references) {
    const parsed = sessionDocumentReferenceSchema.safeParse(raw);
    if (!parsed.success || !reviewScopeValid(documentReviewScope(parsed.data.selection)))
      throw new Error('document_selection_invalid');
    const reference = parsed.data;
    let document;
    try {
      document = await store.readDocument(actor, reference.selection.documentId, 0);
    } catch (error) {
      if (error instanceof DocumentError && error.code === 'document_not_found')
        throw new Error('document_selection_not_authorized', { cause: error });
      throw error;
    }
    const { selection } = reference;
    if (
      document.version !== selection.version ||
      document.digest !== selection.digest ||
      document.format !== selection.format
    )
      throw new Error('document_selection_stale');
    const scopeKeys = [
      'documentId',
      'version',
      'digest',
      'format',
      'slideId',
      'elementId',
      'blockId',
      'sheetId',
      'cell',
      'range',
      'startCharacter',
      'endCharacter',
      'page',
      'region',
      'annotationId'
    ] as const;
    if (
      reference.annotations.some(
        (annotation) =>
          annotation.status !== 'open' ||
          !(annotation.selections ?? [annotation.selection]).some((member) =>
            scopeKeys.every((key) => JSON.stringify(member[key]) === JSON.stringify(selection[key]))
          )
      )
    )
      throw new Error('document_annotation_selection_mismatch');
    // Names are presentation, never caller-supplied authority or model content.
    verified.push({
      ...reference,
      selection: { ...selection, name: document.sourceName || selection.name }
    });
  }
  if (!validDocumentComparison(verified)) throw new Error('document_selection_invalid');
  return verified;
}
